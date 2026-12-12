import { createHash } from "node:crypto";
import type { GatePass } from "./gate.ts";
import type { IssueComment } from "./github.ts";
import type { PlanMode } from "./judgment.ts";
import type { Role } from "./request.ts";
import type { RoleQuestion } from "./run-end.ts";

// The positions that need the owner, and the answers that each one offers (spec R-4). rounds asks whether a Fixer runs once more
// after the review round limit (#17 R-8). merge asks whether YADA merges a head that passes the merge gate, and offers only
// approve (#17 R-10, D-1). No kind offers done: only the caller of findAnswer offers it, on the failed question of a Worker run that
// ended without a pull request (#348 D-1).
export type QuestionKind = "review" | "approval" | "blocked" | "failed" | "rounds" | "merge" | "release";
export type Answer = "approve" | "retry" | "done";
export const offered: Readonly<Record<QuestionKind, readonly Answer[]>> = {
  review: ["approve", "retry"],
  approval: ["approve", "retry"],
  blocked: ["retry"],
  failed: ["retry"],
  rounds: ["retry"],
  merge: ["approve"],
  release: ["approve"],
};

// The judgment that a review or approval question shows: its result, its rendered block, whether the result lists mockups, and
// for an approval question the plan's mode.
export type QuestionJudgment = Readonly<{ result: "passed" | "problems" | "uncertain" | "unavailable"; block: string; mockups: boolean; mode?: PlanMode }>;
// What a question shows. resultUrl is null when the operation has no result; reason is the failed judgment.
// judgment is present for a review or approval question that shows a judgment of the result. delivery is true when the project
// configures delivery: an approval question of a single-task plan then says that YADA starts the Worker (#17 spec R-2).
// pullRequest is the pull request and the head that a merge question names, or that a refused merge attempt concerns; a failed
// question with it is the question of that attempt, whose retry runs the merge again (#17 plan C-7).
// tasks is the task count of the plan's valid split manifest, present only when the project configures splits: an approval
// question of a split plan then says that YADA creates that many sub-issues and delivers them.
// notes are lines that follow the judgment block: the earlier judgment of an automatic revision on its result's review question, and
// the skipped Product judgment on the approval question of the Architect that followed it (#21 R-2, R-3).
// scopeRevision is absent for a question of the flow in hub mode (Book chapter 22), which has no request: its marker and its text
// then have no scope revision. approveEffect replaces the approve line's effect, for the flow's own effects.
export type QuestionFacts = Readonly<{
  kind: QuestionKind;
  operationId: string;
  scopeRevision?: string;
  owner: string;
  role: Role;
  resultUrl: string | null;
  reason: string;
  roleQuestions: readonly RoleQuestion[];
  judgment?: QuestionJudgment;
  delivery?: boolean;
  pullRequest?: Readonly<{ url: string; number: number; head: string }>;
  operatorGates?: true;
  tasks?: number;
  notes?: readonly string[];
  // Present on the review question of an issue whose labels at the admission skip the Architect: approve starts the Worker.
  skipsArchitect?: boolean;
  approveEffect?: string;
  // Replaces the retry line's effect, for the flow's own effects, such as the empty commit that runs a queued check again (#601).
  retryEffect?: string;
  // Present on the failed question of a Worker run that ended without a pull request: the effect of its done line (#348).
  doneEffect?: string;
}>;
// A valid answer, its comment, and the comment's text after the first line.
export type FoundAnswer = Readonly<{ answer: Answer; comment: IssueComment; notes: string }>;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

// One run record per hook, event, pull request, and head (Book chapter 22, "Hooks").
export function hookRunId(name: string, event: string, repository: string, issue: number, pr: number, head: string): string {
  return `h-${digest(["yada.hook.v1", name, event, repository, issue, pr, head])}`;
}

// One run record per timer hook, event, project, and incident (Book chapter 11, "Timer hooks"). key is the record's firstFailureAt for
// timer-failing and recovery.at for timer-recovered.
export function timerHookRunId(name: string, event: string, project: string, key: string): string {
  return `h-${digest(["yada.hook.v1", name, event, project, key])}`;
}

