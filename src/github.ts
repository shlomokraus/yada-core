import type { BoardItem, BoardMetadata, BoardWorkflows, LabelChange, LinkedIssue, SubIssue } from "./startup.ts";
import type { IssueHistory } from "./request.ts";
import { pullRequestSubtask } from "./events.ts";
import type { BranchPull, EventComment, EventPullRequest, EventReview, ItemFacts, RoleFacts } from "./events.ts";

export type GitHubConnection = Readonly<{
  url: string;
  token: string;
  fetch: typeof fetch;
}>;

// The GraphQL budget that one answer shows: GitHub's points left, the hour's limit, and its reset time.
export type GitHubBudget = Readonly<{ remaining: number; limit: number; resetAt: string }>;

// The GitHub cost of one pass: the summed rateLimit cost of its queries, the count of its queries, of its writes (GraphQL mutations),
// and of its REST requests, and the lowest budget that a GraphQL answer showed, or null without one (#199 plan C-1).
export type GitHubCost = Readonly<{ cost: number; queries: number; writes: number; rest: number; budget: GitHubBudget | null }>;

// The rateLimit cost of each named query of a pass, summed by name, with its count, in the order of the first request (#391).
export type QueryCost = Readonly<{ name: string; cost: number; count: number }>;

export type GitHubMeter = Readonly<{ fetch: typeof fetch; cost: () => GitHubCost; queries: () => readonly QueryCost[] }>;

// The most points that one pass may cost before it writes an incident line with its query names (#391).
export const passCostLimit = 50;

// The most time that one GitHub request may take, with its whole answer. GitHub itself ends a GraphQL request after 10 seconds.
export const requestLimitMs = 30_000;

// Wraps a fetch so that each request has a time limit: a request without its whole answer within limitMs fails with
// `GitHub did not answer within <seconds> s.` Without the limit, a request that gets no answer waits for the pass limit, as on a host
// that slept or changed its network during the request. The answer that it returns holds the whole body, so a later read of the body
// cannot wait. Every other error stays as it is. timeout gives the signal of the limit, AbortSignal.timeout by default.
export function boundGitHub(send: typeof fetch, limitMs: number = requestLimitMs, timeout: (ms: number) => AbortSignal = AbortSignal.timeout): typeof fetch {
  return (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    try {
      const response = await send(url, { ...init, signal: timeout(limitMs) });
      const body = await response.arrayBuffer();
      // A status without a body, such as 204, accepts only a null body.
      return new Response(body.byteLength === 0 ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") throw new Error(`GitHub did not answer within ${limitMs / 1000} s.`);
      throw error;
    }
  }) as typeof fetch;
}

// Wraps a connection's fetch and adds up what GitHub answers. A GraphQL request goes to graphqlUrl. Every other request is REST, whose
// headers give the core limit and not the GraphQL budget. A query's cost comes from its rateLimit selection. An answer without it, such
// as a mutation's or a primary-limit error's, costs 0 and gives its budget from the x-ratelimit-* headers. The meter never fails a
// request: an answer that it cannot read only adds no cost and no budget.
export function meterGitHub(send: typeof fetch, graphqlUrl: string): GitHubMeter {
  let cost = 0, queries = 0, writes = 0, rest = 0;
  let budget: GitHubBudget | null = null;
  const named = new Map<string, { cost: number; count: number }>();
  const meter = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const graphql = String(url instanceof Request ? url.url : url) === graphqlUrl;
    if (!graphql) rest += 1;
    else if (isMutation(init?.body)) writes += 1;
    else queries += 1;
    const response = await send(url, init);
    if (graphql) {
      const answer = await response.clone().json().catch(() => null) as { data?: { rateLimit?: unknown } } | null;
      const shown = rateLimit(answer?.data?.rateLimit);
      cost += shown?.cost ?? 0;
      if (!isMutation(init?.body)) {
        const entry = named.get(queryName(init?.body)) ?? { cost: 0, count: 0 };
        named.set(queryName(init?.body), { cost: entry.cost + (shown?.cost ?? 0), count: entry.count + 1 });
      }
      const seen = shown?.budget ?? headerBudget(response.headers);
      if (seen && (budget === null || seen.remaining < budget.remaining)) budget = seen;
    }
    return response;
  }) as typeof fetch;
  return {
    fetch: meter, cost: () => ({ cost, queries, writes, rest, budget }),
    queries: () => [...named].map(([name, { cost, count }]) => ({ name, cost, count })),
  };
}

// The lines that each --dispatch pass writes to stderr after its cost line: the cost of each query by name, and one incident line when
// the pass costs more than passCostLimit points, with the names of its queries, most expensive first (#391).
export function queryCostLines(queries: readonly QueryCost[]): string[] {
  if (queries.length === 0) return [];
  const total = queries.reduce((sum, query) => sum + query.cost, 0);
  const lines = [`yada-github: Query costs: ${queries.map(({ name, cost, count }) => `${name} ${cost} in ${count}`).join(", ")}.`];
  if (total > passCostLimit) {
    const top = [...queries].sort((a, b) => b.cost - a.cost).map(({ name, cost }) => `${name} ${cost}`).join(", ");
    lines.push(`yada-github: Incident: the pass cost ${total} points, more than ${passCostLimit}: ${top}.`);
  }
  return lines;
}

// The operation name of a GraphQL request body, or "unnamed".
function queryName(body: unknown): string {
  try {
    const query = typeof body === "string" ? (JSON.parse(body) as { query?: unknown }).query : null;
    return typeof query === "string" ? /^\s*query (\w+)/.exec(query)?.[1] ?? "unnamed" : "unnamed";
  } catch {
    return "unnamed";
  }
}

// The line that each --dispatch pass writes to stderr at its end.
export function costLine({ cost, queries, writes, rest, budget }: GitHubCost): string {
  const remaining = budget ? `Remaining ${budget.remaining} of ${budget.limit} until ${budget.resetAt}.` : "Remaining unknown.";
  return `yada-github: GraphQL cost ${cost} in ${queries} queries and ${writes} writes, ${rest} REST requests. ${remaining}`;
}

function isMutation(body: unknown): boolean {
  try {
    const query = typeof body === "string" ? (JSON.parse(body) as { query?: unknown }).query : null;
    return typeof query === "string" && /^\s*mutation\b/.test(query);
  } catch {
    return false;
  }
}

function rateLimit(value: unknown): Readonly<{ cost: number; budget: GitHubBudget }> | null {
  const { cost, limit, remaining, resetAt } = (value ?? {}) as Record<string, unknown>;
  if (!Number.isInteger(cost) || !Number.isInteger(limit) || !Number.isInteger(remaining) || typeof resetAt !== "string") return null;
  return { cost: cost as number, budget: { remaining: remaining as number, limit: limit as number, resetAt } };
}

function headerBudget(headers: Headers): GitHubBudget | null {
  const [remaining, limit, reset] = ["x-ratelimit-remaining", "x-ratelimit-limit", "x-ratelimit-reset"].map((name) => Number(headers.get(name) ?? NaN));
  if (![remaining, limit, reset].every(Number.isInteger)) return null;
  return { remaining, limit, resetAt: new Date(reset * 1000).toISOString() };
}

// One repository issue as the board query returns it.
type IssueNode = {
  id: string;
  number: number;
  state: string;
  stateReason: string | null;
  closedAt: string | null;
  labels: { totalCount?: number; nodes: { name: string }[] };
  labelEvents?: { pageInfo: { hasNextPage: boolean }; nodes: { __typename: string; createdAt: string; label: { name: string }; actor?: unknown }[] };
  parent: { number: number } | null;
  subIssues?: { totalCount: number; nodes: { id: string; number: number; state: string; stateReason: string | null; title?: string; body: string; author: { login: string } | null }[] };
  blockedBy?: BlockerConnection;
  projectItems: { totalCount?: number; nodes: { id: string; project: { id: string }; status: CardNode["status"]; fieldValues: CardNode["fieldValues"] }[] };
};

// A card's Status and its single-select values. A field value of another type answers with an empty object.
type CardNode = { status: { name: string } | null; fieldValues: { nodes: { name?: string; field?: { name?: string } }[] } };

// One item of the board as the board query returns it: its card fields, and its content. An issue's content has the fields of the issue,
// with its project items by ID only.
type ItemNode = CardNode & {
  id: string;
  isArchived: boolean;
  content: (Omit<IssueNode, "projectItems"> & {
    __typename: string; repository?: { nameWithOwner?: unknown }; projectItems?: { totalCount?: unknown; nodes?: { id?: unknown; project?: { id?: unknown } }[] };
  }) | null;
};

type BoardPage = {
  data: {
    organization: {
      projectV2: {
        id: string;
        statusField: { id?: string; options?: { id: string; name: string }[] } | null;
        workflows?: { totalCount?: unknown; nodes?: { name?: unknown; enabled?: unknown }[] } | null;
        items: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ItemNode[] };
      };
    };
  };
  errors?: { message: string; path?: unknown[] }[];
};

// The most sub-issues and blocked-by relations of one issue that the board read shows. More make the relation unknown.
const relationLimit = 50;
// The most labels and label changes of one issue that the board read shows. More make its labels unknown: a new admission record then
// holds no labels, and no approval label counts.
const labelLimit = 50;
const labelChangeLimit = 100;
// The most workflows of the board that the board query shows. More fail the project (#330 C-6).
const workflowLimit = 20;
// The most project items of an issue that the board query shows. An issue with more gets a single read of all of them.
const scanItemLimit = 10;
// The page of cross-referencing pull requests in the role facts and subtask reads, which read the next page while GitHub has more. Each
// pull request asks for pages of 100 of its own connections, so this page multiplies their price (#391).
const referencePage = 10;

// An issue's blocked-by relations with the state and the repository of each blocker (#335).
const blockedByField = `blockedBy(first: ${relationLimit}) { totalCount nodes { number state stateReason repository { nameWithOwner } } }`;
type BlockerConnection = { totalCount: number; nodes: { number: number; state: string; stateReason: string | null; repository?: { nameWithOwner: string } }[] };

// The blocked-by relations of issues by their node IDs, 100 per request, for the blockers connection of readBoard (#335).
const blockersQuery = `
  query Blockers($ids: [ID!]!) {
    rateLimit { cost limit remaining resetAt }
    nodes(ids: $ids) { ... on Issue { id ${blockedByField} } }
  }
`;

// The fields of one issue that decide its card on a board, other than its project items: its state with GitHub's reason and close time,
// labels and their changes with their actors, and parent, and its native sub-issues and blocked-by relations with their states. It reads
// no status events: the card's column admits the issue (#330 ST-4).
const issueFacts = `
  id
  number
  state
  stateReason
  closedAt
  labels(first: ${labelLimit}) { totalCount nodes { name } }
  labelEvents: timelineItems(itemTypes: [LABELED_EVENT, UNLABELED_EVENT], first: ${labelChangeLimit}) {
    pageInfo { hasNextPage }
    nodes {
      __typename
      ... on LabeledEvent { createdAt label { name } actor { __typename login } }
      ... on UnlabeledEvent { createdAt label { name } actor { __typename login } }
    }
  }
  parent { number }
  subIssues(first: ${relationLimit}) { totalCount nodes { id number state stateReason title body author { login } } }
  ${blockedByField}
`;

const cardFields = `
  status: fieldValueByName(name: "Status") {
    ... on ProjectV2ItemFieldSingleSelectValue { name }
  }
  fieldValues(first: 50) {
    nodes {
      ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2SingleSelectField { name } } }
    }
  }
`;

// The fields of one issue with each of its cards' fields, for a single read.
const issueFields = `
  ${issueFacts}
  projectItems(first: 100, includeArchived: false) {
    totalCount
    nodes {
      id
      project { id }
      ${cardFields}
    }
  }
`;

// The board's workflows as the board query gives them, each with a name and whether it is enabled.
function boardWorkflows(value: BoardPage["data"]["organization"]["projectV2"]["workflows"], projectId: string): BoardWorkflows {
  if (typeof value?.totalCount !== "number" || !Array.isArray(value.nodes)
    || !value.nodes.every((node) => typeof node?.name === "string" && typeof node.enabled === "boolean")) {
    throw new Error(`Cannot read the workflows of board ${projectId}.`);
  }
  return { totalCount: value.totalCount, nodes: value.nodes.map((node) => ({ name: node.name as string, enabled: node.enabled as boolean })) };
}

// The board's items by their position, top first, 100 per page, each with its card fields and its issue. An issue lists its other
// project items by ID only.
const boardQuery = `
  query Board($owner: String!, $project: Int!, $after: String) {
    rateLimit { cost limit remaining resetAt }
    organization(login: $owner) {
      projectV2(number: $project) {
        id
        statusField: field(name: "Status") {
          ... on ProjectV2SingleSelectField { id options { id name } }
        }
        workflows(first: ${workflowLimit}) { totalCount nodes { name enabled } }
        items(first: 100, after: $after, orderBy: { field: POSITION, direction: ASC }, archivedStates: [NOT_ARCHIVED]) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isArchived
            ${cardFields}
            content {
              __typename
              ... on Issue {
                repository { nameWithOwner }
                ${issueFacts}
                projectItems(first: ${scanItemLimit}, includeArchived: false) { totalCount nodes { id project { id } } }
              }
            }
          }
        }
      }
    }
  }
`;

