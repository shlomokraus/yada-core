import assert from "node:assert/strict";
import test from "node:test";
import * as github from "../src/github.ts";
import { closeIssue, createIssue, listIssuesCreatedBy, moveCard, readBoard, readCard, readIssue, readIssueComments, readRepositoryId, reopenIssue } from "../src/github.ts";
import { readOnlyGitHub } from "../src/dry-run.ts";
import { headCheck } from "../src/flow.ts";
import { runColumns } from "../src/board-runner.ts";
import type { HeadCheck } from "../src/github.ts";

function fakeFetch(...responses: Response[]) {
  const requests: { url: string; authorization: string; variables: unknown }[] = [];
  const queries: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    requests.push({
      url: String(url),
      authorization: headers.get("Authorization") ?? "",
      variables: body.variables,
    });
    queries.push(body.query);
    const response = responses.shift();
    assert.ok(response, "The test must supply a response for every request.");
    return response;
  };
  return { fetch: fetch as typeof globalThis.fetch, requests, queries };
}

// Board cases supply complete issue nodes. The fake serves the nodes of the latest pages to the single read.
function boardFetch(...responses: Response[]) {
  const requests: { url: string; authorization: string; variables: unknown }[] = [];
  const queries: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const { query, variables } = JSON.parse(String(init?.body));
    requests.push({ url: String(url), authorization: headers.get("Authorization") ?? "", variables });
    queries.push(query);
    if (/^\s*query BoardIssue\(/.test(query)) return Response.json({ data: { node: fullIssues.get(variables.id) ?? null } });
    const response = responses.shift();
    assert.ok(response, "The test must supply a board page for every scan request.");
    return response;
  };
  return { fetch: fetch as typeof globalThis.fetch, requests, queries };
}

const statusField = {
  id: "status-field",
  options: [{ id: "o-planned", name: "Planned" }, { id: "o-work", name: "In work" }, { id: "o-stuck", name: "Stuck" }, { id: "o-done", name: "Done" }],
};
const boardMetadata = {
  projectId: "board",
  status: { fieldId: "status-field", options: statusField.options },
};

// The full issue nodes of the latest pages, which boardFetch serves to the single read.
const fullIssues = new Map<string, unknown>();
// A page of the board's items from complete issue nodes. An issue without a card on the board is not one of its items, unless its
// project-item list is incomplete and can hide the card.
function page(issues: any[], endCursor: string | null, field: unknown = statusField) {
  for (const issue of issues) fullIssues.set(issue.id, issue);
  const items = issues.filter(({ projectItems }) => projectItems.nodes.some((node: { project: { id: string } }) => node.project.id === "board")
    || projectItems.totalCount !== projectItems.nodes.length);
  return boardPage(items.map((issue) => boardItemNode(issue)), endCursor, field);
}

function issueNode(
  number: number,
  cards: { board: string; status: string | null; fields?: Record<string, string>; statusAt?: string }[],
  events: unknown[],
  { labels = [], parent = null, subIssues, blockedBy, labelEvents, state = "OPEN", stateReason = null, closedAt = null }: {
    labels?: string[]; parent?: number | null; subIssues?: unknown; blockedBy?: unknown; labelEvents?: unknown;
    state?: string; stateReason?: string | null; closedAt?: string | null;
  } = {},
) {
  return {
    id: `I_${number}`,
    number,
    state,
    stateReason,
    closedAt,
    labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
    labelEvents: labelEvents ?? { pageInfo: { hasNextPage: false }, nodes: [] },
    parent: parent === null ? null : { number: parent },
    ...subIssues === undefined ? {} : { subIssues },
    ...blockedBy === undefined ? {} : { blockedBy },
    projectItems: {
      totalCount: cards.length,
      nodes: cards.map(({ board, status, fields = {}, statusAt }) => ({
        id: `PVTI_${board}_${number}`, project: { id: board },
        status: status === null ? null : { name: status, ...statusAt === undefined ? {} : { updatedAt: statusAt } },
        // GitHub lists every field value of the card: a value of another type answers the fragment with an empty object, and Status is one of them.
        fieldValues: { nodes: [{}, ...status === null ? [] : [{ name: status, field: { name: "Status" } }], ...Object.entries(fields).map(([field, name]) => ({ name, field: { name: field } }))] },
      })),
    },
    // Status events as GitHub gives them. The reads select none (#330 ST-4), so a fake answer with them shows that YADA ignores them.
    timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: events },
  };
}

function moved(status: string, login: string, board = "board", createdAt = "2026-10-01T10:00:00Z") {
  return { status, actor: { login }, project: { id: board }, createdAt };
}

const connection = { url: "https://github.test/graphql", token: "token" };

// A sub-issue node and a blocking issue node, as the board query reads them.
const subNode = (number: number, state = "OPEN", stateReason: string | null = null, body = `<!-- marker ${number} -->\r\nBody`) =>
  ({ id: `I_${number}`, number, state, stateReason, body, author: { login: "agent-bot" } });
const blockerNode = (number: number, state = "OPEN", stateReason: string | null = null) => ({ number, state, stateReason });