// The run record of a hook whose command exited with 0: the hook marker with the hook's name, its event, and the pull request and head,
// and one sentence.
export function hookRecordBody(facts: Readonly<{
  name: string; event: string; repository: string; issue: number; pr: Readonly<{ number: number; url: string; head: string }>;
}>): string {
  const { name, event, pr } = facts;
  return [
    marker("hook", { id: hookRunId(name, event, facts.repository, facts.issue, pr.number, pr.head), hook: name, on: event, pr: pr.url, head: pr.head }),
    `The hook ${name} ran for PR ${pr.url} at head ${pr.head} (${event}).`,
  ].join("\n");
}

// The heads of the pull request url whose run record of the hook name on event is YADA's comment, other than head, oldest first, each
// one time.
export function earlierHookHeads(comments: readonly IssueComment[], login: string, run: Readonly<{ name: string; event: string; url: string; head: string }>): string[] {
  const heads: string[] = [];
  const ordered = comments.map((comment, index) => ({ comment, index }))
    .sort((a, b) => Date.parse(a.comment.createdAt) - Date.parse(b.comment.createdAt) || a.index - b.index);
  for (const { comment } of ordered) {
    if (!trusted(comment, login)) continue;
    const fields = markerFields(comment.body, markers.hook);
    if (fields?.hook !== run.name || fields.on !== run.event || fields.pr !== run.url || typeof fields.head !== "string") continue;
    if (fields.head !== run.head && !heads.includes(fields.head)) heads.push(fields.head);
  }
  return heads;
}

// One question per operation and kind.
export function questionId(operationId: string, kind: QuestionKind): string {
  return `q-${digest(["yada.question.v1", operationId, kind])}`;
}

// One closure comment per issue that GitHub shows closed as completed without a merged pull request of its own (#348 C-3).
export function closedClosureId(repository: string, issue: number): string {
  return `c-${digest(["yada.closure.v1.closed", repository, issue])}`;
}

// The effect of the done answer on the question of a Worker run that ended without a pull request (#348).
export const noChangeDoneEffect = "close this issue as completed without a pull request, because no change is necessary.";

// A judgment comment's marker is its first line too (src/judgment.ts). A command comment of the flow carries its marker on its last
// line, because its first line is the command (Book chapter 22). The flow's P2 triage comment names the head that it triaged.
const markers = {
  question: "yada-question:v1", notice: "yada-notice:v1", closure: "yada-closure:v1", judgment: "yada-judgment:v1", command: "yada-command:v1",
  triage: "yada-p2-triage:v1", hook: "yada-hook:v1", dispatch: "yada-dispatch:v1",
} as const;
export type MarkerType = keyof typeof markers;
const marker = (type: keyof typeof markers, fields: Readonly<Record<string, string | number>>) => `<!-- ${markers[type]} ${JSON.stringify(fields)} -->`;

// The review statement of a judgment that did not pass. A passed judgment, or none, leaves the mockups statement.
const judgedReview: Readonly<Record<Exclude<QuestionJudgment["result"], "passed">, (url: string | null) => string>> = {
  problems: (url) => `The judgment found problems in the Product result ${url}. Review it.`,
  uncertain: (url) => `The judgment could not decide whether the Product result ${url} is complete. Review it.`,
  unavailable: (url) => `YADA could not judge the Product result ${url}. Review it.`,
};

