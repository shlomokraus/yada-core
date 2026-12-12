import { admissionPosted } from "./admission.ts";
import type { IssueComment } from "./github.ts";
import { askingComment } from "./questions.ts";
import type { QuestionKind } from "./questions.ts";

// One comment that the pass shows on an issue: the question at its frontier, the notice of a request that cannot be prepared or of
// an issue closed after its merge, or the closure comment of an observed merge (#17 plan C-8). In hub mode also the flow's command
// comment, whose id is its key, its judgment comment, its P2 triage comment, whose id is the head that it triaged, and a comment of an
// issue's admission record, whose id is "head" or its part and digest (Book chapter 22).
// subjectId is the issue's node ID. kind is present for questions. url is the comment that asks it in the dispatch pass's
// comment read, or null when that read has none or the pass did not read the issue's comments. thread is present for the flow's
// comment on a pull request of the issue or on one of its sub-issues: subjectId is then its node ID, and the read before the post reads
// its comments.
export type Post = Readonly<{
  issue: number;
  subjectId: string;
  field: "question" | "notice" | "closure" | "command" | "judgment" | "triage" | "admission" | "hook";
  id: string;
  kind?: QuestionKind;
  body: string;
  url: string | null;
  thread?: Thread;
}>;
// The issue or pull request whose comments a post reads before it posts.
export type Thread = Readonly<{ kind: "issue" | "pullRequest"; number: number }>;

// What happened to one post. exists means that a comment already asks it. reason is present for failed.
// planned means that a dry run would have posted it here. Only a dry run gives it.
export type PostResult = Readonly<{ id: string; kind?: QuestionKind; url: string | null; result: "posted" | "exists" | "failed" | "planned"; reason?: string }>;

// queue holds the due posts not yet finished, in board order. In Check, Identify, and Post, its first entry is the current one.
// identity is null until the pass checks the login that GH_TOKEN acts as. Its reason is null when that login is the agent login.
export type PostingState = Readonly<{
  checkpoint: "Check" | "Identify" | "Post" | "Done";
  login: string;
  queue: readonly Post[];
  identity: Readonly<{ reason: string | null }> | null;
  results: readonly Readonly<{ issue: number; field: Post["field"]; result: PostResult }>[];
}>;
export type PostingAction =
  | Readonly<{ type: "ReadIssueComments"; issue: number; thread?: Thread }>
  | Readonly<{ type: "ReadViewer" }>
  | Readonly<{ type: "AddComment"; issue: number; subjectId: string; body: string }>;
export type PostingInput =
  | Readonly<{ type: "IssueCommentsRead"; issue: number; comments: readonly IssueComment[] }>
  | Readonly<{ type: "IssueCommentsReadFailed"; issue: number; reason: string }>
  | Readonly<{ type: "ViewerRead"; login: string }>
  | Readonly<{ type: "ViewerReadFailed"; reason: string }>
  | Readonly<{ type: "CommentAdded"; issue: number; url: string }>
  | Readonly<{ type: "CommentAddFailed"; issue: number; reason: string }>
  // A dry run gives this instead of performing AddComment.
  | Readonly<{ type: "CommentPlanned"; issue: number }>;
type Transition = Readonly<{ state: PostingState; actions: readonly PostingAction[] }>;

// login is the configured agent login: only its comments ask a question or a notice, and GH_TOKEN must act as it.
// A post that the dispatch pass found asked exists at once. Every other post is due.
export function projectComments(input: Readonly<{ login: string; posts: readonly Post[] }>): Transition {
  const results: PostingState["results"][number][] = [];
  const queue: Post[] = [];
  for (const post of input.posts) {
    if (post.url === null) queue.push(post);
    else results.push({ issue: post.issue, field: post.field, result: { ...describe(post), url: post.url, result: "exists" } });
  }
  return next({ checkpoint: "Done", login: input.login, queue, identity: null, results });
}

export function stepComments(state: PostingState, input: PostingInput): Transition {
  const [due, ...rest] = state.queue;
  const finish = (result: PostResult["result"], url: string | null, reason?: string, changes: Partial<PostingState> = {}): Transition => next({
    ...state, ...changes, queue: rest,
    results: [...state.results, { issue: due.issue, field: due.field, result: { ...describe(due), url, result, ...(reason === undefined ? {} : { reason }) } }],
  });
  const post = (changes: Partial<PostingState> = {}): Transition => ({
    state: { ...state, ...changes, checkpoint: "Post" },
    actions: [{ type: "AddComment", issue: due.issue, subjectId: due.subjectId, body: due.body }],
  });
  const current = due && (!("issue" in input) || input.issue === due.issue);
  if (current && state.checkpoint === "Check") {
    if (input.type === "IssueCommentsReadFailed") return finish("failed", null, input.reason);
    if (input.type === "IssueCommentsRead") {
      // The latest complete read of the pass decides. A comment that asks it is never posted again.
      const asked = due.field === "admission" ? admissionPosted(input.comments, state.login, due.id) : askingComment(input.comments, state.login, due.field, due.id);
      if (asked) return finish("exists", asked.url);
      if (state.identity === null) return { state: { ...state, checkpoint: "Identify" }, actions: [{ type: "ReadViewer" }] };
      if (state.identity.reason !== null) return finish("failed", null, state.identity.reason);
      return post();
    }
  }
  if (current && state.checkpoint === "Identify") {
    // A token of another login would post comments that never count as asked, so the pass posts nothing.
    if (input.type === "ViewerReadFailed") return finish("failed", null, input.reason, { identity: { reason: input.reason } });
    if (input.type === "ViewerRead") {
      const reason = identityReason(input.login, state.login);
      if (reason === null) return post({ identity: { reason: null } });
      return finish("failed", null, reason, { identity: { reason } });
    }
  }
  if (current && state.checkpoint === "Post") {
    if (input.type === "CommentAdded") return finish("posted", input.url);
    if (input.type === "CommentAddFailed") return finish("failed", null, input.reason);
    if (input.type === "CommentPlanned") return finish("planned", null);
  }
  throw new Error(`Comment posting cannot accept ${input.type} at ${state.checkpoint}.`);
}

// null when GH_TOKEN acts as login, or the reason why it does not. A GitHub App token reports its login with one trailing [bot].
export function identityReason(viewer: string, login: string): string | null {
  const actual = viewer.replace(/\[bot\]$/, "");
  return actual === login ? null : `GH_TOKEN acts as ${actual}, not dispatch.agentLogin ${login}.`;
}

function describe(post: Post): Pick<PostResult, "id" | "kind"> {
  return post.kind === undefined ? { id: post.id } : { id: post.id, kind: post.kind };
}

// Posts are checked one at a time, so each comment read comes right before its post.
function next(state: PostingState): Transition {
  const [due] = state.queue;
  if (!due) return { state: { ...state, checkpoint: "Done" }, actions: [] };
  const read = due.thread === undefined ? {} : { thread: due.thread };
  return { state: { ...state, checkpoint: "Check" }, actions: [{ type: "ReadIssueComments", issue: due.issue, ...read }] };
}
