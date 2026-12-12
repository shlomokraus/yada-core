import type { CardMove } from "./github.ts";
import { auditWorkspaceId, issueWorkspaceId } from "./issue-workspace.ts";
import type { AgentState, WorkspaceState } from "./paseo.ts";
import type { BoardItem, BoardMetadata } from "./startup.ts";

// The Tracker moves cards only to these columns. It never moves a card into Planned. It moves a card into Done only after GitHub
// shows its issue closed as completed (#17 plan C-8).
// AI review holds an issue whose pull request is open: the implementation is done, and the checks and the reviews work on it.
// Waiting for domain review holds a pull request that the agents approved and that waits for the domain owners' approval or for its
// stack (Book chapter 22, "The human merge").
export type Column = "In work" | "AI review" | "Stuck" | "Blocked" | "Waiting for domain review" | "Done";
export const aiReviewColumn = "AI review";
export const reviewColumn = "Waiting for domain review";

// The column that the flow gives an issue's card in this pass, and the card as the board read saw it.
export type CardPosition = Readonly<{ issue: number; column: Column; itemId: string; status: string }>;

// What happened to one due move. reason is present for skipped and failed. planned means that a dry run would have moved the
// card here. Only a dry run gives it.
export type BoardResult = Readonly<{ from: string; to: Column; result: "moved" | "skipped" | "failed" | "planned"; reason?: string }>;

// One due move: the card from the board read and the option of its target column.
type Due = Readonly<{ issue: number; itemId: string; from: string; to: Column; optionId: string }>;

// queue holds the due moves not yet finished, in board order. In Check and Move, its first entry is the current one.
export type ProjectionState = Readonly<{
  checkpoint: "Check" | "Move" | "Done";
  board: BoardMetadata;
  queue: readonly Due[];
  results: readonly Readonly<{ issue: number; board: BoardResult }>[];
}>;
export type ProjectionAction =
  | Readonly<{ type: "ReadCard"; issue: number; projectId: string }>
  | Readonly<{ type: "MoveCard"; issue: number; move: CardMove }>;
export type ProjectionInput =
  // card is null when the issue has no card on the board any more.
  | Readonly<{ type: "CardRead"; issue: number; card: BoardItem | null }>
  | Readonly<{ type: "CardReadFailed"; issue: number; reason: string }>
  | Readonly<{ type: "CardMoved"; issue: number }>
  | Readonly<{ type: "CardMoveFailed"; issue: number; reason: string }>
  // A dry run gives this instead of performing MoveCard.
  | Readonly<{ type: "MovePlanned"; issue: number }>;
type Transition = Readonly<{ state: ProjectionState; actions: readonly ProjectionAction[] }>;

// The printed state's cards (Book chapter 8, "The cards of a pass"): each card of the board read, in board order, with its column as
// YADA knows it at the end of the pass. A move that GitHub confirmed gives its target column. Any other card, also one whose move
// failed, was skipped, or is only planned in a dry run, keeps the Status that the board read saw, or null when it had none.
export type PassCard = Readonly<{ issue: number; column: string | null }>;
export function reportCards<T extends object>(
  printed: T, items: readonly BoardItem[], moves: readonly Readonly<{ issue: number; board: Readonly<{ to: string; result: string }> }>[],
): T & Readonly<{ cards?: readonly PassCard[] }> {
  if (items.length === 0) return printed;
  const moved = new Map(moves.filter(({ board }) => board.result === "moved").map(({ issue, board }) => [issue, board.to]));
  return { ...printed, cards: items.map((item) => ({ issue: item.issue, column: moved.get(item.issue) ?? item.status ?? null })) };
}

