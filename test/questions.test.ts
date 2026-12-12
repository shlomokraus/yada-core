import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { IssueComment } from "../src/github.ts";
import { askingComment, findAnswer, offered, questionBody, questionId } from "../src/questions.ts";
import type { QuestionFacts, QuestionKind } from "../src/questions.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const operationId = "0".repeat(63) + "1";
const scopeRevision = `sha256:${"5".repeat(64)}`;
const facts = (kind: QuestionKind, changes: Partial<QuestionFacts> = {}): QuestionFacts => ({
  kind, operationId, scopeRevision, owner: "alice", role: kind === "approval" ? "Architect" : "Product",
  resultUrl: "https://github.test/4#result", reason: "Paseo has no agent 1234.", roleQuestions: [], ...changes,
});

// A comment as readIssueComments returns it. Unedited, by the agent login, unless changes say otherwise.
function comment(id: string, body: string, changes: Partial<IssueComment> = {}): IssueComment {
  return { id, url: `https://github.test/4#${id}`, body, author: "agent-bot", editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null, ...changes };
}

test("a question ID is q- and 16 hex digits of the operation key and the kind", () => {
  assert.equal(questionId(operationId, "review"), `q-${sha256(JSON.stringify(["yada.question.v1", operationId, "review"])).slice(0, 16)}`);
  assert.match(questionId(operationId, "failed"), /^q-[0-9a-f]{16}$/);
  assert.notEqual(questionId(operationId, "failed"), questionId(operationId, "blocked"));
});

test("review and approval questions offer approve and retry, blocked, failed, and rounds questions offer only retry, and a merge question only approve", () => {
  assert.deepEqual(offered, {
    review: ["approve", "retry"], approval: ["approve", "retry"], blocked: ["retry"], failed: ["retry"], rounds: ["retry"], merge: ["approve"], release: ["approve"],
  });
});

test("a rounds question states its reason, offers only retry, and its retry runs the Fixer once more (#17 T-2)", () => {
  const id = questionId(operationId, "rounds" as QuestionKind);
  const reason = "The Reviewer requested changes 3 times on PR https://github.com/example/one/pull/9.";
  assert.equal(questionBody(facts("rounds" as QuestionKind, { role: "Reviewer", reason })), [
    `<!-- yada-question:v1 {"id":"${id}","operation_id":"${operationId}","kind":"rounds","scope_revision":"${scopeRevision}"} -->`,
    "@alice YADA needs your decision on this issue.",
    "",
    `Question ${id}: ${reason}`,
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    `- \`yada ${id} retry\`: run Fixer once more on the same PR. Lines after the first line go to the new run.`,
    "",
    "Do not edit your reply. YADA ignores edited comments.",
    "To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.",
    `Scope revision: ${scopeRevision}`,
  ].join("\n"));
});

// The merge question and the question of a refused merge attempt (#17 T-3, spec section 7, plan C-7 and D-15).
const pullUrl = "https://github.com/example/one/pull/9";
const head = "a".repeat(40);
const pullRequest = { url: pullUrl, number: 9, head };

test("a merge question names the PR and its head, offers only approve, and its approval merges that head and closes the issue (#17 T-3)", () => {
  const id = questionId(operationId, "merge" as QuestionKind);
  const reason = `PR ${pullUrl} at head ${head} passes the merge gate. It needs the owner's approval to merge.`;
  assert.equal(questionBody(facts("merge" as QuestionKind, { role: "Reviewer", reason, pullRequest } as never)), [
    `<!-- yada-question:v1 {"id":"${id}","operation_id":"${operationId}","kind":"merge","scope_revision":"${scopeRevision}"} -->`,
    "@alice YADA needs your decision on this issue.",
    "",
    `Question ${id}: PR ${pullUrl} at head ${head} has the Reviewer's approval, a Book check, and its required checks. Approve to let YADA merge it.`,
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    `- \`yada ${id} approve\`: merge PR #9 at head ${head}, then close this issue.`,
    "",
    "Do not edit your reply. YADA ignores edited comments.",
    "To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.",
    `Scope revision: ${scopeRevision}`,
  ].join("\n"));
  // Only approve answers it; a retry line names it but does not count.
  const asked = comment("IC_q", questionBody(facts("merge" as QuestionKind, { role: "Reviewer", reason, pullRequest } as never)));
  const later = { createdAt: "2026-10-23T11:00:00Z", author: "alice" };
  assert.equal(findAnswer([asked, comment("IC_r", `yada ${id} retry`, later)], { id, kind: "merge" as QuestionKind, asked }), null);
  assert.equal(findAnswer([asked, comment("IC_a", `yada ${id} approve`, later)], { id, kind: "merge" as QuestionKind, asked })?.answer, "approve");
});