test("board scan reads the board's items with their issues, and a complete project-item list needs no single read", async () => {
  const outside = issueNode(1, [{ board: "other", status: "Planned" }], []);
  const inside = issueNode(2, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")]);
  const fetch = fakeFetch(page([outside, inside], null));
  const read = await readBoard({ ...connection, fetch: fetch.fetch }, "example/one", 7);
  assert.deepEqual(read.items.map((item) => item.issue), [2]);
  assert.equal(fetch.queries.length, 1);
  assert.match(fetch.queries[0], /items\(first: 100, after: \$after, orderBy: \{ field: POSITION, direction: ASC \}, archivedStates: \[NOT_ARCHIVED\]\)/);
  assert.match(fetch.queries[0], /projectItems\(first: 10, includeArchived: false\)/);
});

test("board scan hydrates an incomplete membership list before deciding whether to skip an issue", async () => {
  const many = Array.from({ length: 20 }, (_, index) => ({ board: `other-${index}`, status: "Planned" }));
  const complete = issueNode(8, [...many, { board: "board", status: "Planned" }], [moved("Planned", "alice")]);
  const scan = { ...complete, projectItems: { totalCount: 21, nodes: complete.projectItems.nodes.slice(0, 10) } };
  const fetch = fakeFetch(page([scan], null), Response.json({ data: { node: complete } }));
  assert.deepEqual((await readBoard({ ...connection, fetch: fetch.fetch }, "example/one", 7)).items.map((item) => item.issue), [8]);
  assert.deepEqual(fetch.requests[1].variables, { id: "I_8" });

  const truncated = { ...complete, projectItems: { totalCount: 21, nodes: complete.projectItems.nodes.slice(0, 20) } };
  const failed = fakeFetch(page([scan], null), Response.json({ data: { node: truncated } }));
  await assert.rejects(readBoard({ ...connection, fetch: failed.fetch }, "example/one", 7), /Cannot locate the card of issue #8/);
});

test("board scan checks excluded cards in a complete hydrated project-item list", async () => {
  const shared = issueNode(7, [{ board: "board", status: "Planned" }, { board: "other-board", status: "In work" }], []);
  const fetch = fakeFetch(page([shared], null), Response.json({ data: { node: shared } }));
  await assert.rejects(readBoard({ ...connection, fetch: fetch.fetch }, "example/one", 7, ["other-board"]), /Issue #7 belongs to an excluded project/);
});

test("readBoard reads every page with each board issue's state, Status, labels, label changes, parent, sub-issues, blockers, and node IDs, and the board's Status field", async () => {
  const { fetch, requests } = boardFetch(
    page(
      [
        issueNode(
          1,
          [{ board: "board", status: "In work" }],
          [
            moved("Planned", "bob", "board", "2026-10-01T09:00:00Z"),
            moved("Planned", "alice", "board", "2026-10-01T10:00:00Z"),
            moved("In work", "tracker", "board", "2026-10-01T11:00:00Z"),
            moved("Planned", "mallory", "other-board", "2026-10-01T12:00:00Z"),
          ],
          {
            labels: ["bug", "skip-pm"], parent: 9,
            labelEvents: { pageInfo: { hasNextPage: false }, nodes: [
              { __typename: "LabeledEvent", createdAt: "2026-10-01T08:00:00Z", label: { name: "bug" }, actor: { __typename: "User", login: "alice" } },
              { __typename: "UnlabeledEvent", createdAt: "2026-10-01T12:00:00Z", label: { name: "skip-architect" }, actor: { __typename: "Bot", login: "tracker" } },
            ] },
            subIssues: { totalCount: 2, nodes: [{ ...subNode(10), title: "One / ST-1: Show the cover" }, { ...subNode(11, "CLOSED", "COMPLETED"), author: null }] },
            blockedBy: { totalCount: 1, nodes: [blockerNode(8, "CLOSED", "NOT_PLANNED")] },
          },
        ),
        issueNode(2, [{ board: "other-board", status: "Planned" }], [moved("Planned", "alice", "other-board")]),
      ],
      "cursor-1",
    ),
    page([
      issueNode(3, [{ board: "board", status: null }], [], { state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-02T10:00:00Z" }),
      // More sub-issues or blockers than the read shows make the relation unknown.
      issueNode(4, [{ board: "board", status: null }], [], { subIssues: { totalCount: 51, nodes: [subNode(12)] }, blockedBy: { totalCount: 51, nodes: [] } }),
    ], null),
  );

  const read = await readBoard({ ...connection, fetch }, "example/one", 7);

  assert.deepEqual(read, {
    board: boardMetadata,
    items: [
      {
        issue: 1, issueId: "I_1", itemId: "PVTI_board_1", state: "OPEN", stateReason: null, closedAt: null, status: "In work",
        labels: ["bug", "skip-pm"], labelChanges: [
          { label: "bug", added: true, actor: "alice", createdAt: "2026-10-01T08:00:00Z" },
          { label: "skip-architect", added: false, actor: "tracker[bot]", createdAt: "2026-10-01T12:00:00Z" },
        ], parent: 9,
        subIssues: [
          // A sub-issue's title when GitHub shows it.
          { number: 10, state: "OPEN", stateReason: null, id: "I_10", author: "agent-bot", firstLine: "<!-- marker 10 -->", title: "One / ST-1: Show the cover" },
          { number: 11, state: "CLOSED", stateReason: "COMPLETED", id: "I_11", author: null, firstLine: "<!-- marker 11 -->" },
        ],
        blockedBy: [{ number: 8, state: "CLOSED", stateReason: "NOT_PLANNED" }],
      },
      {
        issue: 3, issueId: "I_3", itemId: "PVTI_board_3", state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-02T10:00:00Z", status: null, labels: [], labelChanges: [], parent: null, subIssues: [], blockedBy: [],
      },
      {
        issue: 4, issueId: "I_4", itemId: "PVTI_board_4", state: "OPEN", stateReason: null, closedAt: null, status: null, labels: [], labelChanges: [], parent: null, subIssues: null,
        blockedBy: null,
      },
    ],
    order: ["PVTI_board_1", "PVTI_board_3", "PVTI_board_4"],
    workflows: boardWorkflows,
  });
  assert.deepEqual(requests, [
    { url: "https://github.test/graphql", authorization: "bearer token", variables: { owner: "example", project: 7, after: null } },
    { url: "https://github.test/graphql", authorization: "bearer token", variables: { owner: "example", project: 7, after: "cursor-1" } },
  ]);
});

test("readBoard keeps the repository of a blocker in another repository, and a blockers connection reads the blockers again with its token", async () => {
  const other = (number: number, state = "OPEN", stateReason: string | null = null, nameWithOwner = "example/two") =>
    ({ ...blockerNode(number, state, stateReason), repository: { nameWithOwner } });
  const issues = () => [
    issueNode(1, [{ board: "board", status: "Planned" }], [], { blockedBy: { totalCount: 2, nodes: [other(8, "OPEN", null, "example/one"), other(9)] } }),
    issueNode(2, [{ board: "board", status: "Planned" }], [], { blockedBy: { totalCount: 0, nodes: [] } }),
  ];
  const plain = boardFetch(page(issues(), null));
  const read = await readBoard({ ...connection, fetch: plain.fetch }, "example/one", 7);
  assert.match(plain.queries[0], /blockedBy\(first: 50\) \{ totalCount nodes \{ number state stateReason repository \{ nameWithOwner \} \} \}/);
  assert.deepEqual(read.items.map((item) => item.blockedBy), [[{ number: 8, state: "OPEN", stateReason: null }, { number: 9, state: "OPEN", stateReason: null, repository: "example/two" }], []]);

  // The blockers connection reads the blocked-by relations of the cards with deep facts by their issue IDs, and its result replaces the board read's.
  const wider = { data: { nodes: [
    { id: "I_1", blockedBy: { totalCount: 1, nodes: [other(9, "CLOSED", "COMPLETED")] } },
    { id: "I_2", blockedBy: { totalCount: 2, nodes: [other(3), other(4, "CLOSED", "NOT_PLANNED")] } },
  ] } };
  const both = boardFetch(page(issues(), null), Response.json(wider));
  const again = await readBoard({ ...connection, fetch: both.fetch }, "example/one", 7, [], undefined, { ...connection, fetch: both.fetch, token: "blockers" });
  assert.deepEqual(both.requests.map(({ authorization }) => authorization), ["bearer token", "bearer blockers"]);
  assert.deepEqual(both.requests[1].variables, { ids: ["I_1", "I_2"] });
  assert.match(both.queries[1], /query Blockers\(\$ids: \[ID!\]!\)/);
  assert.deepEqual(again.items.map((item) => item.blockedBy), [
    [{ number: 9, state: "CLOSED", stateReason: "COMPLETED", repository: "example/two" }],
    [{ number: 3, state: "OPEN", stateReason: null, repository: "example/two" }, { number: 4, state: "CLOSED", stateReason: "NOT_PLANNED", repository: "example/two" }],
  ]);
  // More blockers than the read shows make them unknown, and an answer for another issue stops the read.
  const many = boardFetch(page(issues(), null), Response.json({ data: { nodes: [wider.data.nodes[0], { id: "I_2", blockedBy: { totalCount: 51, nodes: [] } }] } }));
  assert.equal((await readBoard({ ...connection, fetch: many.fetch }, "example/one", 7, [], undefined, { ...connection, fetch: many.fetch })).items[1].blockedBy, null);
  const wrong = boardFetch(page(issues(), null), Response.json({ data: { nodes: [wider.data.nodes[1], wider.data.nodes[0]] } }));
  await assert.rejects(readBoard({ ...connection, fetch: wrong.fetch }, "example/one", 7, [], undefined, { ...connection, fetch: wrong.fetch }), /Cannot read the blockers of issue #1/);
});

test("readBoard and readCard give a card's single-select values other than Status by field name, and no fields without one", async () => {
  const fields = { "Worker model": "claude-sonnet-5", "Worker effort": "high", Priority: "P1" };
  const nodes = [
    issueNode(1, [{ board: "other-board", status: "Planned", fields: { "Worker model": "other" } }, { board: "board", status: "Planned", fields }], [moved("Planned", "alice")]),
    issueNode(2, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")]),
  ];
  const { fetch } = boardFetch(page(nodes, null));
  const read = await readBoard({ ...connection, fetch }, "example/one", 7);
  assert.deepEqual(read.items.map((item) => item.fields), [fields, undefined]);
  assert.equal("fields" in read.items[1], false);

  const card = fakeFetch(Response.json({ data: { repository: { issue: nodes[0] } } }));
  assert.deepEqual((await readCard({ ...connection, fetch: card.fetch }, "example/one", 1, "board"))?.fields, fields);
});

test("a board without a single-select Status field still reads, with no Status metadata", async () => {
  // GitHub answers a missing field with null and a NOT_FOUND error at the field's path.
  const missing = await page([issueNode(1, [{ board: "board", status: null }], [])], null, null).json();
  missing.errors = [{
    type: "NOT_FOUND", path: ["organization", "projectV2", "statusField"],
    message: "Could not resolve to a Unions::ProjectV2FieldConfiguration with the name Status",
  }];
  for (const response of [Response.json(missing), page([issueNode(1, [{ board: "board", status: null }], [])], null, {})]) {
    const { fetch } = boardFetch(response);
    const read = await readBoard({ ...connection, fetch }, "example/one", 7);
    assert.deepEqual(read.board, { projectId: "board", status: null });
    assert.deepEqual(read.items.map((item) => item.issue), [1]);
  }
});

test("readBoard rejects a GraphQL error other than the missing Status field", async () => {
  const { fetch } = fakeFetch(
    Response.json({ data: null, errors: [
      { type: "NOT_FOUND", path: ["organization", "projectV2", "statusField"], message: "Could not resolve the field." },
      { type: "NOT_FOUND", path: ["organization", "projectV2"], message: "Could not resolve to a ProjectV2 with the number 7." },
    ] }),
  );

  await assert.rejects(readBoard({ ...connection, fetch }, "example/one", 7), {
    message: "Could not resolve to a ProjectV2 with the number 7.",
  });
});

test("readBoard rejects an HTTP error", async () => {
  const { fetch } = fakeFetch(new Response("Bad credentials", { status: 401 }));

  await assert.rejects(readBoard({ ...connection, fetch }, "example/one", 7), {
    message: "GitHub returned HTTP 401.",
  });
});

test("readBoard reads each issue's label changes, and incomplete labels or label changes are unknown", async () => {
  const many = Array.from({ length: 50 }, (_, index) => `label-${index}`);
  const { fetch, queries } = boardFetch(page([
    issueNode(1, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")], { labels: many }),
    { ...issueNode(2, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")]), labels: { totalCount: 51, nodes: many.map((name) => ({ name })) } },
    issueNode(3, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")], { labelEvents: { pageInfo: { hasNextPage: true }, nodes: [] } }),
    { ...issueNode(4, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")]), labels: { nodes: [{ name: "bug" }] } },
  ], null));
  const read = await readBoard({ ...connection, fetch }, "example/one", 7);
  assert.deepEqual(read.items.map(({ issue, labels, labelChanges }) => ({ issue, labels: labels?.length ?? null, labelChanges })), [
    { issue: 1, labels: 50, labelChanges: [] },
    { issue: 2, labels: null, labelChanges: [] },
    { issue: 3, labels: 0, labelChanges: null },
    { issue: 4, labels: null, labelChanges: [] },
  ]);
  // The board query asks for the label total and the first 100 labeled and unlabeled events.
  assert.match(queries[0], /labels\(first: 50\) \{ totalCount nodes \{ name \} \}/);
  assert.match(queries[0], /labelEvents: timelineItems\(itemTypes: \[LABELED_EVENT, UNLABELED_EVENT\], first: 100\)/);
});

// One item of the board as the board query reads it: the card's own Status and single-select values, and its issue with the first 10
// of the issue's project items by ID only.
function boardItemNode(issue: ReturnType<typeof issueNode>, changes: Record<string, unknown> = {}) {
  const card = issue.projectItems.nodes.find((node) => node.project.id === "board");
  const { projectItems, ...fields } = issue;
  return {
    id: card?.id ?? `PVTI_board_${issue.number}`, isArchived: false, status: card?.status ?? null, fieldValues: card?.fieldValues ?? { nodes: [] },
    content: {
      __typename: "Issue", repository: { nameWithOwner: "example/one" }, ...fields,
      projectItems: { totalCount: projectItems.totalCount, nodes: projectItems.nodes.slice(0, 10).map(({ id, project }) => ({ id, project })) },
    },
    ...changes,
  };
}
// The board's workflows as GitHub gives them: the default automation enabled, another one disabled.
const boardWorkflows = { totalCount: 2, nodes: [{ name: "Auto-add sub-issues to project", enabled: true }, { name: "Item closed", enabled: false }] };
function boardPage(items: unknown[], endCursor: string | null, field: unknown = statusField, workflows: unknown = boardWorkflows) {
  return Response.json({
    data: { organization: { projectV2: { id: "board", statusField: field, workflows, items: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes: items } } } },
  });
}
const onBoard = (number: number, status = "Planned") => issueNode(number, [{ board: "board", status }], [moved("Planned", "alice")]);

test("readBoard reads the board's items in one query per page, and keeps the open items of the repository's issues in ascending issue number", async () => {
  const other = boardItemNode(onBoard(6));
  const { fetch, requests, queries } = fakeFetch(
    boardPage([
      boardItemNode(onBoard(9)),
      boardItemNode(onBoard(4), { isArchived: true }),
      { ...other, content: { ...other.content, repository: { nameWithOwner: "example/two" } } },
      { id: "PVTI_draft", isArchived: false, status: { name: "Planned" }, fieldValues: { nodes: [] }, content: { __typename: "DraftIssue" } },
      { id: "PVTI_pull", isArchived: false, status: { name: "Planned" }, fieldValues: { nodes: [] }, content: { __typename: "PullRequest" } },
      { id: "PVTI_hidden", isArchived: false, status: { name: "Planned" }, fieldValues: { nodes: [] }, content: null },
    ], "cursor-1"),
    boardPage([boardItemNode(issueNode(3, [{ board: "other", status: "Done" }, { board: "board", status: "In work" }], [moved("In work", "alice")]))], null),
  );
  const read = await readBoard({ ...connection, fetch }, "example/one", 7);
  assert.deepEqual(read.board, boardMetadata);
  assert.deepEqual(read.items.map(({ issue, itemId, status }) => [issue, itemId, status]), [[3, "PVTI_board_3", "In work"], [9, "PVTI_board_9", "Planned"]]);
  assert.deepEqual(requests.map(({ variables }) => variables), [{ owner: "example", project: 7, after: null }, { owner: "example", project: 7, after: "cursor-1" }]);
  assert.match(queries[0], /^\s*query Board\(/);
  assert.match(queries[0], /items\(first: 100, after: \$after, orderBy: \{ field: POSITION, direction: ASC \}, archivedStates: \[NOT_ARCHIVED\]\)/);
  assert.match(queries[0], /projectItems\(first: 10, includeArchived: false\) \{ totalCount nodes \{ id project \{ id \} \} \}/);
});

test("readBoard gives the board's card order, each item's node ID in page order before any filter, from a query by position", async () => {
  const other = boardItemNode(onBoard(6));
  const { fetch, queries } = fakeFetch(
    boardPage([
      boardItemNode(onBoard(9)),
      { ...other, content: { ...other.content, repository: { nameWithOwner: "example/two" } } },
      { id: "PVTI_draft", isArchived: false, status: { name: "Planned" }, fieldValues: { nodes: [] }, content: { __typename: "DraftIssue" } },
    ], "cursor-1"),
    boardPage([boardItemNode(onBoard(3))], null),
  );
  const read = await readBoard({ ...connection, fetch }, "example/one", 7);
  assert.deepEqual(read.order, ["PVTI_board_9", "PVTI_board_6", "PVTI_draft", "PVTI_board_3"]);
  assert.deepEqual(read.items.map(({ issue }) => issue), [3, 9]);
  // An item without a node ID has no place in the order: the read fails.
  const draft = { isArchived: false, status: { name: "Planned" }, fieldValues: { nodes: [] }, content: { __typename: "DraftIssue" } };
  await assert.rejects(readBoard({ ...connection, fetch: fakeFetch(boardPage([draft], null)).fetch }, "example/one", 7),
    { message: "Cannot read the card order of board board." });
});

test("readBoard gives an issue with 11 project items today's single read, and 10 project items need none", async () => {
  const others = (count: number) => Array.from({ length: count }, (_, index) => ({ board: `other-${index}`, status: "Planned" }));
  const eleven = issueNode(8, [...others(10), { board: "board", status: "Planned", fields: { Priority: "P1" } }], [moved("Planned", "alice")]);
  const single = fakeFetch(boardPage([boardItemNode(eleven)], null), Response.json({ data: { node: eleven } }));
  const read = await readBoard({ ...connection, fetch: single.fetch }, "example/one", 7);
  assert.deepEqual(read.items.map(({ issue, status, fields }) => [issue, status, fields]), [[8, "Planned", { Priority: "P1" }]]);
  assert.match(single.queries[1], /^\s*query BoardIssue\(/);
  assert.deepEqual(single.requests[1].variables, { id: "I_8" });

  const ten = issueNode(8, [...others(9), { board: "board", status: "Planned", fields: { Priority: "P1" } }], [moved("Planned", "alice")]);
  const one = fakeFetch(boardPage([boardItemNode(ten)], null));
  assert.deepEqual((await readBoard({ ...connection, fetch: one.fetch }, "example/one", 7)).items, read.items);
  assert.equal(one.queries.length, 1);

  const malformed = boardItemNode(ten);
  const broken = fakeFetch(boardPage([{ ...malformed, content: { ...malformed.content, projectItems: null } }], null));
  await assert.rejects(readBoard({ ...connection, fetch: broken.fetch }, "example/one", 7), /^Error: Cannot scan the project items of issue #8\.$/);
});

test("readBoard gives each label change's actor, an app's with [bot], and fails on a label change without one", async () => {
  const labeled = (actor: unknown) => ({ __typename: "LabeledEvent", createdAt: "2026-10-01T08:00:00Z", label: { name: "bug" }, actor });
  const events = [labeled({ __typename: "Bot", login: "example-author" }), labeled({ __typename: "User", login: "alice" }), labeled(null)];
  const issue = issueNode(2, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")], { labelEvents: { pageInfo: { hasNextPage: false }, nodes: events } });
  const { fetch, queries } = fakeFetch(boardPage([boardItemNode(issue)], null));
  assert.deepEqual((await readBoard({ ...connection, fetch }, "example/one", 7)).items[0].labelChanges, [
    { label: "bug", added: true, actor: "example-author[bot]", createdAt: "2026-10-01T08:00:00Z" },
    { label: "bug", added: true, actor: "alice", createdAt: "2026-10-01T08:00:00Z" },
    { label: "bug", added: true, actor: null, createdAt: "2026-10-01T08:00:00Z" },
  ]);
  assert.match(queries[0], /\.\.\. on LabeledEvent \{ createdAt label \{ name \} actor \{ __typename login \} \}/);
  const missing = issueNode(2, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")], { labelEvents: { pageInfo: { hasNextPage: false }, nodes: [labeled({ __typename: "User" })] } });
  await assert.rejects(readBoard({ ...connection, fetch: fakeFetch(boardPage([boardItemNode(missing)], null)).fetch }, "example/one", 7), /GitHub shows a label change without its actor/);
});

const card = (node: unknown) => Response.json({ data: { repository: { issue: node } } });

test("an isolated board refuses an issue also on an excluded board", async () => {
  const shared = issueNode(7, [{ board: "board", status: "Planned" }, { board: "other-board", status: "In work" }], []);
  const first = boardFetch(page([shared], null));
  await assert.rejects(readBoard({ ...connection, fetch: first.fetch }, "example/one", 7, ["other-board"]), /Issue #7 belongs to an excluded project/);
  const second = fakeFetch(card(shared));
  await assert.rejects(readCard({ ...connection, fetch: second.fetch }, "example/one", 7, "board", ["other-board"]));

  const fourth = boardFetch(page([issueNode(9, [{ board: "board", status: "Planned" }], [moved("Planned", "alice")])], null));
  assert.equal((await readBoard({ ...connection, fetch: fourth.fetch }, "example/one", 7, ["other-board"])).items.length, 1);
});

test("readBoard finds a board card after 20 project items and refuses an incomplete item list", async () => {
  const many = Array.from({ length: 20 }, (_, index) => ({ board: `other-${index}`, status: "Planned" }));
  const issue = issueNode(8, [...many, { board: "board", status: "Planned" }], [moved("Planned", "alice")]);
  const complete = boardFetch(page([issue], null));
  assert.deepEqual((await readBoard({ ...connection, fetch: complete.fetch }, "example/one", 7)).items.map((item) => item.issue), [8]);
  assert.match(complete.queries[1], /projectItems\(first: 100, includeArchived: false\)/);

  const incomplete = { ...issue, projectItems: { totalCount: 21, nodes: issue.projectItems.nodes.slice(0, 20) } };
  const board = boardFetch(page([incomplete], null));
  await assert.rejects(readBoard({ ...connection, fetch: board.fetch }, "example/one", 7), /Cannot locate the card of issue #8/);
  const fresh = fakeFetch(card(incomplete));
  await assert.rejects(readCard({ ...connection, fetch: fresh.fetch }, "example/one", 8, "board"), /Cannot read the card of issue example\/one#8/);
});

test("readCard reads one issue's card on the board again, by the same rules as readBoard", async () => {
  const { fetch, requests, queries } = fakeFetch(card(issueNode(
    4,
    [{ board: "other-board", status: "Done" }, { board: "board", status: "In work" }],
    [moved("Planned", "alice", "board", "2026-10-01T10:00:00Z"), moved("Planned", "mallory", "other-board", "2026-10-01T12:00:00Z")],
    { labels: ["bug"] },
  )));
  assert.deepEqual(await readCard({ ...connection, fetch }, "example/one", 4, "board"), {
    issue: 4, issueId: "I_4", itemId: "PVTI_board_4", state: "OPEN", stateReason: null, closedAt: null, status: "In work", labels: ["bug"],
    labelChanges: [], parent: null, subIssues: [], blockedBy: [],
  });
  assert.deepEqual(requests, [{ url: "https://github.test/graphql", authorization: "bearer token", variables: { owner: "example", name: "one", number: 4 } }]);
  assert.match(queries[0], /^\s*query Card\(/);
});

test("a board read asks for each issue's state, state reason, and close time, and fails on an issue without a valid state", async () => {
  const closed = issueNode(5, [{ board: "board", status: "Done" }], [], { state: "CLOSED", stateReason: "NOT_PLANNED", closedAt: "2026-10-03T10:00:00Z" });
  const read = await readCard({ ...connection, fetch: fakeFetch(card(closed)).fetch }, "example/one", 5, "board");
  assert.deepEqual([read?.state, read?.stateReason, read?.closedAt], ["CLOSED", "NOT_PLANNED", "2026-10-03T10:00:00Z"]);
  const scan = boardFetch(page([closed], null));
  assert.deepEqual((await readBoard({ ...connection, fetch: scan.fetch }, "example/one", 7)).items.map((item) => item.closedAt), ["2026-10-03T10:00:00Z"]);
  assert.match(scan.queries[0], /\bnumber\s+state\s+stateReason\s+closedAt\b/);
  for (const changes of [{ state: "MERGED" }, { stateReason: 7 }, { closedAt: 7 }]) {
    await assert.rejects(readBoard({ ...connection, fetch: boardFetch(page([{ ...closed, ...changes }], null)).fetch }, "example/one", 7), /GitHub shows issue #5 in state/);
  }
});

test("readPullRequestDiff reads a pull request's diff through REST with the diff media type, and fails on an HTTP error", async () => {
  const diff = "diff --git a/src/one.ts b/src/one.ts\n+one\n";
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return calls.length === 1 ? new Response(diff) : new Response("Not Found", { status: 404 });
  }) as typeof globalThis.fetch;
  assert.equal(await github.readPullRequestDiff({ ...connection, fetch }, "example/one", 9), diff);
  assert.equal(calls[0].url, "https://github.test/repos/example/one/pulls/9");
  assert.equal(calls[0].init?.method, "GET");
  assert.deepEqual(calls[0].init?.headers, { Authorization: "bearer token", Accept: "application/vnd.github.diff", "X-GitHub-Api-Version": "2022-11-28" });
  await assert.rejects(github.readPullRequestDiff({ ...connection, fetch }, "example/one", 9), { message: "GitHub returned HTTP 404 for the diff of example/one#9." });
});

// GitHub answers 406 for the diff of a large pull request (#636). The read then builds the diff from the paged files of the pull request.
test("readPullRequestDiff builds the diff from the paged files when GitHub returns HTTP 406 for the diff, and fails on a failed page", async () => {
  const many = Array.from({ length: 100 }, (_, index) => ({ filename: `src/f${index}.ts`, status: "modified", patch: `@@ -1 +1 @@\n-${index}\n+${index + 1}` }));
  const last = [
    { filename: "src/new.ts", status: "renamed", previous_filename: "src/old.ts", patch: "@@ -1 +1 @@\n-old\n+new" },
    { filename: "src/added.ts", status: "added", patch: "@@ -0,0 +1 @@\n+added" },
    { filename: "logo.png", status: "removed" },
  ];
  const calls: { url: string; init?: RequestInit }[] = [];
  const answer = (pages: unknown[][], failed?: number) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (calls.length === 1) return new Response(JSON.stringify({ message: "Sorry, the diff exceeded the maximum number of files (300)." }), { status: 406 });
    const page = Number(new URL(String(url)).searchParams.get("page"));
    return page === failed ? new Response("Server Error", { status: 500 }) : Response.json(pages[page - 1] ?? []);
  }) as typeof globalThis.fetch;
  const read = await github.readPullRequestDiff({ ...connection, fetch: answer([many, last]) }, "example/one", 9);
  assert.deepEqual(calls.map((call) => call.url), [
    "https://github.test/repos/example/one/pulls/9",
    "https://github.test/repos/example/one/pulls/9/files?per_page=100&page=1",
    "https://github.test/repos/example/one/pulls/9/files?per_page=100&page=2",
  ]);
  assert.deepEqual(calls[1].init?.headers, { Authorization: "bearer token", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" });
  assert.equal(read, [
    "YADA built this diff from the changed files of pull request #9, because GitHub returned HTTP 406 for its diff.\n",
    ...many.map((file, index) => `diff --git a/${file.filename} b/${file.filename}\n--- a/${file.filename}\n+++ b/${file.filename}\n@@ -1 +1 @@\n-${index}\n+${index + 1}\n`),
    "diff --git a/src/old.ts b/src/new.ts\n--- a/src/old.ts\n+++ b/src/new.ts\n@@ -1 +1 @@\n-old\n+new\n",
    "diff --git a/src/added.ts b/src/added.ts\n--- /dev/null\n+++ b/src/added.ts\n@@ -0,0 +1 @@\n+added\n",
    "diff --git a/logo.png b/logo.png\nGitHub gives no patch of this file (removed).\n",
  ].join(""));

  // GitHub lists at most 3,000 files: 30 full pages end the read with a note.
  calls.length = 0;
  const full = await github.readPullRequestDiff({ ...connection, fetch: answer(Array.from({ length: 31 }, () => many)) }, "example/one", 9);
  assert.equal(calls.length, 31);
  assert.ok(full.endsWith("GitHub lists at most 3,000 files of a pull request. This diff can be incomplete.\n"));

  calls.length = 0;
  await assert.rejects(github.readPullRequestDiff({ ...connection, fetch: answer([many, last], 2) }, "example/one", 9),
    { message: "GitHub returned HTTP 500 for the files of example/one#9." });
});

test("readCard answers null when the issue has no card on the board", async () => {
  const { fetch } = fakeFetch(card(issueNode(4, [{ board: "other-board", status: "Planned" }], [])));
  assert.equal(await readCard({ ...connection, fetch }, "example/one", 4, "board"), null);
});

test("readCard fails on a missing issue, a malformed answer, or a failed read", async () => {
  const cases: [Response, RegExp][] = [
    [card(null), /^Cannot read the card of issue example\/one#4\.$/],
    [card({ ...issueNode(4, [{ board: "board", status: "Planned" }], []), projectItems: null }), /^Cannot read the card of issue example\/one#4\.$/],
    [Response.json({ errors: [{ message: "denied" }] }), /^denied$/],
    [new Response("", { status: 502 }), /^GitHub returned HTTP 502\.$/],
  ];
  for (const [response, message] of cases) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(readCard({ ...connection, fetch }, "example/one", 4, "board"), { message });
  }
});

const move = { projectId: "board", itemId: "PVTI_board_4", fieldId: "status-field", optionId: "o-work" };
const moved4 = (id: unknown = "PVTI_board_4") => Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id } } } });

test("moveCard sets the card's Status option through one mutation and checks GitHub's confirmation", async () => {
  const { fetch, requests, queries } = fakeFetch(moved4());
  await moveCard({ ...connection, fetch }, move);
  assert.deepEqual(requests, [{ url: "https://github.test/graphql", authorization: "bearer token", variables: move }]);
  assert.match(queries[0], /^\s*mutation MoveCard\(/);
  assert.match(queries[0], /updateProjectV2ItemFieldValue\(input: \{ projectId: \$projectId, itemId: \$itemId, fieldId: \$fieldId, value: \{ singleSelectOptionId: \$optionId \} \}\)/);
});

test("moveCard fails without GitHub's confirmation of the same card", async () => {
  const cases: [Response, RegExp][] = [
    [moved4("PVTI_other"), /^GitHub did not confirm the move of card PVTI_board_4\.$/],
    [Response.json({ data: { updateProjectV2ItemFieldValue: null } }), /^GitHub did not confirm the move of card PVTI_board_4\.$/],
    [Response.json({ data: null, errors: [{ message: "Resource not accessible by integration" }] }), /^Resource not accessible by integration$/],
    [new Response("", { status: 403 }), /^GitHub returned HTTP 403\.$/],
  ];
  for (const [response, message] of cases) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(moveCard({ ...connection, fetch }, move), { message });
  }
});

function history(changes: Record<string, unknown> = {}) {
  return {
    id: "I_1", title: "Current title", body: "Current body",
    userContentEdits: {
      pageInfo: { hasNextPage: false },
      nodes: [
        { editedAt: "2026-10-02T00:00:00Z", diff: "Current body", editor: { login: "alice" } },
        { editedAt: "2026-10-01T00:00:00Z", diff: "First body", editor: null },
      ],
    },
    ...changes,
  };
}

test("readIssue reads the issue with its complete body edits, each with its editor, and no title changes: YADA's admission record holds the admitted title", async () => {
  const { fetch, requests, queries } = fakeFetch(Response.json({ data: { repository: { issue: history() } } }));
  // A deleted account's edit has no editor.
  assert.deepEqual(await readIssue({ ...connection, fetch }, "example/one", 1), {
    id: "I_1", title: "Current title", body: "Current body",
    edits: [{ editedAt: "2026-10-02T00:00:00Z", diff: "Current body", editor: "alice" }, { editedAt: "2026-10-01T00:00:00Z", diff: "First body", editor: null }],
  });
  assert.deepEqual(requests[0].variables, { owner: "example", name: "one", number: 1 });
  assert.equal(requests[0].authorization, "bearer token");
  assert.match(queries[0], /userContentEdits\(first: 100\) \{ pageInfo \{ hasNextPage \} nodes \{ editedAt diff editor \{ login \} \} \}/);
  assert.doesNotMatch(queries[0], /RENAMED_TITLE_EVENT/);
});

test("readIssue treats a history with more pages as unknown instead of complete", async () => {
  const incomplete = { pageInfo: { hasNextPage: true }, nodes: [] };
  const { fetch } = fakeFetch(Response.json({ data: { repository: { issue: history({ userContentEdits: incomplete }) } } }));
  await assert.rejects(readIssue({ ...connection, fetch }, "example/one", 1), {
    message: "Issue example/one#1 has more than 100 body edits. Its edit history is unknown.",
  });
});

test("readIssue rejects missing, incomplete, and failed responses", async () => {
  for (const response of [
    Response.json({ data: { repository: { issue: null } } }),
    Response.json({ data: { repository: { issue: { id: "I_1", title: "Title" } } } }),
    Response.json({ data: { repository: { issue: history({ userContentEdits: undefined }) } } }),
    Response.json({ data: { repository: { issue: history({ userContentEdits: { pageInfo: { hasNextPage: false }, nodes: [{ editedAt: "yesterday", diff: "x" }] } }) } } }),
    Response.json({ errors: [{ message: "denied" }] }),
    new Response("", { status: 503 }),
  ]) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(readIssue({ ...connection, fetch }, "example/one", 1));
  }
});

function comments(nodes: unknown[], endCursor: string | null) {
  return Response.json({ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } } });
}
// One comment as GitHub returns it, with every field that readIssueComments reads.
function fullComment(id: string, author: string | null, changes: Record<string, unknown> = {}) {
  return {
    id, url: `https://github.test/${id}`, body: `Body of ${id}`, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null,
    author: author === null ? null : { login: author }, editor: null, ...changes,
  };
}

test("readIssueComments reads every page and returns every comment with its node ID, URL, body, author, editor, and times in GitHub's order", async () => {
  const { fetch, requests, queries } = fakeFetch(
    comments([
      fullComment("IC_1", "agent-bot"),
      fullComment("IC_2", null),
    ], "cursor-1"),
    comments([
      fullComment("IC_3", "alice", { lastEditedAt: "2026-10-23T11:00:00Z", editor: { login: "mallory" } }),
    ], null),
  );
  assert.deepEqual(await readIssueComments({ ...connection, fetch }, "example/one", 4), [
    { id: "IC_1", url: "https://github.test/IC_1", body: "Body of IC_1", author: "agent-bot", editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null },
    { id: "IC_2", url: "https://github.test/IC_2", body: "Body of IC_2", author: null, editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null },
    {
      id: "IC_3", url: "https://github.test/IC_3", body: "Body of IC_3", author: "alice", editor: "mallory",
      createdAt: "2026-10-23T10:00:00Z", lastEditedAt: "2026-10-23T11:00:00Z",
    },
  ]);
  assert.deepEqual(requests.map(({ variables, authorization }) => ({ variables, authorization })), [
    { variables: { owner: "example", name: "one", number: 4, after: null }, authorization: "bearer token" },
    { variables: { owner: "example", name: "one", number: 4, after: "cursor-1" }, authorization: "bearer token" },
  ]);
  assert.match(queries[0], /comments\(first: 100, after: \$after\)/);
});

test("readIssueComments fails on an incomplete, malformed, or failed read instead of returning fewer comments", async () => {
  const incomplete = /^Cannot read the comments of issue example\/one#4\.$/;
  const cases: [Response, RegExp][] = [
    [Response.json({ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } } }), incomplete],
    [comments([fullComment("IC_1", "agent-bot", { id: undefined })], null), incomplete],
    [comments([fullComment("IC_1", "agent-bot", { body: undefined })], null), incomplete],
    [comments([fullComment("IC_1", "agent-bot", { createdAt: null })], null), incomplete],
    [comments([fullComment("IC_1", "agent-bot", { lastEditedAt: 7 })], null), incomplete],
    [comments([fullComment("IC_1", "agent-bot", { author: { login: 7 } })], null), incomplete],
    [comments([fullComment("IC_1", "agent-bot", { editor: {} })], null), incomplete],
    [Response.json({ data: { repository: { issue: null } } }), incomplete],
    [Response.json({ errors: [{ message: "denied" }] }), /^denied$/],
    [new Response("", { status: 502 }), /^GitHub returned HTTP 502\.$/],
  ];
  for (const [response, message] of cases) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(readIssueComments({ ...connection, fetch }, "example/one", 4), { message });
  }
});

test("readIssuesComments reads the comments of up to 100 issues in one request, and the rest of an issue with more than 100", async () => {
  const { readIssuesComments } = github as unknown as { readIssuesComments: (connection: github.GitHubConnection, repository: string, issues: { issue: number; issueId: string }[]) => Promise<Map<number, unknown>> };
  const issues = Array.from({ length: 101 }, (_, index) => ({ issue: index + 1, issueId: `I_${index + 1}` }));
  const node = (issue: number, more = false) => ({
    id: `I_${issue}`, number: issue, comments: { pageInfo: { hasNextPage: more, endCursor: more ? "c-1" : null }, nodes: [fullComment(`IC_${issue}`, "alice")] },
  });
  const { fetch, requests, queries } = fakeFetch(
    Response.json({ data: { nodes: issues.slice(0, 100).map(({ issue }) => node(issue, issue === 2)) } }),
    // Issue 2 has more than 100 comments: readIssueComments reads all of them again.
    comments([fullComment("IC_2", "alice"), fullComment("IC_2b", "bob")], null),
    Response.json({ data: { nodes: [node(101)] } }),
  );
  const read = await readIssuesComments({ ...connection, fetch }, "example/one", issues);
  assert.equal(read.size, 101);
  assert.deepEqual(read.get(1), [{ id: "IC_1", url: "https://github.test/IC_1", body: "Body of IC_1", author: "alice", editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null }]);
  assert.deepEqual((read.get(2) as { id: string }[]).map((comment) => comment.id), ["IC_2", "IC_2b"]);
  assert.deepEqual(requests.map(({ variables }) => variables), [
    { ids: issues.slice(0, 100).map(({ issueId }) => issueId) }, { owner: "example", name: "one", number: 2, after: null }, { ids: ["I_101"] },
  ]);
  assert.match(queries[0], /^\s*query IssuesComments\(\$ids: \[ID!\]!\)/);
  assert.match(queries[0], /comments\(first: 100\) \{\s*pageInfo \{ hasNextPage endCursor \}/);
  assert.equal((await readIssuesComments({ ...connection, fetch: fakeFetch().fetch }, "example/one", [])).size, 0);

  // A missing node, another issue's node, or a malformed comment fails the whole read.
  for (const nodes of [[null], [{ ...node(1), id: "I_9" }], [{ ...node(1), comments: { ...node(1).comments, nodes: [fullComment("IC_1", "alice", { body: 7 })] } }]]) {
    const broken = fakeFetch(Response.json({ data: { nodes } }));
    await assert.rejects(readIssuesComments({ ...connection, fetch: broken.fetch }, "example/one", [issues[0]]), { message: "Cannot read the comments of issue example/one#1." });
  }
});

test("readChangeKeys reads the change key of up to 100 issues in one request: updatedAt, and each pull request of the repository with its updatedAt and review count", async () => {
  const { readChangeKeys } = github as unknown as { readChangeKeys: (connection: github.GitHubConnection, repository: string, issues: { issue: number; issueId: string }[]) => Promise<Map<number, unknown>> };
  const issues = Array.from({ length: 101 }, (_, index) => ({ issue: index + 1, issueId: `I_${index + 1}` }));
  const pull = (number: number, updatedAt: string, reviews: number, repository = "example/one") => ({
    source: { __typename: "PullRequest", number, updatedAt, repository: { nameWithOwner: repository }, reviews: { totalCount: reviews } },
  });
  const node = (issue: number, references: unknown[] = [], more = false) => ({
    id: `I_${issue}`, number: issue, updatedAt: `2026-10-30T10:00:${String(issue % 60).padStart(2, "0")}Z`, references: { pageInfo: { hasNextPage: more }, nodes: references },
  });
  const first = issues.slice(0, 100).map(({ issue }) => node(issue));
  // Issue 1: two pull requests of the repository, in another order, one of another repository, an issue, and an empty source. Issue 2:
  // more than 100 cross-references. Issue 3: another issue's node. Issue 4: no node. Issue 5: a pull request without its review count.
  first[0] = node(1, [pull(9, "2026-10-30T09:00:00Z", 2), pull(4, "2026-10-30T08:00:00Z", 0), pull(4, "2026-10-30T07:00:00Z", 5, "example/two"), { source: { __typename: "Issue" } }, {}]);
  first[1] = node(2, [], true);
  first[2] = { ...node(3), id: "I_9" };
  first[3] = null as never;
  first[4] = node(5, [{ source: { __typename: "PullRequest", number: 6, updatedAt: "2026-10-30T08:00:00Z", repository: { nameWithOwner: "example/one" } } }]);
  const { fetch, requests, queries } = fakeFetch(Response.json({ data: { nodes: first } }), Response.json({ data: { nodes: [node(101)] } }));
  const keys = await readChangeKeys({ ...connection, fetch }, "example/one", issues);
  assert.equal(keys.size, 101);
  assert.deepEqual(keys.get(1), {
    updatedAt: "2026-10-30T10:00:01Z",
    pullRequests: [{ number: 4, updatedAt: "2026-10-30T08:00:00Z", reviews: 0 }, { number: 9, updatedAt: "2026-10-30T09:00:00Z", reviews: 2 }],
  });
  assert.deepEqual([2, 3, 4, 5].map((issue) => keys.get(issue)), [null, null, null, null]);
  assert.deepEqual(keys.get(101), { updatedAt: "2026-10-30T10:00:41Z", pullRequests: [] });
  assert.deepEqual(requests.map(({ variables }) => variables), [{ ids: issues.slice(0, 100).map(({ issueId }) => issueId) }, { ids: ["I_101"] }]);
  assert.match(queries[0], /^\s*query ChangeKeys\(\$ids: \[ID!\]!\)/);
  assert.match(queries[0], /timelineItems\(itemTypes: \[CROSS_REFERENCED_EVENT\], first: 100\)/);
  assert.match(queries[0], /reviews \{ totalCount \}/);
  assert.equal((await readChangeKeys({ ...connection, fetch: fakeFetch().fetch }, "example/one", [])).size, 0);
  // A failed request fails the whole read.
  const failed = fakeFetch(Response.json({ errors: [{ message: "Something went wrong." }] }));
  await assert.rejects(readChangeKeys({ ...connection, fetch: failed.fetch }, "example/one", [issues[0]]), { message: "Something went wrong." });
});

// The comment post and the identity preflight of contract C-8. Looked up by name so that this file loads before they exist.
const { addComment, readViewer } = github as unknown as {
  addComment: (connection: github.GitHubConnection, subjectId: string, body: string) => Promise<unknown>;
  readViewer: (connection: github.GitHubConnection) => Promise<unknown>;
};
const added = (node: unknown) => Response.json({ data: { addComment: { commentEdge: { node } } } });

test("addComment posts the body on the issue through one mutation and returns the new comment's node ID and URL", async () => {
  const { fetch, requests, queries } = fakeFetch(added({ id: "IC_9", url: "https://github.test/4#issuecomment-9" }));
  assert.deepEqual(await addComment({ ...connection, fetch }, "I_4", "Body"), { id: "IC_9", url: "https://github.test/4#issuecomment-9", own: null });
  assert.deepEqual(requests, [{ url: "https://github.test/graphql", authorization: "bearer token", variables: { subjectId: "I_4", body: "Body" } }]);
  assert.match(queries[0], /^\s*mutation AddComment\(/);
  assert.match(queries[0], /addComment\(input: \{ subjectId: \$subjectId, body: \$body \}\)/);
  // #405: the answer shows the comment and its issue after it, for the read cache. A bot's login has [bot] in the role facts' copy.
  assert.match(queries[0], /issue \{ number updatedAt title body comments\(last: 2\) \{ totalCount nodes \{ id \} \} \}/);
  const node = {
    id: "IC_9", url: "https://github.test/4#issuecomment-9", body: "Body", createdAt: "2026-11-01T10:00:00Z", lastEditedAt: null,
    author: { __typename: "Bot", login: "agent-bot" }, editor: null,
    issue: { number: 4, updatedAt: "2026-11-01T10:00:01Z", title: "Four", body: "Text", comments: { totalCount: 3, nodes: [{ id: "IC_8" }, { id: "IC_9" }] } },
  };
  const own = (await addComment({ ...connection, fetch: fakeFetch(added(node)).fetch }, "I_4", "Body")).own;
  assert.deepEqual(own, {
    comment: { id: "IC_9", url: node.url, body: "Body", createdAt: node.createdAt, author: "agent-bot[bot]" },
    shown: { id: "IC_9", url: node.url, body: "Body", author: "agent-bot", editor: null, createdAt: node.createdAt, lastEditedAt: null },
    issue: { number: 4, updatedAt: "2026-11-01T10:00:01Z", title: "Four", body: "Text", comments: 3, previous: "IC_8", last: "IC_9" },
  });
  const only = { ...node, issue: { ...node.issue, comments: { totalCount: 1, nodes: [{ id: "IC_9" }] } } };
  assert.equal((await addComment({ ...connection, fetch: fakeFetch(added(only)).fetch }, "I_4", "Body")).own?.issue.previous, null);
  for (const broken of [{ ...node, issue: null }, { ...node, issue: { ...node.issue, comments: { totalCount: 1, nodes: [] } } }, { ...node, issue: { ...node.issue, updatedAt: 7 } }]) {
    assert.equal((await addComment({ ...connection, fetch: fakeFetch(added(broken)).fetch }, "I_4", "Body")).own, null);
  }
});

test("addComment fails without GitHub's confirmation of a new comment", async () => {
  const cases: [Response, RegExp][] = [
    [added(null), /^GitHub did not confirm the comment on I_4\.$/],
    [added({ id: "IC_9" }), /^GitHub did not confirm the comment on I_4\.$/],
    [Response.json({ data: { addComment: null }, errors: [{ message: "Resource not accessible by integration" }] }), /^Resource not accessible by integration$/],
    [new Response("", { status: 502 }), /^GitHub returned HTTP 502\.$/],
  ];
  for (const [response, message] of cases) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(addComment({ ...connection, fetch }, "I_4", "Body"), { message });
  }
});

test("readViewer reads the login that GH_TOKEN acts as, and fails on a malformed or failed read", async () => {
  const { fetch, queries } = fakeFetch(Response.json({ data: { viewer: { login: "agent-bot[bot]" } } }));
  assert.equal(await readViewer({ ...connection, fetch }), "agent-bot[bot]");
  assert.match(queries[0], /viewer \{ login \}/);
  const cases: [Response, RegExp][] = [
    [Response.json({ data: { viewer: null } }), /^Cannot read the login of GH_TOKEN\.$/],
    [Response.json({ errors: [{ message: "Bad credentials" }] }), /^Bad credentials$/],
    [new Response("", { status: 401 }), /^GitHub returned HTTP 401\.$/],
  ];
  for (const [response, message] of cases) {
    const { fetch: failing } = fakeFetch(response);
    await assert.rejects(readViewer({ ...connection, fetch: failing }), { message });
  }
});

const createdPage = (nodes: unknown[], endCursor: string | null) => Response.json({
  data: { repository: { issues: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } },
});
const createdNode = (number: number, state = "OPEN", author: unknown = { login: "agent-bot" }) => ({ id: `I_${number}`, number, state, body: `Body ${number}`, author });

test("readRepositoryId reads the repository's node ID, and fails without one", async () => {
  const { fetch, requests, queries } = fakeFetch(Response.json({ data: { repository: { id: "R_1" } } }));
  assert.equal(await readRepositoryId({ ...connection, fetch }, "example/one"), "R_1");
  assert.deepEqual(requests[0].variables, { owner: "example", name: "one" });
  assert.match(queries[0], /^\s*query RepositoryId\(/);
  for (const [response, message] of [
    [Response.json({ data: { repository: null } }), /^Cannot read the ID of repository example\/one\.$/],
    [Response.json({ errors: [{ message: "Not Found" }] }), /^Not Found$/],
    [new Response("", { status: 502 }), /^GitHub returned HTTP 502\.$/],
  ] as [Response, RegExp][]) {
    await assert.rejects(readRepositoryId({ ...connection, fetch: fakeFetch(response).fetch }, "example/one"), { message });
  }
});

test("listIssuesCreatedBy reads every page of open and closed issues that the login created, with each one's parent, not the search API", async () => {
  const { fetch, requests, queries } = fakeFetch(
    createdPage([{ ...createdNode(2), parent: { number: 1 } }, { ...createdNode(5, "CLOSED"), parent: null }], "cursor-1"),
    createdPage([createdNode(9, "OPEN", null)], null),
  );
  assert.deepEqual(await listIssuesCreatedBy({ ...connection, fetch }, "example/one", "agent-bot[bot]"), [
    { id: "I_2", number: 2, state: "OPEN", body: "Body 2", author: "agent-bot", parent: 1 },
    { id: "I_5", number: 5, state: "CLOSED", body: "Body 5", author: "agent-bot", parent: null },
    { id: "I_9", number: 9, state: "OPEN", body: "Body 9", author: null, parent: null },
  ]);
  assert.deepEqual(requests.map((request) => request.variables), [
    { owner: "example", name: "one", login: "agent-bot[bot]", after: null },
    { owner: "example", name: "one", login: "agent-bot[bot]", after: "cursor-1" },
  ]);
  assert.match(queries[0], /issues\(first: 100, after: \$after, states: \[OPEN, CLOSED\], filterBy: \{ createdBy: \$login, since: \$since \}\)/);
  assert.doesNotMatch(queries[0], /search/);
});

test("listIssuesCreatedBy with since asks GitHub only for the issues updated since then (#405)", async () => {
  const { fetch, requests, queries } = fakeFetch(createdPage([createdNode(9)], null));
  assert.deepEqual((await listIssuesCreatedBy({ ...connection, fetch }, "example/one", "agent-bot[bot]", "2026-10-29T12:00:00Z")).map((issue) => issue.number), [9]);
  assert.deepEqual(requests[0].variables, { owner: "example", name: "one", login: "agent-bot[bot]", after: null, since: "2026-10-29T12:00:00Z" });
  assert.match(queries[0], /filterBy: \{ createdBy: \$login, since: \$since \}/);
});

test("listIssuesCreatedBy fails on an incomplete, malformed, or failed read instead of returning fewer issues", async () => {
  const incomplete = /^Cannot read the issues of example\/one created by agent-bot\[bot\]\.$/;
  for (const [response, message] of [
    [createdPage([createdNode(2)], ""), incomplete],
    [Response.json({ data: { repository: { issues: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } }), incomplete],
    [Response.json({ data: { repository: null } }), incomplete],
    [createdPage([{ ...createdNode(2), state: "MERGED" }], null), incomplete],
    [createdPage([{ ...createdNode(2), body: null }], null), incomplete],
    [createdPage([{ ...createdNode(2), number: "2" }], null), incomplete],
    [Response.json({ errors: [{ message: "Bad credentials" }] }), /^Bad credentials$/],
    [new Response("", { status: 502 }), /^GitHub returned HTTP 502\.$/],
  ] as [Response, RegExp][]) {
    await assert.rejects(listIssuesCreatedBy({ ...connection, fetch: fakeFetch(response).fetch }, "example/one", "agent-bot[bot]"), { message });
  }
});

test("createIssue opens the issue with its title and body in one mutation and returns its node ID and number", async () => {
  const { fetch, requests, queries } = fakeFetch(Response.json({ data: { createIssue: { issue: { id: "I_20", number: 20 } } } }));
  assert.deepEqual(await createIssue({ ...connection, fetch }, "R_1", "Title", "Body"), { id: "I_20", number: 20 });
  assert.deepEqual(requests[0].variables, { repositoryId: "R_1", title: "Title", body: "Body" });
  assert.match(queries[0], /^\s*mutation CreateIssue\(/);
  assert.match(queries[0], /createIssue\(input: \{ repositoryId: \$repositoryId, title: \$title, body: \$body \}\)/);
  assert.doesNotMatch(queries[0], /projectIds|projectV2Ids|labelIds|assigneeIds/);
  for (const [response, message] of [
    [Response.json({ data: { createIssue: { issue: null } } }), /^GitHub did not confirm the new issue in R_1\.$/],
    [Response.json({ data: { createIssue: { issue: { id: "I_20" } } } }), /^GitHub did not confirm the new issue in R_1\.$/],
    [Response.json({ data: { createIssue: null }, errors: [{ message: "Resource not accessible by integration" }] }), /^Resource not accessible by integration$/],
    [new Response("", { status: 502 }), /^GitHub returned HTTP 502\.$/],
  ] as [Response, RegExp][]) {
    await assert.rejects(createIssue({ ...connection, fetch: fakeFetch(response).fetch }, "R_1", "Title", "Body"), { message });
  }
});

test("closeIssue and reopenIssue resolve only when GitHub answers with the same issue in the new state", async () => {
  const answer = (field: string, issue: unknown) => Response.json({ data: { [field]: { issue } } });
  const closing = fakeFetch(answer("closeIssue", { id: "I_20", state: "CLOSED" }));
  await closeIssue({ ...connection, fetch: closing.fetch }, "I_20");
  assert.deepEqual(closing.requests[0].variables, { id: "I_20" });
  assert.match(closing.queries[0], /closeIssue\(input: \{ issueId: \$id \}\)/);
  const reopening = fakeFetch(answer("reopenIssue", { id: "I_20", state: "OPEN" }));
  await reopenIssue({ ...connection, fetch: reopening.fetch }, "I_20");
  assert.match(reopening.queries[0], /reopenIssue\(input: \{ issueId: \$id \}\)/);
  for (const [response, message] of [
    [answer("closeIssue", { id: "I_20", state: "OPEN" }), /^GitHub did not confirm the close of issue I_20\.$/],
    [answer("closeIssue", { id: "I_21", state: "CLOSED" }), /^GitHub did not confirm the close of issue I_20\.$/],
    [new Response("", { status: 502 }), /^GitHub returned HTTP 502\.$/],
  ] as [Response, RegExp][]) {
    await assert.rejects(closeIssue({ ...connection, fetch: fakeFetch(response).fetch }, "I_20"), { message });
  }
  for (const [response, message] of [
    [answer("reopenIssue", { id: "I_20", state: "CLOSED" }), /^GitHub did not confirm the reopening of issue I_20\.$/],
    [answer("reopenIssue", null), /^GitHub did not confirm the reopening of issue I_20\.$/],
    [Response.json({ errors: [{ message: "Could not resolve to a node" }] }), /^Could not resolve to a node$/],
  ] as [Response, RegExp][]) {
    await assert.rejects(reopenIssue({ ...connection, fetch: fakeFetch(response).fetch }, "I_20"), { message });
  }
});

const { readPullRequest, readIssueState, closeIssueAsCompleted } = github as Record<string, any>;
const head = "a".repeat(40);

const status = (context: string, state: string, createdAt = "2026-10-24T10:00:00Z") => ({ __typename: "StatusContext", context, state, createdAt });

// The merge of the exact head with a merge commit (#17 T-3, plan C-5 and D-7).
const { mergePullRequest } = github as Record<string, any>;

test("mergePullRequest merges with a squash when its method is SQUASH, and with a merge commit without a method", async () => {
  const answer = () => Response.json({ data: { mergePullRequest: { pullRequest: { id: "PR_9", state: "MERGED" } } } });
  const squash = fakeFetch(answer());
  assert.deepEqual(await mergePullRequest({ ...connection, fetch: squash.fetch }, { pullRequestId: "PR_9", expectedHeadOid: head, method: "SQUASH" }), { outcome: "merged" });
  assert.deepEqual(squash.requests[0].variables, { id: "PR_9", head });
  assert.match(squash.queries[0], /mergePullRequest\(input: \{ pullRequestId: \$id, expectedHeadOid: \$head, mergeMethod: SQUASH \}\)/);
  const plain = fakeFetch(answer());
  await mergePullRequest({ ...connection, fetch: plain.fetch }, { pullRequestId: "PR_9", expectedHeadOid: head, method: "MERGE" });
  assert.match(plain.queries[0], /mergeMethod: MERGE \}/);
});

test("mergePullRequest merges with a merge commit at the expected head: merged when GitHub shows it merged, refused with GitHub's message, and unknown otherwise", async () => {
  const answer = (pullRequest: unknown) => Response.json({ data: { mergePullRequest: { pullRequest } } });
  const fake = fakeFetch(answer({ id: "PR_9", state: "MERGED" }));
  assert.deepEqual(await mergePullRequest({ ...connection, fetch: fake.fetch }, { pullRequestId: "PR_9", expectedHeadOid: head }), { outcome: "merged" });
  assert.deepEqual(fake.requests[0].variables, { id: "PR_9", head });
  assert.match(fake.queries[0], /^\s*mutation MergePullRequest\b/);
  assert.match(fake.queries[0], /mergePullRequest\(input: \{ pullRequestId: \$id, expectedHeadOid: \$head, mergeMethod: MERGE \}\)/);
  assert.equal(fake.requests[0].authorization, "bearer token");
  const merge = (response: Response) => mergePullRequest({ ...connection, fetch: fakeFetch(response).fetch }, { pullRequestId: "PR_9", expectedHeadOid: head });
  assert.deepEqual(await merge(Response.json({ data: { mergePullRequest: null }, errors: [{ message: "Head branch was modified. Review and try the merge again." }] })),
    { outcome: "refused", message: "Head branch was modified. Review and try the merge again." });
  const unconfirmed = { outcome: "unknown", reason: "GitHub did not confirm the merge of pull request PR_9." };
  assert.deepEqual(await merge(new Response("", { status: 502 })), { outcome: "unknown", reason: "GitHub returned HTTP 502." });
  assert.deepEqual(await merge(answer({ id: "PR_9", state: "OPEN" })), unconfirmed);
  assert.deepEqual(await merge(answer({ id: "PR_10", state: "MERGED" })), unconfirmed);
  assert.deepEqual(await merge(Response.json({ data: { mergePullRequest: null } })), unconfirmed);
  assert.deepEqual(await merge(Response.json({})), unconfirmed);
  assert.deepEqual(await merge(Response.json({ errors: [{}] })), unconfirmed);
  const unreadable = await merge(new Response("not json", { status: 200 }));
  assert.equal(unreadable.outcome, "unknown");
  // A network error never throws: its outcome is unknown with the error's message.
  const offline = await mergePullRequest({ ...connection, fetch: (async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:443"); }) as typeof fetch },
    { pullRequestId: "PR_9", expectedHeadOid: head });
  assert.deepEqual(offline, { outcome: "unknown", reason: "connect ECONNREFUSED 127.0.0.1:443" });
});

test("readIssueState reads whether the issue is open or closed and its state reason, and fails on a malformed or failed read", async () => {
  const issuePage = (issue: unknown) => Response.json({ data: { repository: { issue } } });
  const fake = fakeFetch(issuePage({ id: "I_4", state: "CLOSED", stateReason: "NOT_PLANNED" }));
  assert.deepEqual(await readIssueState({ ...connection, fetch: fake.fetch }, "example/one", 4), { id: "I_4", state: "CLOSED", stateReason: "NOT_PLANNED" });
  assert.deepEqual(fake.requests[0].variables, { owner: "example", name: "one", number: 4 });
  assert.match(fake.queries[0], /^\s*query IssueState\b/);
  assert.deepEqual(await readIssueState({ ...connection, fetch: fakeFetch(issuePage({ id: "I_4", state: "OPEN", stateReason: null })).fetch }, "example/one", 4),
    { id: "I_4", state: "OPEN", stateReason: null });
  for (const [response, message] of [
    [issuePage(null), /^Cannot read the state of issue example\/one#4\.$/],
    [issuePage({ id: "I_4", state: "DONE", stateReason: null }), /^Cannot read the state of issue example\/one#4\.$/],
    [issuePage({ id: "I_4", state: "OPEN" }), /^Cannot read the state of issue example\/one#4\.$/],
    [new Response("", { status: 401 }), /^GitHub returned HTTP 401\.$/],
  ] as [Response, RegExp][]) {
    await assert.rejects(readIssueState({ ...connection, fetch: fakeFetch(response).fetch }, "example/one", 4), { message });
  }
});

test("closeIssueAsCompleted closes the issue with the reason COMPLETED and resolves only when GitHub shows it closed as completed", async () => {
  const answer = (issue: unknown) => Response.json({ data: { closeIssue: { issue } } });
  const fake = fakeFetch(answer({ id: "I_4", state: "CLOSED", stateReason: "COMPLETED" }));
  await closeIssueAsCompleted({ ...connection, fetch: fake.fetch }, "I_4");
  assert.deepEqual(fake.requests[0].variables, { id: "I_4" });
  assert.match(fake.queries[0], /closeIssue\(input: \{ issueId: \$id, stateReason: COMPLETED \}\)/);
  const unconfirmed = /^GitHub did not confirm the close of issue I_4 as completed\.$/;
  for (const [response, message] of [
    [answer({ id: "I_4", state: "CLOSED", stateReason: "NOT_PLANNED" }), unconfirmed],
    [answer({ id: "I_5", state: "CLOSED", stateReason: "COMPLETED" }), unconfirmed],
    [answer({ id: "I_4", state: "OPEN", stateReason: null }), unconfirmed],
    [answer(null), unconfirmed],
    [Response.json({ errors: [{ message: "Resource not accessible by integration" }] }), /^Resource not accessible by integration$/],
  ] as [Response, RegExp][]) {
    await assert.rejects(closeIssueAsCompleted({ ...connection, fetch: fakeFetch(response).fetch }, "I_4"), { message });
  }
});

// The head change of a Documenter result (#17 plan C-5, D-11): whether R descends from H within R's first 100 commits, and the
// top-level entries outside book that differ between the trees of H and R.
const { readHeadChange } = github as Record<string, any>;

test("addSubIssue, addBlockedBy, and addProjectItem send one mutation each and resolve only on GitHub's confirmation; the dry run's guard blocks all three", async () => {
  const { addBlockedBy, addProjectItem, addSubIssue } = github as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>;
  const sub = (issue: unknown, subIssue: unknown) => Response.json({ data: { addSubIssue: { issue: { id: issue }, subIssue: { id: subIssue } } } });
  const blocked = (issue: unknown, blocking: unknown) => Response.json({ data: { addBlockedBy: { issue: { id: issue }, blockingIssue: { id: blocking } } } });
  const item = (id: unknown) => Response.json({ data: { addProjectV2ItemById: { item: id === null ? null : { id } } } });

  const one = fakeFetch(sub("I_4", "I_10"));
  await addSubIssue({ ...connection, fetch: one.fetch }, "I_4", "I_10");
  assert.deepEqual(one.requests[0].variables, { issueId: "I_4", subIssueId: "I_10" });
  assert.match(one.queries[0], /^\s*mutation AddSubIssue\(/);
  assert.match(one.queries[0], /addSubIssue\(input: \{ issueId: \$issueId, subIssueId: \$subIssueId \}\)/);
  await assert.rejects(addSubIssue({ ...connection, fetch: fakeFetch(sub("I_4", "I_11")).fetch }, "I_4", "I_10"), { message: "GitHub did not confirm the sub-issue I_10 of I_4." });
  await assert.rejects(addSubIssue({ ...connection, fetch: fakeFetch(Response.json({ errors: [{ message: "denied" }] })).fetch }, "I_4", "I_10"), { message: "denied" });

  const two = fakeFetch(blocked("I_11", "I_10"));
  await addBlockedBy({ ...connection, fetch: two.fetch }, "I_11", "I_10");
  assert.deepEqual(two.requests[0].variables, { issueId: "I_11", blockingIssueId: "I_10" });
  assert.match(two.queries[0], /addBlockedBy\(input: \{ issueId: \$issueId, blockingIssueId: \$blockingIssueId \}\)/);
  await assert.rejects(addBlockedBy({ ...connection, fetch: fakeFetch(blocked("I_11", "I_9")).fetch }, "I_11", "I_10"), { message: "GitHub did not confirm that I_10 blocks I_11." });

  const three = fakeFetch(item("PVTI_10"));
  assert.equal(await addProjectItem({ ...connection, fetch: three.fetch }, "board", "I_10"), "PVTI_10");
  assert.deepEqual(three.requests[0].variables, { projectId: "board", contentId: "I_10" });
  assert.match(three.queries[0], /addProjectV2ItemById\(input: \{ projectId: \$projectId, contentId: \$contentId \}\)/);
  await assert.rejects(addProjectItem({ ...connection, fetch: fakeFetch(item(null)).fetch }, "board", "I_10"), { message: "GitHub did not confirm the card of I_10 on board." });
  await assert.rejects(addProjectItem({ ...connection, fetch: fakeFetch(new Response("", { status: 502 })).fetch }, "board", "I_10"), { message: "GitHub returned HTTP 502." });

  // The dry run's guard sends none of them.
  const blockedWrites: string[] = [];
  const guarded = { ...connection, fetch: readOnlyGitHub((() => { throw new Error("A guarded write was sent."); }) as typeof fetch, (write) => blockedWrites.push(write)) };
  await assert.rejects(addSubIssue(guarded, "I_4", "I_10"));
  await assert.rejects(addBlockedBy(guarded, "I_11", "I_10"));
  await assert.rejects(addProjectItem(guarded, "board", "I_10"));
  assert.deepEqual(blockedWrites, ["github mutation", "github mutation", "github mutation"]);
});

// The flow's label reads and writes (Book chapter 22).
const labels = () => github as unknown as {
  readLabelEvents: (connection: github.GitHubConnection, repository: string, number: number) => Promise<unknown>;
  addLabel: (connection: github.GitHubConnection, repository: string, issueId: string, label: string) => Promise<void>;
};
const labelPage = (nodes: unknown[], endCursor: string | null = null, labels: unknown = { totalCount: 1, nodes: [{ name: "bug" }] }) =>
  Response.json({ data: { repository: { issue: { labels, timelineItems: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } } });

test("readLabelEvents reads every page of an issue's label events with their actors, an app's with [bot], in GitHub's order, and its labels now", async () => {
  const { fetch, requests, queries } = fakeFetch(
    labelPage([
      { __typename: "LabeledEvent", createdAt: "2026-10-26T09:41:00Z", label: { name: "agent:spec-approved" }, actor: { __typename: "Bot", login: "example-author" } },
      { __typename: "UnlabeledEvent", createdAt: "2026-10-26T09:42:00Z", label: { name: "agent:spec-ready" }, actor: { __typename: "User", login: "alice" } },
    ], "cursor-1"),
    labelPage([{ __typename: "LabeledEvent", createdAt: "2026-10-26T09:43:00Z", label: { name: "bug" }, actor: null }]),
  );
  assert.deepEqual(await labels().readLabelEvents({ url: "https://api.github.test/graphql", token: "token", fetch }, "example/one", 4), {
    events: [
      { label: "agent:spec-approved", added: true, actor: "example-author[bot]", createdAt: "2026-10-26T09:41:00Z" },
      { label: "agent:spec-ready", added: false, actor: "alice", createdAt: "2026-10-26T09:42:00Z" },
      { label: "bug", added: true, actor: null, createdAt: "2026-10-26T09:43:00Z" },
    ],
    labels: ["bug"],
  });
  assert.deepEqual(requests.map((request) => request.variables), [
    { owner: "example", name: "one", number: 4, cursor: null }, { owner: "example", name: "one", number: 4, cursor: "cursor-1" },
  ]);
  assert.match(queries[0], /^\s*query LabelEvents\(/);
  assert.match(queries[0], /timelineItems\(itemTypes: \[LABELED_EVENT, UNLABELED_EVENT\], first: 100, after: \$cursor\)/);
  assert.match(queries[0], /labels\(first: 100\) \{ totalCount nodes \{ name \} \}/);
  // More labels than the read shows: the labels now are unknown, and the events stay known.
  const many = fakeFetch(labelPage([], null, { totalCount: 101, nodes: [{ name: "bug" }] }));
  assert.deepEqual(await labels().readLabelEvents({ url: "https://api.github.test/graphql", token: "token", fetch: many.fetch }, "example/one", 4), { events: [], labels: null });
});

test("readLabelEvents fails on an incomplete or malformed page", async () => {
  const reason = "Cannot read the label events of issue example/one#4.";
  for (const response of [
    Response.json({ data: { repository: { issue: null } } }),
    labelPage([], ""),
    labelPage([{ __typename: "ClosedEvent", createdAt: "2026-10-26T09:41:00Z" }]),
    labelPage([{ __typename: "LabeledEvent", createdAt: "2026-10-26T09:41:00Z", label: null, actor: null }]),
    labelPage([], null, null),
    labelPage([], null, { totalCount: 1, nodes: [{ name: 7 }] }),
  ]) {
    const { fetch } = fakeFetch(response);
    await assert.rejects(labels().readLabelEvents({ url: "https://api.github.test/graphql", token: "token", fetch }, "example/one", 4), { message: reason });
  }
});

test("addLabel finds the repository's label and adds it to the issue in one mutation, and fails without the label or GitHub's confirmation", async () => {
  const connection = { url: "https://api.github.test/graphql", token: "token" };
  const found = Response.json({ data: { repository: { label: { id: "LA_approved" } } } });
  const { fetch, requests, queries } = fakeFetch(found, Response.json({ data: { addLabelsToLabelable: { labelable: { __typename: "Issue" } } } }));
  await labels().addLabel({ ...connection, fetch }, "example/one", "I_4", "agent:approved");
  assert.deepEqual(requests.map((request) => request.variables), [
    { owner: "example", name: "one", label: "agent:approved" }, { labelableId: "I_4", labelIds: ["LA_approved"] },
  ]);
  assert.match(queries[1], /^\s*mutation AddLabel\(/);
  const missing = fakeFetch(Response.json({ data: { repository: { label: null } } }));
  await assert.rejects(labels().addLabel({ ...connection, fetch: missing.fetch }, "example/one", "I_4", "agent:approved"),
    { message: "Repository example/one has no label agent:approved." });
  const unconfirmed = fakeFetch(Response.json({ data: { repository: { label: { id: "LA_approved" } } } }), Response.json({ data: { addLabelsToLabelable: null } }));
  await assert.rejects(labels().addLabel({ ...connection, fetch: unconfirmed.fetch }, "example/one", "I_4", "agent:approved"),
    { message: "GitHub did not confirm the label agent:approved on I_4." });
  // The dry run's guard lets the label's read through and blocks the mutation.
  const blocked: string[] = [];
  const guarded = fakeFetch(Response.json({ data: { repository: { label: { id: "LA_approved" } } } }));
  await assert.rejects(labels().addLabel({ ...connection, fetch: readOnlyGitHub(guarded.fetch, (write) => blocked.push(write)) }, "example/one", "I_4", "agent:approved"),
    { message: "The dry run does not send a GitHub mutation." });
  assert.deepEqual(blocked, ["github mutation"]);
});

test("removeLabel finds the repository's label and removes it from the issue in one mutation, and fails without GitHub's confirmation", async () => {
  const removing = github as unknown as { removeLabel: (connection: github.GitHubConnection, repository: string, issueId: string, label: string) => Promise<void> };
  const connection = { url: "https://api.github.test/graphql", token: "token" };
  const found = Response.json({ data: { repository: { label: { id: "LA_approved" } } } });
  const { fetch, requests, queries } = fakeFetch(found, Response.json({ data: { removeLabelsFromLabelable: { labelable: { __typename: "Issue" } } } }));
  await removing.removeLabel({ ...connection, fetch }, "example/one", "I_4", "agent:approved");
  assert.deepEqual(requests.map((request) => request.variables), [
    { owner: "example", name: "one", label: "agent:approved" }, { labelableId: "I_4", labelIds: ["LA_approved"] },
  ]);
  assert.match(queries[1], /^\s*mutation RemoveLabel\(/);
  assert.match(queries[1], /removeLabelsFromLabelable\(input: \{ labelableId: \$labelableId, labelIds: \$labelIds \}\)/);
  const unconfirmed = fakeFetch(Response.json({ data: { repository: { label: { id: "LA_approved" } } } }), Response.json({ data: { removeLabelsFromLabelable: null } }));
  await assert.rejects(removing.removeLabel({ ...connection, fetch: unconfirmed.fetch }, "example/one", "I_4", "agent:approved"),
    { message: "GitHub did not confirm the removal of the label agent:approved from I_4." });
  // The dry run's guard blocks the mutation.
  const blocked: string[] = [];
  const guarded = fakeFetch(Response.json({ data: { repository: { label: { id: "LA_approved" } } } }));
  await assert.rejects(removing.removeLabel({ ...connection, fetch: readOnlyGitHub(guarded.fetch, (write) => blocked.push(write)) }, "example/one", "I_4", "agent:approved"),
    { message: "The dry run does not send a GitHub mutation." });
  assert.deepEqual(blocked, ["github mutation"]);
});

// The reads of hub mode's delivery (Book chapter 22). Looked up by name so that this file loads before they exist.
const delivery = github as unknown as {
  readPullRequestComments: (connection: github.GitHubConnection, repository: string, number: number) => Promise<unknown>;
  readSubtaskPullRequests: (connection: github.GitHubConnection, repository: string, number: number) => Promise<unknown>;
};

test("readPullRequestComments reads every page of a pull request's comments by the rules of readIssueComments", async () => {
  const page = (nodes: unknown[], endCursor: string | null) =>
    Response.json({ data: { repository: { pullRequest: { comments: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } } });
  const { fetch, requests, queries } = fakeFetch(page([fullComment("IC_1", "example-author")], "cursor-1"), page([fullComment("IC_2", null)], null));
  assert.deepEqual(await delivery.readPullRequestComments({ ...connection, fetch }, "example/one", 10), [
    { id: "IC_1", url: "https://github.test/IC_1", body: "Body of IC_1", author: "example-author", editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null },
    { id: "IC_2", url: "https://github.test/IC_2", body: "Body of IC_2", author: null, editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null },
  ]);
  assert.deepEqual(requests.map(({ variables }) => variables), [
    { owner: "example", name: "one", number: 10, after: null }, { owner: "example", name: "one", number: 10, after: "cursor-1" },
  ]);
  assert.match(queries[0], /^\s*query PullRequestComments\(.*\n\s*rateLimit \{[^\n]*\n.*\n\s*pullRequest\(number: \$number\)/);
  const { fetch: broken } = fakeFetch(Response.json({ data: { repository: { pullRequest: null } } }));
  await assert.rejects(delivery.readPullRequestComments({ ...connection, fetch: broken }, "example/one", 10), { message: "Cannot read the comments of pull request example/one#10." });
});

// One cross-referenced pull request as the subtask read's query returns it.
function subtaskSource(number: number, changes: Record<string, unknown> = {}) {
  const head = "a".repeat(40);
  return {
    source: {
      __typename: "PullRequest", id: `PR_${number}`, number, url: `https://github.test/pull/${number}`, state: "OPEN", title: `PR ${number}`,
      body: `🔨 **Worker**\nST-2 of #4\nPart of #4`, headRefOid: head, headRefName: `codex/pr-${number}`, mergeStateStatus: "CLEAN", repository: { nameWithOwner: "example/one" },
      labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "agent:subtask" }] },
      closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [{ number: 4, repository: { nameWithOwner: "example/one" } }] },
      commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [
        { __typename: "CheckRun", name: "Paseo review", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-26T11:00:00Z", checkSuite: { app: { slug: "example-reviewer" } } },
        { __typename: "CheckRun", name: "pr-checks", status: "COMPLETED", conclusion: "NEUTRAL", startedAt: "2026-10-26T10:00:00Z", checkSuite: { app: { slug: "github-actions" } } },
        { __typename: "CheckRun", name: "lint", status: "QUEUED", conclusion: null, startedAt: null, checkSuite: null },
        { __typename: "StatusContext", context: "deploy", state: "ERROR", createdAt: "2026-10-26T09:00:00Z" },
      ] } } } }] },
      ...changes,
    },
  };
}
const timeline = (nodes: unknown[], endCursor: string | null) =>
  Response.json({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } } });
// The REST check runs of the head of subtaskSource, as GitHub gives them to any token, with their apps.
const subtaskHead = "a".repeat(40);
const checkRunsUrl = (page: number, head = subtaskHead) => `https://github.test/repos/example/one/commits/${head}/check-runs?per_page=100&page=${page}`;
const restRun = (name: string, changes: Record<string, unknown> = {}) => ({
  id: 1, name, head_sha: subtaskHead, status: "completed", conclusion: "success", started_at: "2026-10-26T11:00:00Z", app: { id: 10202, slug: "example-reviewer" }, ...changes,
});
const subtaskRuns = [
  restRun("Paseo review"),
  restRun("pr-checks", { conclusion: "neutral", started_at: "2026-10-26T10:00:00Z", app: { id: 15368, slug: "github-actions" } }),
  restRun("lint", { status: "queued", conclusion: null, started_at: null, app: null }),
];
const runsPage = (runs: unknown[], total = runs.length) => Response.json({ total_count: total, check_runs: runs });
// A fake GitHub for the subtask read: the GraphQL pages in order, and a REST GET answered by its URL, by default the head's check runs.
function subtaskFetch(pages: Response[], rest: (url: string) => Response = (url) => url === checkRunsUrl(1) ? runsPage(subtaskRuns) : new Response("Not Found", { status: 404 })) {
  const requests: { method: string; url: string; authorization: string; variables?: unknown }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get("Authorization") ?? "";
    if (init?.method === "GET") {
      assert.equal(init.body, undefined);
      requests.push({ method: "GET", url: String(url), authorization });
      return rest(String(url));
    }
    requests.push({ method: String(init?.method), url: String(url), authorization, variables: JSON.parse(String(init?.body)).variables });
    const response = pages.shift();
    assert.ok(response, "The test must supply a response for every GraphQL request.");
    return response;
  };
  return { fetch: fetch as typeof globalThis.fetch, requests, graphql: () => requests.filter(({ method }) => method === "POST").map(({ variables }) => variables) };
}

test("readSubtaskPullRequests reads the subtask pull requests of an issue with their state, head, merge state, closing issues, and head checks", async () => {
  const { fetch, graphql } = subtaskFetch([
    timeline([
      subtaskSource(10), { source: { __typename: "Issue" } },
      subtaskSource(11, { labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: "agent:docs" }] } }),
      subtaskSource(12, { body: "ST-2 of #45", closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] } }),
      subtaskSource(13, { repository: { nameWithOwner: "example/other" } }),
    ], "cursor-1"),
    timeline([subtaskSource(10), subtaskSource(14, { state: "MERGED", body: "ST-1 of #4", commits: { nodes: [{ commit: { oid: "a".repeat(40), statusCheckRollup: null } }] } })], null),
  ]);
  const head = "a".repeat(40);
  assert.deepEqual(await delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4), [
    {
      id: "PR_10", number: 10, url: "https://github.test/pull/10", title: "PR 10", body: "🔨 **Worker**\nST-2 of #4\nPart of #4", st: 2, state: "OPEN", head,
      mergeState: "CLEAN", closes: ["example/one#4"],
      checks: [
        { name: "Paseo review", app: "example-reviewer", result: "success", at: "2026-10-26T11:00:00Z" },
        { name: "pr-checks", app: "github-actions", result: "failure", at: "2026-10-26T10:00:00Z", skipped: true },
        { name: "lint", app: null, result: "pending", at: null },
        { name: "deploy", app: null, result: "failure", at: "2026-10-26T09:00:00Z" },
      ],
    },
    {
      id: "PR_14", number: 14, url: "https://github.test/pull/14", title: "PR 14", body: "ST-1 of #4", st: 1, state: "MERGED", head, mergeState: "CLEAN",
      closes: ["example/one#4"], checks: [],
    },
  ]);
  assert.deepEqual(graphql(), [
    { owner: "example", name: "one", number: 4, cursor: null }, { owner: "example", name: "one", number: 4, cursor: "cursor-1" },
  ]);
});

// The base branch of a stacked pull request (#stack-prs): the read gives it, so that YADA retargets the pull request after its base's merge.
test("readSubtaskPullRequests gives each pull request's base branch", async () => {
  const { fetch } = subtaskFetch([timeline([subtaskSource(10, { baseRefName: "yada/issue-3-st-1-x" })], null)]);
  const read = await delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4) as { base?: string }[];
  assert.equal(read[0].base, "yada/issue-3-st-1-x");
});

// The REST update of a stacked pull request's base (Book chapter 22, "The stack of a sub-issue"). GitHub refused the GraphQL update of
// the base, so the write is one PATCH of the pull request. The base is the configured base branch: two different names prove that the
// adapter adds no name of its own.
const retargetRest = (answer: () => Response | Promise<Response>) => {
  const requests: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return answer();
  }) as typeof fetch;
  return { requests, fetch };
};
const retargetOf = (fetch: typeof globalThis.fetch, base: string) => (github as Record<string, any>).retargetPullRequest(
  { ...connection, fetch }, "example/one", { pullRequestId: "PR_test05d0299", number: 9, base },
);

for (const base of ["trunk", "release/next"]) {
  test(`retargetPullRequest sends one REST PATCH of the addressed pull request with the base ${base}, and returns on GitHub's confirmation`, async () => {
    const fake = retargetRest(() => Response.json({ node_id: "PR_test05d0299", number: 9, base: { ref: base } }));
    assert.equal(await retargetOf(fake.fetch, base), undefined);
    assert.equal(fake.requests.length, 1);
    const [request] = fake.requests;
    assert.equal(request.method, "PATCH");
    assert.equal(request.url, "https://github.test/repos/example/one/pulls/9");
    assert.deepEqual(request.body, { base });
    assert.equal(request.headers.get("Authorization"), "bearer token");
    assert.equal(request.headers.get("Accept"), "application/vnd.github+json");
    assert.equal(request.headers.get("X-GitHub-Api-Version"), "2022-11-28");
    assert.equal(request.headers.get("Content-Type"), "application/json");
  });
}

test("retargetPullRequest fails on a refusal, a timeout, a malformed answer, or a wrong confirmation", async () => {
  const failing = (answer: () => Response | Promise<Response>) => retargetOf(retargetRest(answer).fetch, "trunk");
  await assert.rejects(failing(() => Response.json({ message: "Validation Failed" }, { status: 422 })),
    { message: "GitHub returned HTTP 422 for the base trunk of pull request example/one#9: Validation Failed" });
  await assert.rejects(failing(() => new Response("", { status: 502 })), { message: "GitHub returned HTTP 502 for the base trunk of pull request example/one#9." });
  const unconfirmed = { message: "GitHub did not confirm the base trunk of pull request example/one#9." };
  await assert.rejects(failing(() => new Response("not json", { status: 200 })), unconfirmed);
  await assert.rejects(failing(() => Response.json({})), unconfirmed);
  await assert.rejects(failing(() => Response.json({ node_id: "PR_test05d0299", number: 9, base: { ref: "release/next" } })), unconfirmed);
  await assert.rejects(failing(() => Response.json({ node_id: "PR_other", number: 9, base: { ref: "trunk" } })), unconfirmed);
  await assert.rejects(failing(() => Response.json({ node_id: "PR_test05d0299", number: 10, base: { ref: "trunk" } })), unconfirmed);
  await assert.rejects(failing(() => Response.json({ node_id: "PR_test05d0299", number: 9, base: "trunk" })), unconfirmed);
  // The deadline of every GitHub request applies: a request without its answer in time fails, and reports no success.
  const late = boundGitHub((async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }) as typeof fetch);
  await assert.rejects(retargetOf(late, "trunk"), { message: "GitHub did not answer within 30 s." });
});

test("the cost meter counts the retarget as one REST request and no GraphQL write", async () => {
  const fake = retargetRest(() => Response.json({ node_id: "PR_test05d0299", number: 9, base: { ref: "trunk" } }));
  const meter = github.meterGitHub(fake.fetch, connection.url);
  await retargetOf(meter.fetch, "trunk");
  assert.deepEqual(meter.cost(), { cost: 0, queries: 0, writes: 0, rest: 1, budget: null });
});

test("readSubtaskPullRequests finds a pull request without its lead by agent:subtask and Closes #N, or by its yada/issue-N- branch", async () => {
  const none = { pageInfo: { hasNextPage: false }, nodes: [] };
  const { fetch } = subtaskFetch([timeline([
    // PR #134 of #125 had agent:subtask, Closes #125, and its branch, and no lead line.
    subtaskSource(20, { body: "🔨 **Worker**\n\nCloses #4", headRefName: "yada/issue-4-st-5-auditor-outputs" }),
    subtaskSource(21, { body: "🔨 **Worker**\n\nCloses #4" }),
    subtaskSource(22, { body: "🔨 **Worker**\n\nThe brief of #4.", labels: none, closingIssuesReferences: none, headRefName: "yada/issue-4-st-3-x" }),
    subtaskSource(23, { body: "🔨 **Worker**\n\nThe brief of #4.", labels: none, closingIssuesReferences: none, headRefName: "yada/issue-4-fix" }),
    // None of the 3 facts.
    subtaskSource(24, { body: "🔨 **Worker**\n\nThe brief of #4.", closingIssuesReferences: none, headRefName: "yada/issue-45-st-1-x" }),
    subtaskSource(25, { body: "🔨 **Worker**\n\nCloses #4", labels: none }),
  ], null)], () => runsPage(subtaskRuns));
  const read = await delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4) as { number: number; st: unknown }[];
  assert.deepEqual(read.map(({ number, st }) => [number, st]), [[20, 5], [21, "brief"], [22, 3], [23, "brief"]]);
  const { fetch: broken } = subtaskFetch([timeline([subtaskSource(10, { headRefName: null })], null)]);
  await assert.rejects(delivery.readSubtaskPullRequests({ ...connection, fetch: broken }, "example/one", 4), { message: "Cannot read the subtask pull requests of issue example/one#4." });
});

// example-org/widget-app#1727: the timeline had no cross-reference of PR #1837 yet. The pass's branch list names it.
test("readSubtaskPullRequests reads each branch-matched pull request without a cross-reference by its number, after the cross-referenced ones", async () => {
  const read = delivery.readSubtaskPullRequests as unknown as (connection: github.GitHubConnection, repository: string, number: number, branched?: number[]) => Promise<{ number: number; st: unknown }[]>;
  const pull = (number: number, changes: Record<string, unknown> = {}) => Response.json({ data: { repository: { pullRequest: subtaskSource(number, changes).source } } });
  const lone = { body: "🔨 **Worker**\n\n## Summary", labels: { pageInfo: { hasNextPage: false }, nodes: [] }, closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] } };
  const { fetch, requests } = subtaskFetch([timeline([], null), pull(1837, { ...lone, headRefName: "yada/issue-4-st-1-credits-90s" })], () => runsPage(subtaskRuns));
  assert.deepEqual((await read({ ...connection, fetch }, "example/one", 4, [1837])).map(({ number, st }) => [number, st]), [[1837, 1]]);
  const posts = requests.filter(({ method }) => method === "POST");
  assert.deepEqual(posts.map(({ variables }) => variables), [{ owner: "example", name: "one", number: 4, cursor: null }, { owner: "example", name: "one", number: 1837 }]);
  // A cross-referenced pull request is not read again.
  const twice = subtaskFetch([timeline([subtaskSource(10)], null), pull(12, { ...lone, state: "MERGED", headRefName: "yada/issue-4-st-3-x" })], () => runsPage(subtaskRuns));
  assert.deepEqual((await read({ ...connection, fetch: twice.fetch }, "example/one", 4, [10, 12])).map(({ number, st }) => [number, st]), [[10, 2], [12, 3]]);
  assert.deepEqual(twice.graphql().map((variables) => (variables as { number: number }).number), [4, 12]);
  // A missing, another, or malformed pull request fails the read.
  for (const answer of [Response.json({ data: { repository: { pullRequest: null } } }), pull(1838), pull(1837, { headRefOid: null })]) {
    const broken = subtaskFetch([timeline([], null), answer], () => runsPage(subtaskRuns));
    await assert.rejects(read({ ...connection, fetch: broken.fetch }, "example/one", 4, [1837]), { message: "Cannot read the subtask pull requests of issue example/one#4." });
  }
});

test("readBranchPullRequests reads the head branches of the newest 100 open or merged pull requests in one request", async () => {
  const read = (github as unknown as { readBranchPullRequests: (connection: github.GitHubConnection, repository: string) => Promise<unknown> }).readBranchPullRequests;
  const answer = (nodes: unknown) => Response.json({ data: { repository: { pullRequests: { nodes } } } });
  const { fetch, requests, queries } = fakeFetch(answer([{ number: 1840, headRefName: "yada/issue-1728-st-1-x" }, { number: 1837, headRefName: "yada/issue-1727-st-1-credits-90s" }]));
  assert.deepEqual(await read({ ...connection, fetch }, "example/one"), [
    { number: 1840, branch: "yada/issue-1728-st-1-x" }, { number: 1837, branch: "yada/issue-1727-st-1-credits-90s" },
  ]);
  assert.deepEqual(requests.map(({ variables }) => variables), [{ owner: "example", name: "one" }]);
  assert.match(queries[0], /^\s*query BranchPullRequests\(.*\n\s*rateLimit \{[^\n]*\n.*\n\s*pullRequests\(states: \[OPEN, MERGED\], first: 100, orderBy: \{ field: CREATED_AT, direction: DESC \}\)/);
  for (const broken of [answer(null), answer([{ number: 1, headRefName: null }]), answer([{ number: "1", headRefName: "x" }]), Response.json({ data: { repository: null } })]) {
    const { fetch } = fakeFetch(broken);
    await assert.rejects(read({ ...connection, fetch }, "example/one"), { message: "Cannot read the pull requests of example/one." });
  }
});

test("readSubtaskPullRequests fails on an incomplete or malformed read instead of returning fewer pull requests", async () => {
  const message = "Cannot read the subtask pull requests of issue example/one#4.";
  const more = { pageInfo: { hasNextPage: true }, nodes: [] };
  for (const response of [
    Response.json({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } } }),
    timeline([subtaskSource(10, { labels: more })], null),
    timeline([subtaskSource(10, { closingIssuesReferences: more })], null),
    timeline([subtaskSource(10, { commits: { nodes: [{ commit: { oid: "b".repeat(40), statusCheckRollup: null } }] } })], null),
    timeline([subtaskSource(10, { state: "DRAFT" })], null),
    timeline([subtaskSource(10, { mergeStateStatus: null })], null),
    timeline([{ source: null }], null),
    Response.json({ data: { repository: { issue: null } } }),
  ]) {
    const { fetch } = subtaskFetch([response]);
    await assert.rejects(delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4), { message });
  }
});