// The cheap list of the board's items (#391): the same pages as boardQuery, with each card's Status and its issue's state, close time,
// and parent, and no connection below an item. GitHub prices a page by the page sizes that it asks for, so a list page costs 1 point
// for any number of cards. For a board with excluded projects, each issue also lists its first project items by project ID, for their
// check: a dry run priced this page at 1 point too.
const boardListQuery = (scan: boolean) => `
  query Board($owner: String!, $project: Int!, $after: String) {
    rateLimit { cost limit remaining resetAt }
    organization(login: $owner) {
      projectV2(number: $project) {
        id
        statusField: field(name: "Status") {
          ... on ProjectV2SingleSelectField { id options { id name } }
        }
        workflows(first: ${workflowLimit}) { totalCount nodes { name enabled } }
        items(first: 100, after: $after, orderBy: { field: POSITION, direction: ASC }, archivedStates: [NOT_ARCHIVED]) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isArchived
            status: fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue { name }
            }
            content {
              __typename
              ... on Issue {
                repository { nameWithOwner } id number state stateReason closedAt parent { number }
                ${scan ? `projectItems(first: ${scanItemLimit}, includeArchived: false) { totalCount nodes { project { id } } }` : ""}
              }
            }
          }
        }
      }
    }
  }
`;

// The items of the board that the deep rule names, by their node IDs, 100 per request, each as a page of boardQuery shows it.
const boardItemsQuery = `
  query BoardItems($ids: [ID!]!) {
    rateLimit { cost limit remaining resetAt }
    nodes(ids: $ids) {
      ... on ProjectV2Item {
        id
        isArchived
        ${cardFields}
        content {
          __typename
          ... on Issue {
            repository { nameWithOwner }
            ${issueFacts}
            projectItems(first: ${scanItemLimit}, includeArchived: false) { totalCount nodes { id project { id } } }
          }
        }
      }
    }
  }
`;

const boardIssueQuery = `
  query BoardIssue($id: ID!) {
    rateLimit { cost limit remaining resetAt }
    node(id: $id) { ... on Issue { ${issueFields} } }
  }
`;

// GitHub answers a board without a Status field with null and an error at the field's path. Only that error is expected.
const statusFieldPath = "organization.projectV2.statusField";

// order is the board's card order: the node ID of each item that the read shows, top first (Book chapter 22, "Worker starts").
// workflows are the board's workflows from the first page, for the board check of startup (#330 C-6).
export type Board = Readonly<{ board: BoardMetadata; items: readonly BoardItem[]; order: readonly string[]; workflows: BoardWorkflows }>;

// The cards of a board read whose issues get their deep facts: labels, label changes, sub-issues, blockers, the card's fields, and the
// other project items (#391). It gets each card of the cheap list as a BoardItem without them, and gives the item IDs.
export type DeepRule = (cards: readonly BoardItem[]) => ReadonlySet<string>;

// Reads the board's items by their position, one query per 100. It gives the card order of all of them, and keeps the items that are
// not archived and whose content is an issue of the repository, in ascending issue number. An issue whose project items the query
// does not all show gets a single read of its fields. With a deep rule the pages are the cheap list, and only the cards that the rule
// names get their deep facts, in one BoardItems read per 100 of them, and so does each card that the list shows on an excluded project
// or with more project items than it shows. Every other card has unknown labels, label changes, sub-issues, and blockers, and no
// fields (#391). A blockers connection, whose token can also read the issues of the project's blocker repositories, reads the
// blocked-by relations of the cards with deep facts again, and they replace the ones of the board read: GitHub does not show a blocker
// that the connection's token cannot read (#335).
export async function readBoard(
  connection: GitHubConnection, repository: string, project: number, excludedProjectIds: readonly string[] = [], deep?: DeepRule,
  blockers?: GitHubConnection, boardOwner = repository.split("/")[0],
): Promise<Board> {
  // Each issue of the board with its fields, or null when it needs a single read.
  const found: { number: number; id: string; issue: IssueNode | null }[] = [];
  // With a deep rule: the cards of the cheap list.
  const listed: ItemNode[] = [];
  // The issue of a scanned item with its fields and its card's fields, or null when its project items need a single read.
  const scanned = (item: ItemNode) => {
    const content = item.content!;
    const { repository: _, projectItems, ...fields } = content;
    if (typeof content.id !== "string" || !Number.isInteger(content.number)
      || typeof projectItems?.totalCount !== "number" || !Array.isArray(projectItems.nodes) || projectItems.nodes.length > projectItems.totalCount
      || !projectItems.nodes.every((node) => typeof node?.id === "string" && typeof node.project?.id === "string")) {
      throw new Error(`Cannot scan the project items of issue #${content.number}.`);
    }
    const others = projectItems.nodes as { id: string; project: { id: string } }[];
    // The card's own fields come from the item. A list without this item is not complete.
    const complete = projectItems.totalCount === others.length && others.some((node) => node.id === item.id);
    const issue: IssueNode | null = !complete ? null : {
      ...fields,
      projectItems: {
        totalCount: others.length,
        nodes: others.map((node) => node.id === item.id
          ? { id: node.id, project: node.project, status: item.status, fieldValues: item.fieldValues }
          : { id: node.id, project: node.project, status: null, fieldValues: { nodes: [] } }),
      },
    };
    return { number: content.number, id: content.id, issue };
  };
  const order: string[] = [];
  let metadata: BoardMetadata | null = null;
  let workflows: BoardWorkflows | null = null;
  let after: string | null = null;
  do {
    const response = await connection.fetch(connection.url, {
      method: "POST",
      headers: { Authorization: `bearer ${connection.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: deep ? boardListQuery(excludedProjectIds.length > 0) : boardQuery, variables: { owner: boardOwner, project, after } }),
    });
    if (!response.ok) {
      throw new Error(`GitHub returned HTTP ${response.status}.`);
    }

    const page = (await response.json()) as BoardPage;
    const error = page.errors?.find((item) => item.path?.join(".") !== statusFieldPath);
    if (error) {
      throw new Error(error.message);
    }

    const { id: projectId, statusField, items, workflows: workflowNodes } = page.data.organization.projectV2;
    workflows ??= boardWorkflows(workflowNodes, projectId);
    metadata ??= {
      projectId,
      status: typeof statusField?.id === "string" && Array.isArray(statusField.options)
        ? { fieldId: statusField.id, options: statusField.options.map((option) => ({ id: option.id, name: option.name })) }
        : null,
    };
    if (!items || typeof items.pageInfo?.hasNextPage !== "boolean" || !Array.isArray(items.nodes)) {
      throw new Error(`Cannot read the items of board ${projectId}.`);
    }
    for (const item of items.nodes) {
      if (typeof item?.id !== "string" || item.id === "") throw new Error(`Cannot read the card order of board ${projectId}.`);
      order.push(item.id);
      const content = item.content;
      if (item.isArchived !== false || content?.__typename !== "Issue" || content.repository?.nameWithOwner !== repository) continue;
      if (deep) {
        listed.push(item);
        continue;
      }
      found.push(scanned(item));
    }
    if (items.pageInfo.hasNextPage && !items.pageInfo.endCursor) {
      throw new Error("Cannot read every item of the board: GitHub did not give a page cursor.");
    }
    after = items.pageInfo.hasNextPage ? items.pageInfo.endCursor : null;
  } while (after !== null);

  const result: BoardItem[] = [];
  if (deep) {
    const shallow = listed.map((item) => shallowItem(item));
    const ids = deep(shallow);
    // A card of the list that also belongs to an excluded project, or whose project items the list does not all show, gets the deep
    // read too, whose check stops the board read as before.
    const excluded = (item: ItemNode) => {
      const { totalCount, nodes } = (item.content!.projectItems ?? {}) as { totalCount?: unknown; nodes?: { project?: { id?: unknown } }[] };
      return excludedProjectIds.length > 0 && (!Array.isArray(nodes) || totalCount !== nodes.length
        || nodes.some((node) => excludedProjectIds.includes(node?.project?.id as string)));
    };
    const named = listed.filter((item) => ids.has(item.id) || excluded(item));
    for (let start = 0; start < named.length; start += 100) {
      const batch = named.slice(start, start + 100);
      const page = await post(connection, boardItemsQuery, { ids: batch.map((item) => item.id) }) as { data?: { nodes?: unknown } };
      const nodes = page.data?.nodes;
      for (const [index, item] of batch.entries()) {
        const node = Array.isArray(nodes) ? nodes[index] as ItemNode | null : null;
        if (node?.id !== item.id || node.content?.__typename !== "Issue" || node.content.number !== item.content!.number) {
          throw new Error(`Cannot read the card of issue #${item.content!.number} from the board.`);
        }
        found.push(scanned(node));
      }
    }
    const deepIssues = new Set(found.map(({ number }) => number));
    result.push(...shallow.filter((item) => !deepIssues.has(item.issue)));
  }
  for (const { number, id, issue } of found.sort((a, b) => a.number - b.number)) {
    let full = issue;
    if (full === null) {
      const detail = await post(connection, boardIssueQuery, { id }) as { data?: { node?: IssueNode | null } };
      full = detail.data?.node ?? null;
      if (!full || full.id !== id || full.number !== number) {
        throw new Error(`Cannot read complete issue #${number} from the board scan.`);
      }
    }
    const item = boardItem(full, metadata!.projectId, excludedProjectIds, repository);
    if (item) result.push(item);
  }
  if (blockers) {
    const deepItems = result.filter((item) => found.some(({ number }) => number === item.issue));
    for (let start = 0; start < deepItems.length; start += 100) {
      const batch = deepItems.slice(start, start + 100);
      const page = await post(blockers, blockersQuery, { ids: batch.map((item) => item.issueId) }) as { data?: { nodes?: unknown } };
      const nodes = page.data?.nodes;
      for (const [index, item] of batch.entries()) {
        const node = Array.isArray(nodes) ? nodes[index] as { id?: unknown; blockedBy?: BlockerConnection } | null : null;
        if (node?.id !== item.issueId || node.blockedBy === undefined) throw new Error(`Cannot read the blockers of issue #${item.issue}.`);
        result[result.indexOf(item)] = { ...item, blockedBy: relations(node.blockedBy, (blocker) => linked(blocker, repository)) };
      }
    }
  }
  return { board: metadata!, items: deep ? result.sort((a, b) => a.issue - b.issue) : result, order, workflows: workflows! };
}

// A card of the cheap list as a BoardItem without its deep facts.
function shallowItem(item: ItemNode): BoardItem {
  const issue = item.content!;
  if (typeof issue.id !== "string" || !Number.isInteger(issue.number) || (issue.state !== "OPEN" && issue.state !== "CLOSED")
    || !(issue.stateReason === null || typeof issue.stateReason === "string") || !(issue.closedAt === null || typeof issue.closedAt === "string")) {
    throw new Error(`GitHub shows issue #${issue.number} in state ${issue.state}.`);
  }
  return {
    issue: issue.number, issueId: issue.id, itemId: item.id, state: issue.state, stateReason: issue.stateReason, closedAt: issue.closedAt,
    status: item.status?.name ?? null, labels: null, labelChanges: null, parent: issue.parent?.number ?? null, subIssues: null, blockedBy: null,
  };
}

// The issue's card on the board, or null when the issue has no card there.
function boardItem(issue: IssueNode, board: string, excludedProjectIds: readonly string[], repository: string): BoardItem | null {
  // An unseen item could be this board's card. Do not treat an incomplete list as no card.
  if (typeof issue.projectItems.totalCount !== "number" || issue.projectItems.totalCount !== issue.projectItems.nodes.length) {
    throw new Error(`Cannot locate the card of issue #${issue.number}: GitHub did not show every project item.`);
  }
  const card = issue.projectItems.nodes.find((item) => item.project.id === board);
  if (!card) return null;
  if (excludedProjectIds.length > 0) {
    if (issue.projectItems.nodes.some((item) => excludedProjectIds.includes(item.project.id))) {
      throw new Error(`Issue #${issue.number} belongs to an excluded project. Remove it from this test board.`);
    }
  }
  const fields = Object.fromEntries(card.fieldValues.nodes.flatMap((value) =>
    typeof value.name === "string" && typeof value.field?.name === "string" && value.field.name !== "Status" ? [[value.field.name, value.name]] : []));
  if ((issue.state !== "OPEN" && issue.state !== "CLOSED") || !(issue.stateReason === null || typeof issue.stateReason === "string")
    || !(issue.closedAt === null || typeof issue.closedAt === "string")) {
    throw new Error(`GitHub shows issue #${issue.number} in state ${issue.state}.`);
  }
  return {
    issue: issue.number,
    issueId: issue.id,
    itemId: card.id,
    state: issue.state,
    stateReason: issue.stateReason,
    closedAt: issue.closedAt,
    status: card.status?.name ?? null,
    labels: issue.labels.totalCount !== issue.labels.nodes.length ? null : issue.labels.nodes.map((label) => label.name),
    labelChanges: labelChanges(issue.labelEvents),
    parent: issue.parent?.number ?? null,
    subIssues: relations(issue.subIssues, subIssue),
    blockedBy: relations(issue.blockedBy, (blocker) => linked(blocker, repository)),
    ...Object.keys(fields).length > 0 ? { fields } : {},
  };
}

function subIssue(node: NonNullable<IssueNode["subIssues"]>["nodes"][number]): SubIssue {
  return {
    ...linked(node), id: node.id, author: node.author?.login ?? null, firstLine: node.body.split("\n", 1)[0].replace(/\r$/, ""),
    ...typeof node.title === "string" ? { title: node.title } : {},
  };
}

// The label changes of the issue's timeline in GitHub's order, or null when GitHub has more than the read shows. An issue without the
// connection has none.
function labelChanges(events: IssueNode["labelEvents"]): readonly LabelChange[] | null {
  if (events === undefined) return [];
  if (events.pageInfo.hasNextPage) return null;
  return events.nodes.map((event) => {
    if (event.__typename !== "LabeledEvent" && event.__typename !== "UnlabeledEvent") throw new Error(`GitHub shows a label change of type ${event.__typename}.`);
    const { __typename: kind, login } = (event.actor ?? {}) as { __typename?: unknown; login?: unknown };
    if (event.actor !== null && typeof login !== "string") throw new Error(`GitHub shows a label change without its actor.`);
    const actor = event.actor === null ? null : kind === "Bot" ? `${login}[bot]` : login as string;
    return { label: event.label.name, added: event.__typename === "LabeledEvent", actor, createdAt: event.createdAt };
  });
}