test("the failed question of a refused merge attempt states GitHub's refusal and its retry runs the merge again (#17 T-3)", () => {
  const attempt = "7".repeat(64);
  const id = questionId(attempt, "failed");
  const reason = `GitHub refused to merge PR ${pullUrl} at head ${head}: Head branch was modified. Review and try the merge again.`;
  assert.equal(questionBody(facts("failed", { operationId: attempt, role: "Reviewer", resultUrl: null, reason, pullRequest } as never)), [
    `<!-- yada-question:v1 {"id":"${id}","operation_id":"${attempt}","kind":"failed","scope_revision":"${scopeRevision}"} -->`,
    "@alice YADA needs your decision on this issue.",
    "",
    `Question ${id}: ${reason}`,
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    `- \`yada ${id} retry\`: run the merge again.`,
    "",
    "Do not edit your reply. YADA ignores edited comments.",
    "To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.",
    `Scope revision: ${scopeRevision}`,
  ].join("\n"));
});

test("a question comment starts with its marker line and follows the spec wording", () => {
  const id = questionId(operationId, "review");
  assert.equal(questionBody(facts("review")), [
    `<!-- yada-question:v1 {"id":"${id}","operation_id":"${operationId}","kind":"review","scope_revision":"${scopeRevision}"} -->`,
    "@alice YADA needs your decision on this issue.",
    "",
    `Question ${id}: The Product result https://github.test/4#result includes mockups. Review them.`,
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    `- \`yada ${id} approve\`: continue with Architect.`,
    `- \`yada ${id} retry\`: run Product again. Lines after the first line go to the new run.`,
    "",
    "Do not edit your reply. YADA ignores edited comments.",
    "To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.",
    `Scope revision: ${scopeRevision}`,
  ].join("\n"));
});

test("with skip-architect, a review question's approve line starts the Worker instead of Architect, and nothing else changes (skip labels L-4)", () => {
  const id = questionId(operationId, "review");
  const plain = questionBody(facts("review"));
  const skipping = questionBody(facts("review", { skipsArchitect: true } as Partial<QuestionFacts>));
  assert.equal(skipping, plain.replace(`- \`yada ${id} approve\`: continue with Architect.`, `- \`yada ${id} approve\`: continue with the Worker, without an Architect plan.`));
  assert.notEqual(skipping, plain);
  // Other kinds do not change.
  for (const kind of ["approval", "failed", "blocked"] as const) {
    assert.equal(questionBody(facts(kind, { skipsArchitect: true } as Partial<QuestionFacts>)), questionBody(facts(kind)));
  }
});

test("each kind states its own question, and only review and approval show the approve line", () => {
  const approval = questionBody(facts("approval"));
  const approvalId = questionId(operationId, "approval");
  assert.match(approval, new RegExp(`\\nQuestion ${approvalId}: The Architect result https://github.test/4#result contains a plan\\. Approve it or ask for a retry\\.\\n`));
  assert.ok(approval.includes(`- \`yada ${approvalId} approve\`: accept the plan. YADA then starts nothing more for this issue.\n`));
  assert.ok(approval.includes(`- \`yada ${approvalId} retry\`: run Architect again.`));

  const roleQuestions = [{ id: "Q-1", question: "Which board?" }, { id: "Q-2", question: "Keep the label?" }];
  const blockedId = questionId(operationId, "blocked");
  const blocked = questionBody(facts("blocked", { role: "Architect", roleQuestions }));
  assert.ok(blocked.includes([
    `Question ${blockedId}: Architect reported blocked in https://github.test/4#result. Its questions are listed below. Answer them in your retry.`,
    "",
    "- Q-1: Which board?",
    "- Q-2: Keep the label?",
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    `- \`yada ${blockedId} retry\`: run Architect again. Lines after the first line go to the new run.`,
    "",
  ].join("\n")), blocked);
  assert.ok(!blocked.includes("approve"));

  const failedId = questionId(operationId, "failed");
  const failed = questionBody(facts("failed", { resultUrl: null }));
  assert.ok(failed.startsWith(`<!-- yada-question:v1 {"id":"${failedId}","operation_id":"${operationId}","kind":"failed","scope_revision":"${scopeRevision}"} -->\n`));
  assert.ok(failed.includes(`\nQuestion ${failedId}: Paseo has no agent 1234.\n\nReply with`));
  assert.ok(!failed.includes("approve"));
});

