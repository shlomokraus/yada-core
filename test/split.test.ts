import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { IssueComment } from "../src/github.ts";
import { questionId } from "../src/questions.ts";
import { operationKey } from "./agent-request.ts";

// Split plans delivered as native GitHub sub-issues (the owner's design of 2026-10-25): the manifest, the approval, and the parent's
// Split position.

// The new modules and exports load inside the tests, so this file loads while they are marked todo.
const split = () => import("../src/split.ts");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const digestOf = (value: unknown) => sha256(JSON.stringify(value));
const base = "0123456789abcdef0123456789abcdef01234567";
const target = { repository: "example/one", project: 7, owner: "alice", issue: 4 };
const scope = { id: "I_4", title: "Title", body: "Body" };
const root = { target, scope, scopeRevision: `sha256:${digestOf(scope)}`, baseCommit: base };
const architectKey = operationKey("example/one", 4, "Architect", root.scopeRevision);

function comment(id: string, body: string, changes: Partial<IssueComment> = {}): IssueComment {
  return { id, url: `https://github.test/4#${id}`, body, author: "agent-bot", editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null, ...changes };
}

// The plan comment's URL names its numeric ID, which every child's marker names.
const architectUrl = "https://github.test/4#issuecomment-901";
const approvalId = questionId(architectKey, "approval");

const answered = (id: string, word: string, commentId = `IC_a_${word}`, notes = "") =>
  comment(commentId, `yada ${id} ${word}${notes ? `\n${notes}` : ""}`, { author: "alice", createdAt: "2026-10-23T12:00:00Z" });
const approve = answered(approvalId, "approve");
const decision = { question_id: approvalId, answer: "approve", comment_url: approve.url, notes: "" };

// The children of an approved split plan (S-2). Issue 4's plan holds tasks A and B, B blocked by A, and its comment's numeric ID is 901.
const pairPlan = async () => ({
  repository: "example/one", parent: 4, parentTitle: "Title", planUrl: architectUrl, planId: 901,
  tasks: [
    { id: "A", title: "Task A", scope: "Build the base.\nIt has two parts.", acceptanceCriteria: ["AC-A"], blockedBy: [] },
    { id: "B", title: null, scope: "Deliver B.", acceptanceCriteria: ["AC-2", "AC-3"], blockedBy: ["A"] },
  ],
});
const markerOf = (key: string, plan = 901) => `<!-- yada-subtask:v1 {"parent":4,"plan":${plan},"key":"${key}"} -->`;

test("a child's marker, title, and body name its parent, the plan comment, and its task; a long title is cut at 256 characters", async () => {
  const { childBody, childTitle, subtaskMarker } = await split() as any;
  const plan = await pairPlan();
  const [a, b] = plan.tasks;
  assert.equal(subtaskMarker(4, 901, "A"), markerOf("A"));
  assert.equal(childTitle(plan, a), "Title / A: Task A");
  assert.equal(childTitle(plan, b), "Title / B: Deliver B.");
  assert.equal(childTitle(plan, { ...b, scope: "\n  First line  \nSecond line" }), "Title / B: First line");
  const long = childTitle({ ...plan, parentTitle: "é".repeat(300) }, a);
  assert.equal(Array.from(long).length, 256);
  assert.ok(long.endsWith("…"));
  assert.equal(childBody(plan, a), [
    markerOf("A"), "Task A of the approved split plan of #4.", "", "- Parent: https://github.com/example/one/issues/4", `- Plan: ${architectUrl}`, "",
    "## Scope", "", "Build the base.\nIt has two parts.", "", "## Acceptance criteria", "", "- AC-A", "", "## Blocked by", "", "None.",
  ].join("\n"));
  assert.ok(childBody(plan, b).endsWith("## Acceptance criteria\n\n- AC-2\n- AC-3\n\n## Blocked by\n\n- A"));
});

// A sub-issue as the board read shows it.
const subIssue = (number: number, firstLine: string, changes: Record<string, unknown> = {}) =>
  ({ id: `I_${number}`, number, state: "OPEN", stateReason: null, author: "agent-bot", firstLine, ...changes });

