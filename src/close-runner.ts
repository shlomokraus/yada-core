import { projectCloses, stepCloses } from "./close.ts";
import type { Closable, CloseAction, CloseInput, CloseState } from "./close.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import { closeIssueAsCompleted, closeIssueAsNotPlanned, readIssueState } from "./github.ts";
import type { GitHubConnection } from "./github.ts";

// Runs the close stage over the given issues: the Closing issues of a pass, or hub mode's sub-issues and parents to close (Book
// chapter 22).
export async function runCloses(repository: string, issues: readonly Closable[], github: GitHubConnection, mode: WriteMode = "send"): Promise<CloseState> {
  let { state, actions } = projectCloses({ issues });
  while (actions.length > 0) {
    const [action, ...rest] = actions;
    const next = stepCloses(state, await perform(action));
    state = next.state;
    actions = [...rest, ...next.actions];
  }
  return state;

  async function perform(action: CloseAction): Promise<CloseInput> {
    const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
    switch (action.type) {
      case "ReadIssueState":
        try {
          return { type: "IssueStateRead", issue: action.issue, state: await readIssueState(github, repository, action.issue) };
        } catch (error) {
          return { type: "IssueStateReadFailed", issue: action.issue, reason: reason(error) };
        }
      case "CloseIssue":
        if (mode === "plan") return { type: "ClosePlanned", issue: action.issue };
        try {
          await (action.reason === "NOT_PLANNED" ? closeIssueAsNotPlanned : closeIssueAsCompleted)(github, action.issueId);
          return { type: "IssueClosed", issue: action.issue };
        } catch (error) {
          return { type: "IssueCloseFailed", issue: action.issue, reason: reason(error) };
        }
    }
  }
}

