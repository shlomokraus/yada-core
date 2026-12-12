import assert from "node:assert/strict";
import test from "node:test";
import { projectColumns, stepColumns } from "../src/board.ts";
import type { CardPosition, Column, ProjectionInput, ProjectionState } from "../src/board.ts";
import type { BoardItem, BoardMetadata } from "../src/startup.ts";

const board: BoardMetadata = {
  projectId: "PVT_one",
  status: { fieldId: "PVTSSF_status", options: [{ id: "o-planned", name: "Planned" }, { id: "o-work", name: "In work" }, { id: "o-stuck", name: "Stuck" }, { id: "o-done", name: "Done" }] },
};

// The column that the flow gives an issue's card, and its card as the board read saw it.
function position(issue: number, column: Column, status = "Planned"): CardPosition {
  return { issue, column, itemId: `PVTI_${issue}`, status };
}

// The card as the fresh read returns it. Unchanged unless changes say otherwise.
function card(issue: number, changes: Partial<BoardItem> = {}): BoardItem {
  return {
    issue, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, status: "Planned", labels: [], parent: null, ...changes,
  };
}

// Feeds the inputs in order and returns the last transition.
function run(start: Readonly<{ state: ProjectionState; actions: readonly unknown[] }>, ...inputs: ProjectionInput[]) {
  let transition = start;
  for (const input of inputs) transition = stepColumns(transition.state, input);
  return transition;
}

test("a board without Stuck uses Blocked for a human gate", () => {
  const widgetBoard: BoardMetadata = {
    ...board,
    status: { fieldId: "PVTSSF_status", options: [
      { id: "o-planned", name: "Planned" }, { id: "o-work", name: "In work" },
      { id: "o-blocked", name: "Blocked" }, { id: "o-done", name: "Done" },
    ] },
  };
  const projected = projectColumns({ board: widgetBoard, positions: [position(1, "Stuck", "In work")] });
  assert.deepEqual(projected.actions, [{ type: "ReadCard", issue: 1, projectId: "PVT_one" }]);
  const checked = stepColumns(projected.state, { type: "CardRead", issue: 1, card: card(1, { status: "In work" }) });
  assert.deepEqual(checked.actions, [{ type: "MoveCard", issue: 1, move: {
    projectId: "PVT_one", itemId: "PVTI_1", fieldId: "PVTSSF_status", optionId: "o-blocked",
  } }]);
});

test("no move is due when the card is already in its column", () => {
  const positions = [position(1, "In work", "In work"), position(2, "Stuck", "Stuck")];
  assert.deepEqual(projectColumns({ board, positions }), { state: { checkpoint: "Done", board, queue: [], results: [] }, actions: [] });
});

test("a due move first reads the card again", () => {
  assert.deepEqual(projectColumns({ board, positions: [position(1, "In work", "In work"), position(2, "In work")] }).actions, [
    { type: "ReadCard", issue: 2, projectId: "PVT_one" },
  ]);
});

test("an unchanged card is moved to its column, and then the next due card is read", () => {
  const started = projectColumns({ board, positions: [position(1, "In work"), position(2, "Stuck", "In work"), position(3, "Stuck")] });
  const checked = run(started, { type: "CardRead", issue: 1, card: card(1) });
  assert.deepEqual(checked.actions, [
    { type: "MoveCard", issue: 1, move: { projectId: "PVT_one", itemId: "PVTI_1", fieldId: "PVTSSF_status", optionId: "o-work" } },
  ]);
  const moved = run(checked, { type: "CardMoved", issue: 1 });
  assert.deepEqual(moved.actions, [{ type: "ReadCard", issue: 2, projectId: "PVT_one" }]);
  const second = run(moved, { type: "CardRead", issue: 2, card: card(2, { status: "In work" }) });
  assert.deepEqual(second.actions, [
    { type: "MoveCard", issue: 2, move: { projectId: "PVT_one", itemId: "PVTI_2", fieldId: "PVTSSF_status", optionId: "o-stuck" } },
  ]);
  const done = run(second, { type: "CardMoved", issue: 2 }, { type: "CardRead", issue: 3, card: card(3) }, { type: "CardMoved", issue: 3 });
  assert.deepEqual(done, {
    state: {
      checkpoint: "Done", board, queue: [],
      results: [
        { issue: 1, board: { from: "Planned", to: "In work", result: "moved" } },
        { issue: 2, board: { from: "In work", to: "Stuck", result: "moved" } },
        { issue: 3, board: { from: "Planned", to: "Stuck", result: "moved" } },
      ],
    },
    actions: [],
  });
});