test("a child is found by its author and its exact marker, never by its title, and the lowest number wins; the parent's sub-issues give each task's child", async () => {
  const { childOf, linkedChildren } = await split() as any;
  const plan = await pairPlan();
  const candidates = [
    subIssue(9, markerOf("A")), subIssue(7, markerOf("A"), { author: "agent-bot[bot]" }), subIssue(5, markerOf("A"), { author: "mallory" }),
    subIssue(6, "Title / B: Deliver B."), subIssue(8, markerOf("B", 902)),
  ];
  assert.equal(childOf(candidates, plan, plan.tasks[0], "agent-bot").number, 7);
  assert.equal(childOf(candidates, plan, plan.tasks[1], "agent-bot"), null);
  assert.deepEqual(linkedChildren(plan, candidates, "agent-bot"), [{ task: "A", child: candidates[1] }, { task: "B", child: null }]);
  assert.equal(linkedChildren(plan, null, "agent-bot"), null);
});

test("the split comment names each task's child and its blockers, and only the agent login's unedited comment with its ID counts", async () => {
  const { splitComment, splitCommentBody, splitCommentId } = await split() as any;
  const plan = await pairPlan();
  const id = splitCommentId("example/one", 4, 901);
  assert.equal(id, `s-${digestOf(["yada.split.v1", "example/one", 4, 901]).slice(0, 16)}`);
  const body = splitCommentBody(plan, { A: { number: 5 }, B: { number: 6 } });
  assert.equal(body, [
    `<!-- yada-split:v1 {"id":"${id}","plan":901} -->`, `YADA created the sub-issues of the approved plan ${architectUrl}:`, "", "- A: #5", "- B: #6, blocked by A (#5)",
  ].join("\n"));
  assert.equal(splitComment([comment("IC_s", body, { author: "mallory" }), comment("IC_e", body, { editor: "mallory" })], "agent-bot", plan), null);
  const posted = comment("IC_split", body);
  assert.equal(splitComment([comment("IC_other", "Other"), posted, comment("IC_later", body)], "agent-bot", plan), posted);
});

// The split stage over issue 4, driven with exact inputs.
const boardMetadata = {
  projectId: "board", status: { fieldId: "status", options: [{ id: "o-planned", name: "Planned" }, { id: "o-work", name: "In work" }] },
};
const cardItem = (number: number, status: string | null, blockedBy: number[] = []) => ({
  issue: number, issueId: `I_${number}`, itemId: `PVTI_${number}`, status, labels: [], parent: 4, subIssues: [],
  blockedBy: blockedBy.map((blocker) => ({ number: blocker, state: "OPEN", stateReason: null })),
});
async function splitEntry(children: unknown[] | null) {
  const plan = await pairPlan();
  return { issue: 4, issueId: "I_4", split: { plan, answer: { id: approve.id, url: approve.url }, decision }, children };
}
async function drive(entries: unknown[], items: unknown[], inputs: unknown[], board: unknown = boardMetadata) {
  const { projectSplits, stepSplits } = await split() as any;
  let transition = projectSplits({ login: "agent-bot", board, items, entries });
  const actions = [...transition.actions];
  for (const input of inputs) {
    transition = stepSplits(transition.state, input);
    actions.push(...transition.actions);
  }
  return { state: transition.state, actions, last: transition.actions };
}
const listed = (number: number, key: string, parent: number | null = null) =>
  ({ id: `I_${number}`, number, state: "OPEN", body: `${markerOf(key)}\nBody`, author: "agent-bot", parent });
const plannedOption = { id: "o-planned" };

test("a pass reads the token's login, lists the issues that it created for a task without a child, creates the first missing child, and links it, adds its card, and places it in Planned", async () => {
  const { childBody, childTitle } = await split() as any;
  const plan = await pairPlan();
  const entry = await splitEntry([{ task: "A", child: null }, { task: "B", child: null }]);
  const driven = await drive([entry], [], [
    { type: "ViewerRead", login: "agent-bot[bot]" }, { type: "ChildrenListed", issues: [] }, { type: "RepositoryRead", id: "R_1" },
    { type: "Written", issue: 4, child: { id: "I_10", number: 10 } }, { type: "Written", issue: 4 }, { type: "Written", issue: 4, itemId: "PVTI_10" },
    { type: "Written", issue: 4 },
  ]);
  assert.deepEqual(driven.actions, [
    { type: "ReadViewer" }, { type: "ListChildren", login: "agent-bot[bot]" }, { type: "ReadRepositoryId" },
    { type: "CreateChild", issue: 4, task: "A", title: childTitle(plan, plan.tasks[0]), body: childBody(plan, plan.tasks[0]) },
    { type: "AddSubIssue", issue: 4, task: "A", parentId: "I_4", childId: "I_10" },
    { type: "AddItem", issue: 4, task: "A", projectId: "board", childId: "I_10" },
    { type: "SetStatus", issue: 4, task: "A", move: { projectId: "board", itemId: "PVTI_10", fieldId: "status", optionId: plannedOption.id } },
  ]);
  // One creation per pass: B waits for the next pass, and the parent stays Split.
  assert.equal(driven.state.checkpoint, "Done");
  assert.deepEqual(driven.state.results, [{ issue: 4, split: {
    checkpoint: "Split", children: [{ task: "A", issue: 10, state: "OPEN" }, { task: "B", issue: null }],
    writes: [
      { write: "child", task: "A", child: 10, result: "done" }, { write: "link", task: "A", child: 10, result: "done" },
      { write: "item", task: "A", child: 10, result: "done" }, { write: "status", task: "A", child: 10, itemId: "PVTI_10", result: "done" },
    ],
  } }]);
});

