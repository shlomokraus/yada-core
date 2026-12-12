import assert from "node:assert/strict";
import test from "node:test";
import type { IssueComment } from "../src/github.ts";
import { projectComments, stepComments } from "../src/comments.ts";
import type { Post, PostingInput, PostingState } from "../src/comments.ts";
import { questionBody, questionId } from "../src/questions.ts";

const operationId = "0".repeat(63) + "4";
const facts = {
  kind: "failed" as const, operationId, scopeRevision: `sha256:${"5".repeat(64)}`, owner: "alice", role: "Product" as const,
  resultUrl: null, reason: "Paseo has no agent 1234.", roleQuestions: [],
};
// A due question on issue 4 and a due notice on issue 5. url is the comment that asks it in the dispatch pass's read.
const question = (url: string | null = null): Post => ({
  issue: 4, subjectId: "I_4", field: "question", id: questionId(operationId, "failed"), kind: "failed", body: questionBody(facts), url,
});
// A sample notice: its marker line names its ID.
const noticeId = "n-0123456789abcdef";
const noticeText = [
  `<!-- yada-notice:v1 ${JSON.stringify({ id: noticeId, admitted_at: "2026-10-10T12:00:00Z" })} -->`,
  "@alice YADA cannot prepare a request for this issue: Issue 5 cannot be read.",
].join("\n");
const notice: Post = { issue: 5, subjectId: "I_5", field: "notice", id: noticeId, body: noticeText, url: null };
const comment = (id: string, body: string, changes: Partial<IssueComment> = {}): IssueComment => ({
  id, url: `https://github.test/${id}`, body, author: "agent-bot", editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null, ...changes,
});

// Feeds the inputs in order and returns the last transition.
function run(start: Readonly<{ state: PostingState; actions: readonly unknown[] }>, ...inputs: PostingInput[]) {
  let transition = start;
  for (const input of inputs) transition = stepComments(transition.state, input);
  return transition;
}

test("a question that the dispatch pass found asked exists, and nothing is read or posted", () => {
  assert.deepEqual(projectComments({ login: "agent-bot", posts: [question("https://github.test/IC_q")] }), {
    state: {
      checkpoint: "Done", login: "agent-bot", queue: [], identity: null,
      results: [{ issue: 4, field: "question", result: { id: question().id, kind: "failed", url: "https://github.test/IC_q", result: "exists" } }],
    },
    actions: [],
  });
});

test("each due post first reads the issue's comments again, and an existing comment is not posted again", () => {
  const started = projectComments({ login: "agent-bot", posts: [question(), notice] });
  assert.deepEqual(started.actions, [{ type: "ReadIssueComments", issue: 4 }]);
  const exists = run(started,
    { type: "IssueCommentsRead", issue: 4, comments: [comment("IC_other", "Hello"), comment("IC_q", questionBody(facts))] },
    { type: "IssueCommentsRead", issue: 5, comments: [comment("IC_n", noticeText)] });
  assert.deepEqual(exists, {
    state: {
      checkpoint: "Done", login: "agent-bot", queue: [], identity: null,
      results: [
        { issue: 4, field: "question", result: { id: question().id, kind: "failed", url: "https://github.test/IC_q", result: "exists" } },
        { issue: 5, field: "notice", result: { id: notice.id, url: "https://github.test/IC_n", result: "exists" } },
      ],
    },
    actions: [],
  });
});