const statements: Readonly<Record<QuestionKind, (facts: QuestionFacts) => string>> = {
  review: ({ resultUrl, judgment }) => {
    if (!judgment) return `The Product result ${resultUrl} includes mockups. Review them.`;
    if (judgment.result === "passed") return judgment.mockups ? `The Product result ${resultUrl} includes mockups. Review them.`
      : `The Product result ${resultUrl} contains a specification. Approve it or ask for a retry.`;
    return judgedReview[judgment.result](resultUrl) + (judgment.mockups ? " It also includes mockups." : "");
  },
  approval: ({ resultUrl, judgment }) => `The Architect result ${resultUrl} contains a plan. Approve it or ask for a retry.`
    + (judgment && judgment.result !== "passed" ? " The judgment did not pass it; see below." : ""),
  blocked: (facts) => `${facts.role} reported blocked in ${facts.resultUrl}. Its questions are listed below. Answer them in your retry.`,
  failed: (facts) => facts.reason,
  rounds: (facts) => facts.reason,
  merge: ({ pullRequest, operatorGates }) => operatorGates
    ? `PR ${pullRequest!.url} at head ${pullRequest!.head} passed YADA review and the Book check. Approve this head for an external merge.`
    : `PR ${pullRequest!.url} at head ${pullRequest!.head} has the Reviewer's approval, a Book check, and its required checks. Approve to let YADA merge it.`,
  release: ({ pullRequest }) => `PR ${pullRequest!.url} merged at head ${pullRequest!.head}. Confirm the release and final QA before YADA closes this issue.`,
};
const approveEffects: Readonly<Partial<Record<QuestionKind, string>>> = {
  review: "continue with Architect.",
  approval: "accept the plan. YADA then starts nothing more for this issue.",
};
// The approve effect of a review question when the issue skips the Architect (skip labels L-4).
export const skipArchitectReviewEffect = "continue with the Worker, without an Architect plan.";

// The approve effect of an approval question for a plan that declares single, when the project configures delivery (#17 spec R-2).
export const deliveryApproveEffect = "accept the plan. YADA then starts the Worker, reviews its PR, checks the Book, and asks you before it merges.";

// The approve effect of an approval question for a plan that declares split, with a valid manifest of n tasks, when the project
// configures splits.
export function splitApproveEffect(tasks: number): string {
  return `accept the plan. YADA then creates ${tasks} sub-issues with their blocked-by relations, delivers each through its own Worker and PR as soon as the issues it is blocked by are closed, asks you before each merge, and closes this issue when all are done.`;
}

// The effect of a rounds question's retry answer (#17 spec section 7), and of the retry of a refused merge attempt (#17 plan D-15).
// Every other retry runs the question's role again.
const roundsRetryEffect = "run Fixer once more on the same PR. Lines after the first line go to the new run.";
const mergeRetryEffect = "run the merge again.";

// The effect of the question's approve answer.
function approveEffect(facts: QuestionFacts): string | undefined {
  if (facts.approveEffect !== undefined) return facts.approveEffect;
  if (facts.kind === "review" && facts.skipsArchitect) return skipArchitectReviewEffect;
  if (facts.kind === "merge") return facts.operatorGates
    ? `authorize an external merge of PR #${facts.pullRequest!.number} at head ${facts.pullRequest!.head}. YADA will not merge it.`
    : `merge PR #${facts.pullRequest!.number} at head ${facts.pullRequest!.head}, then close this issue.`;
  if (facts.kind === "release") return "record the release decision. YADA then closes this issue.";
  if (facts.kind === "approval" && facts.delivery && facts.judgment?.mode === "single") return deliveryApproveEffect;
  if (facts.kind === "approval" && facts.tasks !== undefined && facts.judgment?.mode === "split") return splitApproveEffect(facts.tasks);
  return approveEffects[facts.kind];
}

// The effect of the question's retry answer.
function retryEffect(facts: QuestionFacts): string {
  if (facts.retryEffect !== undefined) return facts.retryEffect;
  if (facts.kind === "rounds") return roundsRetryEffect;
  if (facts.kind === "failed" && facts.pullRequest) return mergeRetryEffect;
  return `run ${facts.role} again. Lines after the first line go to the new run.`;
}