test("the next pass finds the first child among the parent's sub-issues, creates the second with its dependency, and once all exist posts the split comment; a pass over the finished facts reads the comments and writes nothing", async () => {
  const { splitCommentBody } = await split() as any;
  const plan = await pairPlan();
  const a = subIssue(10, markerOf("A"));
  const entry = await splitEntry([{ task: "A", child: a }, { task: "B", child: null }]);
  const driven = await drive([entry], [cardItem(10, "Planned")], [
    { type: "ViewerRead", login: "agent-bot[bot]" }, { type: "ChildrenListed", issues: [listed(10, "A", 4)] }, { type: "RepositoryRead", id: "R_1" },
    { type: "Written", issue: 4, child: { id: "I_11", number: 11 } }, { type: "Written", issue: 4 }, { type: "Written", issue: 4, itemId: "PVTI_11" },
    { type: "Written", issue: 4 }, { type: "Written", issue: 4 }, { type: "CommentsRead", issue: 4, comments: [] },
    { type: "Written", issue: 4, url: "https://github.test/4#split" },
  ]);
  assert.deepEqual(driven.actions.slice(4).map((action: any) => [action.type, action.task ?? null]), [
    ["AddSubIssue", "B"], ["AddItem", "B"], ["SetStatus", "B"], ["AddBlockedBy", "B"], ["ReadComments", null], ["AddComment", null],
  ]);
  assert.deepEqual(driven.actions[7], { type: "AddBlockedBy", issue: 4, task: "B", childId: "I_11", blockingId: "I_10" });
  assert.deepEqual(driven.actions.at(-1), { type: "AddComment", issue: 4, subjectId: "I_4", body: splitCommentBody(plan, { A: { number: 10 }, B: { number: 11 } }) });
  assert.equal(driven.state.results[0].split.checkpoint, "Children");
  assert.deepEqual(driven.state.results[0].split.writes.at(-1), { write: "comment", url: "https://github.test/4#split", result: "done" });

  // With both children linked, in Planned, and B blocked by A, a pass reads no listing, writes nothing, and finds the comment.
  const b = subIssue(11, markerOf("B"));
  const done = await drive([await splitEntry([{ task: "A", child: a }, { task: "B", child: b }])], [cardItem(10, "Planned"), cardItem(11, "In work", [10])], [
    { type: "ViewerRead", login: "agent-bot[bot]" }, { type: "CommentsRead", issue: 4, comments: [comment("IC_split", splitCommentBody(plan, { A: { number: 10 }, B: { number: 11 } }))] },
  ]);
  assert.deepEqual(done.actions, [{ type: "ReadViewer" }, { type: "ReadComments", issue: 4 }]);
  assert.deepEqual(done.state.results[0].split, {
    checkpoint: "Children", children: [{ task: "A", issue: 10, state: "OPEN" }, { task: "B", issue: 11, state: "OPEN" }],
    writes: [{ write: "comment", url: "https://github.test/4#IC_split", result: "exists" }],
  });
});

test("a child that is not a sub-issue yet is found among the issues that the login created and linked; a card without a Status is placed in Planned; a child without a card waits for its blockers until the board read shows them", async () => {
  const a = subIssue(10, markerOf("A"));
  // A has a card without a Status, as GitHub's auto-add workflow leaves it. B exists without a link or a card.
  const driven = await drive([await splitEntry([{ task: "A", child: a }, { task: "B", child: null }])], [cardItem(10, null)], [
    { type: "ViewerRead", login: "agent-bot[bot]" }, { type: "ChildrenListed", issues: [listed(11, "B"), listed(12, "B")] },
    { type: "Written", issue: 4 }, { type: "Written", issue: 4 }, { type: "Written", issue: 4, itemId: "PVTI_11" }, { type: "Written", issue: 4 },
  ]);
  assert.deepEqual(driven.actions.slice(2).map((action: any) => [action.type, action.task, action.childId ?? action.move?.itemId]), [
    ["SetStatus", "A", "PVTI_10"], ["AddSubIssue", "B", "I_11"], ["AddItem", "B", "I_11"], ["SetStatus", "B", "PVTI_11"],
  ]);
  // B's blockers are unknown until the board read shows its card, so no dependency and no comment yet.
  assert.equal(driven.state.results[0].split.checkpoint, "Split");
  assert.deepEqual(driven.state.results[0].split.children.map((child: any) => child.issue), [10, 11]);
});