test("a card that changed since the board read is skipped without a move", () => {
  const changes: Partial<BoardItem>[] = [
    { status: "Done" }, { itemId: "PVTI_other" },
  ];
  for (const change of [...changes.map((item) => card(1, item)), null]) {
    assert.deepEqual(run(projectColumns({ board, positions: [position(1, "In work")] }), { type: "CardRead", issue: 1, card: change }), {
      state: {
        checkpoint: "Done", board, queue: [],
        results: [{ issue: 1, board: { from: "Planned", to: "In work", result: "skipped", reason: "The card changed during the pass." } }],
      },
      actions: [],
    }, JSON.stringify(change));
  }
});

test("a failed fresh read or a failed move is a failed result with its reason, and the next card still moves", () => {
  const started = projectColumns({ board, positions: [position(1, "In work"), position(2, "In work")] });
  const unread = run(started, { type: "CardReadFailed", issue: 1, reason: "GitHub returned HTTP 502." });
  assert.deepEqual(unread.actions, [{ type: "ReadCard", issue: 2, projectId: "PVT_one" }]);
  const done = run(unread, { type: "CardRead", issue: 2, card: card(2) }, { type: "CardMoveFailed", issue: 2, reason: "Resource not accessible by integration" });
  assert.deepEqual(done.state.results, [
    { issue: 1, board: { from: "Planned", to: "In work", result: "failed", reason: "GitHub returned HTTP 502." } },
    { issue: 2, board: { from: "Planned", to: "In work", result: "failed", reason: "Resource not accessible by integration" } },
  ]);
  assert.deepEqual(done.actions, []);
});

test("a move to a column that the board does not have fails without reading the card", () => {
  const noStuck = { ...board, status: { fieldId: "PVTSSF_status", options: board.status!.options.filter((option) => option.name !== "Stuck") } };
  for (const metadata of [noStuck, { ...board, status: null }]) {
    assert.deepEqual(projectColumns({ board: metadata, positions: [position(1, "Stuck")] }), {
      state: {
        checkpoint: "Done", board: metadata, queue: [],
        results: [{ issue: 1, board: { from: "Planned", to: "Stuck", result: "failed", reason: 'The board has no Status option "Stuck".' } }],
      },
      actions: [],
    });
  }
});

test("an input that does not fit the projection is rejected", () => {
  const reading = projectColumns({ board, positions: [position(1, "In work")] });
  assert.throws(() => stepColumns(reading.state, { type: "CardMoved", issue: 1 }), { message: "Board projection cannot accept CardMoved at Check." });
  assert.throws(() => stepColumns(reading.state, { type: "CardRead", issue: 2, card: card(2) }), { message: "Board projection cannot accept CardRead at Check." });
  const done = projectColumns({ board, positions: [] });
  assert.throws(() => stepColumns(done.state, { type: "CardRead", issue: 1, card: card(1) }), { message: "Board projection cannot accept CardRead at Done." });
});

test("a planned move finishes as planned after the fresh check, and the next due card is read", () => {
  const started = projectColumns({ board, positions: [position(1, "In work"), position(2, "Stuck", "In work")] });
  const checked = run(started, { type: "CardRead", issue: 1, card: card(1) });
  const planned = run(checked, { type: "MovePlanned", issue: 1 } as ProjectionInput);
  assert.deepEqual(planned.actions, [{ type: "ReadCard", issue: 2, projectId: "PVT_one" }]);
  const done = run(planned, { type: "CardRead", issue: 2, card: card(2, { status: "In work" }) }, { type: "MovePlanned", issue: 2 } as ProjectionInput);
  assert.deepEqual(done, {
    state: {
      checkpoint: "Done", board, queue: [],
      results: [{ issue: 1, board: { from: "Planned", to: "In work", result: "planned" } }, { issue: 2, board: { from: "In work", to: "Stuck", result: "planned" } }],
    },
    actions: [],
  });
  assert.throws(() => stepColumns(started.state, { type: "MovePlanned", issue: 1 } as ProjectionInput), { message: "Board projection cannot accept MovePlanned at Check." });
  assert.throws(() => stepColumns(checked.state, { type: "MovePlanned", issue: 2 } as ProjectionInput), { message: "Board projection cannot accept MovePlanned at Move." });
});