// The question comment: its marker line, then the wording of spec section 7. A judgment's block follows the statement,
// after the plan's mode for an approval question, and the notes follow the block.
export function questionBody(facts: QuestionFacts): string {
  const id = questionId(facts.operationId, facts.kind);
  const listed = facts.kind === "blocked" && facts.roleQuestions.length > 0
    ? ["", ...facts.roleQuestions.map((question) => `- ${question.id}: ${question.question}`)]
    : [];
  const approve = offered[facts.kind].includes("approve") ? [`- \`yada ${id} approve\`: ${approveEffect(facts)}`] : [];
  const retry = offered[facts.kind].includes("retry") ? [`- \`yada ${id} retry\`: ${retryEffect(facts)}`] : [];
  const done = facts.doneEffect === undefined ? [] : [`- \`yada ${id} done\`: ${facts.doneEffect}`];
  return [
    marker("question", { id, operation_id: facts.operationId, kind: facts.kind, ...facts.scopeRevision === undefined ? {} : { scope_revision: facts.scopeRevision } }),
    `@${facts.owner} YADA needs your decision on this issue.`,
    "",
    `Question ${id}: ${statements[facts.kind](facts)}`,
    ...listed,
    ...facts.judgment ? ["", ...facts.judgment.mode ? [`Mode: ${facts.judgment.mode}`] : [], facts.judgment.block] : [],
    ...facts.notes?.length ? ["", ...facts.notes] : [],
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    ...approve,
    ...retry,
    ...done,
    "",
    "Do not edit your reply. YADA ignores edited comments.",
    "To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.",
    ...facts.scopeRevision === undefined ? [] : [`Scope revision: ${facts.scopeRevision}`],
  ].join("\n");
}

// The closure comment of an admitted top-level issue that GitHub shows closed as completed without a merged pull request of its own, for
// example after the done answer (#348 C-3). YADA closes nothing: the issue is closed.
export function closedClosureBody(facts: Readonly<{ repository: string; issue: number }>): string {
  return [
    marker("closure", { id: closedClosureId(facts.repository, facts.issue) }),
    "YADA stops its work on this issue: GitHub shows it closed as completed, and no pull request of this issue merged.",
    "",
    "YADA's open questions on this issue need no answer.",
  ].join("\n");
}

// YADA closed the issue when one of its comments, written by the agent login and edited by nobody else, has a yada-closure:v1 marker on
// its first line. A sub-issue gets no closure comment. The flow and the audit candidates share this definition.
export function closedByYada(comments: readonly IssueComment[], agentLogin: string): boolean {
  return comments.some((comment) => trusted(comment, agentLogin) && markerFields(comment.body, markers.closure) !== null);
}

// One closure comment per approved split plan of a parent.
export function splitClosureId(repository: string, issue: number, planId: number): string {
  return `c-${digest(["yada.closure.v1.split", repository, issue, planId])}`;
}

// The closure comment of an issue of hub mode's flow once every subtask of its approved plan is done (Book chapter 22): one per plan,
// with the ID of a split parent's closure comment. A plan without sub-issues lists each subtask's merged pull request with its head. A
// plan with sub-issues says that each is closed as completed, and lists each with its merged pull request, or without one.
export function planClosureBody(facts: Readonly<{
  repository: string; issue: number; planUrl: string; planId: number;
  subtasks: readonly Readonly<{ task: string; child: number | null; pullRequest: Readonly<{ url: string; head: string }> | null }>[];
}>): string {
  const subIssues = facts.subtasks.some(({ child }) => child !== null);
  return [
    marker("closure", { id: splitClosureId(facts.repository, facts.issue, facts.planId), plan: facts.planUrl }),
    subIssues ? `YADA closes this issue: every sub-issue of the approved plan ${facts.planUrl} is closed as completed.`
      : `YADA closes this issue: every subtask of the approved plan ${facts.planUrl} has a merged pull request.`,
    "",
    ...facts.subtasks.map(({ task, child, pullRequest }) => `- ${task}: ${child === null ? "" : `#${child}, `}${pullRequest === null
      ? "closed as completed without a merged pull request." : `PR ${pullRequest.url} merged at head ${pullRequest.head}.`}`),
  ].join("\n");
}

// One closure comment per brief of a delivery without a plan (Book chapter 22): tag is spec-r<R> or admission-<time>.
export function briefClosureId(repository: string, issue: number, tag: string): string {
  return `c-${digest(["yada.closure.v1.brief", repository, issue, tag])}`;
}

// The closure comment of an issue whose Worker built its brief, the approved spec or the admitted issue text, without a plan: its one
// pull request ST-1 merged at its head.
export function briefClosureBody(facts: Readonly<{
  repository: string; issue: number; tag: string; briefUrl: string; pullRequest: Readonly<{ url: string; head: string }>;
}>): string {
  return [
    marker("closure", { id: briefClosureId(facts.repository, facts.issue, facts.tag), brief: facts.briefUrl }),
    `YADA closes this issue: the pull request of its brief ${facts.briefUrl} merged.`,
    "",
    `- ST-1: PR ${facts.pullRequest.url} merged at head ${facts.pullRequest.head}.`,
  ].join("\n");
}

// One notice per sub-issue of hub mode's flow that a later plan revision retires.
export function retiredNoticeId(repository: string, issue: number, child: number): string {
  return `n-${digest(["yada.notice.v1.retired", repository, issue, child])}`;
}

// The comment on a retired sub-issue, right before YADA closes it as not planned: the approved plan no longer has its subtask.
export function retiredNoticeBody(facts: Readonly<{ repository: string; issue: number; child: number; st: string; planUrl: string }>): string {
  return [
    marker("notice", { id: retiredNoticeId(facts.repository, facts.issue, facts.child), plan: facts.planUrl }),
    `YADA closes this sub-issue as not planned: the approved plan ${facts.planUrl} of #${facts.issue} has no ${facts.st}.`,
  ].join("\n");
}