test("a review question with a judgment states the judgment's result, shows its block after the statement, and keeps the mockups sentence", () => {
  const id = questionId(operationId, "review");
  const block = "Judgment j-0123456789abcdef: found problems (https://github.test/4#judgment)\n- spec_addresses_issue: no, 0.97 (problem)";
  const statement = (result: string, mockups: boolean) => {
    const body = questionBody(facts("review", { judgment: { result, block: result === "unavailable" ? "Judgment: unavailable. The Decisions API returned HTTP 400." : block, mockups } } as Partial<QuestionFacts>));
    return body.slice(body.indexOf(`Question ${id}: `), body.indexOf("\n\nReply with"));
  };
  assert.equal(statement("problems", false),
    `Question ${id}: The judgment found problems in the Product result https://github.test/4#result. Review it.\n\n${block}`);
  assert.equal(statement("uncertain", false).split("\n")[0],
    `Question ${id}: The judgment could not decide whether the Product result https://github.test/4#result is complete. Review it.`);
  assert.equal(statement("unavailable", false),
    `Question ${id}: YADA could not judge the Product result https://github.test/4#result. Review it.\n\nJudgment: unavailable. The Decisions API returned HTTP 400.`);
  assert.equal(statement("passed", true), `Question ${id}: The Product result https://github.test/4#result includes mockups. Review them.\n\n${block}`);
  assert.equal(statement("problems", true).split("\n")[0],
    `Question ${id}: The judgment found problems in the Product result https://github.test/4#result. Review it. It also includes mockups.`);
  assert.equal(statement("unavailable", true).split("\n")[0],
    `Question ${id}: YADA could not judge the Product result https://github.test/4#result. Review it. It also includes mockups.`);
  // The answers that the question offers do not change.
  const body = questionBody(facts("review", { judgment: { result: "problems", block, mockups: false } } as Partial<QuestionFacts>));
  assert.ok(body.includes(`\n\nReply with a new comment whose first line is one of these:\n\n- \`yada ${id} approve\`: continue with Architect.\n- \`yada ${id} retry\`: run Product again.`), body);
});

test("an approval question shows the plan's mode and the judgment block, says when the judgment did not pass, and always offers approve", () => {
  const id = questionId(operationId, "approval");
  const block = "Judgment j-0123456789abcdef: found problems (https://github.test/4#IC_judgment)\n- plan_mode: split, 0.95\n- plan_covers_criteria: no, 0.96 (problem)";
  const shown = (judgment: Record<string, unknown>) => {
    const body = questionBody(facts("approval", { judgment } as Partial<QuestionFacts>));
    assert.ok(body.includes(`\n\nReply with a new comment whose first line is one of these:\n\n- \`yada ${id} approve\`: accept the plan. YADA then starts nothing more for this issue.\n- \`yada ${id} retry\`: run Architect again.`), body);
    return body.slice(body.indexOf(`Question ${id}: `), body.indexOf("\n\nReply with"));
  };
  const statement = `Question ${id}: The Architect result https://github.test/4#result contains a plan. Approve it or ask for a retry.`;
  assert.equal(shown({ result: "problems", block, mockups: false, mode: "split" }), `${statement} The judgment did not pass it; see below.\n\nMode: split\n${block}`);
  assert.equal(shown({ result: "passed", block, mockups: false, mode: "single" }), `${statement}\n\nMode: single\n${block}`);
  assert.equal(shown({ result: "uncertain", block, mockups: false, mode: "not declared" }), `${statement} The judgment did not pass it; see below.\n\nMode: not declared\n${block}`);
  assert.equal(shown({ result: "unavailable", block: "Judgment: unavailable. The Decisions API returned HTTP 400.", mockups: false, mode: "not declared" }),
    `${statement} The judgment did not pass it; see below.\n\nMode: not declared\nJudgment: unavailable. The Decisions API returned HTTP 400.`);
  // Without a judgment, the approval question reads as before judgments existed.
  assert.equal(shown(undefined as unknown as Record<string, unknown>), statement);
});

