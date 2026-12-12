import { projectComments, stepComments } from "./comments.ts";
import type { Post, PostingAction, PostingInput, PostingState } from "./comments.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import { addComment, readIssueComments, readPullRequestComments, readViewer } from "./github.ts";
import type { ChangeKey, GitHubConnection, IssueComment } from "./github.ts";
import { recordOwnComment } from "./read-cache.ts";

// Runs the comment stage over the posts: each due post's fresh comment read, the login check, and the post, or its plan in a dry run.
// Hub mode's flow posts its questions, commands, and judgments through it too (Book chapter 22). cache is the project's folder of the
// read cache (Book chapter 21, "The read cache") with the probe keys of this pass: a post on an issue goes into the issue's files there,
// with the issue's comments of the fresh read before it (#405). A file that cannot be read or written stays as it is.
export async function runPosts(
  login: string, repository: string, posts: readonly Post[], github: GitHubConnection, mode: WriteMode = "send",
  cache?: Readonly<{ folder: string; keys: Readonly<Record<number, ChangeKey>> }>,
): Promise<PostingState> {
  // The comments of each issue's latest fresh read in this stage.
  const shown = new Map<number, readonly IssueComment[]>();
  let { state, actions } = projectComments({ login, posts });
  while (actions.length > 0) {
    const [action, ...rest] = actions;
    const next = stepComments(state, await perform(action));
    state = next.state;
    actions = [...rest, ...next.actions];
  }
  return state;

  async function perform(action: PostingAction): Promise<PostingInput> {
    const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
    switch (action.type) {
      case "ReadIssueComments":
        try {
          const comments = action.thread?.kind === "pullRequest"
            ? await readPullRequestComments(github, repository, action.thread.number) : await readIssueComments(github, repository, action.thread?.number ?? action.issue);
          if (action.thread?.kind !== "pullRequest") shown.set(action.thread?.number ?? action.issue, comments);
          return { type: "IssueCommentsRead", issue: action.issue, comments };
        } catch (error) {
          return { type: "IssueCommentsReadFailed", issue: action.issue, reason: reason(error) };
        }
      case "ReadViewer":
        try {
          return { type: "ViewerRead", login: await readViewer(github) };
        } catch (error) {
          return { type: "ViewerReadFailed", reason: reason(error) };
        }
      case "AddComment":
        if (mode === "plan") return { type: "CommentPlanned", issue: action.issue };
        try {
          const added = await addComment(github, action.subjectId, action.body);
          const due = posts.find((post) => post.issue === action.issue && post.subjectId === action.subjectId && post.body === action.body);
          const number = due && due.thread?.kind !== "pullRequest" ? due.thread?.number ?? due.issue : null;
          const key = number === null ? undefined : cache?.keys[number];
          const read = number === null ? undefined : shown.get(number);
          if (cache !== undefined && added.own && number !== null && key !== undefined && read !== undefined) {
            await recordOwnComment(cache.folder, number, added.own, key, read).catch(() => {});
          }
          return { type: "CommentAdded", issue: action.issue, url: added.url };
        } catch (error) {
          return { type: "CommentAddFailed", issue: action.issue, reason: reason(error) };
        }
    }
  }
}