test("in a dry run each write is planned: a planned creation or card awaits its answer, and the split comment waits for every planned link", async () => {
  const a = subIssue(10, markerOf("A"));
  const driven = await drive([await splitEntry([{ task: "A", child: a }, { task: "B", child: null }])], [], [
    { type: "ViewerRead", login: "agent-bot[bot]" }, { type: "ChildrenListed", issues: [] }, { type: "RepositoryRead", id: "R_1" },
    { type: "WritePlanned", issue: 4 }, { type: "WritePlanned", issue: 4 },
  ]);
  assert.deepEqual(driven.actions.slice(3).map((action: any) => [action.type, action.task]), [["CreateChild", "B"], ["AddItem", "A"]]);
  assert.deepEqual(driven.state.results[0].split, {
    checkpoint: "Split", children: [{ task: "A", issue: 10, state: "OPEN" }, { task: "B", issue: null }],
    writes: [{ write: "child", task: "B", result: "planned" }, { write: "item", task: "A", child: 10, result: "planned" }],
  });
  // A planned link, status, and dependency count as made for the next check, but no comment follows a planned write.
  const linking = await drive([await splitEntry([{ task: "A", child: a }, { task: "B", child: null }])], [cardItem(10, "Planned"), cardItem(11, null)], [
    { type: "ViewerRead", login: "agent-bot[bot]" }, { type: "ChildrenListed", issues: [listed(11, "B")] },
    { type: "WritePlanned", issue: 4 }, { type: "WritePlanned", issue: 4 }, { type: "WritePlanned", issue: 4 },
  ]);
  assert.deepEqual(linking.actions.slice(2).map((action: any) => action.type), ["AddSubIssue", "SetStatus", "AddBlockedBy"]);
  assert.equal(linking.state.results[0].split.checkpoint, "Split");
});

// Hub mode's flow (Book chapter 22) reuses the split stage for a plan with two or more ST-n subtasks: its children carry the v2 marker
// and a description with the plan. The flow gives the plan's revision and body as created, and each task's scope is the text of its
// subtask in the plan.
const planText = [
  "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", "", "### ST-1: Show the cover", "- Depends on: None.", "",
  "### ST-2: Play the widget", "- Depends on: ST-1.", "", "<!-- paseo-architect:v1 revision=3 blocked=false -->",
].join("\n");
const hubPlan = {
  repository: "example/one", parent: 4, parentTitle: "Title", planUrl: "https://github.test/4#issuecomment-901", planId: 901,
  hub: { revision: 3, body: planText },
  tasks: [
    { id: "ST-1", title: "Show the cover", scope: "### ST-1: Show the cover\n- Depends on: None.", acceptanceCriteria: [], blockedBy: [] },
    { id: "ST-2", title: "Play the widget", scope: "### ST-2: Play the widget\n- Depends on: ST-1.", acceptanceCriteria: [], blockedBy: ["ST-1"] },
  ],
};
// The earlier form of the v2 marker, which named no plan.
const hubMarker = (st: string) => `<!-- yada-subtask:v2 {"parent":4,"st":"${st}"} -->`;
// The v2 marker with the plan comment whose description the child holds.
const planMarker = (st: string, plan = 901) => `<!-- yada-subtask:v2 {"parent":4,"plan":${plan},"st":"${st}"} -->`;