// demo-org/sample-app#5562: the merged PR #5564 had 105 check contexts on its head, and each pass failed on the "incomplete" read.
test("readSubtaskPullRequests reads every page of an open head's check contexts, and no context of a closed or merged one", async () => {
  const head = "a".repeat(40);
  const rollup = (contexts: unknown) => ({ commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] } });
  const first = { pageInfo: { hasNextPage: true, endCursor: "ctx-1" }, nodes: [{ __typename: "CheckRun" }] };
  const second = Response.json({ data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: "ctx-2" }, nodes: [
    { __typename: "StatusContext", context: "deploy", state: "SUCCESS", createdAt: "2026-10-26T09:00:00Z" },
  ] } } } } } });
  const merged = rollup({ pageInfo: { hasNextPage: true }, nodes: [] });
  const { fetch, graphql } = subtaskFetch([
    timeline([subtaskSource(10, rollup(first)), subtaskSource(14, { state: "MERGED", body: "ST-1 of #4", ...merged })], null), second,
  ]);
  const read = await delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4) as { number: number; checks: { name: string }[] }[];
  assert.deepEqual(read.map(({ number, checks }) => [number, checks.map(({ name }) => name)]), [[10, ["Paseo review", "pr-checks", "lint", "deploy"]], [14, []]]);
  assert.deepEqual(graphql(), [{ owner: "example", name: "one", number: 4, cursor: null }, { owner: "example", name: "one", oid: head, cursor: "ctx-1" }]);
  // An open head whose next page has no cursor, or a malformed next page, fails the read.
  for (const pages of [[timeline([subtaskSource(10, rollup({ pageInfo: { hasNextPage: true }, nodes: [] }))], null)],
    [timeline([subtaskSource(10, rollup(first))], null), Response.json({ data: { repository: { object: null } } })]]) {
    const broken = subtaskFetch(pages);
    await assert.rejects(delivery.readSubtaskPullRequests({ ...connection, fetch: broken.fetch }, "example/one", 4), { message: "Cannot read the subtask pull requests of issue example/one#4." });
  }
});

