import type { IssueState } from "./github.ts";

// The close stage (#17 plan C-8): after the comment posts and before the card moves, it closes each Closing issue whose closure
// comment is posted or exists, as completed. A fresh read of the issue's state comes right before each close, one issue at a time.

// One issue to close: its number and node ID. reason is NOT_PLANNED for a sub-issue that hub mode's flow retires (Book chapter 22), and
// otherwise absent: the close as completed.
export type Closable = Readonly<{ issue: number; issueId: string; reason?: "NOT_PLANNED" }>;

// What happened to one close. closed means that GitHub confirmed the close, and exists that GitHub already shows the issue closed
// as completed. skipped is an issue that someone closed with another reason during the pass: YADA leaves it, and the next pass
// asks its notice. planned means that a dry run would have closed it here. reason is present for skipped and failed.
export type CloseResult = Readonly<{ result: "closed" | "exists" | "skipped" | "failed" | "planned"; reason?: string }>;

// queue holds the closes not yet finished, in board order. In Check and Close, its first entry is the current one.
export type CloseState = Readonly<{
  checkpoint: "Check" | "Close" | "Done";
  queue: readonly Closable[];
  results: readonly Readonly<{ issue: number; close: CloseResult }>[];
}>;
export type CloseAction =
  | Readonly<{ type: "ReadIssueState"; issue: number }>
  | Readonly<{ type: "CloseIssue"; issue: number; issueId: string; reason?: "NOT_PLANNED" }>;
export type CloseInput =
  | Readonly<{ type: "IssueStateRead"; issue: number; state: IssueState }>
  | Readonly<{ type: "IssueStateReadFailed"; issue: number; reason: string }>
  | Readonly<{ type: "IssueClosed"; issue: number }>
  | Readonly<{ type: "IssueCloseFailed"; issue: number; reason: string }>
  // A dry run gives this instead of performing CloseIssue.
  | Readonly<{ type: "ClosePlanned"; issue: number }>;
type Transition = Readonly<{ state: CloseState; actions: readonly CloseAction[] }>;

export function projectCloses(input: Readonly<{ issues: readonly Closable[] }>): Transition {
  return next({ checkpoint: "Done", queue: input.issues, results: [] });
}

export function stepCloses(state: CloseState, input: CloseInput): Transition {
  const [due, ...rest] = state.queue;
  const finish = (result: CloseResult["result"], reason?: string): Transition => next({
    ...state, queue: rest, results: [...state.results, { issue: due.issue, close: { result, ...reason === undefined ? {} : { reason } } }],
  });
  if (due && input.issue === due.issue) {
    if (state.checkpoint === "Check") {
      if (input.type === "IssueStateReadFailed") return finish("failed", input.reason);
      if (input.type === "IssueStateRead") {
        const { state: open, stateReason } = input.state;
        if (open === "OPEN") {
          const action = { type: "CloseIssue" as const, issue: due.issue, issueId: due.issueId, ...due.reason ? { reason: due.reason } : {} };
          return { state: { ...state, checkpoint: "Close" }, actions: [action] };
        }
        if (stateReason === (due.reason ?? "COMPLETED")) return finish("exists");
        return finish("skipped", `The issue was closed with state reason ${stateReason ?? "none"} during the pass.`);
      }
    }
    if (state.checkpoint === "Close") {
      if (input.type === "IssueClosed") return finish("closed");
      if (input.type === "IssueCloseFailed") return finish("failed", input.reason);
      if (input.type === "ClosePlanned") return finish("planned");
    }
  }
  throw new Error(`The close stage cannot accept ${input.type} at ${state.checkpoint}.`);
}

function next(state: CloseState): Transition {
  const [due] = state.queue;
  if (!due) return { state: { ...state, checkpoint: "Done" }, actions: [] };
  return { state: { ...state, checkpoint: "Check" }, actions: [{ type: "ReadIssueState", issue: due.issue }] };
}