test("a child of hub mode's flow has the v2 marker of its parent, plan, and subtask, and the title <parent title> / ST-n: <heading title>", async () => {
  const { childBody, childMarker, childTitle, hubChildOf, hubSubtaskMarker } = await split() as any;
  const [one, two] = hubPlan.tasks;
  assert.equal(hubSubtaskMarker(4, "ST-1"), hubMarker("ST-1"));
  assert.equal(hubSubtaskMarker(4, "ST-1", 901), planMarker("ST-1"));
  assert.equal(childMarker(hubPlan, one), planMarker("ST-1"));
  assert.equal(childTitle(hubPlan, two), "Title / ST-2: Play the widget");
  // Only the agent login's issue with an exact v2 marker on its first line is a child of the flow. The earlier form without the plan
  // reads as its parent and subtask.
  assert.deepEqual(hubChildOf(childBody(hubPlan, one), "agent-bot[bot]", "agent-bot"), { parent: 4, st: "ST-1" });
  assert.deepEqual(hubChildOf(`${hubMarker("ST-1")}\nBody`, "agent-bot", "agent-bot"), { parent: 4, st: "ST-1" });
  for (const [text, author] of [
    [childBody(hubPlan, one), "mallory"], [`Intro\n${hubMarker("ST-1")}`, "agent-bot"], [markerOf("A"), "agent-bot"],
    ['<!-- yada-subtask:v2 {"st":"ST-1","parent":4} -->', "agent-bot"], ['<!-- yada-subtask:v2 {"parent":4,"plan":"901","st":"ST-1"} -->', "agent-bot"],
  ] as [string, string][]) assert.equal(hubChildOf(text, author, "agent-bot"), null, text);
});

test("the split stage creates a hub plan's children with the v2 marker, finds them by it, and adds their blocked-by relations", async () => {
  const { childBody, childTitle, linkedChildren } = await split() as any;
  const [, two] = hubPlan.tasks;
  const children = [subIssue(10, hubMarker("ST-1")), subIssue(11, markerOf("A"))];
  assert.deepEqual(linkedChildren(hubPlan, children, "agent-bot"), [{ task: "ST-1", child: children[0] }, { task: "ST-2", child: null }]);
  // A child is found by its parent and its subtask, also under the earlier marker of another plan revision. The lowest number wins, and
  // another parent's child does not count.
  const revised = [subIssue(14, planMarker("ST-2", 800)), subIssue(13, hubMarker("ST-2")), subIssue(12, hubMarker("ST-2").replace('"parent":4', '"parent":5'))];
  assert.deepEqual(linkedChildren(hubPlan, revised, "agent-bot"), [{ task: "ST-1", child: null }, { task: "ST-2", child: revised[1] }]);
  assert.deepEqual(linkedChildren(hubPlan, [revised[0]], "agent-bot"), [{ task: "ST-1", child: null }, { task: "ST-2", child: revised[0] }]);
  const entry = { issue: 4, issueId: "I_4", split: { plan: hubPlan }, children: [{ task: "ST-1", child: children[0] }, { task: "ST-2", child: null }] };
  const driven = await drive([entry], [cardItem(10, "Planned")], [
    { type: "ViewerRead", login: "agent-bot[bot]" }, { type: "ChildrenListed", issues: [] }, { type: "RepositoryRead", id: "R_1" },
    { type: "Written", issue: 4, child: { id: "I_12", number: 12 } }, { type: "Written", issue: 4 }, { type: "Written", issue: 4, itemId: "PVTI_12" },
    { type: "Written", issue: 4 }, { type: "Written", issue: 4 },
  ]);
  assert.deepEqual(driven.actions, [
    { type: "ReadViewer" }, { type: "ListChildren", login: "agent-bot[bot]" }, { type: "ReadRepositoryId" },
    { type: "CreateChild", issue: 4, task: "ST-2", title: childTitle(hubPlan, two), body: childBody(hubPlan, two) },
    { type: "AddSubIssue", issue: 4, task: "ST-2", parentId: "I_4", childId: "I_12" },
    { type: "AddItem", issue: 4, task: "ST-2", projectId: "board", childId: "I_12" },
    { type: "SetStatus", issue: 4, task: "ST-2", move: { projectId: "board", itemId: "PVTI_12", fieldId: "status", optionId: plannedOption.id } },
    { type: "AddBlockedBy", issue: 4, task: "ST-2", childId: "I_12", blockingId: "I_10" },
    { type: "ReadComments", issue: 4 },
  ]);
});

test("hubChildBody gives a sub-issue its marker with the plan, its subtask's text, the plan's link and revision, and the full plan text", async () => {
  const { childBody, childMarker, hubChildBody, hubChildOf } = await split() as any;
  const [, two] = hubPlan.tasks;
  const body = [
    planMarker("ST-2"), "### ST-2: Play the widget", "- Depends on: ST-1.", "",
    "Plan: https://github.test/4#issuecomment-901, revision 3 of #4.", "", planText,
  ].join("\n");
  assert.equal(hubChildBody(hubPlan, two), body);
  // A new child gets the same marker and body, and it reads as the child of its parent and subtask.
  assert.equal(childMarker(hubPlan, two), planMarker("ST-2"));
  assert.equal(childBody(hubPlan, two), body);
  assert.deepEqual(hubChildOf(body, "agent-bot[bot]", "agent-bot"), { parent: 4, st: "ST-2" });
});