test("before the first post the pass checks that GH_TOKEN acts as the agent login, and then posts each missing comment", () => {
  const started = projectComments({ login: "agent-bot", posts: [question(), notice] });
  const checking = run(started, { type: "IssueCommentsRead", issue: 4, comments: [comment("IC_x", questionBody(facts), { author: "mallory" })] });
  assert.deepEqual(checking.actions, [{ type: "ReadViewer" }]);
  const posting = run(checking, { type: "ViewerRead", login: "agent-bot[bot]" });
  assert.deepEqual(posting.actions, [{ type: "AddComment", issue: 4, subjectId: "I_4", body: questionBody(facts) }]);
  const next = run(posting, { type: "CommentAdded", issue: 4, url: "https://github.test/IC_new" });
  assert.deepEqual(next.actions, [{ type: "ReadIssueComments", issue: 5 }]);
  // The identity is checked once per pass.
  const second = run(next, { type: "IssueCommentsRead", issue: 5, comments: [] });
  assert.deepEqual(second.actions, [{ type: "AddComment", issue: 5, subjectId: "I_5", body: noticeText }]);
  assert.deepEqual(run(second, { type: "CommentAdded", issue: 5, url: "https://github.test/IC_notice" }), {
    state: {
      checkpoint: "Done", login: "agent-bot", queue: [], identity: { reason: null },
      results: [
        { issue: 4, field: "question", result: { id: question().id, kind: "failed", url: "https://github.test/IC_new", result: "posted" } },
        { issue: 5, field: "notice", result: { id: notice.id, url: "https://github.test/IC_notice", result: "posted" } },
      ],
    },
    actions: [],
  });
});

test("a token that acts as another login posts nothing in the pass, and every due post fails with the reason", () => {
  const reason = "GH_TOKEN acts as someone, not dispatch.agentLogin agent-bot.";
  const done = run(projectComments({ login: "agent-bot", posts: [question(), notice] }),
    { type: "IssueCommentsRead", issue: 4, comments: [] },
    { type: "ViewerRead", login: "someone" },
    { type: "IssueCommentsRead", issue: 5, comments: [] });
  assert.deepEqual(done, {
    state: {
      checkpoint: "Done", login: "agent-bot", queue: [], identity: { reason },
      results: [
        { issue: 4, field: "question", result: { id: question().id, kind: "failed", url: null, result: "failed", reason } },
        { issue: 5, field: "notice", result: { id: notice.id, url: null, result: "failed", reason } },
      ],
    },
    actions: [],
  });
  const unknown = run(projectComments({ login: "agent-bot", posts: [question()] }),
    { type: "IssueCommentsRead", issue: 4, comments: [] }, { type: "ViewerReadFailed", reason: "Bad credentials" });
  assert.deepEqual(unknown.state.results, [{ issue: 4, field: "question", result: { id: question().id, kind: "failed", url: null, result: "failed", reason: "Bad credentials" } }]);
});

test("a failed comment read posts nothing, and a failed post is a failed result with its reason", () => {
  const done = run(projectComments({ login: "agent-bot", posts: [question(), notice] }),
    { type: "IssueCommentsReadFailed", issue: 4, reason: "GitHub returned HTTP 502." },
    { type: "IssueCommentsRead", issue: 5, comments: [] },
    { type: "ViewerRead", login: "agent-bot" },
    { type: "CommentAddFailed", issue: 5, reason: "Resource not accessible by integration" });
  assert.deepEqual(done.state.results, [
    { issue: 4, field: "question", result: { id: question().id, kind: "failed", url: null, result: "failed", reason: "GitHub returned HTTP 502." } },
    { issue: 5, field: "notice", result: { id: notice.id, url: null, result: "failed", reason: "Resource not accessible by integration" } },
  ]);
  assert.deepEqual(done.actions, []);
});

test("an input that does not fit the posting is rejected", () => {
  const reading = projectComments({ login: "agent-bot", posts: [question()] });
  assert.throws(() => stepComments(reading.state, { type: "CommentAdded", issue: 4, url: "x" }), { message: "Comment posting cannot accept CommentAdded at Check." });
  assert.throws(() => stepComments(reading.state, { type: "IssueCommentsRead", issue: 5, comments: [] }), { message: "Comment posting cannot accept IssueCommentsRead at Check." });
});