// The nodes of a relation, or null when GitHub has more than the read shows. An issue without the relation has none.
function relations<N, T>(connection: { totalCount: number; nodes: N[] } | undefined, read: (node: N) => T): readonly T[] | null {
  if (connection === undefined) return [];
  return connection.totalCount > connection.nodes.length ? null : connection.nodes.map(read);
}

// A linked issue of the read. It keeps the repository that GitHub shows when it is not the project's repository.
function linked(node: { number: number; state: string; stateReason: string | null; repository?: { nameWithOwner: string } }, repository?: string): LinkedIssue {
  if (node.state !== "OPEN" && node.state !== "CLOSED") throw new Error(`GitHub shows issue #${node.number} in state ${node.state}.`);
  const other = node.repository?.nameWithOwner;
  return { number: node.number, state: node.state, stateReason: node.stateReason ?? null, ...other !== undefined && other !== repository ? { repository: other } : {} };
}

const cardQuery = `
  query Card($owner: String!, $name: String!, $number: Int!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issue(number: $number) { ${issueFields} }
    }
  }
`;

// Reads one issue's card on the board again, by the same rules as readBoard. null means the issue has no card on the board.
export async function readCard(connection: GitHubConnection, repository: string, number: number, projectId: string, excludedProjectIds: readonly string[] = []): Promise<BoardItem | null> {
  const [owner, name] = repository.split("/");
  const page = await post(connection, cardQuery, { owner, name, number }) as { data?: { repository?: { issue?: unknown } } };
  try {
    const issue = page.data?.repository?.issue;
    if (issue === null || typeof issue !== "object") throw new Error("No issue.");
    return boardItem(issue as IssueNode, projectId, excludedProjectIds, repository);
  } catch {
    throw new Error(`Cannot read the card of issue ${repository}#${number}.`);
  }
}

// Reads one issue's sub-issues by the same query as readCard, also when the issue has no card on the board. null means that GitHub
// has more sub-issues than the read shows.
export async function readSubIssues(connection: GitHubConnection, repository: string, number: number): Promise<readonly SubIssue[] | null> {
  const [owner, name] = repository.split("/");
  const page = await post(connection, cardQuery, { owner, name, number }) as { data?: { repository?: { issue?: unknown } } };
  try {
    const issue = page.data?.repository?.issue;
    if (issue === null || typeof issue !== "object") throw new Error("No issue.");
    return relations((issue as IssueNode).subIssues, subIssue);
  } catch {
    throw new Error(`Cannot read the sub-issues of issue ${repository}#${number}.`);
  }
}

const moveMutation = `
  mutation MoveCard($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }) {
      projectV2Item { id }
    }
  }
`;

export type CardMove = Readonly<{ projectId: string; itemId: string; fieldId: string; optionId: string }>;

// Sets the card's Status option. Resolves only when GitHub confirms the change of the same card.
export async function moveCard(connection: GitHubConnection, move: CardMove): Promise<void> {
  const page = await post(connection, moveMutation, move) as { data?: { updateProjectV2ItemFieldValue?: { projectV2Item?: { id?: unknown } } | null } };
  if (page.data?.updateProjectV2ItemFieldValue?.projectV2Item?.id !== move.itemId) {
    throw new Error(`GitHub did not confirm the move of card ${move.itemId}.`);
  }
}

const archiveMutation = `
  mutation ArchiveCard($projectId: ID!, $itemId: ID!) {
    archiveProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) {
      item { id }
    }
  }
`;

// Archives the card in its project (Book chapter 8). An archived card stays in the project and can come back. Resolves only when
// GitHub's answer shows the same card.
export async function archiveCard(connection: GitHubConnection, card: Readonly<{ projectId: string; itemId: string }>): Promise<void> {
  const page = await post(connection, archiveMutation, card) as { data?: { archiveProjectV2Item?: { item?: { id?: unknown } } | null } };
  if (page.data?.archiveProjectV2Item?.item?.id !== card.itemId) {
    throw new Error(`GitHub did not archive card ${card.itemId} on ${card.projectId}.`);
  }
}

const addCommentMutation = `
  mutation AddComment($subjectId: ID!, $body: String!) {
    addComment(input: { subjectId: $subjectId, body: $body }) {
      commentEdge {
        node {
          id url body createdAt lastEditedAt author { __typename login } editor { __typename login }
          issue { number updatedAt title body comments(last: 2) { totalCount nodes { id } } }
        }
      }
    }
  }
`;

// YADA's own comment as GitHub's answer to its post shows it (#405): the comment as the role facts and as readIssueComments give it,
// and its issue after it, with its updatedAt, title, body, comment count, and the IDs of its last two comments, previous and last.
// previous is null when the comment is the issue's only one.
export type OwnComment = Readonly<{
  comment: EventComment; shown: IssueComment;
  issue: Readonly<{ number: number; updatedAt: string; title: string; body: string; comments: number; previous: string | null; last: string }>;
}>;

// Posts a comment on the issue or pull request with node ID subjectId. Resolves only when GitHub confirms the new comment. own is the
// comment with its issue after it, or null when the answer does not show them.
export async function addComment(connection: GitHubConnection, subjectId: string, body: string): Promise<{ id: string; url: string; own: OwnComment | null }> {
  const page = await post(connection, addCommentMutation, { subjectId, body }) as { data?: { addComment?: { commentEdge?: { node?: Record<string, any> | null } } | null } };
  const node = page.data?.addComment?.commentEdge?.node;
  if (typeof node?.id !== "string" || typeof node.url !== "string") throw new Error(`GitHub did not confirm the comment on ${subjectId}.`);
  return { id: node.id, url: node.url, own: ownComment(node) };
}

function ownComment(node: Record<string, any>): OwnComment | null {
  const shown = issueComment(node);
  const { issue } = node;
  const nodes = issue?.comments?.nodes;
  if (shown === null || shown.lastEditedAt !== null || !Number.isSafeInteger(issue?.number) || typeof issue.updatedAt !== "string" || typeof issue.title !== "string"
    || typeof issue.body !== "string" || !Number.isSafeInteger(issue.comments?.totalCount) || !Array.isArray(nodes) || nodes.length === 0
    || !nodes.every((comment: { id?: unknown } | null) => typeof comment?.id === "string")) return null;
  const author = shown.author !== null && node.author?.__typename === "Bot" ? `${shown.author}[bot]` : shown.author;
  return {
    comment: { id: shown.id, url: shown.url, body: shown.body, createdAt: shown.createdAt, author }, shown,
    issue: {
      number: issue.number, updatedAt: issue.updatedAt, title: issue.title, body: issue.body, comments: issue.comments.totalCount,
      previous: nodes.length > 1 ? nodes.at(-2).id : null, last: nodes.at(-1).id,
    },
  };
}

const viewerQuery = `
  query Viewer {
    rateLimit { cost limit remaining resetAt }
    viewer { login }
  }
`;

// The login that GH_TOKEN acts as. A GitHub App token reports its login with the suffix [bot].
export async function readViewer(connection: GitHubConnection): Promise<string> {
  const page = await post(connection, viewerQuery, {}) as { data?: { viewer?: { login?: unknown } | null } };
  const login = page.data?.viewer?.login;
  if (typeof login !== "string") throw new Error("Cannot read the login of GH_TOKEN.");
  return login;
}

// Sends one GraphQL request. Fails on an HTTP error or on GitHub's first error.
async function post(connection: GitHubConnection, query: string, variables: Readonly<Record<string, unknown>>): Promise<unknown> {
  const response = await connection.fetch(connection.url, {
    method: "POST",
    headers: { Authorization: `bearer ${connection.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
  const page = await response.json() as { errors?: { message: string }[] };
  if (page.errors?.length) throw new Error(page.errors[0].message);
  return page;
}

// Body versions newest first, each with its full text in diff and its editor's login. The first version is the original body. The
// history gives YADA's own description of a sub-issue (E-3). The admitted title and body come from YADA's admission record.
const issueQuery = `
  query Issue($owner: String!, $name: String!, $number: Int!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        id title body author { login }
        userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editedAt diff editor { login } } }
      }
    }
  }
`;

// Reads the issue's current text and its complete edit history. A history with more pages is unknown, not shorter.
export async function readIssue(connection: GitHubConnection, repository: string, number: number): Promise<IssueHistory> {
  const [owner, name] = repository.split("/");
  const response = await connection.fetch(connection.url, {
    method: "POST",
    headers: { Authorization: `bearer ${connection.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: issueQuery, variables: { owner, name, number } }),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
  const page = await response.json() as { data?: { repository?: { issue?: Record<string, unknown> } }; errors?: { message: string }[] };
  if (page.errors?.length) throw new Error(page.errors[0].message);
  const issue = page.data?.repository?.issue;
  const incomplete = new Error(`Cannot read complete issue ${repository}#${number}.`);
  if (!issue || typeof issue.id !== "string" || !issue.id || typeof issue.title !== "string" || typeof issue.body !== "string") throw incomplete;
  const edits = connectionNodes(issue.userContentEdits);
  if (!edits) throw incomplete;
  if (edits.more) throw new Error(`Issue ${repository}#${number} has more than 100 body edits. Its edit history is unknown.`);
  const time = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));
  if (!edits.nodes.every((edit) => time(edit.editedAt) && (edit.diff === null || typeof edit.diff === "string"))) throw incomplete;
  // The author's login, omitted for a deleted account.
  const author = (issue.author as { login?: unknown } | null | undefined)?.login;
  return {
    id: issue.id, title: issue.title, body: issue.body, ...typeof author === "string" ? { author } : {},
    edits: edits.nodes.map((edit) => ({
      editedAt: edit.editedAt as string, diff: edit.diff as string | null, editor: editorLogin(edit.editor),
    })),
  };
}

// An edit's editor: its login, or null for a deleted account.
function editorLogin(editor: unknown): string | null {
  const login = (editor as { login?: unknown } | null | undefined)?.login;
  return typeof login === "string" ? login : null;
}

function connectionNodes(value: unknown): { more: boolean; nodes: Record<string, unknown>[] } | null {
  const connection = value as { pageInfo?: { hasNextPage?: unknown }; nodes?: unknown } | null | undefined;
  if (typeof connection?.pageInfo?.hasNextPage !== "boolean" || !Array.isArray(connection.nodes)) return null;
  if (!connection.nodes.every((node) => node !== null && typeof node === "object")) return null;
  return { more: connection.pageInfo.hasNextPage, nodes: connection.nodes };
}

// The comments of an issue, or of a pull request for the flow's commands on it (Book chapter 22).
const commentsQueries = {
  issue: `
  query Comments($owner: String!, $name: String!, $number: Int!, $after: String) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        comments(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { id url body createdAt lastEditedAt author { login } editor { login } }
        }
      }
    }
  }
`,
  pullRequest: `
  query PullRequestComments($owner: String!, $name: String!, $number: Int!, $after: String) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        comments(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { id url body createdAt lastEditedAt author { login } editor { login } }
        }
      }
    }
  }
`,
} as const;

// One issue comment. author and editor are null for a deleted account; editor and lastEditedAt are null for an unedited comment.
export type IssueComment = Readonly<{
  id: string;
  url: string;
  body: string;
  author: string | null;
  editor: string | null;
  createdAt: string;
  lastEditedAt: string | null;
}>;

// Reads every page of the issue's comments, in GitHub's order. Any incomplete or malformed page fails the whole read.
export async function readIssueComments(connection: GitHubConnection, repository: string, number: number): Promise<IssueComment[]> {
  return readComments(connection, repository, number, "issue");
}

// Reads every page of the pull request's comments, in GitHub's order, by the rules of readIssueComments.
export async function readPullRequestComments(connection: GitHubConnection, repository: string, number: number): Promise<IssueComment[]> {
  return readComments(connection, repository, number, "pullRequest");
}

async function readComments(connection: GitHubConnection, repository: string, number: number, kind: "issue" | "pullRequest"): Promise<IssueComment[]> {
  const [owner, name] = repository.split("/");
  const incomplete = new Error(`Cannot read the comments of ${kind === "issue" ? "issue" : "pull request"} ${repository}#${number}.`);
  const results: IssueComment[] = [];
  let after: string | null = null;
  do {
    const page = await post(connection, commentsQueries[kind], { owner, name, number, after }) as { data?: { repository?: Record<string, { comments?: unknown } | undefined> } };
    const comments = connectionNodes(page.data?.repository?.[kind]?.comments);
    const cursor = (page.data?.repository?.[kind]?.comments as { pageInfo?: { endCursor?: unknown } } | undefined)?.pageInfo?.endCursor;
    if (!comments || (comments.more && (typeof cursor !== "string" || cursor === ""))) throw incomplete;
    for (const node of comments.nodes) {
      const comment = issueComment(node);
      if (!comment) throw incomplete;
      results.push(comment);
    }
    after = comments.more ? cursor as string : null;
  } while (after !== null);
  return results;
}

// One comment node as an IssueComment, with the logins of its author and editor, or null when the node is malformed or does not show
// them.
function issueComment(comment: Record<string, unknown>): IssueComment | null {
  const actorLogin = (actor: unknown) => actor === null ? null : (actor as { login?: unknown } | undefined)?.login;
  const author = actorLogin(comment.author);
  const editor = actorLogin(comment.editor);
  const { id, url, body, createdAt, lastEditedAt } = comment;
  if (typeof id !== "string" || typeof url !== "string" || typeof body !== "string" || typeof createdAt !== "string"
    || !(lastEditedAt === null || typeof lastEditedAt === "string")
    || !(author === null || typeof author === "string") || !(editor === null || typeof editor === "string")) return null;
  return { id, url, body, author, editor, createdAt, lastEditedAt };
}