test("the notes of a review or approval question follow its judgment block after a blank line, and nothing else changes (#21 R-2, R-3)", () => {
  const block = "Judgment j-0123456789abcdef: passed (https://github.test/4#IC_judgment)\n- plan_mode: single, 0.97";
  const note = "Spec judgment j-fedcba9876543210 (https://github.test/4#IC_spec_judgment): uncertain, no item named; continued without review.";
  const judgment = { result: "passed", block, mockups: false, mode: "single" } as QuestionFacts["judgment"];
  const plain = questionBody(facts("approval", { judgment }));
  const noted = questionBody(facts("approval", { judgment, notes: [note] } as Partial<QuestionFacts>));
  assert.equal(noted, plain.replace(`\n${block}\n\nReply with`, `\n${block}\n\n${note}\n\nReply with`));
  assert.notEqual(noted, plain);
  // Without notes, or with none, the question is unchanged.
  assert.equal(questionBody(facts("approval", { judgment, notes: [] } as Partial<QuestionFacts>)), plain);
  const earlier = "Earlier spec judgment j-0123456789abcdef (https://github.test/4#IC_judgment): uncertain, item named; revised once without review.";
  const review = { result: "uncertain", block: "Judgment j-1: uncertain (https://github.test/4#j1)", mockups: false } as QuestionFacts["judgment"];
  assert.ok(questionBody(facts("review", { judgment: review, notes: [earlier] } as Partial<QuestionFacts>))
    .includes(`\n\nJudgment j-1: uncertain (https://github.test/4#j1)\n\n${earlier}\n\nReply with`));
});

test("the comment that asks a question is the earliest one by the agent login, last edited by nobody else, whose first line is its marker", () => {
  const id = questionId(operationId, "review");
  const body = questionBody(facts("review"));
  const other = questionBody(facts("failed"));
  const comments = [
    comment("IC_1", body, { author: "mallory" }),
    comment("IC_2", body, { editor: "mallory", lastEditedAt: "2026-10-23T10:05:00Z" }),
    comment("IC_3", other),
    comment("IC_4", `Quoted:\n${body}`),
    comment("IC_5", body.replace("yada-question:v1", "yada-notice:v1")),
    comment("IC_6", body, { editor: "agent-bot", lastEditedAt: "2026-10-23T10:05:00Z" }),
    comment("IC_7", body),
  ];
  assert.equal(askingComment(comments, "agent-bot", "question", id)?.id, "IC_6");
  assert.equal(askingComment(comments.slice(0, 5), "agent-bot", "question", id), null);
  assert.equal(askingComment([comment("IC_8", body.replace("\n", "\r\n"))], "agent-bot", "question", id)?.id, "IC_8");

  const noticed = "n-0123456789abcdef";
  const notice = `<!-- yada-notice:v1 {"id":"${noticed}"} -->\n@alice Unknown.`;
  assert.equal(askingComment([comment("IC_9", notice)], "agent-bot", "notice", noticed)?.id, "IC_9");
  assert.equal(askingComment([comment("IC_9", notice)], "agent-bot", "question", noticed), null);
});