// The ID of the notice on pull request pr of issue N that a run on an earlier scope of N opened (Book chapter 22, "Earlier scopes").
export function earlierScopeNoticeId(repository: string, issue: number, pr: number): string {
  return `n-${digest(["yada.notice.v1.earlier-scope", repository, issue, pr])}`;
}

// The comment on a pull request of a run on an earlier scope of the issue, right before YADA closes it.
export function earlierScopeNoticeBody(facts: Readonly<{ repository: string; issue: number; pr: number; admittedAt: string }>): string {
  return [
    marker("notice", { id: earlierScopeNoticeId(facts.repository, facts.issue, facts.pr), admitted_at: facts.admittedAt }),
    `YADA closes this PR: a run on the earlier scope of #${facts.issue} opened it. The current scope is the text of issue #${facts.issue} at its admission of ${facts.admittedAt}.`,
  ].join("\n");
}

// One notice per issue and blocker that was closed with another reason than completed. A blocker of another repository is named by
// its full name, so its ID differs from the one of the same number in the project's repository (#335).
export function blockerNoticeId(repository: string, issue: number, blocker: number, blockerRepository?: string): string {
  return `n-${digest(["yada.notice.v1.blocker", repository, issue, blockerRepository === undefined ? blocker : `${blockerRepository}#${blocker}`])}`;
}

// The notice on a top-level issue that waits before its first command for a blocker closed with another reason than completed: the
// issue does not start while the blocker blocks it.
export function blockerNoticeBody(facts: Readonly<{
  repository: string; issue: number; owner: string; blocker: number; blockerRepository?: string; stateReason: string | null;
}>): string {
  const other = facts.blockerRepository;
  const b = `${other ?? ""}#${facts.blocker}`;
  return [
    marker("notice", { id: blockerNoticeId(facts.repository, facts.issue, facts.blocker, other), blocker: facts.blocker, ...other === undefined ? {} : { repository: other } }),
    `@${facts.owner} Issue ${b} blocks this issue, and it was closed with state reason ${facts.stateReason ?? "none"}. YADA does not start this issue while ${b} blocks it.`,
    `To start without ${b}, remove the blocked-by relation. To deliver ${b} first, reopen it. To stop, move this issue's card to Done.`,
  ].join("\n");
}

// One note per owner comment that names a question without the decision marker (#627), by the comment's URL.
export function decisionNoteId(repository: string, issue: number, comment: string): string {
  return `n-${digest(["yada.notice.v1.decision", repository, issue, comment])}`;
}