const issuesCommentsQuery = `
  query IssuesComments($ids: [ID!]!) {
    rateLimit { cost limit remaining resetAt }
    nodes(ids: $ids) {
      ... on Issue {
        id
        number
        comments(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes { id url body createdAt lastEditedAt author { login } editor { login } }
        }
      }
    }
  }
`;

// Reads the comments of each issue by the rules of readIssueComments, with one request per 100 issues. An issue with more than 100
// comments gets readIssueComments. Any missing, incomplete, or malformed node fails the whole read.
export async function readIssuesComments(
  connection: GitHubConnection, repository: string, issues: readonly Readonly<{ issue: number; issueId: string }>[],
): Promise<Map<number, IssueComment[]>> {
  const results = new Map<number, IssueComment[]>();
  for (let start = 0; start < issues.length; start += 100) {
    const batch = issues.slice(start, start + 100);
    const page = await post(connection, issuesCommentsQuery, { ids: batch.map(({ issueId }) => issueId) }) as { data?: { nodes?: unknown } };
    const nodes = page.data?.nodes;
    for (const [index, { issue, issueId }] of batch.entries()) {
      const incomplete = new Error(`Cannot read the comments of issue ${repository}#${issue}.`);
      const node = Array.isArray(nodes) ? nodes[index] as Record<string, unknown> | null : null;
      const comments = connectionNodes(node?.comments);
      if (!node || node.id !== issueId || node.number !== issue || !comments) throw incomplete;
      if (comments.more) {
        results.set(issue, await readIssueComments(connection, repository, issue));
        continue;
      }
      const read = comments.nodes.map(issueComment);
      if (read.includes(null)) throw incomplete;
      results.set(issue, read as IssueComment[]);
    }
  }
  return results;
}

// The change key of an issue (Book chapter 19, "The change keys"): its updatedAt, and the updatedAt and the review count of each pull
// request of the repository that cross-references it, in ascending number.
export type ChangeKey = Readonly<{ updatedAt: string; pullRequests: readonly Readonly<{ number: number; updatedAt: string; reviews: number }>[] }>;

const changeKeysQuery = `
  query ChangeKeys($ids: [ID!]!) {
    rateLimit { cost limit remaining resetAt }
    nodes(ids: $ids) {
      ... on Issue {
        id
        number
        updatedAt
        references: timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: 100) {
          pageInfo { hasNextPage }
          nodes { ... on CrossReferencedEvent { source { __typename ... on PullRequest { number updatedAt repository { nameWithOwner } reviews { totalCount } } } } }
        }
      }
    }
  }
`;

// Reads the change key of each issue, with one request per 100 issues. An issue whose node is missing, another issue's, malformed, or
// has more than 100 cross-references gets null. A failed request fails the whole read.
export async function readChangeKeys(
  connection: GitHubConnection, repository: string, issues: readonly Readonly<{ issue: number; issueId: string }>[],
): Promise<Map<number, ChangeKey | null>> {
  const keys = new Map<number, ChangeKey | null>();
  const keyOf = (node: Record<string, any> | null, issue: number, issueId: string): ChangeKey | null => {
    const references = connectionNodes(node?.references);
    if (!node || node.id !== issueId || node.number !== issue || typeof node.updatedAt !== "string" || !references || references.more) return null;
    const pullRequests: { number: number; updatedAt: string; reviews: number }[] = [];
    for (const { source } of references.nodes as { source?: Record<string, any> | null }[]) {
      if (source?.__typename !== "PullRequest" || source.repository?.nameWithOwner !== repository) continue;
      const { number, updatedAt } = source;
      const reviews = source.reviews?.totalCount;
      if (!Number.isSafeInteger(number) || typeof updatedAt !== "string" || !Number.isSafeInteger(reviews)) return null;
      if (!pullRequests.some((other) => other.number === number)) pullRequests.push({ number, updatedAt, reviews });
    }
    return { updatedAt: node.updatedAt, pullRequests: pullRequests.sort((a, b) => a.number - b.number) };
  };
  for (let start = 0; start < issues.length; start += 100) {
    const batch = issues.slice(start, start + 100);
    const page = await post(connection, changeKeysQuery, { ids: batch.map(({ issueId }) => issueId) }) as { data?: { nodes?: unknown } };
    const nodes = page.data?.nodes;
    for (const [index, { issue, issueId }] of batch.entries()) {
      keys.set(issue, keyOf(Array.isArray(nodes) ? nodes[index] as Record<string, any> | null : null, issue, issueId));
    }
  }
  return keys;
}

const repositoryIdQuery = `
  query RepositoryId($owner: String!, $name: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { id }
  }
`;

// The repository's node ID, which a new issue needs.
export async function readRepositoryId(connection: GitHubConnection, repository: string): Promise<string> {
  const [owner, name] = repository.split("/");
  const page = await post(connection, repositoryIdQuery, { owner, name }) as { data?: { repository?: { id?: unknown } | null } };
  const id = page.data?.repository?.id;
  if (typeof id !== "string" || id === "") throw new Error(`Cannot read the ID of repository ${repository}.`);
  return id;
}

const createdIssuesQuery = `
  query CreatedIssues($owner: String!, $name: String!, $login: String!, $after: String, $since: DateTime) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issues(first: 100, after: $after, states: [OPEN, CLOSED], filterBy: { createdBy: $login, since: $since }) {
        pageInfo { hasNextPage endCursor }
        nodes { id number state body author { login } parent { number } }
      }
    }
  }
`;

// One issue of listIssuesCreatedBy. author is null for a deleted account, and parent is the number of its parent issue, or null.
export type CreatedIssue = Readonly<{ id: string; number: number; state: "OPEN" | "CLOSED"; body: string; author: string | null; parent: number | null }>;

// Reads every page of the repository's open and closed issues that login created. This is the repository's issue list, not the
// search API, so a just-created issue is not missed. A GitHub App's login needs the [bot] suffix here. With since, only the issues
// updated at or after that time, which holds each issue created since then (#405). Any incomplete or malformed page fails the whole read.
export async function listIssuesCreatedBy(connection: GitHubConnection, repository: string, login: string, since?: string): Promise<CreatedIssue[]> {
  const [owner, name] = repository.split("/");
  const incomplete = new Error(`Cannot read the issues of ${repository} created by ${login}.`);
  const results: CreatedIssue[] = [];
  let after: string | null = null;
  do {
    const page = await post(connection, createdIssuesQuery, { owner, name, login, after, ...since === undefined ? {} : { since } }) as { data?: { repository?: { issues?: unknown } | null } };
    const issues = connectionNodes(page.data?.repository?.issues);
    const cursor = (page.data?.repository?.issues as { pageInfo?: { endCursor?: unknown } } | undefined)?.pageInfo?.endCursor;
    if (!issues || (issues.more && (typeof cursor !== "string" || cursor === ""))) throw incomplete;
    for (const issue of issues.nodes) {
      const { id, number, state, body } = issue;
      const author = issue.author === null ? null : (issue.author as { login?: unknown } | undefined)?.login;
      const parent = issue.parent === null || issue.parent === undefined ? null : (issue.parent as { number?: unknown }).number;
      if (typeof id !== "string" || !Number.isSafeInteger(number) || (state !== "OPEN" && state !== "CLOSED") || typeof body !== "string"
        || !(author === null || typeof author === "string") || !(parent === null || Number.isSafeInteger(parent))) throw incomplete;
      results.push({ id, number: number as number, state, body, author, parent: parent as number | null });
    }
    after = issues.more ? cursor as string : null;
  } while (after !== null);
  return results;
}

const createIssueMutation = `
  mutation CreateIssue($repositoryId: ID!, $title: String!, $body: String!) {
    createIssue(input: { repositoryId: $repositoryId, title: $title, body: $body }) {
      issue { id number }
    }
  }
`;

// Opens an issue with its title and body in one mutation, without a project item. Resolves only when GitHub confirms it.
export async function createIssue(connection: GitHubConnection, repositoryId: string, title: string, body: string): Promise<{ id: string; number: number }> {
  const page = await post(connection, createIssueMutation, { repositoryId, title, body }) as { data?: { createIssue?: { issue?: { id?: unknown; number?: unknown } | null } | null } };
  const issue = page.data?.createIssue?.issue;
  if (typeof issue?.id !== "string" || !Number.isSafeInteger(issue.number)) throw new Error(`GitHub did not confirm the new issue in ${repositoryId}.`);
  return { id: issue.id, number: issue.number as number };
}

const closeIssueMutation = `
  mutation CloseIssue($id: ID!) {
    closeIssue(input: { issueId: $id }) { issue { id state } }
  }
`;

const closePullRequestMutation = `
  mutation ClosePullRequest($id: ID!) {
    closePullRequest(input: { pullRequestId: $id }) { pullRequest { id state } }
  }
`;

const reopenIssueMutation = `
  mutation ReopenIssue($id: ID!) {
    reopenIssue(input: { issueId: $id }) { issue { id state } }
  }
`;

// Closes the issue. Resolves only when GitHub answers with the same issue, closed.
export async function closeIssue(connection: GitHubConnection, id: string): Promise<void> {
  const page = await post(connection, closeIssueMutation, { id }) as { data?: { closeIssue?: { issue?: { id?: unknown; state?: unknown } | null } | null } };
  const issue = page.data?.closeIssue?.issue;
  if (issue?.id !== id || issue.state !== "CLOSED") throw new Error(`GitHub did not confirm the close of issue ${id}.`);
}

// Closes the pull request without a merge. Resolves only when GitHub answers with the same pull request, closed.
export async function closePullRequest(connection: GitHubConnection, id: string): Promise<void> {
  const page = await post(connection, closePullRequestMutation, { id }) as { data?: { closePullRequest?: { pullRequest?: { id?: unknown; state?: unknown } | null } | null } };
  const pullRequest = page.data?.closePullRequest?.pullRequest;
  if (pullRequest?.id !== id || pullRequest.state !== "CLOSED") throw new Error(`GitHub did not confirm the close of pull request ${id}.`);
}

// Reopens the issue. Resolves only when GitHub answers with the same issue, open.
export async function reopenIssue(connection: GitHubConnection, id: string): Promise<void> {
  const page = await post(connection, reopenIssueMutation, { id }) as { data?: { reopenIssue?: { issue?: { id?: unknown; state?: unknown } | null } | null } };
  const issue = page.data?.reopenIssue?.issue;
  if (issue?.id !== id || issue.state !== "OPEN") throw new Error(`GitHub did not confirm the reopening of issue ${id}.`);
}

// The method of a merge: a merge commit, or one squashed commit.
export type MergeMethod = "MERGE" | "SQUASH";
const mergeMutation = (method: MergeMethod) => `
  mutation MergePullRequest($id: ID!, $head: GitObjectID!) {
    mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: ${method === "SQUASH" ? "SQUASH" : "MERGE"} }) { pullRequest { id state } }
  }
`;

// What a merge request gives (#17 plan C-5): merged when GitHub shows the pull request merged, refused with GitHub's message when
// GitHub answered with an error, and unknown with the reason on every other failure, after which the merge may or may not exist.
export type MergeOutcome =
  | Readonly<{ outcome: "merged" }> | Readonly<{ outcome: "refused"; message: string }> | Readonly<{ outcome: "unknown"; reason: string }>;