// A move is due when the target column differs from the Status that the board read saw.
// A column that the board lacks fails at once, without a read.
export function projectColumns(input: Readonly<{ board: BoardMetadata; positions: readonly CardPosition[] }>): Transition {
  const { board } = input;
  const queue: Due[] = [];
  const results: ProjectionState["results"][number][] = [];
  for (const position of input.positions) {
    const has = (name: string) => board.status?.options.some((option) => option.name === name) ?? false;
    // A board without AI review uses In work for it, and a board without Waiting for domain review uses Stuck for it.
    const wanted: Column = position.column;
    const target = wanted === aiReviewColumn && !has(aiReviewColumn) ? "In work" : wanted === reviewColumn && !has(reviewColumn) ? "Stuck" : wanted;
    // Some boards call the human-gate column Blocked. Prefer Stuck when both options exist.
    const to = target === "Stuck" && !has("Stuck") && has("Blocked") ? "Blocked" : target;
    if (to === position.status) continue;
    const { issue, itemId, status: from } = position;
    const option = board.status?.options.find((item) => item.name === to);
    if (!option) {
      results.push({ issue, board: { from, to, result: "failed", reason: `The board has no Status option "${to}".` } });
      continue;
    }
    queue.push({ issue, itemId, from, to, optionId: option.id });
  }
  return next({ checkpoint: "Done", board, queue, results });
}

export function stepColumns(state: ProjectionState, input: ProjectionInput): Transition {
  const [due, ...rest] = state.queue;
  const finish = (result: BoardResult["result"], reason?: string): Transition => next({
    ...state, queue: rest,
    results: [...state.results, { issue: due.issue, board: { from: due.from, to: due.to, result, ...(reason === undefined ? {} : { reason }) } }],
  });
  if (due && input.issue === due.issue) {
    if (state.checkpoint === "Check") {
      if (input.type === "CardReadFailed") return finish("failed", input.reason);
      if (input.type === "CardRead") {
        // A move by someone else or a replaced card during the pass wins over the projection: the card is the same when it has the same
        // item ID and Status as in the board read (#330 C-4).
        const { card } = input;
        const unchanged = card !== null && card.itemId === due.itemId && card.status === due.from;
        if (!unchanged) return finish("skipped", "The card changed during the pass.");
        const { projectId } = state.board;
        const fieldId = state.board.status!.fieldId;
        return {
          state: { ...state, checkpoint: "Move" },
          actions: [{ type: "MoveCard", issue: due.issue, move: { projectId, itemId: due.itemId, fieldId, optionId: due.optionId } }],
        };
      }
    }
    if (state.checkpoint === "Move") {
      if (input.type === "CardMoved") return finish("moved");
      if (input.type === "CardMoveFailed") return finish("failed", input.reason);
      if (input.type === "MovePlanned") return finish("planned");
    }
  }
  throw new Error(`Board projection cannot accept ${input.type} at ${state.checkpoint}.`);
}

// Cards are checked and moved one at a time, so each fresh read comes right before its move.
function next(state: ProjectionState): Transition {
  const [due] = state.queue;
  if (!due) return { state: { ...state, checkpoint: "Done" }, actions: [] };
  return { state: { ...state, checkpoint: "Check" }, actions: [{ type: "ReadCard", issue: due.issue, projectId: state.board.projectId }] };
}

// The card archive stage (Book chapter 8, "The archive of a done card"): in hub mode, after the archive stage, YADA archives the card of
// a closed issue in Done when YADA needs the card no more. Everything derives from this pass: the board read, the issues whose audit
// waits, and the stage's own Paseo listings. Nothing is saved, and each write follows a fresh read of its card.

// At most this many cards are archived in one pass. The others wait for a later pass.
export const cardArchiveLimit = 10;

// What happened to one due card. reason is present for skipped and failed. planned means that a dry run would have archived the card.
export type CardArchiveResult = Readonly<{ issue: number; itemId: string; result: "archived" | "skipped" | "failed" | "planned"; reason?: string }>;
type DueCard = Readonly<{ issue: number; itemId: string }>;
// The printed field of the stage: its results, and its reason when a Paseo listing failed.
export type CardArchiveReport = Readonly<{ results: readonly CardArchiveResult[]; reason?: string }>;