// The note on an issue about an owner comment that names questions without the decision marker: YADA gives it to no agent, and the
// marker line that makes a new comment a decision. The marker line stays inside a sentence, so the note itself is no decision.
export function decisionNoteBody(facts: Readonly<{ repository: string; issue: number; owner: string; comment: string; questions: readonly string[] }>): string {
  const names = facts.questions.join(", ");
  return [
    marker("notice", { id: decisionNoteId(facts.repository, facts.issue, facts.comment), comment: facts.comment }),
    `@${facts.owner} Your comment ${facts.comment} names ${names}, but it has no decision marker. YADA does not give it to the agents as a decision.`,
    `To make it a decision, post a new comment on this issue or on its pull request with the decision and this line on a line of its own: \`<!-- yada-decision:v1 {"replaces":${JSON.stringify(facts.questions)}} -->\`. In \`replaces\`, keep only the questions and the URLs of the earlier decisions that it replaces. Do not edit the old comment: YADA reads each comment as it was created.`,
  ].join("\n");
}

// One notice per pull request and head that is ready for a person's review and merge (Book chapter 22, "The human merge"). A gate that
// adds ID parts to its pass gives a head a new notice when its pass changes.
// The ID of the notice of a human merge: parts are the ID parts of the passes of the gates, in their order, such as external-review and
// external-threads-<n> of the AI review (Book chapter 22, "Gates"), and then the parts of the stack.
export function mergeReadyNoticeId(repository: string, issue: number, pr: number, head: string, parts: readonly string[] = [], stack: readonly StackMember[] = []): string {
  return `n-${digest(["yada.notice.v1.merge-ready", repository, issue, pr, head, ...parts, ...stackParts(stack)])}`;
}

// One other issue of a pull request's stack (Book chapter 22, "The stack of a sub-issue"): the sub-issue, and its subtask pull request,
// merged or open, or null when it has none yet.
export type StackMember = Readonly<{ issue: number; pr: Readonly<{ number: number; url: string; merged: boolean }> | null }>;
// The parts of a notice ID that name its stack: each issue and its pull request. A merge does not change them, so that a notice stays
// found after the merge of the pull request below it.
const stackParts = (stack: readonly StackMember[]) => stack.map((member) => `stack:${member.issue}#${member.pr?.number ?? "-"}`);
// The paragraph of a notice that names the other pull requests of its stack, so that the owners review them in one pass.
function stackText(stack: readonly StackMember[]): string {
  const items = stack.map((member) => member.pr === null ? `#${member.issue} (no pull request yet)`
    : `PR ${member.pr.url} of #${member.issue}${member.pr.merged ? " (merged)" : ""}`);
  return `It is part of a stack: ${items.join(", ")}. YADA merges no pull request of the stack until each one is ready. `
    + "Then it merges them in order, each one after the pull request that it builds on. Review them together.";
}

export function stackReadyNoticeId(repository: string, issue: number, pr: number, head: string, stack: readonly StackMember[]): string {
  return `n-${digest(["yada.notice.v1.stack-ready", repository, issue, pr, head, ...stackParts(stack)])}`;
}

// The notice on an issue that its pull request of a stack is ready at a head, in a project where YADA merges (without humanMerge): the
// record that the other pull requests of the stack read before they merge. It names the stack.
export function stackReadyNoticeBody(
  facts: Readonly<{ repository: string; issue: number; pr: Readonly<{ number: number; url: string; head: string }>; review: string; stack: readonly StackMember[] }>,
): string {
  const { pr } = facts;
  return [
    marker("notice", { id: stackReadyNoticeId(facts.repository, facts.issue, pr.number, pr.head, facts.stack), pr: pr.url, head: pr.head }),
    `PR ${pr.url} at head ${pr.head} is ready: the Reviewer approved this head in ${facts.review}, and each required check passed. YADA merges it when each pull request of its stack is ready.`,
    "", stackText(facts.stack),
  ].join("\n");
}