// Merges the pull request, only at the expected head: with a merge commit, or with a squash when method is SQUASH. It never throws:
// every failure is an outcome.
export async function mergePullRequest(
  connection: GitHubConnection, merge: Readonly<{ pullRequestId: string; expectedHeadOid: string; method?: MergeMethod }>,
): Promise<MergeOutcome> {
  const unconfirmed = `GitHub did not confirm the merge of pull request ${merge.pullRequestId}.`;
  try {
    const response = await connection.fetch(connection.url, {
      method: "POST",
      headers: { Authorization: `bearer ${connection.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: mergeMutation(merge.method ?? "MERGE"), variables: { id: merge.pullRequestId, head: merge.expectedHeadOid } }),
    });
    if (!response.ok) return { outcome: "unknown", reason: `GitHub returned HTTP ${response.status}.` };
    const page = await response.json() as { data?: { mergePullRequest?: { pullRequest?: { id?: unknown; state?: unknown } | null } | null }; errors?: unknown };
    if (Array.isArray(page?.errors) && page.errors.length > 0) {
      const message = (page.errors[0] as { message?: unknown } | null)?.message;
      return typeof message === "string" ? { outcome: "refused", message } : { outcome: "unknown", reason: unconfirmed };
    }
    const merged = page?.data?.mergePullRequest?.pullRequest;
    return merged?.id === merge.pullRequestId && merged.state === "MERGED" ? { outcome: "merged" } : { outcome: "unknown", reason: unconfirmed };
  } catch (error) {
    return { outcome: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

// Sets the base branch of a pull request (Book chapter 22, "The stack of a sub-issue"): after the merge of the pull request under a
// stacked one, YADA retargets the stacked one to the base branch, unless GitHub did when it deleted the merged branch. It sends one
// REST update of the pull request, at the GraphQL URL without /graphql, because GitHub refused the GraphQL update of the base. It fails
// with the HTTP status and GitHub's message, and when the answer does not show the same pull request, by its node ID and number, on
// the new base. A failed request can still have changed the base: the next pass reads it and writes no second update.
export async function retargetPullRequest(
  connection: GitHubConnection, repository: string, retarget: Readonly<{ pullRequestId: string; number: number; base: string }>,
): Promise<void> {
  const { pullRequestId, number, base } = retarget;
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = {
    Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json",
  };
  const response = await connection.fetch(`${root}/repos/${repository}/pulls/${number}`, { method: "PATCH", headers, body: JSON.stringify({ base }) });
  const read = await response.json().catch(() => null) as { node_id?: unknown; number?: unknown; base?: { ref?: unknown } | null; message?: unknown } | null;
  const target = `the base ${base} of pull request ${repository}#${number}`;
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for ${target}${typeof read?.message === "string" ? `: ${read.message}` : "."}`);
  if (read?.node_id !== pullRequestId || read.number !== number || read.base?.ref !== base) throw new Error(`GitHub did not confirm ${target}.`);
}

const issueStateQuery = `
  query IssueState($owner: String!, $name: String!, $number: Int!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issue(number: $number) { id state stateReason }
    }
  }
`;

// An issue's state, and the reason that GitHub records for it, such as COMPLETED or NOT_PLANNED, or null.
export type IssueState = Readonly<{ id: string; state: "OPEN" | "CLOSED"; stateReason: string | null }>;

// Reads whether the issue is open or closed, and why.
export async function readIssueState(connection: GitHubConnection, repository: string, number: number): Promise<IssueState> {
  const [owner, name] = repository.split("/");
  const page = await post(connection, issueStateQuery, { owner, name, number }) as { data?: { repository?: { issue?: Record<string, unknown> | null } | null } };
  const issue = page.data?.repository?.issue;
  if (typeof issue?.id !== "string" || (issue.state !== "OPEN" && issue.state !== "CLOSED") || !(issue.stateReason === null || typeof issue.stateReason === "string")) {
    throw new Error(`Cannot read the state of issue ${repository}#${number}.`);
  }
  return { id: issue.id, state: issue.state, stateReason: issue.stateReason };
}

const closeCompletedMutation = `
  mutation CloseIssueCompleted($id: ID!) {
    closeIssue(input: { issueId: $id, stateReason: COMPLETED }) { issue { id state stateReason } }
  }
`;
const closeNotPlannedMutation = `
  mutation CloseIssueNotPlanned($id: ID!) {
    closeIssue(input: { issueId: $id, stateReason: NOT_PLANNED }) { issue { id state stateReason } }
  }
`;

// Closes the issue as completed. Resolves only when GitHub answers with the same issue, closed as completed.
export async function closeIssueAsCompleted(connection: GitHubConnection, id: string): Promise<void> {
  const page = await post(connection, closeCompletedMutation, { id }) as { data?: { closeIssue?: { issue?: Record<string, unknown> | null } | null } };
  const issue = page.data?.closeIssue?.issue;
  if (issue?.id !== id || issue.state !== "CLOSED" || issue.stateReason !== "COMPLETED") throw new Error(`GitHub did not confirm the close of issue ${id} as completed.`);
}

// Closes the issue as not planned. Resolves only when GitHub answers with the same issue, closed as not planned.
export async function closeIssueAsNotPlanned(connection: GitHubConnection, id: string): Promise<void> {
  const page = await post(connection, closeNotPlannedMutation, { id }) as { data?: { closeIssue?: { issue?: Record<string, unknown> | null } | null } };
  const issue = page.data?.closeIssue?.issue;
  if (issue?.id !== id || issue.state !== "CLOSED" || issue.stateReason !== "NOT_PLANNED") throw new Error(`GitHub did not confirm the close of issue ${id} as not planned.`);
}

const updateTitleMutation = `
  mutation UpdateIssueTitle($id: ID!, $title: String!) {
    updateIssue(input: { id: $id, title: $title }) { issue { id title } }
  }
`;

// Sets the issue's title. Resolves only when GitHub answers with the same issue and that title.
export async function updateIssueTitle(connection: GitHubConnection, id: string, title: string): Promise<void> {
  const page = await post(connection, updateTitleMutation, { id, title }) as { data?: { updateIssue?: { issue?: Record<string, unknown> | null } | null } };
  const issue = page.data?.updateIssue?.issue;
  if (issue?.id !== id || issue.title !== title) throw new Error(`GitHub did not confirm the title of issue ${id}.`);
}

const updateBodyMutation = `
  mutation UpdateIssueBody($id: ID!, $body: String!) {
    updateIssue(input: { id: $id, body: $body }) { issue { id body } }
  }
`;

// Sets the issue's body. Resolves only when GitHub answers with the same issue and that body.
export async function updateIssueBody(connection: GitHubConnection, id: string, body: string): Promise<void> {
  const page = await post(connection, updateBodyMutation, { id, body }) as { data?: { updateIssue?: { issue?: Record<string, unknown> | null } | null } };
  const issue = page.data?.updateIssue?.issue;
  if (issue?.id !== id || issue.body !== body) throw new Error(`GitHub did not confirm the body of issue ${id}.`);
}

const addSubIssueMutation = `
  mutation AddSubIssue($issueId: ID!, $subIssueId: ID!) {
    addSubIssue(input: { issueId: $issueId, subIssueId: $subIssueId }) { issue { id } subIssue { id } }
  }
`;

// Makes the child a native sub-issue of the parent. Resolves only when GitHub answers with the same parent and child.
export async function addSubIssue(connection: GitHubConnection, parentId: string, childId: string): Promise<void> {
  const page = await post(connection, addSubIssueMutation, { issueId: parentId, subIssueId: childId }) as {
    data?: { addSubIssue?: { issue?: { id?: unknown } | null; subIssue?: { id?: unknown } | null } | null };
  };
  const answer = page.data?.addSubIssue;
  if (answer?.issue?.id !== parentId || answer.subIssue?.id !== childId) throw new Error(`GitHub did not confirm the sub-issue ${childId} of ${parentId}.`);
}

const addBlockedByMutation = `
  mutation AddBlockedBy($issueId: ID!, $blockingIssueId: ID!) {
    addBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) { issue { id } blockingIssue { id } }
  }
`;

// Records that the blocking issue blocks the issue, as a native issue dependency. Resolves only when GitHub answers with both issues.
export async function addBlockedBy(connection: GitHubConnection, issueId: string, blockingIssueId: string): Promise<void> {
  const page = await post(connection, addBlockedByMutation, { issueId, blockingIssueId }) as {
    data?: { addBlockedBy?: { issue?: { id?: unknown } | null; blockingIssue?: { id?: unknown } | null } | null };
  };
  const answer = page.data?.addBlockedBy;
  if (answer?.issue?.id !== issueId || answer.blockingIssue?.id !== blockingIssueId) throw new Error(`GitHub did not confirm that ${blockingIssueId} blocks ${issueId}.`);
}

const removeBlockedByMutation = `
  mutation RemoveBlockedBy($issueId: ID!, $blockingIssueId: ID!) {
    removeBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) { issue { id } blockingIssue { id } }
  }
`;

// Removes the native issue dependency in which the blocking issue blocks the issue. Resolves only when GitHub answers with both issues.
export async function removeBlockedBy(connection: GitHubConnection, issueId: string, blockingIssueId: string): Promise<void> {
  const page = await post(connection, removeBlockedByMutation, { issueId, blockingIssueId }) as {
    data?: { removeBlockedBy?: { issue?: { id?: unknown } | null; blockingIssue?: { id?: unknown } | null } | null };
  };
  const answer = page.data?.removeBlockedBy;
  if (answer?.issue?.id !== issueId || answer.blockingIssue?.id !== blockingIssueId) throw new Error(`GitHub did not confirm that ${blockingIssueId} no longer blocks ${issueId}.`);
}

const addProjectItemMutation = `
  mutation AddProjectItem($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }
  }
`;

// Adds the issue to the board and returns its card's node ID. GitHub returns the existing card of an issue that has one. Resolves
// only when GitHub answers with the card.
export async function addProjectItem(connection: GitHubConnection, projectId: string, contentId: string): Promise<string> {
  const page = await post(connection, addProjectItemMutation, { projectId, contentId }) as { data?: { addProjectV2ItemById?: { item?: { id?: unknown } | null } | null } };
  const id = page.data?.addProjectV2ItemById?.item?.id;
  if (typeof id !== "string" || id === "") throw new Error(`GitHub did not confirm the card of ${contentId} on ${projectId}.`);
  return id;
}

// The fields of a review, and the fragment of a pull request comment, in the role facts read and in its next pages.
const roleReviewFields = "id url body submittedAt state commit { oid } author { __typename login }";
const pullCommentFragment = `
  fragment PullComment on IssueComment {
    id url body createdAt lastEditedAt author { __typename login }
  }
`;

// The facts of a pull request for its role events, in the timeline read of an issue and in a read by its number.
const rolePullFragments = `
  fragment RolePull on PullRequest {
    id number url title body createdAt author { __typename login } repository { nameWithOwner } mergeCommit { oid } mergedAt baseRefName
    headRefName
    labels(first: 100) { pageInfo { hasNextPage endCursor } nodes { name } }
    closingIssuesReferences(first: 100) { pageInfo { hasNextPage endCursor } nodes { number repository { nameWithOwner } } }
    comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { ...PullComment } }
    reviews(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${roleReviewFields} } }
  }
${pullCommentFragment}`;

// The next pages of a pull request's comments and reviews, 100 per page, each with its own cursor. Each page asks only for the
// connections that have more.
const rolePullPagesQuery = `
  query RolePullPages($owner: String!, $name: String!, $number: Int!, $comments: String, $reviews: String, $readComments: Boolean!, $readReviews: Boolean!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        number
        comments(first: 100, after: $comments) @include(if: $readComments) { pageInfo { hasNextPage endCursor } nodes { ...PullComment } }
        reviews(first: 100, after: $reviews) @include(if: $readReviews) { pageInfo { hasNextPage endCursor } nodes { ${roleReviewFields} } }
      }
    }
  }
${pullCommentFragment}`;

// The most next pages of one pull request's comments and reviews in one read: 3,000 of each. A pull request with more fails the read.
const rolePullPageLimit = 30;

// The first version of each edited pull request comment (#405). An edit history of each pull request comment in the role facts query
// would multiply its price by 100: 11 points instead of 1.
const createdEditsQuery = `
  query CreatedEdits($ids: [ID!]!) {
    rateLimit { cost limit remaining resetAt }
    nodes(ids: $ids) {
      ... on IssueComment { id includesCreatedEdit createdEdit: userContentEdits(last: 1) { nodes { diff } } }
    }
  }
`;

const roleFactsQuery = `
  query RoleFacts($owner: String!, $name: String!, $number: Int!, $comments: String, $references: String, $readComments: Boolean!, $readReferences: Boolean!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        number url title body author { __typename login }
        comments(first: 100, after: $comments) @include(if: $readComments) {
          pageInfo { hasNextPage endCursor }
          nodes { ...EventComment }
        }
        references: timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: ${referencePage}, after: $references) @include(if: $readReferences) {
          pageInfo { hasNextPage endCursor }
          nodes {
            ... on CrossReferencedEvent { source { __typename ...RolePull } }
          }
        }
      }
    }
  }
${rolePullFragments}
  fragment EventComment on IssueComment {
    id url body createdAt lastEditedAt includesCreatedEdit author { __typename login } editor { __typename login }
    createdEdit: userContentEdits(last: 1) { nodes { diff } }
  }
`;

const rolePullRequestQuery = `
  query RolePullRequest($owner: String!, $name: String!, $number: Int!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { __typename ...RolePull }
    }
  }
${rolePullFragments}`;

// Reads the facts of one issue's role events (Book chapter 19): the issue, its comments, and each pull request of the repository
// that cross-references it, once, with its head branch, its first 100 labels, closing issues of the repository, comments, and reviews,
// and a merged one with its merge commit, base branch, and merge time. Each page asks only for the connections that have more. Then
// it reads each pull request of branched (branchPulls) that no cross-reference gave, by its number, in ascending number, and the first
// version of each edited pull request comment with CreatedEdits, 100 per request. A pull request with more than 100 comments or reviews
// gets their next pages with RolePullPages, 100 per page, at most 30 pages. An incomplete,
// malformed, or failed read fails, also when a pull request has more than 100 labels or closing issues.
export async function readRoleFacts(connection: GitHubConnection, repository: string, number: number, branched: readonly number[] = []): Promise<RoleFacts> {
  return (await readIssueFacts(connection, repository, number, branched)).facts;
}

// The role facts of readRoleFacts, and from the same read the issue's comments as readIssueComments gives them, for the flow (Book
// chapter 22). comments is null when GitHub does not show each comment's editor.
export async function readIssueFacts(
  connection: GitHubConnection, repository: string, number: number, branched: readonly number[] = [],
): Promise<Readonly<{ facts: RoleFacts; comments: IssueComment[] | null }>> {
  const [owner, name] = repository.split("/");
  const incomplete = new Error(`Cannot read the role events of issue ${repository}#${number}.`);
  const fail = (): never => { throw incomplete; };
  const text = (value: unknown): string => typeof value === "string" ? value : fail();
  // An actor's login as the Hub's webhooks give it: an app's bot login with [bot]. null for a deleted account.
  const actor = (value: unknown): string | null => {
    if (value === null) return null;
    const { __typename, login } = (value ?? {}) as { __typename?: unknown; login?: unknown };
    return __typename === "Bot" ? `${text(login)}[bot]` : text(login);
  };
  // One page of a connection, and its next cursor, or null when it has no more.
  const pageOf = (value: unknown) => {
    const read = connectionNodes(value) ?? fail();
    const cursor = (value as { pageInfo?: { endCursor?: unknown } }).pageInfo?.endCursor;
    if (read.more && (typeof cursor !== "string" || cursor === "")) fail();
    return { nodes: read.nodes, next: read.more ? cursor as string : null };
  };
  const all = (value: unknown) => { const read = pageOf(value); return read.next === null ? read.nodes : fail(); };
  // A comment with its body as created. An edited comment's edit history includes its creation as the oldest version, or the body
  // as created is unknown.
  const created = (node: Record<string, any>): string | null => {
    const edits = node.createdEdit?.nodes;
    if (!Array.isArray(edits)) fail();
    return node.includesCreatedEdit === true && typeof edits[0]?.diff === "string" ? edits[0].diff : null;
  };
  const comment = (node: Record<string, any>): EventComment => {
    if (node.lastEditedAt !== null && typeof node.lastEditedAt !== "string") fail();
    const body = node.lastEditedAt === null ? text(node.body) : created(node);
    return { id: text(node.id), url: text(node.url), body, createdAt: text(node.createdAt), author: actor(node.author) };
  };
  // A pull request comment, without its edit history: an edited one gets its body as created from CreatedEdits after the read.
  const edited = new Set<string>();
  const pullComment = (node: Record<string, any>): EventComment => {
    if (node.lastEditedAt === null) return comment(node);
    if (typeof node.lastEditedAt !== "string") fail();
    edited.add(text(node.id));
    return { id: text(node.id), url: text(node.url), body: null, createdAt: text(node.createdAt), author: actor(node.author) };
  };
  // A review's state and commit, when the answer has them: a commit that is gone is null.
  const review = (node: Record<string, any>): EventReview => ({
    id: text(node.id), url: text(node.url), body: text(node.body), submittedAt: node.submittedAt === null ? null : text(node.submittedAt), author: actor(node.author),
    ...node.state === undefined ? {} : { state: text(node.state) }, ...node.commit === undefined ? {} : { commit: node.commit === null ? null : text(node.commit.oid) },
  });
  // Every comment and review of pull request number, from the first page of each in node and then their next pages.
  const pullPages = async (number: number, node: Record<string, any>) => {
    const pages = { comments: pageOf(node.comments), reviews: pageOf(node.reviews) };
    const found = { comments: [...pages.comments.nodes], reviews: [...pages.reviews.nodes] };
    const next = { comments: pages.comments.next, reviews: pages.reviews.next };
    for (let count = 0; next.comments !== null || next.reviews !== null; count += 1) {
      if (count >= rolePullPageLimit) fail();
      const variables = { owner, name, number, ...next, readComments: next.comments !== null, readReviews: next.reviews !== null };
      const page = await post(connection, rolePullPagesQuery, variables) as { data?: { repository?: { pullRequest?: Record<string, any> | null } | null } };
      const pr = page.data?.repository?.pullRequest;
      if (!pr || pr.number !== number) fail();
      for (const key of ["comments", "reviews"] as const) {
        if (next[key] === null) continue;
        const read = pageOf(pr![key]);
        found[key].push(...read.nodes);
        next[key] = read.next;
      }
    }
    return found;
  };
  const pullRequest = async (node: Record<string, any>): Promise<EventPullRequest> => {
    const number: number = Number.isSafeInteger(node.number) ? node.number : fail();
    const { comments, reviews } = await pullPages(number, node);
    return {
      id: text(node.id), number, url: text(node.url), title: text(node.title), body: text(node.body),
      author: actor(node.author), createdAt: text(node.createdAt), labels: all(node.labels).map((label) => text(label.name)), branch: text(node.headRefName),
      closes: all(node.closingIssuesReferences).flatMap((issue) => {
        const number = Number.isSafeInteger(issue.number) ? issue.number as number : fail();
        return text(issue.repository?.nameWithOwner) === repository ? [number] : [];
      }),
      comments: comments.map(pullComment), reviews: reviews.map(review),
      ...node.mergeCommit == null ? {} : { merged: { commit: text(node.mergeCommit.oid), base: text(node.baseRefName), at: text(node.mergedAt) } },
    };
  };

  let facts: { issue: ItemFacts; comments: EventComment[]; pullRequests: EventPullRequest[] } | null = null;
  let comments: IssueComment[] | null = [];
  const next = { comments: null as string | null, references: null as string | null };
  const read = { comments: true, references: true };
  do {
    const variables = { owner, name, number, ...next, readComments: read.comments, readReferences: read.references };
    const page = await post(connection, roleFactsQuery, variables) as { data?: { repository?: { issue?: Record<string, any> | null } | null } };
    const issue = page.data?.repository?.issue;
    if (!issue || issue.number !== number) fail();
    facts ??= { issue: { number, url: text(issue!.url), title: text(issue!.title), body: text(issue!.body), author: actor(issue!.author) }, comments: [], pullRequests: [] };
    if (read.comments) {
      const page = pageOf(issue!.comments);
      facts.comments.push(...page.nodes.map(comment));
      for (const node of page.nodes) {
        const shown = node.editor === undefined ? null : issueComment(node);
        comments = comments && shown && [...comments, shown];
      }
      next.comments = page.next;
      read.comments = page.next !== null;
    }
    if (read.references) {
      const references = pageOf(issue!.references);
      for (const { source } of references.nodes as { source?: Record<string, any> | null }[]) {
        if (typeof source?.__typename !== "string") fail();
        if (source!.__typename !== "PullRequest" || text(source!.repository?.nameWithOwner) !== repository) continue;
        // A pull request that an earlier page gave is not read again.
        if (facts.pullRequests.some((other) => other.id === source!.id)) continue;
        facts.pullRequests.push(await pullRequest(source!));
      }
      next.references = references.next;
      read.references = references.next !== null;
    }
  } while (read.comments || read.references);
  for (const pr of branched) {
    if (facts!.pullRequests.some((other) => other.number === pr)) continue;
    const page = await post(connection, rolePullRequestQuery, { owner, name, number: pr }) as { data?: { repository?: { pullRequest?: Record<string, any> | null } | null } };
    const source = page.data?.repository?.pullRequest;
    if (source?.__typename !== "PullRequest" || source.number !== pr || text(source.repository?.nameWithOwner) !== repository) fail();
    facts!.pullRequests.push(await pullRequest(source!));
  }
  const bodies = new Map<string, string | null>();
  const ids = [...edited];
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100);
    const page = await post(connection, createdEditsQuery, { ids: batch }) as { data?: { nodes?: unknown } };
    const nodes = Array.isArray(page.data?.nodes) ? page.data!.nodes as (Record<string, any> | null)[] : fail();
    for (const [index, id] of batch.entries()) {
      const node = nodes[index];
      if (node?.id !== id) fail();
      bodies.set(id, created(node!));
    }
  }
  if (bodies.size > 0) {
    facts!.pullRequests = facts!.pullRequests.map((pr) => ({ ...pr, comments: pr.comments.map((item) => bodies.has(item.id) ? { ...item, body: bodies.get(item.id)! } : item) }));
  }
  return { facts: facts!, comments };
}

