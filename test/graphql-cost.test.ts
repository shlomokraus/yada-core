import assert from "node:assert/strict";
import test from "node:test";
import * as github from "../src/github.ts";
import type { GitHubConnection } from "../src/github.ts";
import * as startup from "../src/startup.ts";
import type { BoardItem } from "../src/startup.ts";
import { queryCost } from "./graphql-cost.ts";

const { meterGitHub, readBoard, readBranchPullRequests, readChangeKeys, readIssueFacts, readIssuesComments } = github;
const { queryCostLines } = github as Record<string, any>;
const { deepCards } = startup as Record<string, any>;

// The GraphQL cost of a pass (#391): GitHub prices a query by the page sizes that it asks for, so a card that is not admitted costs
// nothing, and a pass without a change pays only for its cheap reads.

const graphqlUrl = "https://github.test/graphql";
type Sent = { name: string; query: string; variables: Record<string, any> };

// A GitHub fake that answers each request from answer, and lists each request with its operation name.
function fakeGitHub(answer: (sent: Sent) => unknown) {
  const sent: Sent[] = [];
  const fetch = async (_: unknown, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const request = { name: /^\s*(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "", query, variables };
    sent.push(request);
    return Response.json(answer(request));
  };
  return { connection: { url: graphqlUrl, token: "token", fetch: fetch as typeof globalThis.fetch } as GitHubConnection, sent };
}

const statusField = { id: "status-field", options: [{ id: "o-planned", name: "Planned" }, { id: "o-done", name: "Done" }] };
const workflows = { totalCount: 0, nodes: [] };
// A card of the cheap list, and the same card with its deep facts as BoardItems gives it.
const listCard = (number: number, status: string | null, parent: number | null = null) => ({
  id: `PVTI_${number}`, isArchived: false, status: status === null ? null : { name: status },
  content: { __typename: "Issue", repository: { nameWithOwner: "example/one" }, id: `I_${number}`, number, state: "OPEN", stateReason: null, closedAt: null, parent: parent === null ? null : { number: parent } },
});
const deepCard = (number: number, status: string | null, parent: number | null = null) => {
  const card = listCard(number, status, parent);
  return {
    ...card, fieldValues: { nodes: [{ name: status, field: { name: "Status" } }, { name: "codex", field: { name: "Agent" } }] },
    content: {
      ...card.content, labels: { totalCount: 1, nodes: [{ name: "agent:worker" }] }, labelEvents: { pageInfo: { hasNextPage: false }, nodes: [] },
      subIssues: { totalCount: 0, nodes: [] }, blockedBy: { totalCount: 0, nodes: [] },
      projectItems: { totalCount: 1, nodes: [{ id: card.id, project: { id: "board" } }] },
    },
  };
};
// The board's pages of 100 cards, and the deep cards by their item IDs.
function boardGitHub(cards: number, admitted: readonly number[] = []) {
  const list = Array.from({ length: cards }, (_, index) => listCard(index + 1, admitted.includes(index + 1) ? "Planned" : index % 2 === 0 ? null : "Done"));
  return fakeGitHub(({ name, variables }) => {
    if (name === "BoardItems") {
      return { data: { nodes: variables.ids.map((id: string) => { const number = Number(id.replace("PVTI_", "")); return deepCard(number, "Planned"); }) } };
    }
    const start = variables.after === null ? 0 : Number(variables.after);
    const more = start + 100 < list.length;
    return { data: { organization: { projectV2: { id: "board", statusField, workflows, items: {
      pageInfo: { hasNextPage: more, endCursor: more ? String(start + 100) : null }, nodes: list.slice(start, start + 100),
    } } } } };
  });
}

test("a board with 100 cards that are not admitted sends the same requests as an empty board, and so costs the same", async () => {
  const empty = boardGitHub(0);
  const full = boardGitHub(100);
  const read = await readBoard(full.connection, "example/one", 7, [], (cards) => deepCards(cards));
  await readBoard(empty.connection, "example/one", 7, [], (cards) => deepCards(cards));
  assert.deepEqual(full.sent, empty.sent);
  assert.deepEqual(full.sent.map(({ name }) => name), ["Board"]);
  assert.equal(queryCost(full.sent[0].query, full.sent[0].variables), 1);
  // Each card is on the list with its Status, state, and parent, and without its deep facts.
  assert.equal(read.items.length, 100);
  assert.deepEqual(read.items[1], {
    issue: 2, issueId: "I_2", itemId: "PVTI_2", state: "OPEN", stateReason: null, closedAt: null, status: "Done",
    labels: null, labelChanges: null, parent: null, subIssues: null, blockedBy: null,
  });
});

test("only the admitted cards and their children get their deep facts, in one BoardItems read per 100 of them", async () => {
  const github = boardGitHub(250, [3, 150]);
  const read = await readBoard(github.connection, "example/one", 7, [], (cards) => new Set([...deepCards(cards), "PVTI_7"]));
  assert.deepEqual(github.sent.map(({ name }) => name), ["Board", "Board", "Board", "BoardItems"]);
  assert.deepEqual(github.sent[3].variables, { ids: ["PVTI_3", "PVTI_7", "PVTI_150"] });
  assert.deepEqual(read.items.map((item) => item.issue), Array.from({ length: 250 }, (_, index) => index + 1));
  const admitted = read.items.find((item) => item.issue === 3)!;
  assert.deepEqual([admitted.labels, admitted.subIssues, admitted.blockedBy, admitted.fields], [["agent:worker"], [], [], { Agent: "codex" }]);
  assert.equal(read.items.find((item) => item.issue === 4)!.labels, null);
  // A node of another item fails the read.
  const lost = fakeGitHub(({ name }) => name === "BoardItems" ? { data: { nodes: [null] } }
    : { data: { organization: { projectV2: { id: "board", statusField, workflows, items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [listCard(3, "Planned")] } } } } });
  await assert.rejects(readBoard(lost.connection, "example/one", 7, [], (cards) => deepCards(cards)), /Cannot read the card of issue #3 from the board/);
});

test("deepCards names the admitted cards, the cards whose parent is admitted, and the extra issues, and no other card", () => {
  const card = (issue: number, status: string | null, parent: number | null = null): BoardItem => ({
    issue, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, state: "OPEN", stateReason: null, closedAt: null, status,
    labels: null, labelChanges: null, parent, subIssues: null, blockedBy: null,
  });
  const cards = [card(1, "Planned"), card(2, "In work"), card(3, "Stuck"), card(4, "Blocked"), card(5, null, 1), card(6, "Done"), card(7, null), card(8, "Done", 6), card(9, "Backlog")];
  assert.deepEqual([...deepCards(cards, [6])].sort(), ["PVTI_1", "PVTI_2", "PVTI_3", "PVTI_4", "PVTI_5", "PVTI_6"]);
  assert.deepEqual([...deepCards(cards.slice(5))], []);
});

test("a pass with 30 admitted issues and no change costs at most 50 points: the board list, the deep cards, the key probe, the branch list, and the audit comments", async () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ issue: index + 1, issueId: `I_${index + 1}` }));
  const capture = fakeGitHub(() => ({}));
  const board = boardGitHub(400, Array.from({ length: 30 }, (_, index) => index * 2 + 1));
  await readBoard(board.connection, "example/one", 7, [], (cards) => deepCards(cards)).catch(() => {});
  // The probe reads the keys of the admitted issues and of their sub-issues, and the audit stage the comments of up to 100 closed issues.
  await readChangeKeys(capture.connection, "example/one", ids(60)).catch(() => {});
  await readBranchPullRequests(capture.connection, "example/one").catch(() => {});
  await readIssuesComments(capture.connection, "example/one", ids(100)).catch(() => {});
  const costs = [...board.sent, ...capture.sent].map(({ name, query, variables }) => ({ name, cost: queryCost(query, variables) }));
  assert.deepEqual(costs.map(({ name }) => name), ["Board", "Board", "Board", "Board", "BoardItems", "ChangeKeys", "BranchPullRequests", "IssuesComments"]);
  const total = costs.reduce((sum, { cost }) => sum + cost, 0);
  assert.ok(total <= 50, `The pass costs ${total} points: ${JSON.stringify(costs)}`);
});