test("an answer is a later, unedited comment by anyone whose trimmed first line names the question and an offered word, and the first one counts", () => {
  const id = questionId(operationId, "failed");
  const asked = comment("IC_q", questionBody(facts("failed")), { createdAt: "2026-10-23T10:00:00Z" });
  const answer = (commentId: string, body: string, changes: Partial<IssueComment> = {}) =>
    comment(commentId, body, { author: "alice", createdAt: "2026-10-23T11:00:00Z", ...changes });
  const ignored = [
    answer("IC_3", `yada ${id} retry`, { lastEditedAt: "2026-10-23T11:01:00Z", editor: "alice" }),
    answer("IC_4", `yada ${id} retry`, { createdAt: "2026-10-23T09:00:00Z" }),
    answer("IC_5", `yada ${id} retry`, { createdAt: "2026-10-23T10:00:00Z" }),
    answer("IC_6", `yada ${questionId(operationId, "blocked")} retry`),
    answer("IC_7", `yada ${id} approve`),
    answer("IC_8", `Yada ${id} retry`),
    answer("IC_9", `yada  ${id} retry`),
    answer("IC_10", `Please: yada ${id} retry`),
    answer("IC_11", `notes first\nyada ${id} retry`),
  ];
  for (const ignoredComment of ignored) assert.equal(findAnswer([asked, ignoredComment], { id, kind: "failed", asked }), null, ignoredComment.id);
  assert.equal(findAnswer([asked, ...ignored], { id, kind: "failed", asked }), null);

  const valid = answer("IC_20", `  yada ${id} retry  \r\nUse the other board.\n\nKeep it small.\n`);
  assert.deepEqual(findAnswer([asked, ...ignored, valid], { id, kind: "failed", asked }), {
    answer: "retry", comment: valid, notes: "Use the other board.\n\nKeep it small.",
  });
  assert.deepEqual(findAnswer([asked, answer("IC_21", `yada ${id} retry`)], { id, kind: "failed", asked })?.notes, "");
  // The owner decided on 2026-10-24 that anyone may answer: another person, an agent, or the lead.
  for (const author of ["mallory", "agent-bot", null]) {
    const other = answer("IC_22", `yada ${id} retry`, { author });
    assert.deepEqual(findAnswer([asked, other], { id, kind: "failed", asked }), { answer: "retry", comment: other, notes: "" }, String(author));
  }

  const reviewId = questionId(operationId, "review");
  const review = comment("IC_r", questionBody(facts("review")));
  const approve = answer("IC_30", `yada ${reviewId} approve`);
  const retry = answer("IC_31", `yada ${reviewId} retry\nAgain.`);
  assert.deepEqual(findAnswer([review, approve, retry], { id: reviewId, kind: "review", asked: review }), { answer: "approve", comment: approve, notes: "" });
  assert.deepEqual(findAnswer([review, retry, approve], { id: reviewId, kind: "review", asked: review }), { answer: "retry", comment: retry, notes: "Again." });
});

test("a configured answer login rejects another author and the agent for approval and retry", () => {
  const asked = comment("IC_q", questionBody(facts("approval")));
  const id = questionId(operationId, "approval");
  for (const word of ["approve", "retry"] as const) {
    const command = `yada ${id} ${word}`;
    const other = comment(`IC_other_${word}`, command, { author: "mallory", createdAt: "2026-10-23T11:00:00Z" });
    const agent = comment(`IC_agent_${word}`, command, { author: "agent-bot", createdAt: "2026-10-23T11:01:00Z" });
    const owner = comment(`IC_owner_${word}`, command, { author: "alice", createdAt: "2026-10-23T11:02:00Z" });
    assert.equal(findAnswer([asked, other, agent], { id, kind: "approval", asked }, "alice"), null);
    assert.deepEqual(findAnswer([asked, other, agent, owner], { id, kind: "approval", asked }, "alice"),
      { answer: word, comment: owner, notes: "" });
    assert.deepEqual(findAnswer([asked, other, agent], { id, kind: "approval", asked })?.comment.id, other.id);
  }
});

test("a flow question without a scope revision has no scope revision in its marker or text, and its approve effect can be the flow's own", () => {
  const { scopeRevision: _, ...rest } = facts("review");
  const body = questionBody({ ...rest, approveEffect: "add agent:spec-approved and start the Architect." });
  const id = questionId(operationId, "review");
  assert.deepEqual(body.split("\n"), [
    `<!-- yada-question:v1 {"id":"${id}","operation_id":"${operationId}","kind":"review"} -->`,
    "@alice YADA needs your decision on this issue.",
    "",
    `Question ${id}: The Product result https://github.test/4#result includes mockups. Review them.`,
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    `- \`yada ${id} approve\`: add agent:spec-approved and start the Architect.`,
    `- \`yada ${id} retry\`: run Product again. Lines after the first line go to the new run.`,
    "",
    "Do not edit your reply. YADA ignores edited comments.",
    "To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.",
  ]);
  assert.equal(askingComment([comment("IC_q", body)], "agent-bot", "question", id)?.id, "IC_q");
});

test("a command marker is the last line of a command comment and names its key", async () => {
  const { commandKey, commandMarker } = await import("../src/questions.ts") as Record<string, any>;
  assert.equal(commandMarker("architect@spec-r3"), '<!-- yada-command:v1 {"key":"architect@spec-r3"} -->');
  assert.equal(commandKey(`@architect\n🤖 **YADA**\n\n${commandMarker("architect@spec-r3")}\r\n`), "architect@spec-r3");
  for (const body of [`${commandMarker("architect@spec-r3")}\n@architect`, "@architect", '<!-- yada-command:v1 {"key":3} -->', "<!-- yada-command:v1 [] -->"]) {
    assert.equal(commandKey(body), null, body);
  }
});