// GitHub's GraphQL API gives a check run of another GitHub App without its app to an app's token: YADA reads as the author app, and
// the Paseo review check comes from the reviewer app (example-org/automation PR #44). Its REST API gives the app.
test("readSubtaskPullRequests reads the check runs of an open pull request's head through REST, with the app that GraphQL hides", async () => {
  const hidden = { commits: { nodes: [{ commit: { oid: subtaskHead, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [
    { __typename: "CheckRun", name: "Paseo review", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-26T11:00:00Z", checkSuite: { app: null } },
    { __typename: "CheckRun", name: "stale", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-10-26T08:00:00Z", checkSuite: { app: null } },
    { __typename: "StatusContext", context: "deploy", state: "SUCCESS", createdAt: "2026-10-26T09:00:00Z" },
  ] } } } }] } };
  const { fetch, requests } = subtaskFetch([timeline([subtaskSource(10, hidden), subtaskSource(14, { ...hidden, state: "MERGED", body: "ST-1 of #4" })], null)],
    (url) => url === checkRunsUrl(1) ? runsPage([restRun("Paseo review")]) : new Response("Not Found", { status: 404 }));
  const read = await delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4) as { number: number; checks: HeadCheck[] }[];
  // The check runs come only from REST, and the commit statuses from GraphQL. A closed or merged pull request has no checks.
  assert.deepEqual(read.map(({ number, checks }) => [number, checks]), [
    [10, [
      { name: "Paseo review", app: "example-reviewer", result: "success", at: "2026-10-26T11:00:00Z" },
      { name: "deploy", app: null, result: "success", at: "2026-10-26T09:00:00Z" },
    ]],
    [14, []],
  ]);
  // The merge rule finds the Paseo review check of the reviewer app.
  assert.equal(headCheck(read[0].checks, "Paseo review", "example-reviewer"), "success");
  assert.deepEqual(requests.slice(1), [{ method: "GET", url: checkRunsUrl(1), authorization: "bearer token" }]);
});