test("the same pass with no change costs less than 20 points, the target of #391", async () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ issue: index + 1, issueId: `I_${index + 1}` }));
  const capture = fakeGitHub(() => ({}));
  const board = boardGitHub(400, Array.from({ length: 30 }, (_, index) => index * 2 + 1));
  await readBoard(board.connection, "example/one", 7, [], (cards) => deepCards(cards)).catch(() => {});
  await readChangeKeys(capture.connection, "example/one", ids(60)).catch(() => {});
  await readBranchPullRequests(capture.connection, "example/one").catch(() => {});
  await readIssuesComments(capture.connection, "example/one", ids(100)).catch(() => {});
  const costs = [...board.sent, ...capture.sent].map(({ name, query, variables }) => ({ name, cost: queryCost(query, variables) }));
  const total = costs.reduce((sum, { cost }) => sum + cost, 0);
  assert.ok(total < 20, `The pass costs ${total} points: ${JSON.stringify(costs)}`);
});

// A board with excluded projects (Widget's): the cheap list also gives each issue's first project items by project ID (#391 review).
function excludedBoard(cards: readonly Readonly<{ number: number; status: string | null; projects: readonly string[]; total?: number }>[]) {
  const list = cards.map(({ number, status, projects, total }) => {
    const card = listCard(number, status);
    const nodes = ["board", ...projects].map((id) => ({ project: { id } }));
    return { ...card, content: { ...card.content, projectItems: { totalCount: total ?? nodes.length, nodes } } };
  });
  return fakeGitHub(({ name, variables }) => {
    if (name === "BoardItems") {
      return { data: { nodes: variables.ids.map((id: string) => {
        const { number, status, projects } = cards.find((card) => `PVTI_${card.number}` === id)!;
        const node = deepCard(number, status);
        const items = [{ id, project: { id: "board" } }, ...projects.map((project) => ({ id: `PVTI_${project}_${number}`, project: { id: project } }))];
        return { ...node, content: { ...node.content, projectItems: { totalCount: items.length, nodes: items } } };
      }) } };
    }
    return { data: { organization: { projectV2: { id: "board", statusField, workflows, items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: list } } } } };
  });
}

