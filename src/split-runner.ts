import type { WriteMode } from "./dispatch-runner.ts";
import {
  addBlockedBy, addComment, addProjectItem, addSubIssue, createIssue, listIssuesCreatedBy, moveCard, readIssueComments, readRepositoryId, readViewer,
} from "./github.ts";
import type { GitHubConnection } from "./github.ts";
import { projectSplits, stepSplits } from "./split.ts";
import type { SplitAction, SplitEntry, SplitInput, SplitState } from "./split.ts";
import type { BoardItem, BoardMetadata } from "./startup.ts";

// Runs the split stage over the given parents: the dispatch pass's Split parents, or hub mode's parents whose plan needs its children
// (Book chapter 22).
export async function runSplits(
  board: BoardMetadata, items: readonly BoardItem[], repository: string, login: string, entries: readonly SplitEntry[], github: GitHubConnection,
  mode: WriteMode = "send",
): Promise<SplitState> {
  let { state, actions } = projectSplits({ login, board, items, entries });
  while (actions.length > 0) {
    const [action, ...rest] = actions;
    const next = stepSplits(state, await perform(action));
    state = next.state;
    actions = [...rest, ...next.actions];
  }
  return state;

  async function perform(action: SplitAction): Promise<SplitInput> {
    const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
    // Each write: planned in a dry run, otherwise sent, with its answer or its failure.
    const write = async (issue: number, send: () => Promise<Omit<Extract<SplitInput, { type: "Written" }>, "type" | "issue">>): Promise<SplitInput> => {
      if (mode === "plan") return { type: "WritePlanned", issue };
      try {
        return { type: "Written", issue, ...await send() };
      } catch (error) {
        return { type: "WriteFailed", issue, reason: reason(error) };
      }
    };
    switch (action.type) {
      case "ReadViewer":
        try {
          return { type: "ViewerRead", login: await readViewer(github) };
        } catch (error) {
          return { type: "ViewerReadFailed", reason: reason(error) };
        }
      case "ListChildren":
        try {
          return { type: "ChildrenListed", issues: await listIssuesCreatedBy(github, repository, action.login) };
        } catch (error) {
          return { type: "ChildrenListFailed", reason: reason(error) };
        }
      case "ReadRepositoryId":
        try {
          return { type: "RepositoryRead", id: await readRepositoryId(github, repository) };
        } catch (error) {
          return { type: "RepositoryReadFailed", reason: reason(error) };
        }
      case "ReadComments":
        try {
          return { type: "CommentsRead", issue: action.issue, comments: await readIssueComments(github, repository, action.issue) };
        } catch (error) {
          return { type: "CommentsReadFailed", issue: action.issue, reason: reason(error) };
        }
      case "CreateChild":
        return write(action.issue, async () => ({ child: await createIssue(github, state.repositoryId!, action.title, action.body) }));
      case "AddSubIssue":
        return write(action.issue, async () => (await addSubIssue(github, action.parentId, action.childId), {}));
      case "AddItem":
        return write(action.issue, async () => ({ itemId: await addProjectItem(github, action.projectId, action.childId) }));
      case "SetStatus":
        return write(action.issue, async () => (await moveCard(github, action.move), {}));
      case "AddBlockedBy":
        return write(action.issue, async () => (await addBlockedBy(github, action.childId, action.blockingId), {}));
      case "AddComment":
        return write(action.issue, async () => ({ url: (await addComment(github, action.subjectId, action.body)).url }));
    }
  }
}