// The facts of a subtask pull request, in the timeline read of an issue and in a read by its number.
const subtaskPullFragment = `
  fragment SubtaskPull on PullRequest {
    id number url state title body baseRefName headRefOid headRefName isCrossRepository mergeStateStatus repository { nameWithOwner }
    labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
    closingIssuesReferences(first: 100) { pageInfo { hasNextPage } nodes { number repository { nameWithOwner } } }
    commits(last: 1) {
      nodes {
        commit {
          oid message committedDate
          statusCheckRollup {
            contexts(first: 100) {
              pageInfo { hasNextPage endCursor }
              nodes {
                __typename
                ... on StatusContext { context state createdAt }
              }
            }
          }
        }
      }
    }
  }
`;

const subtaskPullsQuery = `
  query SubtaskPullRequests($owner: String!, $name: String!, $number: Int!, $cursor: String) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: ${referencePage}, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            ... on CrossReferencedEvent { source { __typename ...SubtaskPull } }
          }
        }
      }
    }
  }
${subtaskPullFragment}`;

const subtaskPullQuery = `
  query SubtaskPullRequest($owner: String!, $name: String!, $number: Int!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { __typename ...SubtaskPull }
    }
  }
${subtaskPullFragment}`;

// One check of a pull request's head (Book chapter 22): a check run by its name with its GitHub App's slug, or a commit status by its
// context without an app. result is success only for a completed run that concluded success and for the status SUCCESS, failure for
// any other completed run and for the status FAILURE or ERROR, and pending otherwise. at is the run's start or the status's creation,
// or null for a run that has not started. cancelled marks a run that concluded cancelled or stale: it has no result for the Reviewer
// start (#606), and its result stays failure for the merge rule. skipped marks a run that concluded skipped or neutral: its result
// stays failure, and the scan of every check with humanGateChecks counts it as passed, as the final check does.
export type HeadCheck = Readonly<{
  name: string; app: string | null; result: "success" | "failure" | "pending"; at: string | null; cancelled?: true; skipped?: true;
}>;
// A subtask pull request of an issue N: a pull request of the same repository whose facts give its subtask st of N (pullRequestSubtask):
// ST-<st> of #N, "brief" for the issue's own brief, or "docs" for a docs pull request of N. head is its head commit, mergeState GitHub's
// mergeStateStatus, such as CLEAN, DIRTY, or UNKNOWN, closes the issues that its merge closes, as owner/repo#n, and checks the checks
// of its head while it is open, and none once it is closed or merged. title and body are its texts, for the Book check. When GitHub
// gives them: branch is its head branch, or null for a pull request from another repository, message and committedAt are its head
// commit's message and time, and suites are the check suites of its open head while a watched check has no run of its app (#601).
// base is the pull request's base branch, when the read gives it: a stacked pull request has the branch of the pull request under it.
export type SubtaskPull = Readonly<{
  id: string; number: number; url: string; title: string; body: string; st: number | "docs" | "brief"; state: "OPEN" | "CLOSED" | "MERGED"; head: string;
  mergeState: string; closes: readonly string[]; checks: readonly HeadCheck[];
  branch?: string | null; base?: string; message?: string; committedAt?: string; suites?: readonly HeadSuite[];
}>;
// One check suite of a head commit, from the REST API with checks: read: its app's slug, its status, such as queued or completed, the
// number of its check runs, and its creation time.
export type HeadSuite = Readonly<{ app: string | null; status: string; runs: number; at: string }>;

// A commit status of the GraphQL rollup. The rollup's check runs do not count: GraphQL hides the app of another GitHub App's run.
function statusCheck(node: Record<string, any>): HeadCheck | null {
  if (node.__typename === "StatusContext" && typeof node.context === "string" && typeof node.createdAt === "string"
    && ["SUCCESS", "PENDING", "EXPECTED", "FAILURE", "ERROR"].includes(node.state)) {
    const result = node.state === "SUCCESS" ? "success" : node.state === "FAILURE" || node.state === "ERROR" ? "failure" : "pending";
    return { name: node.context, app: null, result, at: node.createdAt };
  }
  return null;
}

// One check run of the REST API on the head, with its app's slug, or null for a malformed one.
function restCheckRun(run: unknown, head: string): HeadCheck | null {
  if (run === null || typeof run !== "object") return null;
  const { name, head_sha, status, conclusion, started_at, app } = run as Record<string, any>;
  const slug = app === null ? null : app?.slug;
  if (typeof name !== "string" || head_sha !== head || typeof status !== "string" || !(conclusion === null || typeof conclusion === "string")
    || !(started_at === null || typeof started_at === "string") || !(slug === null || typeof slug === "string")) return null;
  const result = status !== "completed" || conclusion === null ? "pending" : conclusion === "success" ? "success" : "failure";
  return {
    name, app: slug, result, at: started_at, ...status === "completed" && (conclusion === "cancelled" || conclusion === "stale") ? { cancelled: true } as const : {},
    ...status === "completed" && (conclusion === "skipped" || conclusion === "neutral") ? { skipped: true } as const : {},
  };
}