test("readSubtaskPullRequests reads every page of a head's REST check runs, 100 per page", async () => {
  const many = Array.from({ length: 100 }, (_, index) => restRun(`check ${index}`, { app: { id: 15368, slug: "github-actions" } }));
  const { fetch, requests } = subtaskFetch([timeline([subtaskSource(10)], null)], (url) =>
    url === checkRunsUrl(1) ? runsPage(many, 101) : url === checkRunsUrl(2) ? runsPage([restRun("Paseo review")], 101) : new Response("Not Found", { status: 404 }));
  const [read] = await delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4) as { checks: HeadCheck[] }[];
  assert.equal(read.checks.length, 102);
  assert.deepEqual(read.checks.slice(99), [
    { name: "check 99", app: "github-actions", result: "success", at: "2026-10-26T11:00:00Z" },
    { name: "Paseo review", app: "example-reviewer", result: "success", at: "2026-10-26T11:00:00Z" },
    { name: "deploy", app: null, result: "failure", at: "2026-10-26T09:00:00Z" },
  ]);
  assert.deepEqual(requests.filter(({ method }) => method === "GET").map(({ url }) => url), [checkRunsUrl(1), checkRunsUrl(2)]);
});

test("readSubtaskPullRequests fails closed on a failed, incomplete, or malformed REST read of the check runs", async () => {
  const message = "Cannot read the subtask pull requests of issue example/one#4.";
  const pages = (first: () => Response, second: () => Response = () => new Response("Not Found", { status: 404 })) =>
    (url: string) => url === checkRunsUrl(1) ? first() : url === checkRunsUrl(2) ? second() : new Response("Not Found", { status: 404 });
  const full = Array.from({ length: 100 }, (_, index) => restRun(`check ${index}`));
  for (const [rest, reason] of [
    [pages(() => new Response("Bad Gateway", { status: 502 })), "GitHub returned HTTP 502."],
    [pages(() => new Response("not JSON")), message],
    [pages(() => Response.json(null)), message],
    [pages(() => Response.json({ check_runs: [] })), message],
    [pages(() => Response.json({ total_count: 1, check_runs: null })), message],
    [pages(() => runsPage([restRun("Paseo review", { app: { slug: 7 } })])), message],
    [pages(() => runsPage([restRun("Paseo review", { head_sha: "b".repeat(40) })])), message],
    [pages(() => runsPage([restRun("Paseo review", { status: null })])), message],
    [pages(() => runsPage([restRun("Paseo review", { started_at: 5 })])), message],
    [pages(() => runsPage([null])), message],
    [pages(() => runsPage([], 1)), message],
    [pages(() => runsPage(full, 101), () => runsPage([restRun("Paseo review")], 102)), message],
    [pages(() => runsPage(full, 101), () => new Response("Bad Gateway", { status: 502 })), "GitHub returned HTTP 502."],
  ] as const) {
    const { fetch } = subtaskFetch([timeline([subtaskSource(10)], null)], rest);
    await assert.rejects(delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4), { message: reason });
  }
});