test("on a board with excluded projects, a Done card that also belongs to one stops the board read, as before the cheap list", async () => {
  const stopped = excludedBoard([{ number: 3, status: "Planned", projects: [] }, { number: 8, status: "Done", projects: ["other-board"] }]);
  await assert.rejects(readBoard(stopped.connection, "example/one", 7, ["other-board"], (cards) => deepCards(cards)), /Issue #8 belongs to an excluded project/);
  assert.deepEqual(stopped.sent.map(({ name }) => name), ["Board", "BoardItems"]);
  assert.deepEqual(stopped.sent[1].variables, { ids: ["PVTI_3", "PVTI_8"] });
  // The list page asks for the project items, and still costs 1 point.
  assert.match(stopped.sent[0].query, /projectItems\(first: 10, includeArchived: false\) \{ totalCount nodes \{ project \{ id \} \} \}/);
  assert.equal(queryCost(stopped.sent[0].query, stopped.sent[0].variables), 1);
  // A card of another project that is not excluded gets no deep read, and a card with more project items than the list shows does.
  const clean = excludedBoard([{ number: 8, status: "Done", projects: ["other"] }, { number: 9, status: null, projects: [], total: 11 }]);
  const read = await readBoard(clean.connection, "example/one", 7, ["other-board"], (cards) => deepCards(cards));
  assert.deepEqual(clean.sent.map(({ name }) => name), ["Board", "BoardItems"]);
  assert.deepEqual(clean.sent[1].variables, { ids: ["PVTI_9"] });
  assert.deepEqual(read.items.map((item) => [item.issue, item.labels]), [[8, null], [9, ["agent:worker"]]]);
  // A board without excluded projects asks for no project items in its list.
  const plain = boardGitHub(1);
  await readBoard(plain.connection, "example/one", 7, [], (cards) => deepCards(cards));
  assert.doesNotMatch(plain.sent[0].query, /projectItems/);
});

test("one role facts read of an issue costs at most 15 points", async () => {
  const capture = fakeGitHub(() => ({}));
  await readIssueFacts(capture.connection, "example/one", 1).catch(() => {});
  assert.ok(queryCost(capture.sent[0].query, capture.sent[0].variables) <= 15);
});

// #405: the pull requests of a role facts read ask for no edit history of their comments, so each read costs 1 point, not 11.
test("one role facts read of an issue, and a read of a pull request by number, cost 1 point each (#405)", async () => {
  const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  const capture = fakeGitHub(({ name }) => name === "RoleFacts"
    ? { data: { repository: { issue: { number: 1, url: "u", title: "t", body: "b", author: null, comments: empty, references: empty } } } } : {});
  await readIssueFacts(capture.connection, "example/one", 1, [5]).catch(() => {});
  assert.deepEqual(capture.sent.map(({ name }) => name), ["RoleFacts", "RolePullRequest"]);
  for (const { name, query, variables } of capture.sent) assert.equal(queryCost(query, variables), 1, name);
  // GitHub rejects a document with a fragment that it does not use.
  for (const { name, query } of capture.sent) {
    for (const [, fragment] of query.matchAll(/fragment (\w+) on/g)) assert.match(query, new RegExp(`\\.\\.\\.${fragment}\\b`), `${name}: ${fragment}`);
  }
});

test("the cost rule prices the nested pages of a query, its fragments, and nodes(ids:)", () => {
  assert.equal(queryCost("query A { viewer { login } }"), 1);
  assert.equal(queryCost("query A($o: String!) { repository(owner: $o) { issues(first: 100) { nodes { labels(first: 50) { nodes { name } } comments(first: 100) { nodes { ...C } } } } } }\nfragment C on IssueComment { edits: userContentEdits(last: 1) { nodes { diff } } }"), 102);
  assert.equal(queryCost("query A($ids: [ID!]!) { nodes(ids: $ids) { ... on Issue { comments(first: 100) { nodes { id } } } } }", { ids: Array(250).fill("I") }), 3);
  assert.equal(queryCost("query A($n: Int!) { search(first: $n) { nodes { id } } }", { n: 10 }), 1);
});

test("the meter gives the cost of each query by name, and the pass log names them, with one incident line over 50 points", async () => {
  const costs = [3, 40, 2, 9];
  const meter = meterGitHub((async () => Response.json({ data: { rateLimit: { cost: costs.shift(), limit: 5000, remaining: 4000, resetAt: "2026-11-01T09:00:00Z" } } })) as typeof fetch, graphqlUrl);
  const post = (query: string) => meter.fetch(graphqlUrl, { method: "POST", body: JSON.stringify({ query, variables: {} }) });
  await post("\n  query Board($after: String) { x }");
  await post("query RoleFacts { x }");
  await post("query Board { x }");
  await meter.fetch(graphqlUrl, { method: "POST", body: JSON.stringify({ query: "mutation AddComment { x }" }) });
  assert.deepEqual(meter.queries(), [{ name: "Board", cost: 5, count: 2 }, { name: "RoleFacts", cost: 40, count: 1 }]);
  assert.deepEqual(queryCostLines(meter.queries()), ["yada-github: Query costs: Board 5 in 2, RoleFacts 40 in 1."]);
  assert.deepEqual(queryCostLines([{ name: "Board", cost: 5, count: 2 }, { name: "RoleFacts", cost: 46, count: 1 }]), [
    "yada-github: Query costs: Board 5 in 2, RoleFacts 46 in 1.",
    "yada-github: Incident: the pass cost 51 points, more than 50: RoleFacts 46, Board 5.",
  ]);
  assert.deepEqual(queryCostLines([]), []);
});