// The fresh check (#330 C-4): a card is the same when it has the same item ID and Status as in the board read. A board read and a
// card read that show different moves into Planned see the same card (example-org/widget-app#1715, #1718, #1977).
test("#313: a card with the same item ID and Status as in the board read moves to Done, and another item or Status is skipped", () => {
  const due = { issue: 1, column: "Done" as const, itemId: "PVTI_1", status: "In work" };
  const projected = projectColumns({ board, positions: [due] });
  const same = card(1, { status: "In work" });
  assert.deepEqual(stepColumns(projected.state, { type: "CardRead", issue: 1, card: same }).actions, [{ type: "MoveCard", issue: 1, move: {
    projectId: "PVT_one", itemId: "PVTI_1", fieldId: "PVTSSF_status", optionId: "o-done",
  } }]);
  for (const changed of [{ ...same, itemId: "PVTI_other" }, { ...same, status: "Planned" }, null]) {
    assert.deepEqual(stepColumns(projected.state, { type: "CardRead", issue: 1, card: changed }).state.results,
      [{ issue: 1, board: { from: "In work", to: "Done", result: "skipped", reason: "The card changed during the pass." } }]);
  }
});

// The card archive stage (Book chapter 8, "The archive of a done card"). These tests load the stage lazily, so that they can be
// committed before it exists.
const cardArchive = () => import("../src/board.ts") as Promise<Record<string, any>>;
const repository = "example/one";
const checkout = "/srv/one";

// A card in Done of an issue closed as completed, unless changes say otherwise.
function done(issue: number, changes: Partial<BoardItem> = {}): BoardItem {
  return {
    issue, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-30T12:00:00Z", status: "Done",
    labels: [], labelChanges: [], parent: null, subIssues: [], blockedBy: [], ...changes,
  };
}

// An agent of the project's listing: of issue N, archived unless changes say otherwise.
function listed(id: string, issue: number, changes: Record<string, unknown> = {}) {
  return {
    id, labels: { "yada.project": repository, "yada.issue": String(issue), "yada.key": id }, status: "idle", activeTurnId: null, pendingPermissions: 0,
    lastError: null, updatedAt: "2026-10-30T12:00:00Z", createdAt: "2026-10-30T11:00:00Z", archivedAt: "2026-10-30T13:00:00Z", workspaceId: null, ...changes,
  };
}

function worktree(id: string, changes: Record<string, unknown> = {}) {
  return { id, kind: "worktree", directory: `/paseo/worktrees/${id}`, slug: id, worktreeRoot: `/paseo/worktrees/${id}`, paseoOwned: true, mainRepoRoot: checkout, ...changes };
}

// Starts the stage and answers its two listings.
async function listedStage(items: readonly BoardItem[], agents: readonly unknown[], workspaces: readonly unknown[] = [], waits: readonly number[] = []) {
  const { startCardArchive, stepCardArchive } = await cardArchive();
  const start = startCardArchive({ repository, checkout, projectId: "PVT_one", items, waits });
  assert.deepEqual(start.actions, [{ type: "ListProjectAgents", labels: { "yada.project": repository } }, { type: "ListWorkspaces" }]);
  const agentsListed = stepCardArchive(start.state, { type: "ProjectAgentsListed", agents });
  return stepCardArchive(agentsListed.state, { type: "WorkspacesListed", workspaces });
}

// The issues whose card the stage reads again, in order.
const checked = (transition: { actions: readonly { type: string; issue?: number }[] }) =>
  transition.actions.filter((action) => action.type === "ReadCard").map((action) => action.issue);

test("a card is due only in Done with its issue closed, with any state reason, and without an audit that waits; else the stage contacts no Paseo", async () => {
  const { startCardArchive } = await cardArchive();
  const start = (items: readonly BoardItem[], waits: readonly number[] = []) => startCardArchive({ repository, checkout, projectId: "PVT_one", items, waits });
  for (const items of [[], [done(5, { status: "In work" })], [done(5, { status: null })], [done(5, { state: "OPEN", stateReason: null, closedAt: null })]]) {
    const { state, actions } = start(items);
    assert.deepEqual(actions, [], JSON.stringify(items));
    assert.deepEqual([state.checkpoint, state.results, state.reason], ["Done", [], null]);
  }
  assert.deepEqual(start([done(5)], [5]).actions, []);
  // Not planned and duplicate closes count: only the audit needs COMPLETED.
  assert.deepEqual(checked(await listedStage([done(5, { stateReason: "NOT_PLANNED" }), done(6, { stateReason: "DUPLICATE" }), done(7)], [])), [5]);
});