// The notice of a blocker closed with another reason than completed (Book chapter 9, "Identities and markers"): one per issue and
// blocker, with the owner's three ways on.
test("a blocker notice ID is n- and 16 hex digits of the issue and the blocker, and its comment names the blocker and its state reason", async () => {
  const { blockerNoticeId, blockerNoticeBody } = await import("../src/questions.ts") as any;
  const id = `n-${sha256(JSON.stringify(["yada.notice.v1.blocker", "example/one", 4, 9])).slice(0, 16)}`;
  assert.equal(blockerNoticeId("example/one", 4, 9), id);
  assert.notEqual(blockerNoticeId("example/one", 4, 10), id);
  assert.notEqual(blockerNoticeId("example/one", 5, 9), id);
  assert.equal(blockerNoticeBody({ repository: "example/one", issue: 4, owner: "alice", blocker: 9, stateReason: "NOT_PLANNED" }), [
    `<!-- yada-notice:v1 {"id":"${id}","blocker":9} -->`,
    "@alice Issue #9 blocks this issue, and it was closed with state reason NOT_PLANNED. YADA does not start this issue while #9 blocks it.",
    "To start without #9, remove the blocked-by relation. To deliver #9 first, reopen it. To stop, move this issue's card to Done.",
  ].join("\n"));
  // GitHub gives no state reason: the comment says none.
  assert.match(blockerNoticeBody({ repository: "example/one", issue: 4, owner: "alice", blocker: 9, stateReason: null }), /closed with state reason none\. /);
  // The flow finds the notice by its ID, as any notice.
  const body = blockerNoticeBody({ repository: "example/one", issue: 4, owner: "alice", blocker: 9, stateReason: "DUPLICATE" });
  assert.equal(askingComment([comment("IC_n", body)], "agent-bot", "notice", id)?.id, "IC_n");
});

test("a blocker notice of another repository has its own ID of the full name, and its comment names the blocker by its full name", async () => {
  const { blockerNoticeId, blockerNoticeBody } = await import("../src/questions.ts") as any;
  const id = `n-${sha256(JSON.stringify(["yada.notice.v1.blocker", "example/one", 4, "example/two#9"])).slice(0, 16)}`;
  assert.equal(blockerNoticeId("example/one", 4, 9, "example/two"), id);
  assert.notEqual(blockerNoticeId("example/one", 4, 9), id);
  assert.equal(blockerNoticeBody({ repository: "example/one", issue: 4, owner: "alice", blocker: 9, blockerRepository: "example/two", stateReason: "NOT_PLANNED" }), [
    `<!-- yada-notice:v1 {"id":"${id}","blocker":9,"repository":"example/two"} -->`,
    "@alice Issue example/two#9 blocks this issue, and it was closed with state reason NOT_PLANNED. YADA does not start this issue while example/two#9 blocks it.",
    "To start without example/two#9, remove the blocked-by relation. To deliver example/two#9 first, reopen it. To stop, move this issue's card to Done.",
  ].join("\n"));
});

// The notice of a kept branch (Book chapter 21, "Kept work"): one per issue and kept branch, with the link to the branch.
test("a kept notice ID is n- and 16 hex digits of the issue and the kept branch, and its comment links the branch", async () => {
  const { keptNoticeId, keptNoticeBody } = await import("../src/questions.ts") as any;
  const branch = "yada/kept/issue-4-2f2b9e8d0c1a";
  const id = `n-${sha256(JSON.stringify(["yada.notice.v1.kept", "example/one", 4, branch])).slice(0, 16)}`;
  assert.equal(keptNoticeId("example/one", 4, branch), id);
  assert.notEqual(keptNoticeId("example/one", 4, "yada/kept/issue-4-000000000000"), id);
  assert.notEqual(keptNoticeId("example/one", 5, branch), id);
  const body = keptNoticeBody({ repository: "example/one", issue: 4, branch });
  assert.equal(body, [
    `<!-- yada-notice:v1 {"id":"${id}","branch":"${branch}"} -->`,
    `An earlier agent of this issue left work in its worktree that no pushed branch holds. YADA kept that work on the branch [\`${branch}\`](https://github.com/example/one/tree/${branch}), cleaned the worktree, and started the next agent.`,
  ].join("\n"));
  assert.equal(askingComment([comment("IC_n", body)], "agent-bot", "notice", id)?.id, "IC_n");
});

