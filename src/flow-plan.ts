import type { FlowAction } from "./flow.ts";

// The plan of the flow's writes (Book chapter 22, "Read, decide, execute"): the one order in which a send pass makes the writes of its
// issues' actions and in which a dry run lists them. The plan is pure: the same actions give the same order.

// The stage of a write. immediate: a write that the flow makes at once, in the order of the issues: the Decisions API call, a label, a
// sub-issue's title, description, or blocked-by relation, a backlog issue, a hook, a merge, an empty commit, a retarget, and the dispatch
// of the AI review. The deferred stages come after every immediate write: post, a comment of the comment stage; close, the close stage;
// split, the split stage. The board stage's card moves come last.
export type WriteStage = "immediate" | "post" | "close" | "split";

export const writeStages: Readonly<Record<FlowAction["type"], WriteStage>> = {
  Judge: "immediate", Label: "immediate", Unlabel: "immediate", Retitle: "immediate", Describe: "immediate", Unblock: "immediate", File: "immediate",
  Hook: "immediate", Merge: "immediate", Rerun: "immediate", Retarget: "immediate", Dispatch: "immediate",
  Admission: "post", Command: "post", Question: "post", Closure: "post", Notice: "post", Retire: "post", Withdraw: "post", Triage: "post",
  Close: "close", Split: "split",
};

const stageOrder: readonly WriteStage[] = ["immediate", "post", "close", "split"];

// The entries with an action in the order of their writes: by stage, and in each stage in the order of the entries. An entry without an
// action has no write.
export function plannedWrites<T extends Readonly<{ action: Readonly<{ type: FlowAction["type"] }> | null }>>(entries: readonly T[]): T[] {
  return stageOrder.flatMap((stage) => entries.filter(({ action }) => action !== null && writeStages[action.type] === stage));
}