test("a sub-issue's card waits while the board read shows its parent's card, and goes when it does not", async () => {
  const { startCardArchive } = await cardArchive();
  // The parent's card waits for its audit, so the sub-issue's card waits too, and the stage contacts no Paseo.
  assert.deepEqual(startCardArchive({ repository, checkout, projectId: "PVT_one", items: [done(6, { parent: 4 }), done(4)], waits: [4] }).actions, []);
  assert.deepEqual(checked(await listedStage([done(6, { parent: 4 }), done(4)], [])), [4]);
  assert.deepEqual(checked(await listedStage([done(6, { parent: 4 })], [])), [6]);
});

test("an unarchived agent of the issue, also an Auditor, holds its card; an archived one and another issue's or project's agent do not", async () => {
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a5", 5, { archivedAt: null })])), []);
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a5", 5, { archivedAt: null, labels: { "yada.project": repository, "yada.issue": "5", "yada.key": "k", "yada.role": "Auditor" } })])), []);
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a5", 5)])), [5]);
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a6", 6, { archivedAt: null })])), [5]);
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a5", 5, { archivedAt: null, labels: { "yada.project": "example/other", "yada.issue": "5", "yada.key": "k" } })])), [5]);
});

test("an active issue workspace or audit workspace holds its card, and so does an own worktree of a listed agent of the issue", async () => {
  const { auditWorkspaceId, issueWorkspaceId } = await import("../src/issue-workspace.ts");
  assert.deepEqual(checked(await listedStage([done(5)], [], [worktree(issueWorkspaceId(repository, 5))])), []);
  assert.deepEqual(checked(await listedStage([done(5)], [], [worktree(auditWorkspaceId(repository, 5))])), []);
  assert.deepEqual(checked(await listedStage([done(5)], [], [worktree(issueWorkspaceId(repository, 6))])), [5]);
  // An archived agent's own worktree that Paseo still lists. A worktree of another checkout, a workspace that Paseo does not own, and
  // a worktree of another issue's agent do not hold the card.
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a5", 5, { workspaceId: "wks_own" })], [worktree("wks_own")])), []);
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a5", 5, { workspaceId: "wks_own" })], [worktree("wks_own", { mainRepoRoot: "/srv/other" })])), [5]);
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a5", 5, { workspaceId: "wks_own" })], [worktree("wks_own", { paseoOwned: false })])), [5]);
  assert.deepEqual(checked(await listedStage([done(5)], [listed("a6", 6, { workspaceId: "wks_own" })], [worktree("wks_own")])), [5]);
});

test("each due card is read again and archived only while it is the same card in Done with its issue closed; a repeated pass finds no card", async () => {
  const { stepCardArchive } = await cardArchive();
  const listedState = await listedStage([done(5), done(6), done(7), done(8)], []);
  assert.deepEqual(listedState.actions, [{ type: "ReadCard", issue: 5, projectId: "PVT_one" }]);
  let transition = stepCardArchive(listedState.state, { type: "CardRead", issue: 5, card: done(5) });
  assert.deepEqual(transition.actions, [{ type: "ArchiveCard", issue: 5, card: { projectId: "PVT_one", itemId: "PVTI_5" } }]);
  transition = stepCardArchive(transition.state, { type: "CardArchived", issue: 5 });
  assert.deepEqual(transition.actions, [{ type: "ReadCard", issue: 6, projectId: "PVT_one" }]);
  // A reopened issue, a card that moved, and a replaced or removed card are skipped.
  transition = stepCardArchive(transition.state, { type: "CardRead", issue: 6, card: done(6, { state: "OPEN", stateReason: "REOPENED", closedAt: null }) });
  transition = stepCardArchive(transition.state, { type: "CardRead", issue: 7, card: done(7, { status: "In work" }) });
  transition = stepCardArchive(transition.state, { type: "CardRead", issue: 8, card: null });
  assert.deepEqual(transition.actions, []);
  const skipped = "The card changed during the pass.";
  assert.deepEqual(transition.state.results, [
    { issue: 5, itemId: "PVTI_5", result: "archived" }, { issue: 6, itemId: "PVTI_6", result: "skipped", reason: skipped },
    { issue: 7, itemId: "PVTI_7", result: "skipped", reason: skipped }, { issue: 8, itemId: "PVTI_8", result: "skipped", reason: skipped },
  ]);
  assert.equal(transition.state.reason, null);
  const replaced = await listedStage([done(9)], []);
  assert.deepEqual(stepCardArchive(replaced.state, { type: "CardRead", issue: 9, card: done(9, { itemId: "PVTI_new" }) }).state.results,
    [{ issue: 9, itemId: "PVTI_9", result: "skipped", reason: skipped }]);
});