// The notice on an issue that its pull request at a head is ready for a person's review and merge: YADA does not merge it. With
// merges, the project's mergeWhenClean, the notice says instead that YADA merges it when GitHub shows it clean.
// gates are the human gates of the head that did not pass, in the order of humanGateChecks: the notice names them. passes are the passes
// of the gates (Book chapter 22, "Gates"): each approval follows the Reviewer's in the first sentence, each sentence of a pass follows
// that first sentence, and each paragraph of a pass ends the notice. stack names the other pull requests of a stacked pull request's
// stack.
export function mergeReadyNoticeBody(
  facts: Readonly<{
    repository: string; issue: number; owner: string; pr: Readonly<{ number: number; url: string; head: string }>; review: string; gates?: readonly string[];
    merges?: true; stack?: readonly StackMember[]; passes?: readonly GatePass[];
  }>,
): string {
  const { pr } = facts;
  const passes = facts.passes ?? [];
  const approved = passes.flatMap((pass) => pass.approval === undefined ? [] : [pass.approval]);
  const checks = facts.gates?.length ? `each check passed except the human gates ${facts.gates.join(", ")}` : "each required check passed";
  const approvals = `${[`the Reviewer approved this head in ${facts.review}`, ...approved].join(", ")},`;
  const remains = passes.flatMap((pass) => pass.sentence === undefined ? [] : [` ${pass.sentence}`]).join("");
  return [
    marker("notice", { id: mergeReadyNoticeId(facts.repository, facts.issue, pr.number, pr.head, passes.flatMap((pass) => pass.id ?? []), facts.stack), pr: pr.url, head: pr.head }),
    facts.merges
      ? `@${facts.owner} PR ${pr.url} at head ${pr.head} is ready for a human review: ${approvals} and ${checks}.${remains} YADA merges it when GitHub shows it clean: each check passed, and each approval that the branch needs is given. A new push starts a new review, and its approval gets a new notice.`
      : `@${facts.owner} PR ${pr.url} at head ${pr.head} is ready for a human review and merge: ${approvals} and ${checks}.${remains} YADA does not merge it. A new push starts a new review, and its approval gets a new notice.`,
    ...facts.stack?.length ? ["", stackText(facts.stack)] : [],
    ...passes.flatMap((pass) => (pass.paragraphs ?? []).filter((paragraph) => paragraph.length > 0).flatMap((paragraph) => ["", ...paragraph])),
  ].join("\n");
}

// The record of one dispatch of a gate's workflow for a pull request's head (Book chapter 22, "Gates"): the runner posts it on the issue
// before it sends the dispatch. The same ID scopes the workflow label and the owner's retry question.
type DispatchAttempt = Readonly<{ project: string; repository: string; issue: number; gate: string; workflow: string; pr: Readonly<{ number: number; url: string; head: string }>; attempt: number }>;
export function dispatchRecordId({ project, repository, issue, gate, workflow, pr, attempt }: DispatchAttempt): string {
  return `d-${digest(["yada.dispatch.v1", project, repository, issue, gate, workflow, pr.number, pr.head, attempt])}`;
}

export function dispatchRecordBody(facts: DispatchAttempt): string {
  const { pr } = facts;
  return [
    marker("dispatch", { id: dispatchRecordId(facts), gate: facts.gate, workflow: facts.workflow, pr: pr.url, head: pr.head, attempt: facts.attempt }),
    `YADA dispatches the workflow ${facts.workflow} of the gate ${facts.gate} for PR ${pr.url} at head ${pr.head} (attempt ${facts.attempt}).`,
  ].join("\n");
}

export function keptNoticeId(repository: string, issue: number, branch: string): string {
  return `n-${digest(["yada.notice.v1.kept", repository, issue, branch])}`;
}

// The notice on an issue whose earlier agent left work in its worktree (Book chapter 21, "Kept work"): the link to the kept branch.
export function keptNoticeBody(facts: Readonly<{ repository: string; issue: number; branch: string }>): string {
  return [
    marker("notice", { id: keptNoticeId(facts.repository, facts.issue, facts.branch), branch: facts.branch }),
    `An earlier agent of this issue left work in its worktree that no pushed branch holds. YADA kept that work on the branch [\`${facts.branch}\`](https://github.com/${facts.repository}/tree/${facts.branch}), cleaned the worktree, and started the next agent.`,
  ].join("\n");
}

export function keptPushNoticeId(repository: string, issue: number, branch: string): string {
  return `n-${digest(["yada.notice.v1.kept-push", repository, issue, branch])}`;
}