// The writes of a plan revision in hub mode's delivery (Book chapter 22). Looked up by name so that this file loads before they exist.
const revisionWrites = github as unknown as {
  closeIssueAsNotPlanned: (connection: github.GitHubConnection, id: string) => Promise<void>;
  updateIssueTitle: (connection: github.GitHubConnection, id: string, title: string) => Promise<void>;
};

test("closeIssueAsNotPlanned and updateIssueTitle resolve only when GitHub confirms the same issue closed as not planned, or with that title", async () => {
  const closed = (issue: unknown) => Response.json({ data: { closeIssue: { issue } } });
  const fake = fakeFetch(closed({ id: "I_12", state: "CLOSED", stateReason: "NOT_PLANNED" }));
  await revisionWrites.closeIssueAsNotPlanned({ ...connection, fetch: fake.fetch }, "I_12");
  assert.deepEqual(fake.requests[0].variables, { id: "I_12" });
  assert.match(fake.queries[0], /^\s*mutation CloseIssueNotPlanned\(.*\n\s*closeIssue\(input: \{ issueId: \$id, stateReason: NOT_PLANNED \}\)/);
  for (const issue of [{ id: "I_12", state: "CLOSED", stateReason: "COMPLETED" }, { id: "I_13", state: "CLOSED", stateReason: "NOT_PLANNED" }, null]) {
    await assert.rejects(revisionWrites.closeIssueAsNotPlanned({ ...connection, fetch: fakeFetch(closed(issue)).fetch }, "I_12"),
      { message: "GitHub did not confirm the close of issue I_12 as not planned." });
  }
  const titled = (issue: unknown) => Response.json({ data: { updateIssue: { issue } } });
  const rename = fakeFetch(titled({ id: "I_11", title: "One / ST-1: New" }));
  await revisionWrites.updateIssueTitle({ ...connection, fetch: rename.fetch }, "I_11", "One / ST-1: New");
  assert.deepEqual(rename.requests[0].variables, { id: "I_11", title: "One / ST-1: New" });
  assert.match(rename.queries[0], /updateIssue\(input: \{ id: \$id, title: \$title \}\)/);
  for (const issue of [{ id: "I_11", title: "One / ST-1: Old" }, { id: "I_12", title: "One / ST-1: New" }, null]) {
    await assert.rejects(revisionWrites.updateIssueTitle({ ...connection, fetch: fakeFetch(titled(issue)).fetch }, "I_11", "One / ST-1: New"),
      { message: "GitHub did not confirm the title of issue I_11." });
  }
});

test("closePullRequest resolves only when GitHub confirms the same pull request closed (#522)", async () => {
  const { closePullRequest } = github as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>;
  const closed = (pullRequest: unknown) => Response.json({ data: { closePullRequest: { pullRequest } } });
  const fake = fakeFetch(closed({ id: "PR_12", state: "CLOSED" }));
  await closePullRequest({ ...connection, fetch: fake.fetch }, "PR_12");
  assert.deepEqual(fake.requests[0].variables, { id: "PR_12" });
  assert.match(fake.queries[0], /^\s*mutation ClosePullRequest\(.*\n\s*closePullRequest\(input: \{ pullRequestId: \$id \}\)/);
  for (const pullRequest of [{ id: "PR_12", state: "MERGED" }, { id: "PR_13", state: "CLOSED" }, null]) {
    await assert.rejects(closePullRequest({ ...connection, fetch: fakeFetch(closed(pullRequest)).fetch }, "PR_12"), { message: "GitHub did not confirm the close of pull request PR_12." });
  }
});

test("updateIssueBody and removeBlockedBy resolve only when GitHub confirms the same issue with that body, or both issues; the dry run's guard blocks both", async () => {
  const { removeBlockedBy, updateIssueBody } = github as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>;
  const described = (issue: unknown) => Response.json({ data: { updateIssue: { issue } } });
  const body = "<!-- yada-subtask:v2 {\"parent\":1,\"plan\":4002,\"st\":\"ST-1\"} -->\n### ST-1: One";
  const one = fakeFetch(described({ id: "I_11", body }));
  await updateIssueBody({ ...connection, fetch: one.fetch }, "I_11", body);
  assert.deepEqual(one.requests[0].variables, { id: "I_11", body });
  assert.match(one.queries[0], /^\s*mutation UpdateIssueBody\(/);
  assert.match(one.queries[0], /updateIssue\(input: \{ id: \$id, body: \$body \}\)/);
  for (const issue of [{ id: "I_11", body: "Other" }, { id: "I_12", body }, null]) {
    await assert.rejects(updateIssueBody({ ...connection, fetch: fakeFetch(described(issue)).fetch }, "I_11", body), { message: "GitHub did not confirm the body of issue I_11." });
  }
  const removed = (issue: unknown, blocking: unknown) => Response.json({ data: { removeBlockedBy: { issue: { id: issue }, blockingIssue: { id: blocking } } } });
  const two = fakeFetch(removed("I_11", "I_12"));
  await removeBlockedBy({ ...connection, fetch: two.fetch }, "I_11", "I_12");
  assert.deepEqual(two.requests[0].variables, { issueId: "I_11", blockingIssueId: "I_12" });
  assert.match(two.queries[0], /^\s*mutation RemoveBlockedBy\(/);
  assert.match(two.queries[0], /removeBlockedBy\(input: \{ issueId: \$issueId, blockingIssueId: \$blockingIssueId \}\)/);
  await assert.rejects(removeBlockedBy({ ...connection, fetch: fakeFetch(removed("I_11", "I_9")).fetch }, "I_11", "I_12"),
    { message: "GitHub did not confirm that I_12 no longer blocks I_11." });
  await assert.rejects(removeBlockedBy({ ...connection, fetch: fakeFetch(Response.json({ errors: [{ message: "denied" }] })).fetch }, "I_11", "I_12"), { message: "denied" });

  const blockedWrites: string[] = [];
  const guarded = { ...connection, fetch: readOnlyGitHub((() => { throw new Error("A guarded write was sent."); }) as typeof fetch, (write) => blockedWrites.push(write)) };
  await assert.rejects(updateIssueBody(guarded, "I_11", body));
  await assert.rejects(removeBlockedBy(guarded, "I_11", "I_12"));
  assert.deepEqual(blockedWrites, ["github mutation", "github mutation"]);
});

// The docs pull requests and the backlog issues of hub mode's flow (Book chapter 22). Looked up by name so that this file loads before
// they exist.
const backlog = github as unknown as {
  createLabeledIssue: (connection: github.GitHubConnection, repository: string, title: string, body: string, labels: readonly string[]) => Promise<unknown>;
};

test("readSubtaskPullRequests also reads the docs pull requests of an issue: labeled agent:docs, with a Documenter's lead for it", async () => {
  // Each closes no issue, so that agent:subtask alone does not tie it to #4.
  const docs = (number: number, body: string, label = "agent:docs") => subtaskSource(number, {
    body, labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: label }] }, closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
  });
  const { fetch } = subtaskFetch([timeline([
    docs(20, "📚 **Documenter**\nDocs for #4"), docs(21, "📚 **Documenter**\nDocs consistency, found while documenting #4"),
    docs(22, "📚 **Documenter**\nDocs for #4", "agent:subtask"), docs(23, "📚 **Documenter**\nDocs for #45"), docs(24, "ST-2 of #4"),
  ], null)]);
  const read = await delivery.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4) as { number: number; st: unknown }[];
  assert.deepEqual(read.map(({ number, st }) => [number, st]), [[20, "docs"], [21, "docs"]]);
});