// The notice of a kept branch that GitHub refused to push (Book chapter 21, "Kept work"): one per issue and kept branch, with the reason
// and the operator's step.
test("a refused-push notice ID is n- and 16 hex digits of the issue and the kept branch, and its comment names the branch, the reason, and the push", async () => {
  const { keptPushNoticeId, keptPushNoticeBody, keptNoticeId } = await import("../src/questions.ts") as any;
  const branch = "yada/kept/issue-4-2f2b9e8d0c1a";
  const id = `n-${sha256(JSON.stringify(["yada.notice.v1.kept-push", "example/one", 4, branch])).slice(0, 16)}`;
  assert.equal(keptPushNoticeId("example/one", 4, branch), id);
  assert.notEqual(keptNoticeId("example/one", 4, branch), id);
  assert.notEqual(keptPushNoticeId("example/one", 4, "yada/kept/issue-4-000000000000"), id);
  assert.notEqual(keptPushNoticeId("example/one", 5, branch), id);
  const reason = "Cannot push yada/kept/issue-4-2f2b9e8d0c1a from /srv/one to origin: remote: refusing to allow a GitHub App to create or update workflow";
  const body = keptPushNoticeBody({ repository: "example/one", issue: 4, owner: "alice", branch, reason });
  assert.equal(body, [
    `<!-- yada-notice:v1 {"id":"${id}","branch":"${branch}"} -->`,
    `@alice An earlier agent of this issue left work in its worktree. YADA kept that work on the local branch \`${branch}\`, but GitHub refused its push: ${reason}`,
    `YADA does not start the next agent of this issue until the push succeeds. Each pass tries the push again. To continue, push the branch from YADA's checkout of example/one with credentials that GitHub accepts: \`git push origin refs/heads/${branch}:refs/heads/${branch}\`.`,
  ].join("\n"));
  assert.equal(askingComment([comment("IC_n", body)], "agent-bot", "notice", id)?.id, "IC_n");
});

// The done answer of #348: only the failed question of a Worker run that ended without a pull request offers it, through its caller.
const questions = () => import("../src/questions.ts") as Promise<any>;
const doneLine = "close this issue as completed without a pull request, because no change is necessary.";