// projectId is the board's project, items the board read in board order, and waits the issues whose audit waits (auditWaits).
// checkout is dispatch.checkout, the main repository of the own worktrees of earlier role agents.
// keepMs, with now, the time of the pass, is how long a card stays in Done after the close of its issue (dispatch.doneCardHours).
export type CardArchiveFacts = Readonly<{
  repository: string; checkout: string; projectId: string; items: readonly BoardItem[]; waits: readonly number[]; keepMs?: number; now?: string;
}>;
type CardArchiveIdentity = Readonly<{ repository: string; checkout: string; projectId: string }>;
export type CardArchiveState =
  // candidates are the cards that pass the conditions of the board read. agents and workspaces wait for the two listings.
  | CardArchiveIdentity & Readonly<{
    checkpoint: "List"; candidates: readonly DueCard[]; agents: readonly AgentState[] | Readonly<{ reason: string }> | null;
    workspaces: readonly WorkspaceState[] | Readonly<{ reason: string }> | null;
  }>
  // The first queued card waits for its fresh read or its archive.
  | CardArchiveIdentity & Readonly<{ checkpoint: "Check" | "Archive"; queue: readonly DueCard[]; results: readonly CardArchiveResult[] }>
  | CardArchiveIdentity & Readonly<{ checkpoint: "Done"; results: readonly CardArchiveResult[]; reason: string | null }>;
export type CardArchiveAction =
  | Readonly<{ type: "ListProjectAgents"; labels: Readonly<Record<string, string>> }>
  | Readonly<{ type: "ListWorkspaces" }>
  | Readonly<{ type: "ReadCard"; issue: number; projectId: string }>
  | Readonly<{ type: "ArchiveCard"; issue: number; card: Readonly<{ projectId: string; itemId: string }> }>;
export type CardArchiveInput =
  | Readonly<{ type: "ProjectAgentsListed"; agents: readonly AgentState[] }>
  | Readonly<{ type: "ProjectAgentsListFailed"; reason: string }>
  | Readonly<{ type: "WorkspacesListed"; workspaces: readonly WorkspaceState[] }>
  | Readonly<{ type: "WorkspacesListFailed"; reason: string }>
  // card is null when the issue has no card on the board any more.
  | Readonly<{ type: "CardRead"; issue: number; card: BoardItem | null }>
  | Readonly<{ type: "CardReadFailed"; issue: number; reason: string }>
  | Readonly<{ type: "CardArchived"; issue: number }>
  | Readonly<{ type: "CardArchiveFailed"; issue: number; reason: string }>
  // A dry run gives this instead of performing ArchiveCard.
  | Readonly<{ type: "ArchivePlanned"; issue: number }>;
type CardTransition = Readonly<{ state: CardArchiveState; actions: readonly CardArchiveAction[] }>;

// The cards that the board read permits, in board order: in Done, of a closed issue with any state reason, whose audit does not wait,
// and of an issue without a parent or whose parent has no card in the board read. With keepMs, the issue also closed at least keepMs
// before now: a card without a close time waits. Without one, the stage contacts no Paseo.
export function startCardArchive(facts: CardArchiveFacts): CardTransition {
  const { repository, checkout, projectId, items, waits, keepMs, now } = facts;
  const identity = { repository, checkout, projectId };
  const kept = (item: BoardItem) => keepMs !== undefined && now !== undefined
    && !(item.closedAt != null && Date.parse(now) - Date.parse(item.closedAt) >= keepMs);
  const candidates = items.filter((item) => item.status === "Done" && item.state === "CLOSED" && !waits.includes(item.issue) && !kept(item)
    && (item.parent === null || !items.some((other) => other.issue === item.parent))).map(({ issue, itemId }) => ({ issue, itemId }));
  if (candidates.length === 0) return { state: { ...identity, checkpoint: "Done", results: [], reason: null }, actions: [] };
  return {
    state: { ...identity, checkpoint: "List", candidates, agents: null, workspaces: null },
    actions: [{ type: "ListProjectAgents", labels: { "yada.project": repository } }, { type: "ListWorkspaces" }],
  };
}