test("createLabeledIssue opens an issue with its labels in one mutation after reading the repository's and the labels' IDs", async () => {
  const label = (id: string | null) => Response.json({ data: { repository: { label: id === null ? null : { id } } } });
  const created = (issue: unknown) => Response.json({ data: { createIssue: { issue } } });
  const repositoryId = Response.json({ data: { repository: { id: "R_1" } } });
  const { fetch, requests, queries } = fakeFetch(repositoryId, label("LA_backlog"), label("LA_bug"),
    created({ id: "I_30", number: 30, url: "https://github.test/issues/30" }));
  assert.deepEqual(await backlog.createLabeledIssue({ ...connection, fetch }, "example/one", "[agent-review] Title", "Body", ["agent:backlog", "bug"]),
    { id: "I_30", number: 30, url: "https://github.test/issues/30" });
  assert.deepEqual(requests.map(({ variables }) => variables), [
    { owner: "example", name: "one" }, { owner: "example", name: "one", label: "agent:backlog" }, { owner: "example", name: "one", label: "bug" },
    { repositoryId: "R_1", title: "[agent-review] Title", body: "Body", labelIds: ["LA_backlog", "LA_bug"] },
  ]);
  assert.match(queries[3], /^\s*mutation CreateLabeledIssue\(.*\n\s*createIssue\(input: \{ repositoryId: \$repositoryId, title: \$title, body: \$body, labelIds: \$labelIds \}\)/);
  // A missing label creates nothing, and an issue that GitHub does not confirm fails.
  const missing = fakeFetch(Response.json({ data: { repository: { id: "R_1" } } }), label("LA_backlog"), label(null));
  await assert.rejects(backlog.createLabeledIssue({ ...connection, fetch: missing.fetch }, "example/one", "T", "B", ["agent:backlog", "bug"]),
    { message: "Repository example/one has no label bug." });
  assert.equal(missing.requests.length, 3);
  const unconfirmed = fakeFetch(Response.json({ data: { repository: { id: "R_1" } } }), label("LA_backlog"), created({ id: "I_30", number: 30 }));
  await assert.rejects(backlog.createLabeledIssue({ ...connection, fetch: unconfirmed.fetch }, "example/one", "T", "B", ["agent:backlog"]),
    { message: "GitHub did not confirm the new issue in example/one." });
});

// The GraphQL cost of a pass (#199 plan C-1). The meter wraps the connection's fetch and adds up what GitHub answers.
const graphqlUrl = "https://api.github.com/graphql";
const graphqlBody = (query: string) => JSON.stringify({ query, variables: {} });
const graphqlPost = (query: string): RequestInit => ({ method: "POST", body: graphqlBody(query) });
const rateHeaders = (remaining: number, limit: number, reset: number) => ({
  "x-ratelimit-remaining": String(remaining), "x-ratelimit-limit": String(limit), "x-ratelimit-reset": String(reset),
});

test("the meter adds up the rateLimit cost of the queries and keeps the lowest remaining with its limit and reset", async () => {
  const answers = [
    Response.json({ data: { viewer: { login: "a" }, rateLimit: { cost: 1, limit: 5000, remaining: 4200, resetAt: "2026-10-30T15:00:00Z" } } }),
    Response.json({ data: { node: null, rateLimit: { cost: 7, limit: 5000, remaining: 4100, resetAt: "2026-10-30T15:00:01Z" } } }),
    Response.json({ data: { node: null, rateLimit: { cost: 2, limit: 5000, remaining: 4150, resetAt: "2026-10-30T15:00:02Z" } } }),
  ];
  const meter = github.meterGitHub((async () => answers.shift()!) as typeof fetch, graphqlUrl);
  for (const name of ["Viewer", "BoardIssue", "Card"]) {
    const response = await meter.fetch(graphqlUrl, graphqlPost(`\n  query ${name} { viewer { login } }`));
    assert.equal(typeof (await response.json()).data, "object", "The caller still reads the whole answer.");
  }
  assert.deepEqual(meter.cost(), {
    cost: 10, queries: 3, writes: 0, rest: 0, budget: { remaining: 4100, limit: 5000, resetAt: "2026-10-30T15:00:01Z" },
  });
});

test("the meter counts mutations as writes and REST requests apart, and takes the budget from the headers of a GraphQL answer without rateLimit", async () => {
  const answers = [
    new Response(JSON.stringify({ data: { addComment: {} } }), { headers: rateHeaders(3000, 5000, 1793372400) }),
    // A REST answer gives the core limit in its headers, which is not the GraphQL budget.
    new Response("[]", { headers: rateHeaders(10, 5000, 1793372400) }),
    new Response(JSON.stringify({ data: { viewer: { login: "a" } } }), { headers: rateHeaders(2990, 5000, 1793372460) }),
  ];
  const meter = github.meterGitHub((async () => answers.shift()!) as typeof fetch, graphqlUrl);
  await meter.fetch(graphqlUrl, graphqlPost("\n  mutation AddComment($subjectId: ID!) { addComment { clientMutationId } }"));
  await meter.fetch("https://api.github.com/repos/o/r/commits/abc/check-runs?per_page=100&page=1", { method: "GET" });
  await meter.fetch(new URL(graphqlUrl), graphqlPost("query Viewer { viewer { login } }"));
  assert.deepEqual(meter.cost(), {
    cost: 0, queries: 1, writes: 1, rest: 1, budget: { remaining: 2990, limit: 5000, resetAt: "2026-10-30T15:01:00.000Z" },
  });
});

test("the meter counts a primary-limit error as cost 0 with remaining 0, and a failed or unreadable answer without a budget", async () => {
  const limited = new Response(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }), { headers: rateHeaders(0, 5000, 1793372400) });
  const answers: (() => Promise<Response>)[] = [
    async () => new Response("not json", { status: 502 }),
    async () => { throw new TypeError("fetch failed"); },
    async () => limited,
  ];
  const meter = github.meterGitHub((async () => answers.shift()!()) as typeof fetch, graphqlUrl);
  assert.equal((await meter.fetch(graphqlUrl, graphqlPost("query Viewer { viewer { login } }"))).status, 502);
  assert.deepEqual(meter.cost(), { cost: 0, queries: 1, writes: 0, rest: 0, budget: null });
  await assert.rejects(meter.fetch(graphqlUrl, graphqlPost("query Viewer { viewer { login } }")), /fetch failed/);
  const answer = await meter.fetch(graphqlUrl, graphqlPost("query Viewer { viewer { login } }"));
  assert.equal((await answer.json()).errors[0].type, "RATE_LIMITED");
  assert.deepEqual(meter.cost(), { cost: 0, queries: 3, writes: 0, rest: 0, budget: { remaining: 0, limit: 5000, resetAt: "2026-10-30T15:00:00.000Z" } });
});

test("the cost line gives the sums and the budget, or Remaining unknown without a GraphQL answer", () => {
  assert.equal(
    github.costLine({ cost: 12, queries: 9, writes: 2, rest: 1, budget: { remaining: 4100, limit: 5000, resetAt: "2026-10-30T15:00:01Z" } }),
    "yada-github: GraphQL cost 12 in 9 queries and 2 writes, 1 REST requests. Remaining 4100 of 5000 until 2026-10-30T15:00:01Z.",
  );
  assert.equal(
    github.costLine({ cost: 0, queries: 0, writes: 0, rest: 0, budget: null }),
    "yada-github: GraphQL cost 0 in 0 queries and 0 writes, 0 REST requests. Remaining unknown.",
  );
});