// Reads every check run of the head through the REST API, 100 per page, at the GraphQL URL without /graphql (Book chapter 22). GitHub's
// GraphQL API gives an app's token another GitHub App's check run without its app, and the REST API gives it. An HTTP error fails with
// GitHub's status, and an incomplete or malformed page with fail.
async function readCheckRuns(connection: GitHubConnection, repository: string, head: string, fail: () => never): Promise<HeadCheck[]> {
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = { Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const runs: HeadCheck[] = [];
  let total: number | null = null;
  for (let page = 1; total === null || runs.length < total; page += 1) {
    const response = await connection.fetch(`${root}/repos/${repository}/commits/${head}/check-runs?per_page=100&page=${page}`, { method: "GET", headers });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
    const body = await response.json().catch(fail) as { total_count?: unknown; check_runs?: unknown } | null;
    const count = body?.total_count;
    const list = body?.check_runs;
    if (!Number.isSafeInteger(count) || (count as number) < 0 || (total !== null && count !== total) || !Array.isArray(list)
      || list.length === 0 && (count as number) > runs.length) fail();
    total = count as number;
    for (const run of list as unknown[]) runs.push(restCheckRun(run, head) ?? fail());
    if (runs.length > total) fail();
  }
  return runs;
}

// One check suite of the REST API on the head, or null for a malformed one.
function restCheckSuite(suite: unknown, head: string): HeadSuite | null {
  if (suite === null || typeof suite !== "object") return null;
  const { head_sha, status, latest_check_runs_count, created_at, app } = suite as Record<string, any>;
  const slug = app === null ? null : app?.slug;
  if (head_sha !== head || typeof status !== "string" || !Number.isSafeInteger(latest_check_runs_count) || latest_check_runs_count < 0
    || typeof created_at !== "string" || !(slug === null || typeof slug === "string")) return null;
  return { app: slug, status, runs: latest_check_runs_count, at: created_at };
}

// Reads every check suite of the head through the REST API, 100 per page, by the rules of readCheckRuns. checks: read is enough.
async function readCheckSuites(connection: GitHubConnection, repository: string, head: string, fail: () => never): Promise<HeadSuite[]> {
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = { Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const suites: HeadSuite[] = [];
  let total: number | null = null;
  for (let page = 1; total === null || suites.length < total; page += 1) {
    const response = await connection.fetch(`${root}/repos/${repository}/commits/${head}/check-suites?per_page=100&page=${page}`, { method: "GET", headers });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
    const body = await response.json().catch(fail) as { total_count?: unknown; check_suites?: unknown } | null;
    const count = body?.total_count;
    const list = body?.check_suites;
    if (!Number.isSafeInteger(count) || (count as number) < 0 || (total !== null && count !== total) || !Array.isArray(list)
      || list.length === 0 && (count as number) > suites.length) fail();
    total = count as number;
    for (const suite of list as unknown[]) suites.push(restCheckSuite(suite, head) ?? fail());
    if (suites.length > total) fail();
  }
  return suites;
}

// The check suites of a head, read only while a watched check, by its name and the app slug that it must come from, has no run of that
// app among the head's check runs (#601). Otherwise none, without a read.
async function watchedSuites(
  connection: GitHubConnection, repository: string, head: string, checks: readonly HeadCheck[], watched: Readonly<Record<string, string>>, fail: () => never,
): Promise<HeadSuite[] | null> {
  const missing = Object.entries(watched).some(([name, app]) => !checks.some((check) => check.name === name && check.app === app));
  return missing ? readCheckSuites(connection, repository, head, fail) : null;
}

// Reads a head's check runs through REST, and its check suites while a watched check has no run of its app (#601). The hub pass reads
// them before it starts a Reviewer. An incomplete or malformed page fails with `Cannot read the checks of <head> in <owner/repo>.`
export async function readHeadChecks(
  connection: GitHubConnection, repository: string, head: string, watched: Readonly<Record<string, string>>,
): Promise<Readonly<{ checks: readonly HeadCheck[]; suites: readonly HeadSuite[] }>> {
  const fail = (): never => { throw new Error(`Cannot read the checks of ${head} in ${repository}.`); };
  const checks = await readCheckRuns(connection, repository, head, fail);
  return { checks, suites: await watchedSuites(connection, repository, head, checks, watched, fail) ?? [] };
}

// Pushes one empty commit on a branch through the REST API (#601): reads the tree of the head commit, creates a commit with that tree,
// the message, and the head as its parent, and moves the branch to it without force. GitHub moves the branch only as a fast-forward, so
// a branch that moved past the head keeps its commits, and the update fails. contents: write is enough, and the push starts the
// repository's pull-request workflows again. Returns the new commit. An HTTP error fails with
// `GitHub returned HTTP <status> for the branch <branch> of <owner/repo>: <message>`.
export async function pushEmptyCommit(
  connection: GitHubConnection, repository: string, push: Readonly<{ branch: string; head: string; message: string }>,
): Promise<string> {
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = { Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await connection.fetch(`${root}/repos/${repository}/${path}`, { method, headers, ...body === undefined ? {} : { body: JSON.stringify(body) } });
    const read = await response.json().catch(() => null) as Record<string, any> | null;
    if (!response.ok) {
      const message = typeof read?.message === "string" ? `: ${read.message}` : ".";
      throw new Error(`GitHub returned HTTP ${response.status} for the branch ${push.branch} of ${repository}${message}`);
    }
    return read;
  };
  const tree = (await call("GET", `git/commits/${push.head}`))?.tree?.sha;
  if (typeof tree !== "string") throw new Error(`Cannot read the commit ${push.head} of ${repository}.`);
  const sha = (await call("POST", "git/commits", { message: push.message, tree, parents: [push.head] }))?.sha;
  if (typeof sha !== "string") throw new Error(`GitHub did not confirm the empty commit on ${push.head} of ${repository}.`);
  const moved = await call("PATCH", `git/refs/heads/${push.branch.split("/").map(encodeURIComponent).join("/")}`, { sha, force: false });
  if (moved?.object?.sha !== sha) throw new Error(`GitHub did not confirm the branch ${push.branch} of ${repository} at ${sha}.`);
  return sha;
}

// Reads the diff of a pull request against its base through the REST API, at the GraphQL URL without /graphql, as GitHub's diff media
// type gives it. GitHub returns HTTP 406 for the diff of a large pull request (#636): the read then builds the diff from the pull
// request's files, 100 per page, at most 30 pages, which is GitHub's limit of 3,000 files. A file without a patch, such as a binary
// file, gets a line that says so. Another HTTP error fails with GitHub's status.
export async function readPullRequestDiff(connection: GitHubConnection, repository: string, number: number): Promise<string> {
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = { Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github.diff", "X-GitHub-Api-Version": "2022-11-28" };
  const response = await connection.fetch(`${root}/repos/${repository}/pulls/${number}`, { method: "GET", headers });
  if (response.status === 406) return readPullRequestFiles(connection, repository, number);
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for the diff of ${repository}#${number}.`);
  return response.text();
}

async function readPullRequestFiles(connection: GitHubConnection, repository: string, number: number): Promise<string> {
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = { Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const failed = (status: number) => new Error(`GitHub returned HTTP ${status} for the files of ${repository}#${number}.`);
  let text = `YADA built this diff from the changed files of pull request #${number}, because GitHub returned HTTP 406 for its diff.\n`;
  for (let page = 1; page <= 30; page++) {
    const response = await connection.fetch(`${root}/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`, { method: "GET", headers });
    if (!response.ok) throw failed(response.status);
    const files = await response.json() as unknown;
    if (!Array.isArray(files)) throw new Error(`Cannot read the files of ${repository}#${number}.`);
    for (const file of files as Record<string, unknown>[]) {
      if (typeof file?.filename !== "string") throw new Error(`Cannot read the files of ${repository}#${number}.`);
      const before = typeof file.previous_filename === "string" ? file.previous_filename : file.filename;
      text += `diff --git a/${before} b/${file.filename}\n`;
      if (typeof file.patch !== "string") {
        text += `GitHub gives no patch of this file (${String(file.status)}).\n`;
        continue;
      }
      text += `--- ${file.status === "added" ? "/dev/null" : `a/${before}`}\n+++ ${file.status === "removed" ? "/dev/null" : `b/${file.filename}`}\n${file.patch}\n`;
    }
    if (files.length < 100) return text;
  }
  return `${text}GitHub lists at most 3,000 files of a pull request. This diff can be incomplete.\n`;
}

// Reads the subtask and docs pull requests of issue N (Book chapter 22) from its cross-references, 100 per page, and then each pull
// request of branched (branchPulls) that no cross-reference gave, by its number, in ascending number, once each: its subtask from its
// lead, labels, head branch, and closing issues, its state, head, mergeStateStatus, the issues that it closes, and, while it is open,
// the checks of its head commit, its last commit: the check runs through REST, and the commit statuses from GraphQL, whose check
// contexts past the first 100 come from CommitContexts, 100 per page, at most 30 pages. A closed or merged pull request has no checks,
// and the read ignores its check contexts. An incomplete, malformed, or failed read fails, also when a pull request has more than 100
// labels or closing issues. watched names
// each check whose run must come from an app, such as pr-checks from github-actions: while one has no run of its app on an open head,
// the read also gives the head's check suites (#601).
export async function readSubtaskPullRequests(
  connection: GitHubConnection, repository: string, number: number, branched: readonly number[] = [], watched: Readonly<Record<string, string>> = {},
): Promise<SubtaskPull[]> {
  const [owner, name] = repository.split("/");
  const incomplete = new Error(`Cannot read the subtask pull requests of issue ${repository}#${number}.`);
  const fail = (): never => { throw incomplete; };
  const text = (value: unknown): string => typeof value === "string" ? value : fail();
  const all = (value: unknown) => { const read = connectionNodes(value); return read && !read.more ? read.nodes : fail(); };
  const found: SubtaskPull[] = [];
  // Adds a pull request of the repository that ties to the issue, once.
  const add = async (pr: Record<string, any>) => {
    const closes = all(pr.closingIssuesReferences).map((issue) => `${text(issue.repository?.nameWithOwner)}#${Number.isSafeInteger(issue.number) ? issue.number : fail()}`);
    const st = pullRequestSubtask({
      body: text(pr.body), labels: all(pr.labels).map((label) => text(label.name)), branch: text(pr.headRefName),
      closes: closes.flatMap((reference) => reference.startsWith(`${repository}#`) ? [Number(reference.slice(repository.length + 1))] : []),
    }, number);
    if (st === null || found.some((other) => other.id === pr.id)) return;
    const head = text(pr.headRefOid);
    if (!Number.isSafeInteger(pr.number) || !["OPEN", "CLOSED", "MERGED"].includes(pr.state)) fail();
    const commits = pr.commits?.nodes;
    const commit = Array.isArray(commits) && commits.length === 1 ? commits[0]?.commit : undefined;
    if (commit?.oid !== head || commit.statusCheckRollup === undefined) fail();
    // A closed or merged pull request uses no check, so its head can have any number of check contexts. An open one reads them all.
    const contexts = pr.state !== "OPEN" || commit.statusCheckRollup === null ? []
      : await allContexts(connection, owner!, name!, head, commit.statusCheckRollup.contexts, fail);
    const statuses = contexts.filter((node) => node?.__typename !== "CheckRun").map((node) => (node && statusCheck(node)) ?? fail());
    const mergeState = text(pr.mergeStateStatus);
    const runs = pr.state === "OPEN" ? await readCheckRuns(connection, repository, head, fail) : [];
    const suites = pr.state === "OPEN" ? await watchedSuites(connection, repository, head, runs, watched, fail) : null;
    const checks = pr.state === "OPEN" ? [...runs, ...statuses] : [];
    found.push({
      id: text(pr.id), number: pr.number, url: text(pr.url), title: text(pr.title), body: pr.body, st, state: pr.state, head, mergeState, closes, checks,
      ...typeof pr.isCrossRepository === "boolean" ? { branch: pr.isCrossRepository ? null : text(pr.headRefName) } : {},
      ...typeof pr.baseRefName === "string" ? { base: pr.baseRefName } : {},
      ...typeof commit.message === "string" ? { message: commit.message } : {},
      ...typeof commit.committedDate === "string" ? { committedAt: commit.committedDate } : {},
      ...suites === null ? {} : { suites },
    });
  };
  const seen = new Set<number>();
  let cursor: string | null = null;
  do {
    const page = await post(connection, subtaskPullsQuery, { owner, name, number, cursor }) as { data?: { repository?: { issue?: { timelineItems?: unknown } | null } | null } };
    const items = page.data?.repository?.issue?.timelineItems;
    const read = connectionNodes(items) ?? fail();
    const next = (items as { pageInfo?: { endCursor?: unknown } }).pageInfo?.endCursor;
    if (read.more && (typeof next !== "string" || next === "")) fail();
    for (const { source } of read.nodes as { source?: Record<string, any> | null }[]) {
      if (typeof source?.__typename !== "string") fail();
      if (source!.__typename !== "PullRequest" || text(source!.repository?.nameWithOwner) !== repository) continue;
      seen.add(source!.number);
      await add(source!);
    }
    cursor = read.more ? next as string : null;
  } while (cursor !== null);
  for (const pr of branched) {
    if (seen.has(pr)) continue;
    const page = await post(connection, subtaskPullQuery, { owner, name, number: pr }) as { data?: { repository?: { pullRequest?: Record<string, any> | null } | null } };
    const source = page.data?.repository?.pullRequest;
    if (source?.__typename !== "PullRequest" || source.number !== pr || text(source.repository?.nameWithOwner) !== repository) fail();
    await add(source!);
  }
  return found;
}

const commitContextsQuery = `
  query CommitContexts($owner: String!, $name: String!, $oid: GitObjectID!, $cursor: String) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      object(oid: $oid) {
        ... on Commit {
          statusCheckRollup {
            contexts(first: 100, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes {
                __typename
                ... on StatusContext { context state createdAt }
              }
            }
          }
        }
      }
    }
  }
`;

// Reads every check context of head commit oid, from first, the first page that the pull request read gave, and then 100 per page.
// A head with more than 100 contexts, such as a head with many check runs, is not an incomplete read. A malformed read fails.
async function allContexts(
  connection: GitHubConnection, owner: string, name: string, oid: string, first: unknown, fail: () => never,
): Promise<Record<string, unknown>[]> {
  const nodes: Record<string, unknown>[] = [];
  let page = first;
  for (let count = 0; ; count++) {
    const read = connectionNodes(page) ?? fail();
    nodes.push(...read.nodes);
    if (!read.more) return nodes;
    const cursor = (page as { pageInfo?: { endCursor?: unknown } }).pageInfo?.endCursor;
    if (typeof cursor !== "string" || cursor === "" || count >= 30) fail();
    const response = await post(connection, commitContextsQuery, { owner, name, oid, cursor }) as
      { data?: { repository?: { object?: { statusCheckRollup?: { contexts?: unknown } | null } | null } | null } };
    page = response.data?.repository?.object?.statusCheckRollup?.contexts;
  }
}

const branchPullsQuery = `
  query BranchPullRequests($owner: String!, $name: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      pullRequests(states: [OPEN, MERGED], first: 100, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number headRefName } }
    }
  }
`;

// Reads the pass's branch list (Book chapter 19, "The branch list"): the number and head branch of the newest 100 open or merged pull
// requests of the repository, newest first, in one request. GitHub can add the cross-reference of a new pull request to its issue many
// minutes after it opens, and its head branch names its issue at once. A malformed or failed read fails.
export async function readBranchPullRequests(connection: GitHubConnection, repository: string): Promise<BranchPull[]> {
  const [owner, name] = repository.split("/");
  const page = await post(connection, branchPullsQuery, { owner, name }) as { data?: { repository?: { pullRequests?: { nodes?: unknown } | null } | null } };
  const nodes = page.data?.repository?.pullRequests?.nodes;
  const pulls = Array.isArray(nodes) ? nodes.map((node) => {
    const { number, headRefName } = (node ?? {}) as { number?: unknown; headRefName?: unknown };
    return Number.isSafeInteger(number) && typeof headRefName === "string" ? { number: number as number, branch: headRefName } : null;
  }) : [null];
  if (pulls.some((pull) => pull === null)) throw new Error(`Cannot read the pull requests of ${repository}.`);
  return pulls as BranchPull[];
}

const labelEventsQuery = `
  query LabelEvents($owner: String!, $name: String!, $number: Int!, $cursor: String) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        labels(first: 100) { totalCount nodes { name } }
        timelineItems(itemTypes: [LABELED_EVENT, UNLABELED_EVENT], first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            __typename
            ... on LabeledEvent { createdAt label { name } actor { __typename login } }
            ... on UnlabeledEvent { createdAt label { name } actor { __typename login } }
          }
        }
      }
    }
  }
`;

// One label added to or removed from an issue: by actor, the login with [bot] for an app, or null for a deleted account, at createdAt.
export type LabelEvent = LabelChange;

// Reads every page of the issue's label events, in GitHub's order, with their actors, and its labels now from the first page (Book
// chapter 22). labels is null when the issue has more than 100 labels. Any incomplete or malformed page fails the whole read.
export async function readLabelEvents(
  connection: GitHubConnection, repository: string, number: number,
): Promise<Readonly<{ events: LabelEvent[]; labels: string[] | null }>> {
  const [owner, name] = repository.split("/");
  const incomplete = new Error(`Cannot read the label events of issue ${repository}#${number}.`);
  const text = (value: unknown): string => { if (typeof value !== "string") throw incomplete; return value; };
  const events: LabelEvent[] = [];
  let labels: string[] | null | undefined;
  let cursor: string | null = null;
  do {
    const page = await post(connection, labelEventsQuery, { owner, name, number, cursor }) as {
      data?: { repository?: { issue?: { labels?: { totalCount?: unknown; nodes?: unknown }; timelineItems?: unknown } | null } | null };
    };
    const issue = page.data?.repository?.issue;
    const items = issue?.timelineItems;
    const read = connectionNodes(items);
    const next = (items as { pageInfo?: { endCursor?: unknown } } | undefined)?.pageInfo?.endCursor;
    if (!read || (read.more && (typeof next !== "string" || next === ""))) throw incomplete;
    if (labels === undefined) {
      const nodes = issue?.labels?.nodes;
      if (!Array.isArray(nodes) || typeof issue?.labels?.totalCount !== "number") throw incomplete;
      labels = issue.labels.totalCount !== nodes.length ? null : nodes.map((node: { name?: unknown }) => text(node?.name));
    }
    for (const node of read.nodes as Record<string, any>[]) {
      if (node.__typename !== "LabeledEvent" && node.__typename !== "UnlabeledEvent") throw incomplete;
      const actor = node.actor === null ? null : node.actor?.__typename === "Bot" ? `${text(node.actor.login)}[bot]` : text(node.actor?.login);
      events.push({ label: text(node.label?.name), added: node.__typename === "LabeledEvent", actor, createdAt: text(node.createdAt) });
    }
    cursor = read.more ? next as string : null;
  } while (cursor !== null);
  return { events, labels: labels ?? null };
}

const labelIdQuery = `
  query LabelId($owner: String!, $name: String!, $label: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { label(name: $label) { id } }
  }
`;

const addLabelMutation = `
  mutation AddLabel($labelableId: ID!, $labelIds: [ID!]!) {
    addLabelsToLabelable(input: { labelableId: $labelableId, labelIds: $labelIds }) { labelable { __typename } }
  }
`;

// The node ID of the repository's label.
async function readLabelId(connection: GitHubConnection, repository: string, label: string): Promise<string> {
  const [owner, name] = repository.split("/");
  const found = await post(connection, labelIdQuery, { owner, name, label }) as { data?: { repository?: { label?: { id?: unknown } | null } | null } };
  const labelId = found.data?.repository?.label?.id;
  if (typeof labelId !== "string" || labelId === "") throw new Error(`Repository ${repository} has no label ${label}.`);
  return labelId;
}

// Adds the repository's label to the issue with node ID issueId. Resolves only when GitHub confirms the change. The label must exist in
// the repository.
export async function addLabel(connection: GitHubConnection, repository: string, issueId: string, label: string): Promise<void> {
  const labelId = await readLabelId(connection, repository, label);
  const page = await post(connection, addLabelMutation, { labelableId: issueId, labelIds: [labelId] }) as { data?: { addLabelsToLabelable?: { labelable?: unknown } | null } };
  if (page.data?.addLabelsToLabelable?.labelable == null) throw new Error(`GitHub did not confirm the label ${label} on ${issueId}.`);
}

const removeLabelMutation = `
  mutation RemoveLabel($labelableId: ID!, $labelIds: [ID!]!) {
    removeLabelsFromLabelable(input: { labelableId: $labelableId, labelIds: $labelIds }) { labelable { __typename } }
  }
`;

// Removes the repository's label from the issue with node ID issueId, such as the stale agent:approved before a drift run (Book chapter
// 22, "The drift check"). Resolves only when GitHub confirms the change. The label must exist in the repository.
export async function removeLabel(connection: GitHubConnection, repository: string, issueId: string, label: string): Promise<void> {
  const labelId = await readLabelId(connection, repository, label);
  const page = await post(connection, removeLabelMutation, { labelableId: issueId, labelIds: [labelId] }) as { data?: { removeLabelsFromLabelable?: { labelable?: unknown } | null } };
  if (page.data?.removeLabelsFromLabelable?.labelable == null) throw new Error(`GitHub did not confirm the removal of the label ${label} from ${issueId}.`);
}

const createLabeledIssueMutation = `
  mutation CreateLabeledIssue($repositoryId: ID!, $title: String!, $body: String!, $labelIds: [ID!]) {
    createIssue(input: { repositoryId: $repositoryId, title: $title, body: $body, labelIds: $labelIds }) { issue { id number url } }
  }
`;

// Opens an issue with its title, body, and labels in one mutation, after reading the repository's ID and each label's ID, such as a
// backlog issue of the flow's P2 triage (Book chapter 22). Every label must exist in the repository. Resolves only when GitHub confirms
// the new issue.
export async function createLabeledIssue(
  connection: GitHubConnection, repository: string, title: string, body: string, labels: readonly string[],
): Promise<{ id: string; number: number; url: string }> {
  const repositoryId = await readRepositoryId(connection, repository);
  const labelIds: string[] = [];
  for (const label of labels) labelIds.push(await readLabelId(connection, repository, label));
  const page = await post(connection, createLabeledIssueMutation, { repositoryId, title, body, labelIds }) as {
    data?: { createIssue?: { issue?: { id?: unknown; number?: unknown; url?: unknown } | null } | null };
  };
  const issue = page.data?.createIssue?.issue;
  if (typeof issue?.id !== "string" || !Number.isSafeInteger(issue.number) || typeof issue.url !== "string") {
    throw new Error(`GitHub did not confirm the new issue in ${repository}.`);
  }
  return { id: issue.id, number: issue.number as number, url: issue.url };
}

// The head commit of a pull request, for the first message of the Reviewer and the Fixer (Book chapter 18), and its head branch, on
// which their worktree starts (Book chapter 21).
const headQuery = `
  query HeadCommit($owner: String!, $name: String!, $number: Int!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { pullRequest(number: $number) { number headRefOid headRefName isCrossRepository mergeStateStatus } }
  }
`;

// Reads the head of a pull request: its commit, 40 lowercase hex digits, and its head branch, which is null for a pull request from
// another repository. Fails with the reason when GitHub does not give them. mergeState is GitHub's mergeStateStatus, such as CLEAN or
// DIRTY, or null when GitHub does not give it.
export async function readPullHead(
  connection: GitHubConnection, repository: string, number: number,
): Promise<Readonly<{ commit: string; branch: string | null; mergeState: string | null }>> {
  const [owner, name] = repository.split("/");
  const page = await post(connection, headQuery, { owner, name, number }) as {
    data?: { repository?: { pullRequest?: {
      number?: unknown; headRefOid?: unknown; headRefName?: unknown; isCrossRepository?: unknown; mergeStateStatus?: unknown;
    } | null } | null };
  };
  const pr = page.data?.repository?.pullRequest;
  if (pr?.number !== number || typeof pr.headRefOid !== "string" || !/^[0-9a-f]{40}$/.test(pr.headRefOid)
    || typeof pr.headRefName !== "string" || pr.headRefName === "" || typeof pr.isCrossRepository !== "boolean") {
    throw new Error(`Cannot read the head of pull request ${repository}#${number}.`);
  }
  const mergeState = typeof pr.mergeStateStatus === "string" && pr.mergeStateStatus !== "" ? pr.mergeStateStatus : null;
  return { commit: pr.headRefOid, branch: pr.isCrossRepository ? null : pr.headRefName, mergeState };
}

// One run of a workflow, from the REST API: its ID, its page, its run name, its status, such as queued, in_progress, or completed, its
// conclusion, null before it completes, and its creation time (Book chapter 22, "The AI review").
export type WorkflowRun = Readonly<{ id: number; url: string; title: string; status: string; conclusion: string | null; createdAt: string }>;

// Reads the workflow_dispatch runs of a workflow that actor started since a date (YYYY-MM-DD), 100 per page, at the GraphQL URL without
// /graphql. An HTTP error fails with GitHub's status, and an incomplete or malformed page fails.
export async function readWorkflowRuns(
  connection: GitHubConnection, repository: string, workflow: string, actor: string, since: string,
): Promise<WorkflowRun[]> {
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = { Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const malformed = () => new Error(`Cannot read the runs of workflow ${workflow}.`);
  const query = `event=workflow_dispatch&actor=${encodeURIComponent(actor)}&created=${encodeURIComponent(`>=${since}`)}&per_page=100`;
  const runs: WorkflowRun[] = [];
  let total: number | null = null;
  for (let page = 1; total === null || runs.length < total; page += 1) {
    const response = await connection.fetch(`${root}/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}&page=${page}`, { method: "GET", headers });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
    const body = await response.json().catch(() => null) as { total_count?: unknown; workflow_runs?: unknown } | null;
    const count = body?.total_count;
    const list = body?.workflow_runs;
    if (!Number.isSafeInteger(count) || (count as number) < 0 || (total !== null && count !== total) || !Array.isArray(list)
      || (list.length === 0 && (count as number) > runs.length)) throw malformed();
    total = count as number;
    for (const run of list as Record<string, unknown>[]) {
      const { id, html_url, display_title, status, conclusion, created_at } = run ?? {};
      if (!Number.isSafeInteger(id) || typeof html_url !== "string" || typeof display_title !== "string" || typeof status !== "string"
        || !(conclusion === null || typeof conclusion === "string") || typeof created_at !== "string") throw malformed();
      runs.push({ id: id as number, url: html_url, title: display_title, status, conclusion, createdAt: created_at });
    }
    if (runs.length > total) throw malformed();
  }
  return runs;
}

// Dispatches a workflow_dispatch event of a workflow on ref with its inputs. GitHub answers 204 without the run: the next read of the
// runs finds it.
export async function dispatchWorkflow(
  connection: GitHubConnection, repository: string, workflow: string, ref: string, inputs: Readonly<Record<string, string>>,
): Promise<void> {
  const root = connection.url.replace(/\/graphql$/, "");
  const headers = {
    Authorization: `bearer ${connection.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json",
  };
  const response = await connection.fetch(`${root}/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
    method: "POST", headers, body: JSON.stringify({ ref, inputs }),
  });
  if (response.status !== 204) throw new Error(`GitHub returned HTTP ${response.status} for the dispatch of workflow ${workflow}.`);
}

// One review thread of a pull request (Book chapter 22, "The AI review threads"): its node ID, whether it is resolved and outdated, its
// path and line, the line of its first version when the thread is outdated, and its first comment's author, with [bot] for an app, or
// null for a deleted account or a thread without comments, text, and page.
export type ReviewThread = Readonly<{
  id: string; resolved: boolean; outdated: boolean; path: string; line: number | null; author: string | null; body: string; url: string;
}>;

const reviewThreadsQuery = `
  query ReviewThreads($owner: String!, $name: String!, $number: Int!, $cursor: String) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { id isResolved isOutdated path line originalLine comments(first: 1) { nodes { url body author { __typename login } } } }
        }
      }
    }
  }
`;

// Reads every review thread of a pull request with its first comment, 100 per page. GraphQL counts one point per page. An incomplete or
// malformed page fails with `Cannot read the review threads of pull request <owner/repo>#<number>.`
export async function readReviewThreads(connection: GitHubConnection, repository: string, number: number): Promise<ReviewThread[]> {
  const [owner, name] = repository.split("/");
  const fail = (): never => { throw new Error(`Cannot read the review threads of pull request ${repository}#${number}.`); };
  const text = (value: unknown): string => typeof value === "string" ? value : fail();
  const lineOf = (value: unknown): number | null => value === null || value === undefined ? null : Number.isSafeInteger(value) ? value as number : fail();
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;
  do {
    const page = await post(connection, reviewThreadsQuery, { owner, name, number, cursor }) as { data?: { repository?: { pullRequest?: { reviewThreads?: unknown } | null } | null } };
    const items = page.data?.repository?.pullRequest?.reviewThreads;
    const read = connectionNodes(items) ?? fail();
    const next = (items as { pageInfo?: { endCursor?: unknown } }).pageInfo?.endCursor;
    if (read.more && (typeof next !== "string" || next === "")) fail();
    for (const node of read.nodes as Record<string, any>[]) {
      if (typeof node?.isResolved !== "boolean" || typeof node.isOutdated !== "boolean" || !Array.isArray(node.comments?.nodes)) fail();
      const first = node.comments.nodes[0] as Record<string, any> | undefined;
      const author = first?.author ? first.author.__typename === "Bot" ? `${text(first.author.login)}[bot]` : text(first.author.login) : null;
      threads.push({
        id: text(node.id), resolved: node.isResolved, outdated: node.isOutdated, path: text(node.path), line: lineOf(node.line) ?? lineOf(node.originalLine),
        author, body: first ? text(first.body) : "", url: first ? text(first.url) : "",
      });
    }
    cursor = read.more ? next as string : null;
  } while (cursor !== null);
  return threads;
}