test("a question gets the done line after the retry line only with doneEffect", async () => {
  const { noChangeDoneEffect } = await questions();
  assert.equal(noChangeDoneEffect, doneLine);
  const id = questionId(operationId, "failed");
  const lines = questionBody(facts("failed", { role: "Worker", doneEffect: noChangeDoneEffect } as Partial<QuestionFacts>)).split("\n");
  const retry = lines.indexOf(`- \`yada ${id} retry\`: run Worker again. Lines after the first line go to the new run.`);
  assert.ok(retry > 0);
  assert.equal(lines[retry + 1], `- \`yada ${id} done\`: ${doneLine}`);
  assert.doesNotMatch(questionBody(facts("failed", { role: "Worker" })), / done`/);
});

test("findAnswer gives done only when its caller offers it, also on a question whose text names only retry", () => {
  const id = questionId(operationId, "failed");
  const asked = comment("IC_q", `<!-- yada-question:v1 {"id":"${id}"} -->\nAsked.`);
  const done = comment("IC_d", `yada ${id} done`, { author: "alice", createdAt: "2026-10-23T10:05:00Z" });
  assert.equal(findAnswer([asked, done], { id, kind: "failed", asked }), null);
  const words = ["retry", "done"] as const;
  assert.equal(findAnswer([asked, done], { id, kind: "failed", asked, offered: words } as Parameters<typeof findAnswer>[1])?.answer, "done");
  // The offered words replace the kind's words: retry stays valid with them.
  const retry = comment("IC_r", `yada ${id} retry`, { author: "alice", createdAt: "2026-10-23T10:05:00Z" });
  assert.equal(findAnswer([asked, retry], { id, kind: "failed", asked, offered: words } as Parameters<typeof findAnswer>[1])?.answer, "retry");
});

test("the closure comment of an issue closed as completed without a merged pull request has its exact ID and text, and closedByYada accepts it", async () => {
  const { closedClosureId, closedClosureBody, closedByYada } = await questions();
  const id = closedClosureId("example/one", 4);
  assert.equal(id, `c-${sha256(JSON.stringify(["yada.closure.v1.closed", "example/one", 4])).slice(0, 16)}`);
  assert.notEqual(closedClosureId("example/one", 5), id);
  assert.equal(closedClosureBody({ repository: "example/one", issue: 4 }), [
    `<!-- yada-closure:v1 {"id":"${id}"} -->`,
    "YADA stops its work on this issue: GitHub shows it closed as completed, and no pull request of this issue merged.",
    "",
    "YADA's open questions on this issue need no answer.",
  ].join("\n"));
  assert.equal(closedByYada([comment("IC_c", closedClosureBody({ repository: "example/one", issue: 4 }))], "agent-bot"), true);
  assert.equal(closedByYada([comment("IC_c", closedClosureBody({ repository: "example/one", issue: 4 }), { author: "alice" })], "agent-bot"), false);
});

// The notice of a stacked pull request (#stack-prs) names each other pull request of its stack, so that the owners review them in one
// pass. Its ID adds the stack's issues and pull requests, and a notice without a stack keeps its ID.
test("the merge-ready notice of a stacked pull request names its stack, and the stack-ready notice says that YADA merges the stack together", async () => {
  const { mergeReadyNoticeBody, mergeReadyNoticeId, stackReadyNoticeBody, stackReadyNoticeId } = await import("../src/questions.ts") as any;
  const head = "c".repeat(40);
  const stack = [
    { issue: 11, pr: { number: 30, url: "https://github.test/pull/30", merged: true } },
    { issue: 13, pr: { number: 41, url: "https://github.test/pull/41", merged: false } },
    { issue: 14, pr: null },
  ];
  const base = { repository: "example/one", issue: 12, owner: "alice", pr: { number: 40, url: "https://github.test/pull/40", head }, review: "https://github.test/pull/40#r" };
  const id = mergeReadyNoticeId("example/one", 12, 40, head, [], stack);
  const sha = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
  assert.equal(id, `n-${sha(["yada.notice.v1.merge-ready", "example/one", 12, 40, head, "stack:11#30", "stack:13#41", "stack:14#-"])}`);
  assert.equal(mergeReadyNoticeId("example/one", 12, 40, head), `n-${sha(["yada.notice.v1.merge-ready", "example/one", 12, 40, head])}`);
  assert.deepEqual(mergeReadyNoticeBody({ ...base, stack }).split("\n").slice(1), [
    `@alice PR https://github.test/pull/40 at head ${head} is ready for a human review and merge: the Reviewer approved this head in https://github.test/pull/40#r, and each required check passed. YADA does not merge it. A new push starts a new review, and its approval gets a new notice.`,
    "",
    "It is part of a stack: PR https://github.test/pull/30 of #11 (merged), PR https://github.test/pull/41 of #13, #14 (no pull request yet). YADA merges no pull request of the stack until each one is ready. Then it merges them in order, each one after the pull request that it builds on. Review them together.",
  ]);
  assert.equal(mergeReadyNoticeBody(base).includes("stack"), false);
  const ready = stackReadyNoticeBody({ repository: "example/one", issue: 12, pr: base.pr, review: base.review, stack });
  assert.equal(stackReadyNoticeId("example/one", 12, 40, head, stack), `n-${sha(["yada.notice.v1.stack-ready", "example/one", 12, 40, head, "stack:11#30", "stack:13#41", "stack:14#-"])}`);
  assert.deepEqual(ready.split("\n"), [
    `<!-- yada-notice:v1 {"id":"${stackReadyNoticeId("example/one", 12, 40, head, stack)}","pr":"https://github.test/pull/40","head":"${head}"} -->`,
    `PR https://github.test/pull/40 at head ${head} is ready: the Reviewer approved this head in https://github.test/pull/40#r, and each required check passed. YADA merges it when each pull request of its stack is ready.`,
    "",
    "It is part of a stack: PR https://github.test/pull/30 of #11 (merged), PR https://github.test/pull/41 of #13, #14 (no pull request yet). YADA merges no pull request of the stack until each one is ready. Then it merges them in order, each one after the pull request that it builds on. Review them together.",
  ]);
});