test("a pass archives at most 10 cards in board order, and the next pass the 11th", async () => {
  const { cardArchiveLimit, stepCardArchive } = await cardArchive();
  assert.equal(cardArchiveLimit, 10);
  const items = Array.from({ length: 11 }, (_, index) => done(20 - index));
  let transition = await listedStage(items, []);
  const read: number[] = [];
  while (transition.actions.length > 0) {
    const [action] = transition.actions;
    if (action.type === "ReadCard") {
      read.push(action.issue);
      transition = stepCardArchive(transition.state, { type: "CardRead", issue: action.issue, card: items.find((item) => item.issue === action.issue)! });
    } else transition = stepCardArchive(transition.state, { type: "CardArchived", issue: action.issue });
  }
  assert.deepEqual(read, [20, 19, 18, 17, 16, 15, 14, 13, 12, 11]);
  assert.deepEqual(checked(await listedStage(items.slice(10), [])), [10]);
});

test("a failed read or archive fails its card only, a dry run plans the archive, and a failed listing stops the stage with its reason", async () => {
  const { startCardArchive, stepCardArchive } = await cardArchive();
  let transition = await listedStage([done(5), done(6), done(7)], []);
  transition = stepCardArchive(transition.state, { type: "CardReadFailed", issue: 5, reason: "No read." });
  transition = stepCardArchive(transition.state, { type: "CardRead", issue: 6, card: done(6) });
  transition = stepCardArchive(transition.state, { type: "CardArchiveFailed", issue: 6, reason: "GitHub did not archive card PVTI_6 on PVT_one." });
  transition = stepCardArchive(transition.state, { type: "CardRead", issue: 7, card: done(7) });
  transition = stepCardArchive(transition.state, { type: "ArchivePlanned", issue: 7 });
  assert.deepEqual(transition.state.results, [
    { issue: 5, itemId: "PVTI_5", result: "failed", reason: "No read." },
    { issue: 6, itemId: "PVTI_6", result: "failed", reason: "GitHub did not archive card PVTI_6 on PVT_one." },
    { issue: 7, itemId: "PVTI_7", result: "planned" },
  ]);
  for (const failed of [{ type: "ProjectAgentsListFailed", reason: "Paseo is down." }, { type: "WorkspacesListFailed", reason: "Paseo is down." }]) {
    const start = startCardArchive({ repository, checkout, projectId: "PVT_one", items: [done(5)], waits: [] });
    const answers = failed.type === "ProjectAgentsListFailed" ? [failed, { type: "WorkspacesListed", workspaces: [] }] : [{ type: "ProjectAgentsListed", agents: [] }, failed];
    let state = start.state;
    let actions: readonly unknown[] = [];
    for (const answer of answers) ({ state, actions } = stepCardArchive(state, answer));
    assert.deepEqual(actions, []);
    assert.deepEqual([state.checkpoint, state.results, state.reason], ["Done", [], "Cannot archive done cards: Paseo is down."]);
  }
  // An input that does not fit throws.
  assert.throws(() => stepCardArchive(transition.state, { type: "CardArchived", issue: 7 }), { message: "Card archive cannot accept CardArchived at Done." });
});

// The column of a pull request that the agents approved and that waits for the domain owners' approval (#stack-prs): "Waiting for
// domain review", not Stuck. A board without that option uses Stuck, and a board without Stuck uses Blocked.
test("a pull request that waits for the domain owners' review goes to Waiting for domain review, else to Stuck, else to Blocked", () => {
  const options = (...names: string[]) => ({ ...board, status: { fieldId: "PVTSSF_status", options: names.map((name) => ({ id: `o-${name}`, name })) } });
  const moved = (metadata: BoardMetadata) => {
    const projected = projectColumns({ board: metadata, positions: [position(1, "Waiting for domain review", "In work")] });
    assert.deepEqual(projected.actions, [{ type: "ReadCard", issue: 1, projectId: "PVT_one" }]);
    return stepColumns(projected.state, { type: "CardRead", issue: 1, card: card(1, { status: "In work" }) }).actions;
  };
  const optionOf = (name: string) => [{ type: "MoveCard", issue: 1, move: { projectId: "PVT_one", itemId: "PVTI_1", fieldId: "PVTSSF_status", optionId: `o-${name}` } }];
  assert.deepEqual(moved(options("Planned", "In work", "Waiting for domain review", "Stuck", "Done")), optionOf("Waiting for domain review"));
  assert.deepEqual(moved(options("Planned", "In work", "Stuck", "Done")), optionOf("Stuck"));
  assert.deepEqual(moved(options("Planned", "In work", "Blocked", "Done")), optionOf("Blocked"));
  // A card already in the column stays.
  assert.deepEqual(projectColumns({ board: options("In work", "Waiting for domain review"), positions: [position(1, "Waiting for domain review", "Waiting for domain review")] }).actions, []);
});