// The notice on an issue whose kept branch GitHub refused to push (Book chapter 21, "Kept work"): the branch, the refused reason, and
// the operator's push. The next agent of the issue waits until a push succeeds.
export function keptPushNoticeBody(facts: Readonly<{ repository: string; issue: number; owner: string; branch: string; reason: string }>): string {
  const { branch } = facts;
  return [
    marker("notice", { id: keptPushNoticeId(facts.repository, facts.issue, branch), branch }),
    `@${facts.owner} An earlier agent of this issue left work in its worktree. YADA kept that work on the local branch \`${branch}\`, but GitHub refused its push: ${facts.reason}`,
    `YADA does not start the next agent of this issue until the push succeeds. Each pass tries the push again. To continue, push the branch from YADA's checkout of ${facts.repository} with credentials that GitHub accepts: \`git push origin refs/heads/${branch}:refs/heads/${branch}\`.`,
  ].join("\n");
}

const firstLine = (body: string) => body.split("\n", 1)[0].replace(/\r$/, "");

// YADA's own comment: written by login and last edited by nobody or by login.
export function trusted(comment: IssueComment, login: string): boolean {
  return comment.author === login && (comment.editor === null || comment.editor === login);
}

// The JSON object of the marker name on the comment's first line, without a trailing carriage return. null when the first
// line is not that marker or its JSON is not an object.
export function markerFields(body: string, name: string): Record<string, unknown> | null {
  const prefix = `<!-- ${name} `;
  const line = firstLine(body);
  if (!line.startsWith(prefix) || !line.endsWith(" -->")) return null;
  try {
    const fields = JSON.parse(line.slice(prefix.length, -" -->".length)) as unknown;
    return fields !== null && typeof fields === "object" && !Array.isArray(fields) ? fields as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// The earliest comment that asks the question or notice id: written by login, last edited by nobody or by login,
// with the marker of that ID as its first line. null when there is none. For a command, id is the command's key, and its marker
// is the comment's last line. For a P2 triage comment, id is the head that its marker names.
export function askingComment(comments: readonly IssueComment[], login: string, type: MarkerType, id: string): IssueComment | null {
  return comments.find((comment) => trusted(comment, login)
    && (type === "command" ? commandKey(comment.body) === id : markerFields(comment.body, markers[type])?.[type === "triage" ? "head" : "id"] === id)) ?? null;
}

// The first line of the flow's P2 triage comment of a pull request at its head: `<!-- yada-p2-triage:v1 {"head":"<sha>"} -->`.
export const triageMarker = (head: string) => marker("triage", { head });

// The command marker of a flow command comment: `<!-- yada-command:v1 {"key":"..."} -->`.
export function commandMarker(key: string): string {
  return `<!-- ${markers.command} ${JSON.stringify({ key })} -->`;
}

// The key in the command marker on the comment's last line, after trailing whitespace is removed, or null without one.
export function commandKey(body: string): string | null {
  const fields = markerFields(body.trimEnd().split("\n").at(-1)!, markers.command);
  return typeof fields?.key === "string" ? fields.key : null;
}

// The first valid answer to the question id, asked by the comment asked: an unedited comment by answerLogin, when set, or
// by anyone otherwise. It must follow the question and have the exact offered command on its first line. offered, when the caller
// gives it, replaces the words that the kind offers.
export function findAnswer(
  comments: readonly IssueComment[], question: Readonly<{ id: string; kind: QuestionKind; asked: IssueComment; offered?: readonly Answer[] }>,
  answerLogin?: string,
): FoundAnswer | null {
  const after = Date.parse(question.asked.createdAt);
  for (const comment of comments) {
    // YADA's own project keeps its 2026-10-24 any-author rule. Another project can require one actor.
    if (answerLogin !== undefined && comment.author !== answerLogin) continue;
    if (comment.lastEditedAt !== null || !(Date.parse(comment.createdAt) > after)) continue;
    const answer = (question.offered ?? offered[question.kind]).find((word) => firstLine(comment.body).trim() === `yada ${question.id} ${word}`);
    if (!answer) continue;
    const newline = comment.body.indexOf("\n");
    return { answer, comment, notes: newline < 0 ? "" : comment.body.slice(newline + 1).trim() };
  }
  return null;
}