test("each query document of the GitHub adapter selects the rateLimit cost and budget, and no mutation does", async () => {
  const source = await (await import("node:fs/promises")).readFile(new URL("../src/github.ts", import.meta.url), "utf8");
  const documents = [...source.matchAll(/`(\s*(query|mutation) (\w+)[^`]*)`/g)].map(([, text, kind, name]) => ({ text, kind, name }));
  const queries = documents.filter((document) => document.kind === "query");
  assert.ok(queries.length >= 19, `Found only ${queries.length} query documents.`);
  for (const { text, name } of queries) {
    // The selection is a top-level field of the query: on the line right after the operation's opening brace.
    assert.match(text, /^\s*query \w+[^\n]*\{\n\s*rateLimit \{ cost limit remaining resetAt \}\n/, `query ${name}`);
  }
  for (const { text, name } of documents.filter((document) => document.kind === "mutation")) assert.doesNotMatch(text, /rateLimit/, `mutation ${name}`);
});

test("readBoard reads the board's workflows with their names and whether each is enabled (#330 C-6)", async () => {
  const { fetch, queries } = fakeFetch(boardPage([], "cursor-1"), boardPage([], null, statusField, { totalCount: 9, nodes: [] }));
  const read = await readBoard({ ...connection, fetch }, "example/one", 7);
  assert.match(queries[0], /workflows\(first: 20\) \{ totalCount nodes \{ name enabled \} \}/);
  // The first page gives the workflows, like the board's metadata.
  assert.deepEqual(read.workflows, boardWorkflows);

  for (const workflows of ["missing", null, { nodes: [] }, { totalCount: 1, nodes: [{ name: "Item closed" }] }, { totalCount: 1, nodes: [{ name: 7, enabled: true }] }, { totalCount: 1 }]) {
    const answer = workflows === "missing"
      ? Response.json({ data: { organization: { projectV2: { id: "board", statusField, items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } })
      : boardPage([], null, statusField, workflows);
    const malformed = fakeFetch(answer);
    await assert.rejects(readBoard({ ...connection, fetch: malformed.fetch }, "example/one", 7), { message: "Cannot read the workflows of board board." },
      JSON.stringify(workflows));
  }
});

// The old event shapes of three cards. example-org/widget-app#1715 after a resume: the board path showed the status events without the resume's
// move into Planned. example-org/widget-app#1977 on 2026-10-31: the board path showed the card in Planned without a status event.
// example-org/widget-app#1718 on 2026-10-31: the card was removed from Planned and set to Planned again, and the board path showed only the
// first move.
const resumed = (events: unknown[]) => issueNode(15, [{ board: "board", status: "Planned" }], events);
const beforeResume = [moved("Planned", "alex", "board", "2026-10-30T23:31:29Z"), moved("Blocked", "coordinator", "board", "2026-10-31T03:00:00Z")];
const afterResume = [...beforeResume, moved("Planned", "alex", "board", "2026-10-31T04:56:18Z")];
const readmission = (events: unknown[]) => issueNode(1718, [{ board: "board", status: "Planned", statusAt: "2026-10-31T09:11:35Z" }], events);
const firstAdmission = [moved("Planned", "alex", "board", "2026-10-30T23:31:33Z")];

// Admission by the column (#330 ST-4): the board read selects no status events, so the board path and the issue path give the same card
// from one query each, whatever events they show (example-org/widget-app#1715, #1718, #1977).
test("#313: a board read selects no status events and gives each card from one query, the card read gives the same card, and it moves to Done", async () => {
  for (const node of [resumed(beforeResume), issueNode(1977, [{ board: "board", status: "Planned" }], []), readmission(firstAdmission)]) {
    const { fetch, queries } = fakeFetch(boardPage([boardItemNode(node)], null));
    const read = await readBoard({ ...connection, fetch }, "example/one", 7);
    assert.equal(queries.length, 1, String(node.number));
    assert.doesNotMatch(queries[0], /PROJECT_V2_ITEM_STATUS_CHANGED_EVENT/);
    assert.ok(read.items.length === 1 && !("plannedBy" in read.items[0]) && !("plannedAt" in read.items[0]));
    const again = fakeFetch(card(node));
    assert.deepEqual(await readCard({ ...connection, fetch: again.fetch }, "example/one", node.number, "board"), read.items[0]);
  }
  const done = Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_board_15" } } } });
  const { fetch, queries } = fakeFetch(boardPage([boardItemNode(resumed(beforeResume))], null), card(resumed(afterResume)), done);
  const github = { ...connection, fetch };
  const read = await readBoard(github, "example/one", 7);
  const positions = read.items.map(({ issue, itemId, status }) => ({ issue, column: "Done" as const, itemId, status: status! }));
  const state = await runColumns(read.board, positions, "example/one", github);
  assert.deepEqual(state.results, [{ issue: 15, board: { from: "Planned", to: "Done", result: "moved" } }]);
  assert.match(queries[2], /mutation MoveCard\(/);
});

// The card archive of a closed issue (Book chapter 8). The functions load lazily, so that the tests can be committed before them.
const cardArchive = () => github as unknown as {
  archiveCard: (connection: github.GitHubConnection, card: Readonly<{ projectId: string; itemId: string }>) => Promise<void>;
  readSubIssues: (connection: github.GitHubConnection, repository: string, number: number) => Promise<readonly unknown[] | null>;
};
const archived = (id: unknown = "PVTI_board_4") => Response.json({ data: { archiveProjectV2Item: { item: { id } } } });

test("archiveCard archives the card through one mutation and checks that GitHub archived the same card", async () => {
  const { fetch, requests, queries } = fakeFetch(archived());
  await cardArchive().archiveCard({ ...connection, fetch }, { projectId: "board", itemId: "PVTI_board_4" });
  assert.deepEqual(requests, [{ url: "https://github.test/graphql", authorization: "bearer token", variables: { projectId: "board", itemId: "PVTI_board_4" } }]);
  assert.match(queries[0], /^\s*mutation ArchiveCard\(/);
  assert.match(queries[0], /archiveProjectV2Item\(input: \{ projectId: \$projectId, itemId: \$itemId \}\) \{\s*item \{ id \}/);
  assert.doesNotMatch(queries[0], /deleteProjectV2Item/);
});

test("archiveCard fails without the same card in GitHub's answer, and the dry run's guard sends it not", async () => {
  const card = { projectId: "board", itemId: "PVTI_board_4" };
  const cases: [Response, RegExp][] = [
    [archived("PVTI_other"), /^GitHub did not archive card PVTI_board_4 on board\.$/],
    [Response.json({ data: { archiveProjectV2Item: null } }), /^GitHub did not archive card PVTI_board_4 on board\.$/],
    [Response.json({ data: null, errors: [{ message: "Resource not accessible by integration" }] }), /^Resource not accessible by integration$/],
    [new Response("", { status: 403 }), /^GitHub returned HTTP 403\.$/],
  ];
  for (const [response, message] of cases) {
    await assert.rejects(cardArchive().archiveCard({ ...connection, fetch: fakeFetch(response).fetch }, card), { message });
  }
  const blockedWrites: string[] = [];
  const guarded = { ...connection, fetch: readOnlyGitHub((() => { throw new Error("A guarded write was sent."); }) as typeof fetch, (write) => blockedWrites.push(write)) };
  await assert.rejects(cardArchive().archiveCard(guarded, card));
  assert.deepEqual(blockedWrites, ["github mutation"]);
});

test("readSubIssues reads an issue's sub-issues also when the issue has no card on the board, and null when GitHub has more", async () => {
  const subIssues = { totalCount: 1, nodes: [subNode(72, "CLOSED", "COMPLETED")] };
  const { fetch, queries } = fakeFetch(card(issueNode(7, [], [], { subIssues, state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-03T10:00:00Z" })));
  const read = await cardArchive().readSubIssues({ ...connection, fetch }, "example/one", 7);
  assert.deepEqual(read?.map((sub) => (sub as { number: number }).number), [72]);
  assert.match(queries[0], /^\s*query Card\(/);
  const more = fakeFetch(card(issueNode(7, [], [], { subIssues: { totalCount: 51, nodes: [subNode(72)] } })));
  assert.equal(await cardArchive().readSubIssues({ ...connection, fetch: more.fetch }, "example/one", 7), null);
  await assert.rejects(cardArchive().readSubIssues({ ...connection, fetch: fakeFetch(Response.json({ data: { repository: { issue: null } } })).fetch }, "example/one", 7),
    { message: "Cannot read the sub-issues of issue example/one#7." });
});

// A pr-checks run that stays queued (#601): the read gives the head's branch, its commit's message and time, and, while a watched check
// has no run of its app on the head, the head's check suites, with checks: read alone.
const checkSuitesUrl = (page: number, head = subtaskHead) => `https://github.test/repos/example/one/commits/${head}/check-suites?per_page=100&page=${page}`;
const restSuite = (changes: Record<string, unknown> = {}) => ({
  id: 7, head_sha: subtaskHead, status: "queued", conclusion: null, latest_check_runs_count: 0, created_at: "2026-11-09T18:12:52Z", app: { id: 15368, slug: "github-actions" }, ...changes,
});
const suitesPage = (suites: unknown[], total = suites.length) => Response.json({ total_count: total, check_suites: suites });
const watched = { "pr-checks": "github-actions" };
const queuedSource = (changes: Record<string, unknown> = {}) => subtaskSource(10, {
  isCrossRepository: false,
  commits: { nodes: [{ commit: { oid: subtaskHead, message: "feat: part two\n\nBody.", committedDate: "2026-11-09T18:12:00Z", statusCheckRollup: null } }] },
  ...changes,
});
const queuedRead = delivery as unknown as {
  readSubtaskPullRequests: (connection: github.GitHubConnection, repository: string, number: number, branched?: readonly number[], watched?: Readonly<Record<string, string>>) => Promise<Record<string, unknown>[]>;
};

test("readSubtaskPullRequests reads the head's branch, commit message, and commit time, and its check suites while a watched check has no run of its app", async () => {
  const { fetch, requests } = subtaskFetch([timeline([queuedSource()], null)], (url) =>
    url === checkRunsUrl(1) ? runsPage([restRun("Paseo review")]) : url === checkSuitesUrl(1)
      ? suitesPage([restSuite(), restSuite({ id: 8, status: "completed", conclusion: "success", latest_check_runs_count: 1, app: { id: 10202, slug: "example-reviewer" } })])
      : new Response("Not Found", { status: 404 }));
  const [read] = await queuedRead.readSubtaskPullRequests({ ...connection, fetch }, "example/one", 4, [], watched);
  assert.equal(read.branch, "codex/pr-10");
  assert.equal(read.message, "feat: part two\n\nBody.");
  assert.equal(read.committedAt, "2026-11-09T18:12:00Z");
  assert.deepEqual(read.suites, [
    { app: "github-actions", status: "queued", runs: 0, at: "2026-11-09T18:12:52Z" },
    { app: "example-reviewer", status: "completed", runs: 1, at: "2026-11-09T18:12:52Z" },
  ]);
  assert.deepEqual(requests.filter(({ method }) => method === "GET").map(({ url }) => url), [checkRunsUrl(1), checkSuitesUrl(1)]);

  // With a run of each watched check from its app, or without a watched check, the read sends no suite read. A pull request from
  // another repository has no branch to push to.
  for (const [runs, watch] of [[[restRun("pr-checks", { app: { id: 15368, slug: "github-actions" } })], watched], [[restRun("Paseo review")], {}]] as const) {
    const quiet = subtaskFetch([timeline([queuedSource({ isCrossRepository: true })], null)], (url) => url === checkRunsUrl(1) ? runsPage([...runs]) : new Response("Not Found", { status: 404 }));
    const [other] = await queuedRead.readSubtaskPullRequests({ ...connection, fetch: quiet.fetch }, "example/one", 4, [], watch);
    assert.equal(other.branch, null);
    assert.equal(other.suites, undefined);
    assert.deepEqual(quiet.requests.filter(({ method }) => method === "GET").map(({ url }) => url), [checkRunsUrl(1)]);
  }

  // A failed, incomplete, or malformed suite read fails the read.
  for (const answer of [new Response("Forbidden", { status: 403 }), suitesPage([], 1), suitesPage([restSuite({ head_sha: "b".repeat(40) })]), suitesPage([restSuite({ latest_check_runs_count: "0" })])]) {
    const broken = subtaskFetch([timeline([queuedSource()], null)], (url) => url === checkRunsUrl(1) ? runsPage([]) : url === checkSuitesUrl(1) ? answer.clone() : new Response("Not Found", { status: 404 }));
    await assert.rejects(queuedRead.readSubtaskPullRequests({ ...connection, fetch: broken.fetch }, "example/one", 4, [], watched),
      { message: answer.status === 403 ? "GitHub returned HTTP 403." : "Cannot read the subtask pull requests of issue example/one#4." });
  }
});

test("readHeadChecks reads a head's check runs, and its check suites while a watched check has no run of its app", async () => {
  const reads = github as unknown as {
    readHeadChecks: (connection: github.GitHubConnection, repository: string, head: string, watched: Readonly<Record<string, string>>) => Promise<unknown>;
  };
  const { fetch, requests } = subtaskFetch([], (url) => url === checkRunsUrl(1) ? runsPage([restRun("Paseo review")]) : url === checkSuitesUrl(1) ? suitesPage([restSuite()]) : new Response("Not Found", { status: 404 }));
  assert.deepEqual(await reads.readHeadChecks({ ...connection, fetch }, "example/one", subtaskHead, watched), {
    checks: [{ name: "Paseo review", app: "example-reviewer", result: "success", at: "2026-10-26T11:00:00Z" }],
    suites: [{ app: "github-actions", status: "queued", runs: 0, at: "2026-11-09T18:12:52Z" }],
  });
  assert.deepEqual(requests.map(({ url }) => url), [checkRunsUrl(1), checkSuitesUrl(1)]);
  const done = subtaskFetch([], (url) => url === checkRunsUrl(1) ? runsPage([restRun("pr-checks", { app: { id: 15368, slug: "github-actions" } })]) : new Response("Not Found", { status: 404 }));
  assert.deepEqual(await reads.readHeadChecks({ ...connection, fetch: done.fetch }, "example/one", subtaskHead, watched), {
    checks: [{ name: "pr-checks", app: "github-actions", result: "success", at: "2026-10-26T11:00:00Z" }], suites: [],
  });
  await assert.rejects(reads.readHeadChecks({ ...connection, fetch: subtaskFetch([], () => new Response("Nope", { status: 500 })).fetch }, "example/one", subtaskHead, watched),
    { message: "GitHub returned HTTP 500." });
});

// A cancelled attempt has no result (#606): readHeadChecks marks a cancelled or stale check run, so an old attempt that GitHub
// cancelled does not count as the result of the check. Another completed run, also one that timed out, keeps its failure.
test("readHeadChecks marks a cancelled or stale check run, and keeps a timed-out run a failure", async () => {
  const reads = github as unknown as {
    readHeadChecks: (connection: github.GitHubConnection, repository: string, head: string, watched: Readonly<Record<string, string>>) => Promise<unknown>;
  };
  const app = { id: 15368, slug: "github-actions" };
  const runs = [restRun("pr-checks", { conclusion: "cancelled", app }), restRun("pr-checks", { conclusion: "stale", app }), restRun("pr-checks", { conclusion: "timed_out", app })];
  const { fetch } = subtaskFetch([], (url) => url === checkRunsUrl(1) ? runsPage(runs) : new Response("Not Found", { status: 404 }));
  const at = "2026-10-26T11:00:00Z";
  assert.deepEqual(await reads.readHeadChecks({ ...connection, fetch }, "example/one", subtaskHead, watched), {
    checks: [
      { name: "pr-checks", app: "github-actions", result: "failure", at, cancelled: true },
      { name: "pr-checks", app: "github-actions", result: "failure", at, cancelled: true },
      { name: "pr-checks", app: "github-actions", result: "failure", at },
    ],
    suites: [],
  });
});

// The human gates (Book chapter 22, "The human merge"): a skipped or neutral run passes, as merge-check counts it. readHeadChecks
// marks it, and its result stays failure, so the rules that need a success of a required check stay as before.
test("readHeadChecks marks a skipped or neutral check run, whose result stays failure", async () => {
  const reads = github as unknown as {
    readHeadChecks: (connection: github.GitHubConnection, repository: string, head: string, watched: Readonly<Record<string, string>>) => Promise<unknown>;
  };
  const app = { id: 15368, slug: "github-actions" };
  const runs = [restRun("Pyright (ti-engine)", { conclusion: "skipped", app }), restRun("pr-checks", { conclusion: "neutral", app }), restRun("lint", { status: "in_progress", conclusion: null, app })];
  const { fetch } = subtaskFetch([], (url) => url === checkRunsUrl(1) ? runsPage(runs) : new Response("Not Found", { status: 404 }));
  const at = "2026-10-26T11:00:00Z";
  assert.deepEqual(await reads.readHeadChecks({ ...connection, fetch }, "example/one", subtaskHead, watched), {
    checks: [
      { name: "Pyright (ti-engine)", app: "github-actions", result: "failure", at, skipped: true },
      { name: "pr-checks", app: "github-actions", result: "failure", at, skipped: true },
      { name: "lint", app: "github-actions", result: "pending", at },
    ],
    suites: [],
  });
});

test("pushEmptyCommit adds one commit with the head's tree on top of the head, and moves the branch to it only as a fast-forward", async () => {
  const writes = github as unknown as {
    pushEmptyCommit: (connection: github.GitHubConnection, repository: string, push: Readonly<{ branch: string; head: string; message: string }>) => Promise<string>;
  };
  const created = "c".repeat(40);
  const requests: { method: string; url: string; body: unknown }[] = [];
  const answers: Response[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("Authorization"), "bearer token");
    requests.push({ method: String(init?.method), url: String(url), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return answers.shift()!;
  }) as typeof globalThis.fetch;
  const ok = () => [
    Response.json({ sha: subtaskHead, tree: { sha: "d".repeat(40) } }), Response.json({ sha: created }, { status: 201 }), Response.json({ ref: "refs/heads/yada/issue-4-st-2", object: { sha: created } }),
  ];
  answers.push(...ok());
  const push = { branch: "yada/issue-4-st-2", head: subtaskHead, message: "ci: run pr-checks again" };
  assert.equal(await writes.pushEmptyCommit({ ...connection, fetch }, "example/one", push), created);
  assert.deepEqual(requests, [
    { method: "GET", url: `https://github.test/repos/example/one/git/commits/${subtaskHead}`, body: undefined },
    { method: "POST", url: "https://github.test/repos/example/one/git/commits", body: { message: "ci: run pr-checks again", tree: "d".repeat(40), parents: [subtaskHead] } },
    { method: "PATCH", url: "https://github.test/repos/example/one/git/refs/heads/yada/issue-4-st-2", body: { sha: created, force: false } },
  ]);
  // GitHub refuses a branch that moved: the ref update is no fast-forward then.
  answers.push(...ok().slice(0, 2), Response.json({ message: "Update is not a fast forward" }, { status: 422 }));
  await assert.rejects(writes.pushEmptyCommit({ ...connection, fetch }, "example/one", push),
    { message: "GitHub returned HTTP 422 for the branch yada/issue-4-st-2 of example/one: Update is not a fast forward" });
  answers.push(Response.json({ sha: subtaskHead }));
  await assert.rejects(writes.pushEmptyCommit({ ...connection, fetch }, "example/one", push), { message: `Cannot read the commit ${subtaskHead} of example/one.` });
});

// A live run on a host that sleeps and changes its network: one GitHub request got no answer, and the pass waited 840 s for its limit.
const boundGitHub = (github as unknown as {
  boundGitHub: (send: typeof fetch, limitMs?: number, timeout?: (ms: number) => AbortSignal) => typeof fetch;
}).boundGitHub;
const timedOut = () => AbortSignal.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

test("a bound GitHub request gives the answer that came in time, with its status, headers, and whole body", async () => {
  const signals: unknown[] = [];
  const answers = [
    new Response(JSON.stringify({ data: { viewer: { login: "a" } } }), { status: 200, headers: { "x-ratelimit-remaining": "4999" } }),
    new Response(null, { status: 204 }), new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }),
  ];
  const limits: number[] = [];
  const bound = boundGitHub((async (_url: unknown, init?: RequestInit) => { signals.push(init?.signal); return answers.shift()!; }) as typeof fetch, 30_000,
    (ms) => { limits.push(ms); return new AbortController().signal; });
  const first = await bound(connection.url, { method: "POST", body: "{}" });
  assert.deepEqual([first.status, first.headers.get("x-ratelimit-remaining"), await first.json()], [200, "4999", { data: { viewer: { login: "a" } } }]);
  const empty = await bound(connection.url, { method: "POST" });
  assert.deepEqual([empty.status, await empty.text()], [204, ""]);
  const failed = await bound(connection.url, { method: "GET" });
  assert.deepEqual([failed.status, failed.ok, await failed.text()], [502, false, "Bad Gateway"]);
  // Each request has its own signal of the limit.
  assert.deepEqual(limits, [30_000, 30_000, 30_000]);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});

test("a bound GitHub request without an answer, or without its whole body, within the limit fails with the limit in seconds", async () => {
  const message = "GitHub did not answer within 30 s.";
  // No answer: the request ends when its signal does.
  const silent = (async (_url: unknown, init?: RequestInit) => { throw init!.signal!.reason; }) as typeof fetch;
  await assert.rejects(boundGitHub(silent, 30_000, timedOut)(connection.url, { method: "POST" }), { message });
  // An answer whose body stops: the read of the body ends with the signal's error.
  const stalled = (async () => new Response(new ReadableStream({ pull() { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); } }))) as typeof fetch;
  await assert.rejects(boundGitHub(stalled, 30_000, () => new AbortController().signal)(connection.url, { method: "POST" }), { message });
  // Another error stays as it is.
  const refused = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await assert.rejects(boundGitHub(refused, 30_000, () => new AbortController().signal)(connection.url, { method: "POST" }), { name: "TypeError", message: "fetch failed" });
  // The default limit is requestLimitMs, 30 seconds.
  assert.equal((github as unknown as { requestLimitMs: number }).requestLimitMs, 30_000);
});