// The owner, 2026-11-24: a card whose pull request is open goes to AI review, so that the board shows that the implementation is done.
test("a card goes to AI review, and to In work on a board without that column", () => {
  const review = (status: string) => position(1, "AI review", status);
  const withColumn: BoardMetadata = { ...board, status: { ...board.status!, options: [...board.status!.options, { id: "o-review", name: "AI review" }] } };
  const moved = run(projectColumns({ board: withColumn, positions: [review("In work")] }), { type: "CardRead", issue: 1, card: card(1, { status: "In work" }) });
  assert.deepEqual(moved.actions, [{ type: "MoveCard", issue: 1, move: { projectId: "PVT_one", itemId: "PVTI_1", fieldId: "PVTSSF_status", optionId: "o-review" } }]);
  // A card that is in AI review already does not move.
  assert.deepEqual(projectColumns({ board: withColumn, positions: [review("AI review")] }).actions, []);
  // Without the column the card is In work, as before: no failure, and a card in In work does not move.
  assert.deepEqual(projectColumns({ board, positions: [review("In work")] }), { state: { checkpoint: "Done", board, queue: [], results: [] }, actions: [] });
  const planned = projectColumns({ board, positions: [review("Planned")] });
  assert.deepEqual(planned.actions, [{ type: "ReadCard", issue: 1, projectId: "PVT_one" }]);
});

// The owner, 2026-11-24: a finished task stays in Done for 24 hours, so that the board shows the work of the day.
test("with keepMs a card is due only when its issue closed at least that long before now", async () => {
  const { startCardArchive } = await cardArchive();
  const day = 24 * 3_600_000;
  const closed = (issue: number, closedAt: string | null) => done(issue, { closedAt });
  const start = (items: readonly BoardItem[], now: string) => startCardArchive({ repository, checkout, projectId: "PVT_one", items, waits: [], keepMs: day, now } as never);
  const items = [closed(5, "2026-11-23T10:00:00Z"), closed(6, "2026-11-23T10:00:01Z"), closed(7, null)];
  const due = start(items, "2026-11-24T10:00:00Z").state as { candidates?: readonly { issue: number }[] };
  assert.deepEqual(due.candidates?.map((card) => card.issue), [5]);
  // Before the time no card is due, and the stage contacts no Paseo.
  assert.deepEqual(start(items, "2026-11-24T09:59:59Z").actions, []);
  // Without keepMs the close time does not count, as before.
  const all = startCardArchive({ repository, checkout, projectId: "PVT_one", items, waits: [] }).state as { candidates?: readonly unknown[] };
  assert.equal(all.candidates?.length, 3);
});

// The owner, 2026-12-02: each pass prints the column of every card as YADA knows it, so a reader of the log sees the board's state
// without reading the board itself.
test("a pass prints each card's column after its moves, in board order, and null for a card without a Status", async () => {
  const { reportCards } = await import("../src/board.ts");
  const items = [card(3, { status: "Planned" }), card(1, { status: "AI review" }), card(2, { status: "In work" }), card(4, { status: null }), card(5, { status: "Stuck" })];
  const moves = [
    { issue: 1, board: { from: "AI review", to: "Waiting for domain review", result: "moved" } },
    // A move that did not happen keeps the column that the board read saw.
    { issue: 2, board: { from: "In work", to: "Stuck", result: "failed" } },
    { issue: 5, board: { from: "Stuck", to: "In work", result: "planned" } },
  ];
  assert.deepEqual(reportCards({ phase: "Ready" }, items, moves), {
    phase: "Ready",
    cards: [
      { issue: 3, column: "Planned" }, { issue: 1, column: "Waiting for domain review" }, { issue: 2, column: "In work" },
      { issue: 4, column: null }, { issue: 5, column: "Stuck" },
    ],
  });
  // A pass without a card prints no field.
  assert.deepEqual(reportCards({ phase: "Idle" }, [], []), { phase: "Idle" });
});