export function stepCardArchive(state: CardArchiveState, input: CardArchiveInput): CardTransition {
  const { repository, checkout, projectId } = state;
  const identity = { repository, checkout, projectId };
  const reject = (): never => { throw new Error(`Card archive cannot accept ${input.type} at ${state.checkpoint}.`); };

  if (state.checkpoint === "List") {
    let { agents, workspaces } = state;
    if ((input.type === "ProjectAgentsListed" || input.type === "ProjectAgentsListFailed") && agents === null) {
      agents = input.type === "ProjectAgentsListed" ? input.agents : { reason: input.reason };
    } else if ((input.type === "WorkspacesListed" || input.type === "WorkspacesListFailed") && workspaces === null) {
      workspaces = input.type === "WorkspacesListed" ? input.workspaces : { reason: input.reason };
    } else return reject();
    if (agents === null || workspaces === null) return { state: { ...state, agents, workspaces }, actions: [] };
    const failed = "reason" in agents ? agents.reason : "reason" in workspaces ? workspaces.reason : null;
    if (failed !== null) return { state: { ...identity, checkpoint: "Done", results: [], reason: `Cannot archive done cards: ${failed}` }, actions: [] };
    const listed = agents as readonly AgentState[];
    const active = workspaces as readonly WorkspaceState[];
    const queue = state.candidates.filter((card) => free(state, card.issue, listed, active)).slice(0, cardArchiveLimit);
    return nextCard(identity, queue, []);
  }

  if (state.checkpoint === "Check" || state.checkpoint === "Archive") {
    const [due, ...rest] = state.queue;
    if (input.type === "CardRead" || input.type === "CardReadFailed" || input.type === "CardArchived" || input.type === "CardArchiveFailed"
      || input.type === "ArchivePlanned") {
      if (input.issue !== due.issue) return reject();
    }
    const finish = (result: CardArchiveResult["result"], reason?: string) => nextCard(identity, rest, [
      ...state.results, { issue: due.issue, itemId: due.itemId, result, ...reason === undefined ? {} : { reason } },
    ]);
    if (state.checkpoint === "Check") {
      if (input.type === "CardReadFailed") return finish("failed", input.reason);
      if (input.type !== "CardRead") return reject();
      // A reopened issue, a card that moved, and a replaced or removed card keep their card: the fresh card must be the same card in
      // Done, with its issue closed.
      const { card } = input;
      if (card === null || card.itemId !== due.itemId || card.status !== "Done" || card.state !== "CLOSED") return finish("skipped", "The card changed during the pass.");
      return {
        state: { ...identity, checkpoint: "Archive", queue: state.queue, results: state.results },
        actions: [{ type: "ArchiveCard", issue: due.issue, card: { projectId, itemId: due.itemId } }],
      };
    }
    if (input.type === "CardArchived") return finish("archived");
    if (input.type === "CardArchiveFailed") return finish("failed", input.reason);
    if (input.type === "ArchivePlanned") return finish("planned");
  }
  return reject();
}

// Paseo shows nothing more of the issue: no unarchived agent of the project with the issue's yada.issue label, an Auditor too, no
// active workspace of the issue or of its audit, and no active Paseo-owned worktree of the checkout that a listed agent of the issue
// belongs to.
function free(facts: CardArchiveIdentity, issue: number, agents: readonly AgentState[], workspaces: readonly WorkspaceState[]): boolean {
  const own = agents.filter((agent) => agent.labels["yada.project"] === facts.repository && agent.labels["yada.issue"] === String(issue));
  if (own.some((agent) => agent.archivedAt === null)) return false;
  const issueWorkspaces = [issueWorkspaceId(facts.repository, issue), auditWorkspaceId(facts.repository, issue)];
  return !workspaces.some((workspace) => issueWorkspaces.includes(workspace.id)
    || (workspace.kind === "worktree" && workspace.paseoOwned && workspace.mainRepoRoot === facts.checkout && own.some((agent) => agent.workspaceId === workspace.id)));
}

// Cards are read again and archived one at a time, so each fresh read comes right before its archive.
function nextCard(identity: CardArchiveIdentity, queue: readonly DueCard[], results: readonly CardArchiveResult[]): CardTransition {
  const [due] = queue;
  if (!due) return { state: { ...identity, checkpoint: "Done", results, reason: null }, actions: [] };
  return { state: { ...identity, checkpoint: "Check", queue, results }, actions: [{ type: "ReadCard", issue: due.issue, projectId: identity.projectId }] };
}