test("a planned post finishes as planned without a URL after the same checks, and the next due post is read again", () => {
  const posting = run(projectComments({ login: "agent-bot", posts: [question(), notice] }),
    { type: "IssueCommentsRead", issue: 4, comments: [] }, { type: "ViewerRead", login: "agent-bot[bot]" });
  assert.deepEqual(posting.actions, [{ type: "AddComment", issue: 4, subjectId: "I_4", body: questionBody(facts) }]);
  const planned = run(posting, { type: "CommentPlanned", issue: 4 } as PostingInput);
  assert.deepEqual(planned.actions, [{ type: "ReadIssueComments", issue: 5 }]);
  const done = run(planned, { type: "IssueCommentsRead", issue: 5, comments: [] }, { type: "CommentPlanned", issue: 5 } as PostingInput);
  assert.deepEqual(done, {
    state: {
      checkpoint: "Done", login: "agent-bot", queue: [], identity: { reason: null },
      results: [
        { issue: 4, field: "question", result: { id: question().id, kind: "failed", url: null, result: "planned" } },
        { issue: 5, field: "notice", result: { id: notice.id, url: null, result: "planned" } },
      ],
    },
    actions: [],
  });
  assert.throws(() => stepComments(projectComments({ login: "agent-bot", posts: [question()] }).state, { type: "CommentPlanned", issue: 4 } as PostingInput), {
    message: "Comment posting cannot accept CommentPlanned at Check.",
  });
  assert.throws(() => stepComments(posting.state, { type: "CommentPlanned", issue: 5 } as PostingInput), { message: "Comment posting cannot accept CommentPlanned at Post." });
});

test("a closure comment is checked and posted like a question, and a comment that already asks it is not posted again (#17)", () => {
  const closure = { issue: 1, subjectId: "I_1", field: "closure" as never, id: "c-1", body: '<!-- yada-closure:v1 {"id":"c-1","pr":"u","head":"h"} -->\nYADA closes this issue.', url: null };
  const start = projectComments({ login: "agent-bot", posts: [closure] });
  assert.deepEqual(start.actions, [{ type: "ReadIssueComments", issue: 1 }]);
  const existing = { id: "IC_c", url: "https://github.test/1#c", body: closure.body, author: "agent-bot", editor: null, createdAt: "2026-10-24T00:00:00Z", lastEditedAt: null };
  assert.deepEqual(stepComments(start.state, { type: "IssueCommentsRead", issue: 1, comments: [existing] }).state.results, [
    { issue: 1, field: "closure", result: { id: "c-1", url: "https://github.test/1#c", result: "exists" } },
  ]);
  const posting = stepComments(stepComments(start.state, { type: "IssueCommentsRead", issue: 1, comments: [{ ...existing, author: "mallory" }] }).state,
    { type: "ViewerRead", login: "agent-bot[bot]" });
  assert.deepEqual(posting.actions, [{ type: "AddComment", issue: 1, subjectId: "I_1", body: closure.body }]);
});

test("a comment of an admission record is not posted again when the fresh read holds it, and another account's copy does not count", async () => {
  const { admissionComments } = await import("../src/admission.ts");
  const [part2, , head] = admissionComments({ at: "2026-10-31T18:56:35Z", labels: [], title: "Long", text: "x".repeat(130_000) });
  const post = (id: string, body: string): Post => ({ issue: 4, subjectId: "I_4", field: "admission", id, body, url: null });
  const posted = comment("IC_part2", part2.body);
  assert.deepEqual(run(projectComments({ login: "agent-bot", posts: [post(part2.id, part2.body)] }), { type: "IssueCommentsRead", issue: 4, comments: [posted] }).state.results,
    [{ issue: 4, field: "admission", result: { id: part2.id, url: posted.url, result: "exists" } }]);
  // The head is due while only its parts exist, and another account's head does not count.
  const foreign = comment("IC_head", head.body, { author: "mallory" });
  assert.deepEqual(run(projectComments({ login: "agent-bot", posts: [post(head.id, head.body)] }), { type: "IssueCommentsRead", issue: 4, comments: [posted, foreign] }).actions,
    [{ type: "ReadViewer" }]);
});
