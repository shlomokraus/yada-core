import { createHash } from "node:crypto";
import { admissionRecord, admissionWrite, recordLabels, recordText } from "./admission.ts";
import { agentSigned, earlierScope, ownerText, reviewerReview, singleLogin } from "./events.ts";
import { decisionMarker } from "./first-message.ts";
import type { EventLogins, EventPullRequest, EventReview, Role, RoleEvent, RoleFacts } from "./events.ts";
import type { CreatedIssue, HeadCheck, HeadSuite, IssueComment, IssueState, LabelEvent, ReviewThread, SubtaskPull, WorkflowRun } from "./github.ts";
import type { HubLookup } from "./hub.ts";
import {
  bookCheckRequest, bookNoChange, bookQuestion, p2Advisories, p2Filings, p2Items, p2TriageQuestions, p2TriageRequest, planGateQuestions,
  planGateRequest, specQuestions, specRequest,
} from "./hub-judgments.ts";
import type { HubIssue } from "./hub-judgments.ts";
import { endMarkers, hubPlan, subtaskText } from "./hub-plan.ts";
import type { HubSubtask } from "./hub-plan.ts";
import { judgmentDeadlineMs } from "./judging.ts";
import { hubRuleset, judgmentBlock, judgmentId, passedJudgment, planRuleset, recordedJudgment, unavailableBlock } from "./judgment.ts";
import type { DecisionAnswers, DecisionsBody, JudgmentQuestion, JudgmentSubject, RecordedJudgment } from "./judgment.ts";
import type { AgentState } from "./paseo.ts";
import {
  askingComment, blockerNoticeBody, blockerNoticeId, mergeReadyNoticeBody, mergeReadyNoticeId, briefClosureBody, briefClosureId, closedByYada, closedClosureBody, closedClosureId, commandKey,
  commandMarker, decisionNoteBody, decisionNoteId, earlierScopeNoticeBody, earlierScopeNoticeId, findAnswer, markerFields, noChangeDoneEffect, offered, planClosureBody, questionBody, questionId, retiredNoticeBody, retiredNoticeId,
  stackReadyNoticeBody, stackReadyNoticeId,
  splitClosureId, triageMarker, earlierHookHeads, hookRecordBody, hookRunId, dispatchRecordBody, dispatchRecordId,
} from "./questions.ts";
import type { FoundAnswer, QuestionFacts, QuestionJudgment, QuestionKind, StackMember } from "./questions.ts";
import { reviewVerdict, roleResult, signatures, stackedComment } from "./role-result.ts";
import { roleKey } from "./role-start.ts";
import { inIdleGrace, isRunning } from "./run-end.ts";
import type { HungCall } from "./run-end.ts";
import { blockersWait, childTitle, hubChildBody, hubChildOf, issueRef, linkedChildren, splitComment, waitsFor } from "./split.ts";
import type { ChildLink, SplitPlan } from "./split.ts";
import { gateResult } from "./gate.ts";
import type { Gate, GateEffect, GateInput, GatePass, GateWorkflow } from "./gate.ts";
import { declaredGates, firstStep } from "./startup.ts";
import type { ApprovalRule, BoardItem, DispatchConfiguration, HookSettings, LinkedIssue, SubIssue } from "./startup.ts";

// The flow (Book chapter 22): in hub mode, YADA's own decision of an admitted issue's next write, which the coordinator made before. flowStep is a
// pure function from the issue's facts, read again in every pass, to its one next write or the reason why it has none. Nothing is saved:
// each write is a fact on GitHub that the next pass reads, so a stop at any point leaves facts from which the next pass continues.

// The state of the run that a role event started: no creation or message yet, running, idle within its grace, ended, unknown, or a
// creation that failed, with the receipt's reason.
export type RunState = "waiting" | "running" | "idle" | "ended" | "unknown" | Readonly<{ failed: string }>;
// The issue's route from its labels at the admission: whether Product runs, and whether the Architect does, or the reason why it is
// unknown. A route without the Architect ends in a delivery without a plan.
export type Route = Readonly<{ product: boolean; architect: boolean }> | Readonly<{ reason: string }>;
// The flow's roles, which a command starts. The Reviewer's command, @review, goes on a pull request of the issue.
export type FlowRole = "Product" | "Architect" | "Worker" | "Reviewer" | "Fixer" | "Documenter";

// One admitted issue's facts. admittedAt is the time of its admission record (#330 C-3), or the pass time for an issue without one,
// which has no events. route is the route of the record's labels. owner and logins are the project's owner and the role events' logins; agentLogin, dispatch.agentLogin,
// writes YADA's comments; answerLogin is the project's answer login when it sets one. events are the issue's role events since its
// admission, runs the state of each event's run by its node ID, comments the issue's comments, labels its label events, and issueLabels
// its labels now, or null when they are unknown. now is the pass time. judging is present when this pass's Decisions API call for the issue failed.
// The delivery after the plan's approval also needs: items, the board read's issues with a card, for the sub-issues and their cards;
// merge, the project's required checks and the apps that they must come from; and the reads that a step asked for: pulls, the subtask
// and docs pull requests of each issue that the reads named, states, the state of each such issue, and filed, the repository's issues
// that YADA created, for the backlog issues of the P2 triage. order is the board's card order, its card node IDs from top to bottom, read when two or more
// subtasks are due to start. admitted gives each admitted issue's admission time and role events since it, for the first @worker of a
// parent's sub-issues, and the state of each event's run and the issue's role facts, for its readiness as the blocker of a stack, and owned is the newest description by YADA of each sub-issue that the reads named, read for the brief of its
// first @worker or of a retry on it. hung gives the hung tool call or the waiting permission request of each run whose agent the hub pass
// found hung, by the run's key: the run has ended, and its failed question names the command. blockers gives the progress of each open,
// followed blocker of the issue's card whose flow the pass settled first (#697 C-1): a blocker without an entry has neither. baseBranch
// is dispatch.baseBranch, main when absent, and changes the changes of origin/<baseBranch> since each base commit that a drift check
// asked for (#697 C-3).
export type FlowFacts = Readonly<{
  project?: string; repository: string; issue: number; admittedAt: string; route: Route;
  owner: string; logins: EventLogins; agentLogin: string; answerLogin?: string; rule: ApprovalRule;
  facts: RoleFacts; events: readonly RoleEvent[]; runs: Readonly<Record<string, RunState>>;
  comments: readonly IssueComment[]; labels: readonly LabelEvent[]; issueLabels: readonly string[] | null; now: string;
  judging?: Readonly<{ reason: string; permanent: boolean }>;
  items?: readonly BoardItem[];
  merge?: MergeSettings;
  pulls?: Readonly<Record<number, readonly SubtaskPull[]>>;
  states?: Readonly<Record<number, IssueState>>;
  filed?: readonly CreatedIssue[];
  order?: readonly string[];
  admitted?: Readonly<Record<number, Readonly<{ admittedAt: string; events: readonly RoleEvent[]; runs?: Readonly<Record<string, RunState>>; facts?: RoleFacts }>>>;
  owned?: Readonly<Record<number, Readonly<{ body: string }> | Readonly<{ reason: string }>>>;
  hung?: Readonly<Record<string, HungCall>>;
  // The sub-issues of each issue M of a `#M ST-k` predecessor whose board read gives no card or a card without its sub-issues, from a
  // single read of M, also when M has no card on the board (#391). null is a read without M.
  cards?: Readonly<Record<number, Pick<BoardItem, "subIssues"> | null>>;
  blockers?: Readonly<Record<number, BlockerProgress>>;
  baseBranch?: string;
  changes?: Readonly<Record<string, ChangedFiles>>;
  // The workflow_dispatch runs of each workflow that a gate declared, by its file name, that the agent login started, or the reason
  // why they are unknown (Book chapter 22, "Gates"), read once per pass when a step asks for them.
  workflowRuns?: Readonly<Record<string, readonly WorkflowRun[] | Readonly<{ reason: string }>>>;
  // The review threads of each pull request, by its number, or the reason why they are unknown (Book chapter 22, "Gates"), read
  // once per pass when a step asks for them.
  threads?: Readonly<Record<number, readonly ReviewThread[] | Readonly<{ reason: string }>>>;
}>;
// The changes of origin/<baseBranch> since a base commit: its head and the changed paths, or the reason why they are unknown.
export type ChangedFiles = Readonly<{ head: string; files: readonly string[] }> | Readonly<{ reason: string }>;
// dispatch.delivery's requiredChecks, and its trustedRequiredChecks: the app slug that each named check must come from. humanMerge is
// present, and true, only when dispatch.humanMerge is: then a person merges, and YADA posts a notice when the merge rule holds.
// humanGates, only with humanMerge, is dispatch.delivery.humanGateChecks: the checks that pass only after a person acts. mergeWhenClean,
// only with humanMerge, is the method of dispatch.delivery.mergeWhenClean: after the notice YADA merges a CLEAN head whose human gates
// passed. hooks, only with humanMerge, are dispatch.hooks with the project's name, which goes into each hook's input (Book chapter 22,
// "Hooks"). gateNames, only when the project declares gates, are the names of its declared gates in their order (declaredGates), and
// gates are the gates that the shell loaded for them (Book chapter 22, "Gates"). The flow checks that the two lists agree.
export type MergeSettings = Readonly<{
  requiredChecks: readonly string[]; trustedChecks: Readonly<Record<string, string>>; humanMerge?: true; humanGates?: readonly string[];
  mergeWhenClean?: "MERGE" | "SQUASH"; hooks?: Readonly<{ project: string; list: readonly HookSettings[] }>;
  gateNames?: readonly string[]; gates?: readonly Gate[];
}>;

// The merge settings of a project, which the hub pass and the flow share. dispatch.humanMerge: a person merges, and the merge rule posts
// a notice instead (Book chapter 22, "The human merge"). Only then count its humanGateChecks, its merge of a clean pull request, and its
// hooks, with the project's name for their input (Book chapter 22, "Hooks"). The names of the declared gates count in each mode.
export function mergeSettings(dispatch: DispatchConfiguration, projectName: string): MergeSettings {
  const { delivery, humanMerge, hooks } = dispatch;
  return {
    requiredChecks: delivery?.requiredChecks ?? [], trustedChecks: delivery?.trustedRequiredChecks ?? {},
    ...humanMerge ? { humanMerge: true as const } : {},
    ...humanMerge && delivery?.humanGateChecks ? { humanGates: delivery.humanGateChecks } : {},
    ...humanMerge && delivery?.mergeWhenClean ? { mergeWhenClean: delivery.mergeWhenClean === "squash" ? "SQUASH" as const : "MERGE" as const } : {},
    ...humanMerge && hooks ? { hooks: { project: projectName, list: hooks } } : {},
    ...declaredGates(dispatch).length > 0 ? { gateNames: declaredGates(dispatch).map((gate) => gate.name) } : {},
  };
}

// The issue's one next write: a comment of its admission record, a command comment, on the issue, on one of its pull requests, or on one of its sub-issues, a label, a
// question, or a judgment, which the Decisions API answers and a comment records, on the issue or, with pullRequest, on one of its pull
// requests, with the title of what it judged. Before the first command also the notice of a blocker closed with another reason than
// completed. The note about an owner comment that names a question without the decision marker, which leaves the card (stays). A notice on a pull request of a run on an earlier scope of the issue, and its close. In the delivery also: the split stage's children of a plan with two or more subtasks, the retirement of a sub-issue
// whose subtask a later revision dropped, with its comment and its close as not planned, a sub-issue's new title, its new description,
// the removal of a blocked-by relation between two sub-issues that the plan does not name, a backlog issue of a P2
// advisory, the P2 triage comment of a pull request, the merge of a pull request at its head, the close of a sub-issue or of the issue as
// completed, and the closure comment. And an empty commit on a pull request's branch, which runs its queued check again (#601), and the
// dispatch of a gate's workflow for a pull request's head on the base branch (Book chapter 22, "Gates"). And the run of a
// project hook's command, with its input text and the body of the run record that the pass posts when the command exits with 0 (Book
// chapter 22, "Hooks").
export type FlowAction =
  | Readonly<{ type: "Admission"; id: string; at: string; body: string }>
  | Readonly<{
    type: "Command"; role: FlowRole; key: string; body: string; pullRequest?: Readonly<{ number: number; id: string }>; issue?: Readonly<{ number: number; id: string }>;
  }>
  | Readonly<{ type: "Label"; label: string }>
  | Readonly<{ type: "Unlabel"; label: string }>
  | Readonly<{ type: "Question"; id: string; kind: QuestionKind; operationId: string; body: string }>
  | Readonly<{ type: "Judge"; id: string; subject: JudgmentSubject; body: DecisionsBody; title?: string; pullRequest?: Readonly<{ number: number; id: string }> }>
  | Readonly<{ type: "File"; id: string; title: string; body: string; labels: readonly string[] }>
  | Readonly<{ type: "Triage"; head: string; body: string; pullRequest: Readonly<{ number: number; id: string }> }>
  | Readonly<{ type: "Split"; plan: SplitPlan; children: readonly ChildLink[] | null }>
  | Readonly<{ type: "Retire"; issue: number; issueId: string; id: string; body: string }>
  | Readonly<{ type: "Retitle"; issue: number; issueId: string; title: string }>
  | Readonly<{ type: "Describe"; issue: number; issueId: string; body: string }>
  | Readonly<{ type: "Unblock"; issue: number; issueId: string; blocker: number; blockerId: string }>
  | Readonly<{ type: "Merge"; pullRequest: Readonly<{ id: string; number: number; url: string; head: string; method?: "MERGE" | "SQUASH" }> }>
  | Readonly<{ type: "Rerun"; message: string; pullRequest: Readonly<{ id: string; number: number; url: string; head: string; branch: string }> }>
  | Readonly<{
    type: "Dispatch"; workflow: string; ref: string; inputs: Readonly<Record<string, string>>; pullRequest: Readonly<{ number: number; url: string; head: string }>;
    record: Readonly<{ id: string; body: string }>;
  }>
  | Readonly<{ type: "Close"; issue: number; issueId: string }>
  | Readonly<{ type: "Closure"; id: string; body: string }>
  | Readonly<{ type: "Notice"; id: string; body: string; stays?: true; review?: true }>
  | Readonly<{ type: "Retarget"; pullRequest: Readonly<{ id: string; number: number; url: string }>; base: string }>
  | Readonly<{ type: "Withdraw"; id: string; body: string; pullRequest: Readonly<{ number: number; id: string; url: string }> }>
  | Readonly<{ type: "Hook"; id: string; hook: string; run: readonly string[]; timeoutSeconds: number; input: string; body: string }>;
// The reads that a step needs first: the subtask and docs pull requests and the state of these issues, with issues the repository's
// issues that YADA created, with order the board's card order, and with owned the newest
// description by YADA of these sub-issues, and with changes the changes of origin/<baseBranch> since these base commits, and with
// workflowRuns the runs of these workflows, and with threads the review threads of these pull requests: the reads that a gate declared.
export type FlowReads = Readonly<{
  pulls: readonly number[]; states: readonly number[]; issues?: true; order?: true; owned?: readonly number[]; cards?: readonly number[]; changes?: readonly string[];
  workflowRuns?: readonly string[]; threads?: readonly number[];
}>;
// column is the card's column while the issue waits: Stuck while a question waits for its answer or a blocker closed with another
// reason than completed holds the issue, Done once the issue is closed as completed, In work while a gate waits so, and Waiting for
// domain review while a pull request that the agents approved waits for the domain owners or for its stack.
export type FlowColumn = "In work" | "AI review" | "Stuck" | "Waiting for domain review" | "Done";
export type FlowStep = Readonly<{ action: FlowAction }> | Readonly<{ waits: string; column?: FlowColumn }> | Readonly<{ reads: FlowReads }>;
// The column of a pull request that the agents approved and that waits for the domain owners (Book chapter 22, "The human merge").
const reviewColumn = "Waiting for domain review" as const;

export const commands: Readonly<Record<FlowRole, string>> = {
  Product: "@pm", Architect: "@architect", Worker: "@worker", Reviewer: "@review", Fixer: "@fix", Documenter: "@documenter",
};
export const signature = "🤖 **YADA**";
export const specLabel = "agent:spec-approved";
export const planLabel = "agent:approved";
const flowRoles: readonly Role[] = ["Product", "Architect", "Worker"];
const name = (role: FlowRole) => commands[role].slice(1);

export function flowStep(given: FlowFacts): FlowStep {
  // An issue that a person or the done answer closed as completed ends on the closed route, before its admission record (#348 D-4).
  const closed = closedStep(given);
  if (closed) return closed;
  // A top-level issue without its admission record passes the start gate first, so that a blocked issue gets its record only once each
  // open blocker has an approved plan or merged code (#697 C-2). Then it gets the next comment of the record, from the issue's current
  // labels and text.
  // On the Worker route of its current labels, a stack-ready blocker passes the start gate.
  const ahead = admissionRecord(given.comments, given.agentLogin) === null && topLevel(given) ? startGate(given) : null;
  const early = ahead && workerLabels(given) ? earlyStart(given, ahead) : ahead;
  if (early !== null && typeof early !== "string") return early;
  const recording = admissionStep(given);
  if (recording) return recording;
  // An open pull request of a run on an earlier scope that a read shows is closed first, with a notice on it. Then no such pull request
  // counts (Book chapter 22, "Earlier scopes").
  const earlier = earlierPull(given);
  if (earlier) return earlier;
  const facts = currentScope(given);
  // An owner comment that names a question without the decision marker gets one note (#627).
  const note = decisionNote(facts);
  if (note) return note;
  // A sub-issue that the flow created for a subtask takes the Worker's route alone, whatever its labels.
  const child = hubChildOf(facts.facts.issue.body, facts.facts.issue.author, facts.agentLogin);
  if (child) return childStep(facts, child);
  const { route } = facts;
  if ("reason" in route) return { waits: route.reason };
  // The newest command decides: any command, YADA's or the owner's, moves the flow past the facts before it.
  const latest = facts.events.filter((event) => flowRoles.includes(event.role)).at(-1);
  if (!latest) {
    // A route without Product and the Architect starts the Worker from the admitted issue text.
    if (!route.product && !route.architect) return deliverBrief(facts, []);
    const held = startGate(facts);
    if (held) return held;
    const first = route.product ? "Product" : "Architect";
    return command(first, `${name(first)}@admission-${facts.admittedAt}`, [], {}, roleBrief(facts, first));
  }
  // A drift @architect first removes the label of the plan that it replaces (#697 C-3).
  const stale = staleApproval(facts, latest);
  if (stale) return stale;
  const run = `The ${latest.role} run of ${latest.url}`;
  if (latest.role === "Worker") {
    // After a Worker command, the plan of the newest Architect run goes through the plan gate again, and its approval to the delivery.
    // Without a plan, a route without the Architect goes on with the delivery of its brief.
    const architect = facts.events.filter((event) => event.role === "Architect").at(-1);
    const result = architect ? roleResult("Architect", architect, facts.facts, facts.logins) : null;
    if (architect && result?.result === "plan") return gate(facts, output(facts, architect, result));
    if (!route.architect) return deliverBrief(facts, []);
    return { waits: `The Worker command ${latest.url} follows no plan of an Architect run.` };
  }
  const state = facts.runs[latest.id] ?? "unknown";
  if (state === "waiting") return { waits: `${run} has not started yet.` };
  if (state === "running") return { waits: `${run} runs.` };
  if (state === "unknown") return { waits: `${run} has an unknown state.` };
  if (typeof state === "object") return failedRun(facts, latest, null, `${run} did not start. ${state.failed}`);
  const result = roleResult(latest.role, latest, facts.facts, facts.logins);
  if (result.result === "spec" || result.result === "plan") return gate(facts, output(facts, latest, result));
  const missing = latest.role === "Product" ? "spec" : "plan";
  if (state === "idle") return { waits: `${run} is idle without its ${missing} and may resume.` };
  const reply = result.result === "none" ? result.reply : null;
  return failedRun(facts, latest, reply, `${run} ended without its ${missing}.${reply === null ? " It left no reply." : ` Its reply: ${reply}.`}`);
}

// The closed route (Book chapter 22, "The closed route"): a top-level issue whose card in the board read shows it closed as completed,
// with its sub-issues and none of the flow, and whose pull requests, read first, have no merged subtask or brief pull request. The fresh
// state must show it closed as completed too. Its one closure comment, then its wait in Done. Its open questions need no answer, and its
// open pull request stays as it is. null when the route does not apply: the flow of today goes on.
function closedStep(facts: FlowFacts): FlowStep | null {
  const n = facts.issue;
  if (hubChildOf(facts.facts.issue.body, facts.facts.issue.author, facts.agentLogin)) return null;
  const card = facts.items?.find((item) => item.issue === n);
  if (card?.state !== "CLOSED" || card.stateReason !== "COMPLETED" || card.subIssues === null) return null;
  if (card.subIssues.some((child) => hubChildOf(child.firstLine, child.author, facts.agentLogin)?.parent === n)) return null;
  const { pulls, states } = facts;
  if (!pulls?.[n] || !states?.[n]) return { reads: { pulls: [n], states: [n] } };
  if (states[n].state !== "CLOSED" || states[n].stateReason !== "COMPLETED") return null;
  if (pulls[n].some((pr) => pr.state === "MERGED" && (typeof pr.st === "number" || pr.st === "brief"))) return null;
  if (closedByYada(facts.comments, facts.agentLogin)) return closedWait(n, states[n]);
  return { action: { type: "Closure", id: closedClosureId(facts.repository, n), body: closedClosureBody({ repository: facts.repository, issue: n }) } };
}

// The next comment of the issue's admission record (Book chapter 22, "The admission record"), or null once the record exists. Its values
// are the pass time, the route labels of the issue's current labels, and its current title and body (#330 C-2).
function admissionStep(facts: FlowFacts): FlowStep | null {
  if (admissionRecord(facts.comments, facts.agentLogin) !== null) return null;
  const { title, body } = facts.facts.issue;
  const write = admissionWrite(facts.comments, facts.agentLogin, { at: facts.now, labels: recordLabels(facts.issueLabels), title, text: body })!;
  return { action: { type: "Admission", id: write.id, at: facts.now, body: write.body } };
}

// The failed question of a run that did not start or ended without its output. Its retry posts the role's command again.
function failedRun(facts: FlowFacts, event: RoleEvent, reply: string | null, reason: string): FlowStep {
  const role = event.role as "Product" | "Architect";
  const key = roleKey(facts.repository, role, event.id);
  return ask(facts, question(facts, { kind: "failed", operationId: key, role, resultUrl: reply, reason }), role, {}, () => roleBrief(facts, role));
}

// A spec or a plan: the run's key, its comment, the comment's body as created, and its end marker.
type Output = Readonly<{ role: "Product" | "Architect"; key: string; url: string; createdAt: string; body: string; revision: number; blocked: boolean }>;

function output(facts: FlowFacts, event: RoleEvent, result: Readonly<{ comment: string; revision: number; blocked: boolean }>): Output {
  const comment = facts.facts.comments.find((candidate) => candidate.url === result.comment)!;
  return {
    role: event.role as Output["role"], key: roleKey(facts.repository, event.role, event.id), url: comment.url, createdAt: comment.createdAt,
    body: comment.body!, revision: result.revision, blocked: result.blocked,
  };
}

// The spec gate and the plan gate. An approval label that counts starts the next role with a relay. Otherwise the owner's answer decides,
// then a recorded judgment, then YADA asks the owner or judges.
function gate(facts: FlowFacts, out: Output): FlowStep {
  const spec = out.role === "Product";
  if (!spec && out.blocked) {
    const reason = `The plan ${out.url} of revision ${out.revision} is blocked. YADA does not approve a blocked plan yet: answer its blocking questions in your retry.`;
    return ask(facts, question(facts, { kind: "failed", operationId: out.key, role: "Architect", resultUrl: out.url, reason }), "Architect", {}, () => roleBrief(facts, "Architect"));
  }
  const label = spec ? specLabel : planLabel;
  // A route without the Architect starts the Worker after the spec.
  const architect = !("architect" in facts.route) || facts.route.architect;
  const next: FlowRole = spec && architect ? "Architect" : "Worker";
  const kind: QuestionKind = spec ? "review" : "approval";
  const id = questionId(out.key, kind);
  const asked = askingComment(facts.comments, facts.agentLogin, "question", id);
  const answer = asked ? findAnswer(answerable(facts), { id, kind, asked }, facts.answerLogin) : null;
  const questions = spec ? specQuestions : planGateQuestions;
  const version = spec ? hubRuleset : planRuleset;
  const subject = gateSubject(out);
  const recorded = recordedJudgment(facts.comments, facts.agentLogin, subject);

  const labeled = approval(facts, out);
  if (labeled.state === "fresh") {
    // A label that counts after a passed judgment under an older ruleset relays the rule with that judgment's comment (#441).
    const passed = recorded?.result === "passed" ? recorded.url : passedJudgment(facts.comments, facts.agentLogin, subject);
    const source = answer?.answer === "approve" ? answer : passed === null ? null : { url: passed };
    // In login mode YADA's label and the owner's have one actor: a label after a passed judgment or an approve answer carries its relay.
    const own = labeled.actor === facts.owner && !singleLogin(facts.logins);
    const relay = own || source === null ? [] : approvalRelay(facts, label, out, source);
    if (!spec) return deliver(facts, out, relay);
    return architect ? command(next, `${name(next)}@spec-r${out.revision}`, relay, {}, specBrief(out)) : deliverBrief(facts, relay);
  }
  if (labeled.state === "unknown") return { waits: `The labels of issue #${facts.issue} are unknown, so the label ${label} does not count yet.` };
  if (labeled.state === "stale") {
    return { waits: `The label ${label} does not count for ${out.url}: it was added before it, or by another account, or GitHub does not show the event that added it. Remove it so that YADA can add it.` };
  }
  if (answer?.answer === "approve") return { action: { type: "Label", label } };
  if (answer?.answer === "retry") {
    // A plan's retry after a judgment that did not pass gives the Architect the judgment's answers after the owner's answer.
    const judgment = !spec && recorded && recorded.result !== "passed" ? ["", judgmentBlock(recorded, questions)] : [];
    return command(out.role, `${name(out.role)}@${id}`, [...answerRelay(answer, id), ...judgment], {}, roleBrief(facts, out.role));
  }
  if (asked) return { waits: `Question ${id} waits for an answer: ${asked.url}`, column: "Stuck" };
  if (recorded?.result === "passed") return { action: { type: "Label", label } };

  const approveEffect = `add ${label} and start the ${next}.`;
  const owner = (shown: Partial<QuestionFacts>): FlowStep =>
    ({ action: questionAction(question(facts, { kind, operationId: out.key, role: out.role, resultUrl: out.url, reason: "", approveEffect, ...shown })) });
  const issue: HubIssue = { repository: facts.repository, number: facts.issue, title: facts.facts.issue.title, body: facts.facts.issue.body };
  const specDecisions = spec ? specRequest(issue, out.body) : null;
  // A spec with mockups always goes to the owner.
  if (spec && specDecisions === null) return owner({});
  if (recorded) return owner({ judgment: shownJudgment(recorded, questions) });
  if (facts.judging) {
    const late = Date.parse(facts.now) - Date.parse(out.createdAt) >= judgmentDeadlineMs;
    if (!facts.judging.permanent && !late) return { waits: facts.judging.reason };
    return owner({ judgment: { result: "unavailable", block: unavailableBlock(facts.judging.reason), mockups: false } });
  }
  if (specDecisions) return { action: { type: "Judge", id: judgmentId(out.key, version), subject, body: specDecisions } };
  // The plan gate's judge gets the plan's brief, which only this request needs: an unknown brief text waits here alone.
  const brief = architectBriefText(facts);
  if (typeof brief !== "string") return brief;
  return { action: { type: "Judge", id: judgmentId(out.key, version), subject, body: planGateRequest(brief, out.body) } };
}

// The text of the brief that roleBrief names for the Architect (#365 plan C-1): the approved spec's body, else the issue's title and
// text at its admission, or the wait for an unknown text.
function architectBriefText(facts: FlowFacts): string | FlowStep {
  const spec = approvedOutput(facts, "Product");
  if (spec) return spec.body;
  const text = admittedText(facts);
  return "waits" in text ? text : `${text.title}\n\n${text.body}`;
}

const shownJudgment = (recorded: RecordedJudgment, questions: readonly JudgmentQuestion[]): QuestionJudgment =>
  ({ result: recorded.result, block: judgmentBlock(recorded, questions), mockups: false });

// A question that offers retry: its retry answer runs the role's command again with the answer and the role's brief, and an asked one
// waits. target names the subtask of a Worker's command, or the pull request of the Reviewer's. The brief is made only for the command.
// close, the issue that the question is on, also offers done, whose answer closes that issue as completed (#348 C-1).
function ask(
  facts: FlowFacts, asked: QuestionFacts, role: FlowRole, target: Target = {}, brief: () => Brief = () => [], close?: Readonly<{ number: number; id: string }>,
): FlowStep {
  const id = questionId(asked.operationId, asked.kind);
  const comment = askingComment(facts.comments, facts.agentLogin, "question", id);
  if (!comment) return { action: questionAction(close ? { ...asked, doneEffect: noChangeDoneEffect } : asked) };
  const words = close ? [...offered[asked.kind], "done" as const] : undefined;
  const answer = findAnswer(answerable(facts), { id, kind: asked.kind, asked: comment, ...words ? { offered: words } : {} }, facts.answerLogin);
  if (answer?.answer === "retry") return command(role, `${name(role)}@${id}`, answerRelay(answer, id), target, brief());
  if (answer?.answer === "done" && close) return { action: { type: "Close", issue: close.number, issueId: close.id } };
  return { waits: `Question ${id} waits for an answer: ${comment.url}`, column: "Stuck" };
}

// The comments that can answer a question: in login mode only the owner's text, so that an agent's signed comment with an answer line is
// none (Book chapter 22, "Login mode").
const answerable = (facts: FlowFacts) => singleLogin(facts.logins) ? facts.comments.filter((comment) => !agentSigned(comment.body)) : facts.comments;

// A failed question of a run whose tool call hung starts with the reason tool call hung, the command, and its minutes without a result.
// A run whose permission request waited starts with the reason permission request pending, the tool, the command in a code span when
// it has one, and its minutes without an answer (#686).
function question(facts: FlowFacts, shown: Pick<QuestionFacts, "kind" | "operationId" | "role" | "resultUrl" | "reason"> & Partial<QuestionFacts>): QuestionFacts {
  const call = shown.kind === "failed" ? facts.hung?.[shown.operationId] : undefined;
  if (call === undefined) return { owner: facts.owner, roleQuestions: [], ...shown };
  const minutes = Math.floor((Date.parse(facts.now) - Date.parse(call.startedAt)) / 60_000);
  const hung = "permission" in call
    ? `Permission request pending: ${call.permission}${call.command === null ? "" : ` \`${call.command}\``} waited ${minutes} minutes with no answer, so YADA ended the run.`
    : `Tool call hung: the command \`${call.command}\` gave no result for ${minutes} minutes, so YADA ended the run.`;
  return { owner: facts.owner, roleQuestions: [], ...shown, reason: `${hung} ${shown.reason}` };
}

function questionAction(facts: QuestionFacts): FlowAction {
  return { type: "Question", id: questionId(facts.operationId, facts.kind), kind: facts.kind, operationId: facts.operationId, body: questionBody(facts) };
}

// What a command names: the subtask of a Worker's command, after the command on its first line, the pull request that the
// Reviewer's command goes on, and the sub-issue that a sub-issue's first Worker command goes on.
type Target = Readonly<{ subtask?: string; pullRequest?: Readonly<{ number: number; id: string }>; issue?: Readonly<{ number: number; id: string }> }>;

// A command's brief: its lines, or the step that it needs first, the read of the issue text or the wait for an unknown one.
type Brief = readonly string[] | FlowStep;

function command(role: FlowRole, key: string, relay: readonly string[], target: Target = {}, brief: Brief = []): FlowStep {
  if (!Array.isArray(brief)) return brief as FlowStep;
  const body = commandBody(role, key, relay, target.subtask, brief);
  return { action: { type: "Command", role, key, body, ...target.pullRequest ? { pullRequest: target.pullRequest } : {}, ...target.issue ? { issue: target.issue } : {} } };
}

// A command comment: the command on its first line, so that the Hub's startsWith matches, with the subtask that it names, the
// signature, the relay, the brief, and the marker.
export function commandBody(role: FlowRole, key: string, relay: readonly string[], subtask?: string, brief: readonly string[] = []): string {
  const first = subtask === undefined ? commands[role] : `${commands[role]} ${subtask}`;
  return [first, signature, ...relay.length > 0 ? ["", ...relay] : [], ...brief.length > 0 ? ["", ...brief] : [], "", commandMarker(key)].join("\n");
}

// The briefs (Book chapter 22, "Briefs"): the work that a command gives its role. Product's is the issue text at the admission, the
// Architect's the approved spec, else that text, a Worker's its subtask of the approved plan, and a sub-issue's Worker its description
// by YADA.
function roleBrief(facts: FlowFacts, role: "Product" | "Architect"): Brief {
  const spec = role === "Architect" ? approvedOutput(facts, "Product") : null;
  return spec ? specBrief(spec) : issueBrief(facts);
}
const specBrief = (spec: Output) => [`Brief: the approved spec revision ${spec.revision}, ${spec.url}.`];
const subtaskBrief = (plan: Output, subtask: string) => [`Brief: ${subtask} of the approved plan revision ${plan.revision}, ${plan.url}.`];

// A brief of an issue's text names it in one line and quotes nothing: YADA gives its text to the agent in the first message or the
// message (Book chapter 18).
const subIssueBrief = (issue: number) => [`Brief: the description of sub-issue #${issue} by YADA.`];

// A sub-issue's description by YADA, once the step has read that it is known: another account's edit does not change the brief.
function ownedBrief(facts: FlowFacts, issue = facts.issue): Brief {
  const owned = facts.owned?.[issue];
  if (owned === undefined) return { reads: { pulls: [], states: [], owned: [issue] } };
  if ("reason" in owned) return { waits: `The description of sub-issue #${issue} by YADA is unknown: ${owned.reason}` };
  return subIssueBrief(issue);
}

// The issue's title and body at its admission, which its admission record holds. A later edit does not change them.
function issueBrief(facts: FlowFacts): Brief {
  const text = admittedText(facts);
  return "waits" in text ? text : [`Brief: the text of issue #${facts.issue} at its admission of ${facts.admittedAt}.`];
}
function admittedText(facts: FlowFacts): Readonly<{ title: string; body: string }> | Readonly<{ waits: string }> {
  const record = admissionRecord(facts.comments, facts.agentLogin);
  const text = record === null ? { reason: "The issue has no admission record." } : recordText(record);
  return "reason" in text ? { waits: `The text of issue #${facts.issue} at its admission of ${facts.admittedAt} is unknown: ${text.reason}` } : text;
}

// The text word for word as a blockquote.
const quote = (text: string) => text.trimEnd().split(/\r?\n/).map((line) => line === "" ? ">" : `> ${line}`);

// The relay of an approval that YADA's label carries: the owner's answer word for word with its time, or the owner's standing rule with
// its time, its link when the rule has one, and the judgment that applied it.
function approvalRelay(facts: FlowFacts, label: string, out: Output, source: FoundAnswer | Readonly<{ url: string }>): string[] {
  const what = `${out.role === "Product" ? "spec" : "plan"} revision ${out.revision} (${out.url})`;
  if ("answer" in source) {
    const { comment } = source;
    return [`YADA added the label ${label} for ${what} on ${comment.author}'s answer of ${comment.createdAt} (${comment.url}):`, "", ...quote(comment.body)];
  }
  return [
    `YADA added the label ${label} for ${what}: the Decisions API approved it in ${source.url}, under ${facts.owner}'s standing decision of ${facts.rule.at}${
      facts.rule.url === undefined ? "" : ` (${facts.rule.url})`}:`,
    "", ...quote(facts.rule.words),
  ];
}

// The relay of a retry answer: the answer word for word with its time, so that its lines after the first reach the new run.
function answerRelay(answer: FoundAnswer, id: string): string[] {
  const { comment } = answer;
  return [`${comment.author} answered question ${id} with retry on ${comment.createdAt} (${comment.url}):`, "", ...quote(comment.body)];
}

// The subject of a gate's judgment of a spec or a plan.
function gateSubject(out: Output): JudgmentSubject {
  const spec = out.role === "Product";
  return {
    operationId: out.key, point: out.role, resultUrl: out.url, digest: digest(out.body), questions: spec ? specQuestions : planGateQuestions,
    ruleset: spec ? hubRuleset : planRuleset,
  };
}

// The state of an output's approval label. A label that YADA added counts also before the output's GitHub time once YADA's recorded
// judgment of the same output passed under any ruleset, because GitHub can give a comment a time after its judgment and the label (#430),
// and a ruleset change does not undo that judgment (#441). A person's label counts only after the output.
function approval(facts: FlowFacts, out: Output): LabelState {
  const label = out.role === "Product" ? specLabel : planLabel;
  const labeled = labelState(facts.labels, facts.issueLabels, label, out.createdAt, [facts.owner, facts.logins.author]);
  if (labeled.state !== "stale" || passedJudgment(facts.comments, facts.agentLogin, gateSubject(out)) === null) return labeled;
  const last = facts.labels.filter((event) => event.label === label).at(-1);
  return last?.added && last.actor === facts.logins.author ? { state: "fresh", actor: last.actor } : labeled;
}

// A spec's or a plan's digest: the SHA-256 of its body as created.
const digest = (body: string) => `sha256:${createHash("sha256").update(body).digest("hex")}`;

// Whether the label approves an output created at after (Book chapter 2, E-2): the issue has the label now, and its newest event added it
// after the output, by an account in trusted. stale: the label is on the issue, but does not count, also when GitHub does not show its
// event yet. absent: the issue does not have it now, whatever its events say. unknown: the issue's current labels are unknown.
export type LabelState = Readonly<{ state: "absent" | "stale" | "unknown" }> | Readonly<{ state: "fresh"; actor: string }>;
export function labelState(
  events: readonly LabelEvent[], current: readonly string[] | null, label: string, after: string, trusted: readonly string[],
): LabelState {
  if (current === null) return { state: "unknown" };
  if (!current.includes(label)) return { state: "absent" };
  const last = events.filter((event) => event.label === label).at(-1);
  const fresh = last !== undefined && last.added && Date.parse(last.createdAt) > Date.parse(after) && last.actor !== null && trusted.includes(last.actor);
  return fresh ? { state: "fresh", actor: last!.actor! } : { state: "stale" };
}

// The state of an event's run from this pass's reads: its lookup, the project's agents, and whether this pass created its agent or sent
// its message. A creation that failed gives its receipt's reason, as the hub pass reports it. An agent that Paseo no longer lists, or
// that is archived, ended the run. delivered is the living agent whose timeline has the event's message: its run ended once that agent
// does not run and changed after its newest message, and before that change it has not run yet.
export function runState(
  lookup: HubLookup | undefined, agents: readonly AgentState[] | Readonly<{ reason: string }> | null, agentId: string, now: string, created: boolean,
  delivered?: string,
): RunState {
  if (created) return "running";
  if (delivered !== undefined) {
    if (!Array.isArray(agents)) return "unknown";
    const agent = agents.find((candidate) => candidate.id === delivered);
    if (!agent || agent.archivedAt !== null) return "ended";
    if (isRunning(agent, now)) return "running";
    if (agent.lastUserMessageAt !== undefined && Date.parse(agent.updatedAt) <= Date.parse(agent.lastUserMessageAt)) return "waiting";
    return inIdleGrace(agent, now) ? "idle" : "ended";
  }
  if (lookup === null) return "waiting";
  if (lookup === undefined || "reason" in lookup) return "unknown";
  if (lookup.phase === "failed" && !lookup.outcomeUnknown) return { failed: `Paseo creation failed: ${lookup.error}` };
  if (lookup.phase !== "completed" || (lookup.agentId !== null && lookup.agentId !== agentId) || !Array.isArray(agents)) return "unknown";
  const agent = agents.find((candidate) => candidate.id === agentId);
  if (!agent || agent.archivedAt !== null) return "ended";
  if (isRunning(agent, now)) return "running";
  return inIdleGrace(agent, now) ? "idle" : "ended";
}

// The roles whose living agent is done (Book chapter 21): Product once the label agent:spec-approved counts for the spec of the issue's
// newest Product run, and Architect once agent:approved counts for the plan of its newest Architect run. The archive stage archives
// their agents.
export function approvedRoles(facts: FlowFacts): readonly ("Product" | "Architect")[] {
  return (["Product", "Architect"] as const).filter((role) => approvedOutput(facts, role) !== null);
}

// The spec or the plan of the issue's newest run of the role when its approval label counts for it, or null.
function approvedOutput(facts: FlowFacts, role: "Product" | "Architect"): Output | null {
  const latest = facts.events.filter((event) => event.role === role).at(-1);
  const result = latest ? roleResult(role, latest, facts.facts, facts.logins) : null;
  if (!latest || result === null || (result.result !== "spec" && result.result !== "plan")) return null;
  const out = output(facts, latest, result);
  return approval(facts, out).state === "fresh" ? out : null;
}

// The delivery (Book chapter 22, "Delivery"): after the approval of a plan, each of its subtasks goes to a merged pull request, and
// then the issue closes, as the coordinator did. A plan with two or more subtasks first gets one sub-issue per subtask, and each subtask then runs on
// its sub-issue as an issue of its own: the parent posts the sub-issue's first @worker, and the sub-issue's flow does the rest. A plan with
// one subtask runs on the issue. The Hub's rules start the Reviewer and the Fixer from the pull requests' events. YADA asks the owner
// where the coordinator asked the owner.

// The check run that the Reviewer completes on the head that it reviewed, from the reviewer app.
export const reviewCheck = "Paseo review";

function deliver(facts: FlowFacts, out: Output, relay: readonly string[]): FlowStep {
  const plan = hubPlan(out.body, facts.issue);
  const comment = /#issuecomment-(\d+)$/.exec(out.url);
  const unreadable = typeof plan === "string" ? plan : comment === null ? "its URL names no comment ID" : null;
  if (typeof plan === "string" || comment === null) {
    const reason = `The plan ${out.url} of revision ${out.revision} cannot be delivered: ${unreadable}.`;
    return ask(facts, question(facts, { kind: "failed", operationId: out.key, role: "Architect", resultUrl: out.url, reason }), "Architect", {}, () => roleBrief(facts, "Architect"));
  }
  const planId = Number(comment[1]);
  // Lowest ST number first.
  const tasks = [...plan.subtasks].sort((a, b) => a.number - b.number);

  // A plan with two or more subtasks: its sub-issues, their links, and the split comment come first, through the split stage. A child
  // is found by its parent and its subtask, so a later revision of the plan keeps the children of the subtasks that it still has, also
  // a revision with one subtask, which makes no new child.
  const split: SplitPlan = {
    repository: facts.repository, parent: facts.issue, parentTitle: facts.facts.issue.title, planUrl: out.url, planId,
    hub: { revision: out.revision, body: out.body },
    tasks: plan.subtasks.map((task) => ({
      id: task.id, title: task.title, scope: subtaskText(out.body, task.id) ?? "", acceptanceCriteria: [],
      blockedBy: task.dependsOn.filter((other) => other.startsWith("ST-")),
    })),
  };
  // The delivery gate holds the split stage and the first @worker until each open blocker's code merged. Then the drift check compares
  // the plan's base with origin/<baseBranch>.
  // A plan with one subtask passes the delivery gate on a stack-ready blocker, and its @worker ST-1 then carries the Stack line, without
  // the drift check: the blocker's code has not merged.
  const delivery = deliveryGate(facts, split);
  const early = plan.subtasks.length === 1 ? earlyStart(facts, delivery) : delivery;
  if (early !== null && typeof early !== "string") return early;
  const gated = early === null ? driftCheck(facts, out, split) : null;
  if (gated) return gated;
  const subIssues = facts.items?.find((item) => item.issue === facts.issue)?.subIssues ?? null;
  const links = linkedChildren(split, subIssues, facts.agentLogin);
  if (tasks.length >= 2) {
    if (!splitComment(facts.comments, facts.agentLogin, split)) return { action: { type: "Split", plan: split, children: links } };
    if (links === null) return { waits: `Issue #${facts.issue} has more sub-issues than the board read shows.` };
  }
  const childOf = (task: HubSubtask) => links?.find((link) => link.task === task.id)?.child ?? null;
  const reads = deliveryReads(facts.issue, tasks, links?.flatMap((link) => link.child ? [link.child.number] : []) ?? []);
  const { pulls, states } = facts;
  if (!pulls || !states || reads.pulls.some((issue) => !pulls[issue]) || reads.states.some((issue) => !states[issue])) return { reads };
  const merged = (issue: number, st: number) => mergedPull(pulls[issue], st);
  // A `#M ST-k` predecessor without a merged pull request ST-k of #M is met by M's sub-issue of ST-k. When the board read gives M
  // only as a card of its cheap list, without its sub-issues, or gives no card of M, such as an archived card, the step first reads
  // M's sub-issues (#391).
  const unknownCards = [...new Set(tasks.flatMap((task) => task.dependsOn.flatMap((other) => {
    const predecessor = /^#(\d+) ST-(\d+)$/.exec(other);
    const issue = Number(predecessor?.[1]);
    const card = facts.items?.find((item) => item.issue === issue);
    return predecessor && merged(issue, Number(predecessor[2])) === null && facts.cards?.[issue] === undefined
      && (card === undefined || card.subIssues === null) ? [issue] : [];
  })))].sort((a, b) => a - b);
  if (tasks.length >= 2 && unknownCards.length > 0) return { reads: { pulls: [], states: [], cards: unknownCards } };

  // An open sub-issue of a subtask that the plan no longer has is retired: a comment, and its close as not planned. A kept sub-issue
  // gets the title of its subtask's heading in this revision.
  for (const child of [...subIssues ?? []].sort((a, b) => a.number - b.number)) {
    const owned = hubChildOf(child.firstLine, child.author, facts.agentLogin);
    if (child.state !== "OPEN" || owned?.parent !== facts.issue || tasks.some((task) => task.id === owned.st)) continue;
    const body = retiredNoticeBody({ repository: facts.repository, issue: facts.issue, child: child.number, st: owned.st, planUrl: out.url });
    return { action: { type: "Retire", issue: child.number, issueId: child.id, id: retiredNoticeId(facts.repository, facts.issue, child.number), body } };
  }
  for (const task of split.tasks) {
    const child = links?.find((link) => link.task === task.id)?.child;
    const title = childTitle(split, task);
    if (child?.state === "OPEN" && child.title !== undefined && child.title !== title) {
      return { action: { type: "Retitle", issue: child.number, issueId: child.id, title } };
    }
  }
  // The plan alone orders the parent's sub-issues: a blocked-by relation between two of them that this plan does not name goes, also one
  // added by hand. A relation to any other issue stays. An open sub-issue whose blockers the board read does not show all is left alone.
  const owned = (number: number) => {
    const child = subIssues?.find((issue) => issue.number === number);
    const marker = child ? hubChildOf(child.firstLine, child.author, facts.agentLogin) : null;
    return child && marker?.parent === facts.issue ? { child, st: marker.st } : null;
  };
  for (const child of [...subIssues ?? []].sort((a, b) => a.number - b.number)) {
    const blocked = owned(child.number);
    const blockers = facts.items?.find((item) => item.issue === child.number)?.blockedBy ?? null;
    if (child.state !== "OPEN" || blocked === null || blockers === null) continue;
    const named = plan.subtasks.find((task) => task.id === blocked.st)?.dependsOn ?? [];
    for (const blocker of blockers) {
      // A blocker of another repository is never one of the sub-issues (#335).
      const other = blocker.repository === undefined ? owned(blocker.number) : null;
      if (other && !named.includes(other.st)) {
        return { action: { type: "Unblock", issue: child.number, issueId: child.id, blocker: other.child.number, blockerId: other.child.id } };
      }
    }
  }

  // Where each subtask runs. A subtask that started on the issue, with its pull request ST-n of #N or a Worker command that names it and
  // whose run has not ended, finishes there, as before sub-issues ran their own Worker: a new revision starts no second Worker for it.
  // Otherwise a plan with two or more subtasks runs it on its sub-issue, and a plan with one subtask on the issue, unless its sub-issue
  // of an earlier revision started.
  const workers = facts.events.filter((event) => event.role === "Worker" && Date.parse(event.createdAt) > Date.parse(out.createdAt));
  const body = (event: RoleEvent) => facts.facts.comments.find((comment) => comment.id === event.id)?.body ?? "";
  const startedOn = (child: SubIssue, task: HubSubtask) => pulls[child.number].some((pr) => pr.st === task.number)
    || (facts.admitted?.[child.number]?.events ?? []).some((event) => event.role === "Worker");
  const onIssue = (task: HubSubtask) => pulls[facts.issue].some((pr) => pr.st === task.number && pr.state !== "CLOSED")
    || facts.events.some((event) => event.role === "Worker" && commandSubtasks(body(event)).includes(task.number) && unfinishedWorker(facts, event));
  const runsOn = (task: HubSubtask): SubIssue | null => {
    const child = childOf(task);
    if (child === null) return null;
    return tasks.length === 1 ? (startedOn(child, task) ? child : null) : (onIssue(task) ? null : child);
  };
  // A subtask is done once its sub-issue is closed as completed, or, on the issue, once its pull request merged.
  const done = (task: HubSubtask) => {
    const child = runsOn(task);
    return child ? child.state === "CLOSED" && child.stateReason === "COMPLETED" : merged(facts.issue, task.number) !== null;
  };
  const mergedOf = (task: HubSubtask) => {
    const child = childOf(task);
    return merged(facts.issue, task.number) ?? (child ? merged(child.number, task.number) : null);
  };

  // A sub-issue closes as completed as soon as its subtask's pull request on the issue merges.
  for (const task of tasks) {
    const child = childOf(task);
    if (child?.state === "OPEN" && merged(facts.issue, task.number)) return { action: { type: "Close", issue: child.number, issueId: child.id } };
  }
  if (tasks.every(done)) {
    const state = states[facts.issue];
    if (state.state === "CLOSED" && state.stateReason !== "COMPLETED") return closedWait(facts.issue, state);
    const id = splitClosureId(facts.repository, facts.issue, planId);
    if (askingComment(facts.comments, facts.agentLogin, "closure", id)) return closeStep(facts.issue, state);
    // The Book check and the Documenter come before the closure.
    const prs = tasks.flatMap((task) => mergedOf(task) ?? []);
    const withSubIssues = tasks.some((task) => childOf(task) !== null);
    const listed = prs.length === 0 ? "." : `: ${prs.map((pr) => `PR ${pr.url}`).join(", ")}.`;
    const docs = documenterStep(facts, {
      after: out.createdAt, url: out.url, subject: `book@${out.key}`, documenter: `documenter@plan-r${out.revision}`,
      merged: withSubIssues ? `Every sub-issue of the approved plan ${out.url} is closed as completed${listed}`
        : `Every subtask of the approved plan ${out.url} has a merged pull request${listed}`,
      title: `the merged pull requests of the approved plan ${out.url} for the Book check`,
    }, prs);
    if (docs !== null) return docs;
    const subtasks = tasks.map((task) => {
      const pr = mergedOf(task);
      return { task: task.id, child: childOf(task)?.number ?? null, pullRequest: pr ? { url: pr.url, head: pr.head } : null };
    });
    return { action: { type: "Closure", id, body: planClosureBody({ repository: facts.repository, issue: facts.issue, planUrl: out.url, planId, subtasks }) } };
  }

  // Each subtask that is not done: on the issue its open pull request or its Worker, and on its sub-issue the sub-issue's first @worker
  // or its wait. The first write in ST order is the pass's. When it is a start and two or more starts are due, the first by its
  // sub-issue's card position starts instead, and a due start whose card the board's card order does not show waits.
  const steps = tasks.filter((task) => !done(task)).map((task) => {
    const child = runsOn(task);
    if (child) return subIssueStep(facts, task, child, startedOn(child, task), merged, workers, body, planId);
    // A subtask of such a plan whose sub-issue is gone, for example unlinked by hand, gets no @worker on the issue.
    if (tasks.length >= 2 && childOf(task) === null && !onIssue(task)) return { task, step: { waits: `It has no sub-issue of #${facts.issue}.` }, start: false };
    const open = pulls[facts.issue].filter((pr) => pr.st === task.number && pr.state === "OPEN").sort((a, b) => a.number - b.number).at(-1);
    return { task, ...open ? { step: openPull(facts, open), start: false } : workerStep(facts, out, task, relay, merged, workers, body, early ?? undefined) };
  });
  const isStart = (entry: (typeof steps)[number]) => entry.start;
  const first = steps.find(({ step }) => "action" in step || "reads" in step);
  const starts = steps.filter(isStart);
  if (first && (!isStart(first) || starts.length === 1)) return first.step;
  const unordered = new Map<string, string>();
  if (starts.length >= 2) {
    if (!facts.order) return { reads: { pulls: [], states: [], order: true } };
    const position = (task: HubSubtask) => {
      const child = childOf(task);
      const card = child ? facts.items?.find((item) => item.issue === child.number) : undefined;
      return card ? facts.order!.indexOf(card.itemId) : -1;
    };
    const ranked = starts.filter(({ task }) => position(task) >= 0).sort((a, b) => position(a.task) - position(b.task));
    if (ranked.length > 0) return ranked[0].step;
    // No due start has a card in the order: the next write in ST order that is no start is the pass's.
    const other = steps.find((entry) => ("action" in entry.step || "reads" in entry.step) && !isStart(entry));
    if (other) return other.step;
    for (const { task } of starts) {
      const child = childOf(task);
      unordered.set(task.id, child ? `Its sub-issue #${child.number} has no card in the board's card order.` : "It has no sub-issue with a card in the board's card order.");
    }
  }
  // A kept open sub-issue whose marker names another plan, or none, gets this plan's description. Only the marker on its first line
  // tells which plan the description holds, so an edit below it stays. It comes after every other write, so a description that GitHub
  // keeps refusing holds only the first @worker of its sub-issue, which waits for it.
  for (const task of split.tasks) {
    const child = links?.find((link) => link.task === task.id)?.child;
    if (child && staleDescription(child, planId)) {
      return { action: { type: "Describe", issue: child.number, issueId: child.id, body: hubChildBody(split, task) } };
    }
  }
  const waits: string[] = [];
  let stuck = false;
  for (const { task, step } of steps) {
    const wait = unordered.get(task.id) ?? ("waits" in step ? step.waits : null);
    if (wait === null) continue;
    waits.push(`${task.id}: ${wait}`);
    stuck ||= "waits" in step && step.column === "Stuck";
  }
  return { waits: waits.join(" "), ...stuck ? { column: "Stuck" as const } : {} };
}

// A subtask that runs on its sub-issue and is not done, as its parent sees it. Once the sub-issue started, with its pull request
// ST-n of #c or a Worker command since its admission, its own flow goes on, and the parent waits. Before that, the parent posts the
// sub-issue's first @worker when it is due: the sub-issue is open, admitted, and its card in Planned; each issue that natively blocks it
// is closed as completed, or its one blocker is a ready sub-issue of the same issue, whose pull request's head its Stack line names
// (#698); and so is each issue #M that the subtask names; each predecessor #M ST-k has a merged pull request ST-k of #M,
// or #M's sub-issue of ST-k is closed as completed; and no Worker command on the issue that names no subtask still runs. Its brief
// names the sub-issue's description, without a relay, once the step has read that YADA's description of it is known.
function subIssueStep(
  facts: FlowFacts, task: HubSubtask, child: SubIssue, started: boolean, merged: (issue: number, st: number) => SubtaskPull | null,
  workers: readonly RoleEvent[], body: (event: RoleEvent) => string, planId: number,
): Readonly<{ task: HubSubtask; step: FlowStep; start: boolean }> {
  const wait = (text: string) => ({ task, step: { waits: text }, start: false });
  const c = child.number;
  if (child.state === "CLOSED") return wait(`Its sub-issue #${c} was closed with state reason ${child.stateReason ?? "none"}.`);
  if (started) return wait(`Sub-issue #${c} delivers it.`);
  const admitted = facts.admitted?.[c];
  if (!admitted) return wait(`Its sub-issue #${c} is not admitted.`);
  const card = facts.items?.find((item) => item.issue === c);
  if (card?.status !== "Planned") return wait(`Its sub-issue #${c} is held: its card is ${card?.status ? `in ${card.status}` : "in no column"}.`);
  if (card.blockedBy === null) return wait(`Its sub-issue #${c} has more blockers than the board read shows.`);
  const blocker = card.blockedBy.find((other) => other.state !== "CLOSED" || other.stateReason !== "COMPLETED");
  // The early start (#698): the one open blocker, a sub-issue of the same issue, is ready at the head of its pull request.
  const stack = blocker ? stackStart(facts, card.blockedBy, blocker) : null;
  if (blocker && stack === null) return wait(`It waits for ${issueRef(blocker)}.`);
  for (const other of task.dependsOn) {
    const predecessor = /^#(\d+)(?: ST-(\d+))?$/.exec(other);
    if (!predecessor) continue;
    const issue = Number(predecessor[1]);
    let satisfied: boolean;
    if (predecessor[2] === undefined) {
      const state = facts.states![issue];
      satisfied = state.state === "CLOSED" && state.stateReason === "COMPLETED";
    } else {
      const st = `ST-${Number(predecessor[2])}`;
      const card = facts.cards?.[issue] ?? facts.items?.find((item) => item.issue === issue);
      satisfied = merged(issue, Number(predecessor[2])) !== null || (card?.subIssues ?? []).some((sub) => {
        const marker = hubChildOf(sub.firstLine, sub.author, facts.agentLogin);
        return sub.state === "CLOSED" && sub.stateReason === "COMPLETED" && marker?.parent === issue && marker.st === st;
      });
    }
    if (!satisfied) return wait(`It waits for ${other}.`);
  }
  const plain = workers.find((event) => commandSubtasks(body(event)).length === 0 && active(facts.runs[event.id] ?? "unknown"));
  if (plain) return wait(`The Worker run of ${plain.url} names no subtask and has not ended.`);
  if (staleDescription(child, planId)) return wait(`Its sub-issue #${c} waits for the description of the approved plan.`);
  const brief = ownedBrief(facts, c);
  if ("waits" in brief) return wait(brief.waits);
  const lines = Array.isArray(brief) && stack ? [...brief, `Stack: PR ${stack.url} of #${blocker!.number} at ${stack.head}.`] : brief;
  return { task, step: command("Worker", `worker@admission-${admitted.admittedAt}`, [], { issue: { number: c, id: child.id } }, lines), start: true };
}

// The pull request of a sub-issue's one blocker on whose head its first @worker starts (#698): the sub-issue has exactly one native
// blocker, open, in the same repository, and a sub-issue of the same issue, which is ready (stackReady). null otherwise.
function stackStart(facts: FlowFacts, blockedBy: readonly LinkedIssue[], blocker: LinkedIssue): SubtaskPull | null {
  if (blockedBy.length !== 1 || blocker.state !== "OPEN" || blocker.repository !== undefined) return null;
  const subIssues = facts.items?.find((item) => item.issue === facts.issue)?.subIssues ?? [];
  const sibling = subIssues.find((other) => other.number === blocker.number);
  if (!sibling || hubChildOf(sibling.firstLine, sibling.author, facts.agentLogin)?.parent !== facts.issue) return null;
  return stackReady(facts, blocker.number, false);
}

// The stack of a sub-issue (Book chapter 22, "The stack of a sub-issue"): its newest Worker command's Stack line (#698 C-1), the line
// right after its "Brief:" line. url and pr name the blocker's pull request, blocker the blocker's number, head the head of an "at" line
// or null for a "merged" line, and branch and base the stacked branch that the line names.
type Stack = Readonly<{ url: string; pr: number; blocker: number; head: string | null; branch?: string; base?: string }>;
const stackPattern = /^Stack: PR (\S+\/pull\/(\d+)) of #(\d+) (?:at ([0-9a-f]{40})|merged)\.(?: Your branch (\S+) is on ([0-9a-f]{40})\.)?$/;
export function stackLine(body: string): Stack | null {
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith("Brief: "));
  const found = at < 0 ? null : stackPattern.exec(lines[at + 1] ?? "");
  if (found === null) return null;
  return {
    url: found[1], pr: Number(found[2]), blocker: Number(found[3]), head: found[4] ?? null, ...found[5] === undefined ? {} : { branch: found[5], base: found[6] },
  };
}
const commandBodyOf = (facts: FlowFacts, event: RoleEvent) => facts.facts.comments.find((comment) => comment.id === event.id)?.body ?? "";
function stackOf(facts: FlowFacts): Stack | null {
  const latest = facts.events.filter((event) => event.role === "Worker").at(-1);
  return latest ? stackLine(commandBodyOf(facts, latest)) : null;
}

// The run that YADA stops once the closed-stack question of an issue exists (#698 C-3, D-6): the issue's newest Worker command, when it
// has a Stack line and its run waits, runs, or idles, with the operation ID of the question for the line's pull request. null otherwise.
export function stackStop(facts: FlowFacts): Readonly<{ event: RoleEvent; operationId: string }> | null {
  const latest = facts.events.filter((event) => event.role === "Worker").at(-1);
  const stack = latest ? stackLine(commandBodyOf(facts, latest)) : null;
  const state = latest ? facts.runs[latest.id] : undefined;
  if (!latest || stack === null || (state !== "waiting" && state !== "running" && state !== "idle")) return null;
  return { event: latest, operationId: closedStackOperation(facts.repository, stack.pr) };
}
const closedStackOperation = (repository: string, pr: number) => `stack@${repository}#${pr}`;

// Whether blocker B is ready (#698 R-1): its open subtask pull request with the highest number, P, when B has no merged one, each check
// of requiredChecks other than Paseo review has success on P's head from its trusted app, and no Worker run of B and no Fixer run of P
// waits, runs, has an unknown state, or idles without its output, by B's runs and role facts in admitted. null otherwise.
// For a top-level issue, top, the blocker is stack-ready: P is B's open pull request of its brief or ST-1 with
// the highest number, B has no merged one, and no Worker run of B has to end first. The checks of P and a Fixer run of P do not hold it:
// they are later steps of B, and a new head of P restacks the issue.
function stackReady(facts: FlowFacts, b: number, top = !isSubIssue(facts)): SubtaskPull | null {
  const prs = (facts.pulls?.[b] ?? []).filter((pr) => top ? pr.st === 1 || pr.st === "brief" : pr.st !== "docs");
  if (prs.some((pr) => pr.state === "MERGED")) return null;
  const p = prs.filter((pr) => pr.state === "OPEN").sort((x, y) => x.number - y.number).at(-1);
  const other = facts.admitted?.[b];
  if (p === undefined || other?.runs === undefined) return null;
  if (top) return other.events.some((event) => event.role === "Worker" && blockerRunActive(facts, b, event)) ? null : p;
  const settings = facts.merge ?? { requiredChecks: [], trustedChecks: {} };
  const { requiredChecks, trustedChecks } = settings;
  // With humanMerge, a human gate waits for a person, so it cannot hold the stack: a required gate counts once it has a result, as in the
  // merge rule, and then each other check of the head must succeed, as the final check reads them.
  const gates = settings.humanMerge ? settings.humanGates ?? [] : [];
  const green = requiredChecks.every((name) => {
    if (name === reviewCheck) return true;
    const result = headCheck(p.checks, name, Object.hasOwn(trustedChecks, name) ? trustedChecks[name] : null);
    return gates.includes(name) ? result !== "missing" : result === "success";
  }) && (gates.length === 0 || p.checks.every((check) => gates.includes(check.name) || check.name === reviewCheck || check.skipped
    || check.result === "success"));
  const busy = other.events.some((event) => (event.role === "Worker" || (event.role === "Fixer" && event.item.type === "pull_request"
    && event.item.number === p.number)) && blockerRunActive(facts, b, event));
  return green && !busy ? p : null;
}

// Whether the run of a role event of blocker b has to end first, by b's runs and role facts in admitted: it waits, runs, has an unknown
// state, or idles without its output.
function blockerRunActive(facts: FlowFacts, b: number, event: RoleEvent): boolean {
  const other = facts.admitted![b];
  const state = other.runs![event.id] ?? "unknown";
  if (state === "idle") return other.facts === undefined || roleResult(event.role, event, other.facts, facts.logins).result === "none";
  return state === "waiting" || state === "running" || state === "unknown";
}
const isSubIssue = (facts: FlowFacts) => hubChildOf(facts.facts.issue.body, facts.facts.issue.author, facts.agentLogin) !== null;

// The early stacked start of a top-level issue N (Book chapter 22, "The stack of a top-level issue"):
// the board read shows exactly one native blocker B of N, open, in the same repository, and admitted, and B is stack-ready at the head of
// its pull request P. The step reads B's pull requests first. null otherwise.
function topStack(facts: FlowFacts): Readonly<{ blocker: number; pr: SubtaskPull }> | Readonly<{ reads: FlowReads }> | null {
  const blockedBy = facts.items?.find((item) => item.issue === facts.issue)?.blockedBy;
  if (!blockedBy || blockedBy.length !== 1) return null;
  const [blocker] = blockedBy;
  if (blocker.state !== "OPEN" || blocker.repository !== undefined || facts.admitted?.[blocker.number] === undefined) return null;
  if (!facts.pulls?.[blocker.number]) return { reads: { pulls: [blocker.number], states: [] } };
  const pr = stackReady(facts, blocker.number, true);
  return pr ? { blocker: blocker.number, pr } : null;
}

// A gate's wait that the early stacked start of a top-level issue passes: the Stack line of its first @worker, the reads that it needs
// first, or the gate's own step. null when no gate holds the issue.
function earlyStart(facts: FlowFacts, held: FlowStep | null): FlowStep | string | null {
  if (held === null || !("waits" in held)) return held;
  const start = topStack(facts);
  if (start === null) return held;
  if ("reads" in start) return start;
  return `Stack: PR ${start.pr.url} of #${start.blocker} at ${start.pr.head}.`;
}

// The stack of an open pull request C of the issue (Book chapter 22, "The stack of a top-level issue"): the Stack line of the issue's
// newest Worker command, which wins, or else the derived stack that GitHub shows: C's base is not the
// base branch and is the head branch of a pull request P of another issue M, a native blocker of the issue in the same repository or
// an admitted issue whose role facts show P, P open or merged, as the Stack line `Stack: PR <P url> of #<M> at <P head>.`. The step
// reads the pull requests of M first. null without either.
function pullStack(facts: FlowFacts, open: SubtaskPull): Stack | Readonly<{ reads: FlowReads }> | null {
  const own = stackOf(facts);
  if (own) return facts.pulls?.[own.blocker] ? own : { reads: { pulls: [own.blocker], states: [] } };
  const base = facts.baseBranch ?? "main";
  if (open.base === undefined || open.base === base) return null;
  const blockers = (facts.items?.find((item) => item.issue === facts.issue)?.blockedBy ?? []).filter((blocker) => blocker.repository === undefined)
    .map((blocker) => blocker.number);
  const shown = Object.entries(facts.admitted ?? {}).filter(([, other]) => (other.facts?.pullRequests ?? []).some((pr) => pr.branch === open.base))
    .map(([issue]) => Number(issue));
  const candidates = [...new Set([...blockers, ...shown])].filter((issue) => issue !== facts.issue).sort((x, y) => x - y);
  const missing = candidates.filter((issue) => !facts.pulls?.[issue]);
  if (missing.length > 0) return { reads: { pulls: missing, states: [] } };
  for (const issue of candidates) {
    const p = facts.pulls![issue].filter((pr) => pr.st !== "docs" && pr.branch === open.base).sort((x, y) => x.number - y.number).at(-1);
    if (p) return { url: p.url, pr: p.number, blocker: issue, head: p.head };
  }
  return null;
}

// The step of an open pull request of the issue: the stack path first, then the pull request path.
function openPull(facts: FlowFacts, open: SubtaskPull): FlowStep {
  const stack = pullStack(facts, open);
  if (stack !== null && "reads" in stack) return stack;
  return (stack ? openStack(facts, open, stack) : null) ?? pullStep(facts, open, stack);
}

// The brief of the issue's Worker and the subtask that its command names: a sub-issue's description by YADA, the brief of a route without
// the Architect, the approved spec or else the admitted issue text, or ST-1 of the approved plan.
function ownBrief(facts: FlowFacts): Readonly<{ brief: Brief; target: Target; plan: boolean }> {
  if (isSubIssue(facts)) return { brief: ownedBrief(facts), target: {}, plan: false };
  const spec = approvedOutput(facts, "Product");
  if ("architect" in facts.route && !facts.route.architect) return { brief: spec ? specBrief(spec) : issueBrief(facts), target: {}, plan: false };
  const plan = approvedOutput(facts, "Architect");
  if (plan === null) return { brief: { waits: `Issue #${facts.issue} has no approved plan for the brief of its Worker.` }, target: {}, plan: true };
  return { brief: subtaskBrief(plan, "ST-1"), target: { subtask: "ST-1" }, plan: true };
}

// The step of a stacked sub-issue c without an open or merged pull request, from the Worker command whose Stack line names the blocker
// B and its pull request (Book chapter 22, "The stack of a sub-issue"). The pull request of the line closed without a merge: the
// closed-stack question (#698 C-3), also while the run runs. Otherwise the run decides as today: each command of a Stack line expects
// c's pull request, and each retry carries the Stack line of B's state.
function stackStep(facts: FlowFacts, st: string, event: RoleEvent, stack: Stack): FlowStep {
  if (!facts.pulls?.[stack.blocker]) return { reads: { pulls: [stack.blocker], states: [] } };
  const p = facts.pulls[stack.blocker].find((pr) => pr.st !== "docs" && pr.number === stack.pr);
  if (p?.state === "CLOSED") return closedStack(facts, stack, p);
  return workerRun(facts, event, st, () => retryBrief(facts, stack.blocker), ownBrief(facts).plan);
}
const withLine = (brief: Brief, line: string): Brief => Array.isArray(brief) ? [...brief, line] : brief;

// The closed-stack question of c (#698 C-3): the pull request of its Stack line closed without a merge. Its retry starts the Worker
// again with the Stack line of B's state.
function closedStack(facts: FlowFacts, stack: Stack, p: SubtaskPull): FlowStep {
  const c = facts.issue, b = stack.blocker;
  const reason = `PR ${stack.url} of #${b} closed without a merge at head ${stack.head ?? p.head}. The Worker of #${c} builds on that head. `
    + `Your retry starts it again on the next ready pull request of #${b}, or on main after #${b} merges.`;
  return ask(facts, question(facts, { kind: "failed", operationId: closedStackOperation(facts.repository, p.number), role: "Worker", resultUrl: stack.url, reason }),
    "Worker", ownBrief(facts).target, () => retryBrief(facts, b, stack));
}

// The step of a stacked issue c with an open pull request, before the pull request path (Book chapter 22, "The stack of a sub-issue"
// and "The stack of a top-level issue"). The pull request P of its stack closed without a merge: the closed-stack question. P merged:
// c's pull request gets the base branch, unless GitHub gave it already. While P is open: the run of a Worker command after c's pull
// request opened, a restack, expects its stacked comment; and once B is ready at a head other than the base of c's branch, and no run of
// c's Worker or of its pull request has to end first, the at command for that head with c's branch. After P merged, a top-level issue
// whose branch is still on a head of P gets the merged command with its branch, so that its Worker rebases it on the base branch
//. null: the pull request path decides.
function openStack(facts: FlowFacts, open: SubtaskPull, stack: Stack): FlowStep | null {
  const b = stack.blocker;
  const p = facts.pulls![b].find((pr) => pr.st !== "docs" && pr.number === stack.pr);
  if (p?.state === "CLOSED") return closedStack(facts, stack, p);
  const sub = isSubIssue(facts);
  const own = ownBrief(facts);
  if (p?.state === "MERGED") {
    const base = facts.baseBranch ?? "main";
    if (open.base === undefined) return { waits: `The base branch of PR ${open.url} is unknown.` };
    // A derived stack exists only while c's base is P's branch: its restack comes before the retarget, and its merged line then keeps
    // the stack in YADA's own Stack line.
    const derived = !sub && open.base !== base && stackOf(facts) === null ? mergedRestack(facts, stack, p, own) : null;
    if (derived) return derived;
    if (open.base !== base) return { action: { type: "Retarget", pullRequest: { id: open.id, number: open.number, url: open.url }, base } };
    if (sub) return null;
  }
  const latest = facts.events.filter((event) => event.role === "Worker").at(-1);
  if (latest) {
    const state = facts.runs[latest.id] ?? "unknown";
    const result = roleResult("Worker", latest, facts.facts, facts.logins);
    const opened = facts.facts.pullRequests.find((pr) => pr.number === open.number);
    const run = `The Worker run of ${latest.url}`;
    if (opened && Date.parse(opened.createdAt) < Date.parse(latest.createdAt) && result.result !== "stacked") {
      if (state === "waiting" || state === "running" || state === "unknown") return { waits: runWait(run, state) };
      const key = roleKey(facts.repository, "Worker", latest.id);
      const failed = (resultUrl: string | null, reason: string) =>
        ask(facts, question(facts, { kind: "failed", operationId: key, role: "Worker", resultUrl, reason }), "Worker", own.target, () => retryBrief(facts, b, stack));
      if (typeof state === "object") return failed(null, `${run} did not start. ${state.failed}`);
      if (result.result === "blocked") return failed(result.comment, `${run} reported blocked in ${result.comment}. Your retry runs the Worker again with your answer.`);
      if (state === "idle") return { waits: `${run} is idle without its stacked comment for PR ${open.url} and may resume.` };
      const reply = result.result === "none" ? result.reply : null;
      return failed(reply, `${run} ended without its stacked comment for PR ${open.url}.${reply === null ? " It left no reply." : ` Its reply: ${reply}.`}`);
    }
    if (state === "waiting" || state === "running" || state === "unknown" || (state === "idle" && result.result === "none")) return null;
  }
  const busy = facts.events.some((event) => (event.role === "Reviewer" || event.role === "Fixer") && event.item.type === "pull_request"
    && event.item.number === open.number && runActive(facts, event));
  if (busy) return null;
  if (p?.state === "MERGED") return mergedRestack(facts, stack, p, own);
  const branch = stackedBranch(facts, stack);
  const ready = stackReady(facts, b);
  if (ready === null || branch === null || ready.head === branch.base) return null;
  return command("Worker", `worker@stack-${ready.head}`, [], own.target, withLine(own.brief, `Stack: PR ${ready.url} of #${b} at ${ready.head}. Your branch ${branch.branch} is on ${branch.base}.`));
}

// The restack of a top-level issue's branch after the merge of P: while c's branch is on a head of P,
// P's last head or the head of a Stack line for P, the merged command with that branch, so that its Worker rebases it on the base
// branch. null once the branch is on another base, or without a known branch.
function mergedRestack(facts: FlowFacts, stack: Stack, p: SubtaskPull, own: ReturnType<typeof ownBrief>): FlowStep | null {
  const branch = stackedBranch(facts, { ...stack, head: stack.head ?? p.head });
  const heads = new Set([p.head, ...facts.events.filter((event) => event.role === "Worker").flatMap((event) => {
    const line = stackLine(commandBodyOf(facts, event));
    return line?.pr === p.number ? [line.head ?? [], line.base ?? []].flat() : [];
  })]);
  if (branch === null || !heads.has(branch.base)) return null;
  return command("Worker", `worker@stack-merged-${p.number}`, [], own.target,
    withLine(own.brief, `Stack: PR ${p.url} of #${stack.blocker} merged. Your branch ${branch.branch} is on ${branch.base}.`));
}

// Whether the run of a role event has to end first: it waits, runs, has an unknown state, or idles without its output.
function runActive(facts: FlowFacts, event: RoleEvent): boolean {
  const state = facts.runs[event.id] ?? "unknown";
  if (state === "idle") return roleResult(event.role, event, facts.facts, facts.logins).result === "none";
  return state === "waiting" || state === "running" || state === "unknown";
}

// c's stacked branch and the head that it is on: from c's newest stacked comment, or else c's open pull request's branch on the head of
// the newest Stack line that started a new branch, an "at" line without "Your branch", or on the head of a derived stack. null without
// any of them.
function stackedBranch(facts: FlowFacts, stack?: Stack): Readonly<{ branch: string; base: string }> | null {
  const stacked = facts.facts.comments.filter((comment) => comment.author === facts.logins.author && comment.body !== null)
    .sort((x, y) => Date.parse(x.createdAt) - Date.parse(y.createdAt)).flatMap((comment) => stackedComment(comment.body!, comment.url) ?? []).at(-1);
  if (stacked) return { branch: stacked.branch, base: stacked.base };
  const open = (facts.pulls?.[facts.issue] ?? []).filter((pr) => pr.st !== "docs" && pr.state === "OPEN").sort((x, y) => x.number - y.number).at(-1);
  const fresh = facts.events.filter((event) => event.role === "Worker").map((event) => stackLine(commandBodyOf(facts, event)))
    .filter((line) => line !== null && ((line.head !== null && line.branch === undefined) || line.branch !== undefined)).at(-1);
  // A command whose Stack line names the branch, and whose run left no stacked comment, leaves the branch on the base that it names.
  if (fresh?.branch !== undefined) return { branch: fresh.branch, base: fresh.base! };
  const head = fresh ? fresh.head : stack?.head ?? null;
  return typeof open?.branch === "string" && head !== null ? { branch: open.branch, base: head } : null;
}

// The brief of a retry on a stacked issue: its own brief and the Stack line of B's current state. After B's merge, the merged line with
// c's stacked branch, or none without one. Else the at line of B's ready pull request, with that branch when c has one. Else a wait.
function retryBrief(facts: FlowFacts, b: number, stack?: Stack): Brief {
  if (!facts.pulls?.[b]) return { reads: { pulls: [b], states: [] } };
  const { brief } = ownBrief(facts);
  const stacked = stackedBranch(facts, stack);
  const branch = stacked ? ` Your branch ${stacked.branch} is on ${stacked.base}.` : "";
  const merged = facts.pulls![b].filter((pr) => pr.st !== "docs" && pr.state === "MERGED").sort((x, y) => x.number - y.number).at(-1);
  if (merged) return stacked ? withLine(brief, `Stack: PR ${merged.url} of #${b} merged.${branch}`) : brief;
  const ready = stackReady(facts, b);
  if (ready) return withLine(brief, `Stack: PR ${ready.url} of #${b} at ${ready.head}.${branch}`);
  return { waits: `Issue #${facts.issue} waits for a ready pull request of #${b}.` };
}

// The other issues of a sub-issue's stack (Book chapter 22, "The stack of a sub-issue"), in number order: the sub-issues of the same
// parent that the Stack lines of their newest Worker commands connect with it, directly or through others. The issue's own line comes
// from its facts, and the line of each other sub-issue from its events and role facts in admitted.
function stackMembers(facts: FlowFacts): number[] {
  const child = hubChildOf(facts.facts.issue.body, facts.facts.issue.author, facts.agentLogin);
  if (!child) return [];
  const own = stackOf(facts);
  const edges: (readonly [number, number])[] = own ? [[facts.issue, own.blocker]] : [];
  for (const sibling of facts.items?.find((item) => item.issue === child.parent)?.subIssues ?? []) {
    if (sibling.number === facts.issue || hubChildOf(sibling.firstLine, sibling.author, facts.agentLogin)?.parent !== child.parent) continue;
    const other = facts.admitted?.[sibling.number];
    const latest = other?.events.filter((event) => event.role === "Worker").at(-1);
    const body = latest ? other?.facts?.comments.find((comment) => comment.id === latest.id)?.body : null;
    const line = body ? stackLine(body) : null;
    if (line) edges.push([sibling.number, line.blocker]);
  }
  const members = new Set([facts.issue]);
  for (let grown = true; grown;) {
    grown = false;
    for (const [from, to] of edges) {
      if (members.has(from) === members.has(to)) continue;
      members.add(from);
      members.add(to);
      grown = true;
    }
  }
  members.delete(facts.issue);
  return [...members].sort((x, y) => x - y);
}

// The subtask pull request of an issue of a stack: its merged one, else its open one, each the one with the highest number.
function memberPull(facts: FlowFacts, issue: number): SubtaskPull | null {
  const prs = (facts.pulls?.[issue] ?? []).filter((pr) => pr.st !== "docs");
  const newest = (state: SubtaskPull["state"]) => prs.filter((pr) => pr.state === state).sort((x, y) => x.number - y.number).at(-1) ?? null;
  return newest("MERGED") ?? newest("OPEN");
}

// The other issues of a stack with their pull requests, for the notice.
const stackNote = (facts: FlowFacts, members: readonly number[]): StackMember[] => members.map((issue) => {
  const pr = memberPull(facts, issue);
  return { issue, pr: pr === null ? null : { number: pr.number, url: pr.url, merged: pr.state === "MERGED" } };
});

// An issue of a stack as the merge of another one sees it: done when it is closed or its pull request merged, ready when YADA's notice
// on it names its open pull request at that head, and otherwise the reason why it is not ready.
function memberState(facts: FlowFacts, issue: number): "done" | "ready" | Readonly<{ waits: string }> {
  const parent = hubChildOf(facts.facts.issue.body, facts.facts.issue.author, facts.agentLogin)?.parent;
  const sub = facts.items?.find((item) => item.issue === parent)?.subIssues.find((other) => other.number === issue);
  const pr = memberPull(facts, issue);
  if (sub?.state === "CLOSED" || pr?.state === "MERGED") return "done";
  if (pr === null) return { waits: `#${issue} has no open pull request.` };
  const ready = (facts.admitted?.[issue]?.facts?.comments ?? []).some((comment) => {
    const fields = comment.author?.replace(/\[bot\]$/, "") === facts.agentLogin && comment.body !== null ? markerFields(comment.body, "yada-notice:v1") : null;
    return fields?.pr === pr.url && fields.head === pr.head;
  });
  return ready ? "ready" : { waits: `PR ${pr.url} of #${issue} is not ready at head ${pr.head}.` };
}

// The hold of a stacked pull request's merge (Book chapter 22, "The stack of a sub-issue"): the pull request of its own Stack line has
// to merge first, and each other issue of its stack has to be done or ready. null when nothing holds it.
function stackHold(facts: FlowFacts, pr: SubtaskPull, own: Stack | null, members: readonly number[]): FlowStep | null {
  if (own && facts.pulls?.[own.blocker]?.find((other) => other.number === own.pr)?.state !== "MERGED") {
    return { waits: `PR ${pr.url} waits for the merge of PR ${own.url}.`, column: reviewColumn };
  }
  const waits = members.flatMap((issue) => { const state = memberState(facts, issue); return typeof state === "object" ? [state.waits] : []; });
  return waits.length === 0 ? null : { waits: `PR ${pr.url} at head ${pr.head} waits for its stack: ${waits.join(" ")}`, column: reviewColumn };
}

// Whether an open sub-issue's marker names another plan than planId, or none.
function staleDescription(child: SubIssue, planId: number): boolean {
  return child.state === "OPEN" && markerFields(child.firstLine, "yada-subtask:v2")?.plan !== planId;
}

// A sub-issue that the flow created for a subtask (Book chapter 22, "Sub-issues"): an issue of its own on the Worker's route. Its parent
// posts its first @worker. Then its Worker run, its pull request ST-n of #c or of its own brief with the review and the merge rule, its
// questions, and its close are its own, as for any issue: its retry posts @worker on it again with its newest description by YADA as
// the brief. A merged pull request closes it as completed, without a Book check: the parent runs one for its whole plan.
function childStep(facts: FlowFacts, child: Readonly<{ parent: number; st: string }>): FlowStep {
  const { pulls, states } = facts;
  // A stacked sub-issue also reads the pull requests of each other issue of its stack, the blocker of its Stack line among them.
  const stack = stackOf(facts);
  const reads = [facts.issue, ...stackMembers(facts)];
  if (reads.some((issue) => !pulls?.[issue]) || !states?.[facts.issue]) return { reads: { pulls: reads, states: [facts.issue] } };
  const state = states[facts.issue];
  if (state.state === "CLOSED") return closedWait(facts.issue, state);
  const own = pulls[facts.issue].filter((pr) => pr.st === "brief" || `ST-${pr.st}` === child.st);
  if (own.some((pr) => pr.state === "MERGED")) return { action: { type: "Close", issue: facts.issue, issueId: state.id } };
  const open = own.filter((pr) => pr.state === "OPEN").sort((a, b) => a.number - b.number).at(-1);
  if (open) return openPull(facts, open);
  const latest = facts.events.filter((event) => event.role === "Worker").at(-1);
  if (latest && stack) return stackStep(facts, child.st, latest, stack);
  if (latest) return workerRun(facts, latest, child.st, () => ownedBrief(facts), false);
  return { waits: `Issue #${facts.issue} waits for its first @worker from #${child.parent}.` };
}

// The step of a delivered issue with its closure comment: the close of an open issue, or else the wait of a closed one. A closing
// keyword of the merged pull request lets GitHub close the issue at the merge, before the closure comment.
function closeStep(issue: number, state: IssueState): FlowStep {
  return state.state === "CLOSED" ? closedWait(issue, state) : { action: { type: "Close", issue, issueId: state.id } };
}

// The wait of an issue that is closed: as completed, its card goes to Done. YADA leaves it closed with another reason.
function closedWait(issue: number, state: IssueState): FlowStep {
  return state.stateReason === "COMPLETED" ? { waits: `Issue #${issue} is closed as completed.`, column: "Done" }
    : { waits: `Issue #${issue} was closed with state reason ${state.stateReason ?? "none"}. YADA leaves it closed.` };
}

// A blocker's progress (#697 C-1): plan, its approved plan, and code, the merge of its code: each subtask of that plan has a merged pull
// request on the issue or on its sub-issue, or its sub-issue is closed as completed, and without the Architect, a merged pull request of
// ST-1 or of the brief. A sub-issue of the flow, or an unknown route, has neither.
export type BlockerProgress = Readonly<{ plan: boolean; code: boolean }>;

// The columns of a blocker whose flow YADA follows.
export const followedColumns: readonly string[] = ["Planned", "In work", "AI review", "Stuck", "Blocked", "Waiting for domain review"];

// Whether YADA follows a blocker (#697): it is open, in the project's repository, and its card in the board read has no parent and is in
// Planned, In work, AI review, Stuck, Blocked, or Waiting for domain review.
export function followedBlocker(blocker: LinkedIssue, items: readonly BoardItem[]): boolean {
  if (blocker.repository !== undefined || blocker.state !== "OPEN") return false;
  const card = items.find((item) => item.issue === blocker.number);
  return card !== undefined && card.parent === null && followedColumns.includes(card.status ?? "");
}

// The issue's progress as a blocker, or the pull request reads that it needs first: the issue's, and those of each open sub-issue of its
// plan.
export function blockerProgress(given: FlowFacts): BlockerProgress | Readonly<{ reads: FlowReads }> {
  const none = { plan: false, code: false };
  if (hubChildOf(given.facts.issue.body, given.facts.issue.author, given.agentLogin)) return none;
  const facts = currentScope(given);
  const { route, pulls } = facts;
  const n = facts.issue;
  if ("reason" in route) return none;
  const reads = (issues: readonly number[]) => {
    const missing = issues.filter((issue) => !pulls?.[issue]);
    return missing.length === 0 ? null : { reads: { pulls: missing, states: [] } };
  };
  if (!route.architect) return reads([n]) ?? { plan: false, code: mergedBrief(pulls![n]) !== null };
  const out = approvedOutput(facts, "Architect");
  if (out === null) return none;
  const plan = hubPlan(out.body, n);
  if (typeof plan === "string") return { plan: true, code: false };
  const children = (facts.items?.find((item) => item.issue === n)?.subIssues ?? []).flatMap((child) => {
    const marker = hubChildOf(child.firstLine, child.author, facts.agentLogin);
    return marker?.parent === n ? [{ child, st: marker.st }] : [];
  });
  const childOf = (task: HubSubtask) => children.find((entry) => entry.st === task.id)?.child ?? null;
  const open = plan.subtasks.flatMap((task) => childOf(task)?.state === "OPEN" ? [childOf(task)!.number] : []);
  const due = reads([n, ...open]);
  if (due) return due;
  const code = plan.subtasks.every((task) => {
    const child = childOf(task);
    return mergedPull(pulls![n], task.number) !== null
      || (child !== null && ((child.state === "CLOSED" && child.stateReason === "COMPLETED") || mergedPull(pulls![child.number], task.number) !== null));
  });
  return { plan: true, code };
}

// The merged pull request of a subtask, and of a brief: ST-1 or the brief's own.
const mergedPull = (prs: readonly SubtaskPull[] | undefined, st: number) => prs?.find((pr) => pr.st === st && pr.state === "MERGED") ?? null;
const mergedBrief = (prs: readonly SubtaskPull[]) => prs.find((pr) => pr.state === "MERGED" && (pr.st === 1 || pr.st === "brief")) ?? null;

// The blocker gates (Book chapter 22, "The start gate" and "The delivery gate and the merge gate"): the blockers that the card of the top-level issue top shows in the board read.
// A board read without every blocker waits. A blocker closed as completed passes. A blocker closed with another reason gets one notice to
// the owner on the issue, the first in GitHub's order without one, and then keeps the issue waiting in Stuck. An open blocker passes the
// delivery gate once its code merged, and never passes the start gate or the merge gate, whose pull request URL merge gives. null when
// each blocker passes, or the issue has none or no card in the read.
type Gate = "start" | "delivery" | Readonly<{ merge: string }>;
function blockerGate(facts: FlowFacts, gate: Gate, top = facts.issue): FlowStep | null {
  const blockedBy = facts.items?.find((item) => item.issue === top)?.blockedBy;
  if (blockedBy === undefined) return null;
  if (blockedBy === null) return { waits: "It has more blockers than the board read shows." };
  const closed = blockedBy.filter((blocker) => blocker.state === "CLOSED" && blocker.stateReason !== "COMPLETED").map((blocker) => {
    const id = blockerNoticeId(facts.repository, facts.issue, blocker.number, blocker.repository);
    return { blocker, id, notice: askingComment(facts.comments, facts.agentLogin, "notice", id) };
  });
  const due = closed.find((item) => item.notice === null);
  if (due) {
    const body = blockerNoticeBody({
      repository: facts.repository, issue: facts.issue, owner: facts.owner, blocker: due.blocker.number, stateReason: due.blocker.stateReason,
      ...due.blocker.repository === undefined ? {} : { blockerRepository: due.blocker.repository },
    });
    return { action: { type: "Notice", id: due.id, body } };
  }
  // An open blocker in the project's repository passes the start gate once its plan is approved or its code merged, and the delivery
  // gate once its code merged. An open blocker passes no merge gate.
  const passes = (blocker: LinkedIssue) => {
    const progress = blocker.repository === undefined ? facts.blockers?.[blocker.number] : undefined;
    return gate === "start" ? progress?.plan === true || progress?.code === true : gate === "delivery" && progress?.code === true;
  };
  const open = blockedBy.filter((blocker) => blocker.state === "OPEN" && !passes(blocker)).map(issueRef);
  // The start gate names each blocker that is not closed as completed and does not pass. The other gates name the open blockers that do
  // not pass.
  const named = gate === "start" ? waitsFor(blockedBy.filter((blocker) => blocker.state !== "OPEN" || !passes(blocker)))! : open;
  const head = named.length === 0 ? [] : [gate === "start" ? blockersWait(named) : gate === "delivery" ? `It waits for the code merge of ${named.join(", ")}.`
    : `PR ${gate.merge} waits for the close of ${named.join(", ")} as completed.`];
  const reasons = closed.map(({ blocker, notice }) => `${issueRef(blocker)} was closed with state reason ${blocker.stateReason ?? "none"}: ${notice!.url}.`);
  if (open.length === 0 && closed.length === 0) return null;
  const waits = [...head, ...reasons].join(" ");
  return closed.length > 0 ? { waits, column: "Stuck" } : { waits };
}

// The start gate (Book chapter 22, "The start gate"): before the admission record of a top-level issue without one, and before its first
// command, each blocker must be closed as completed, or be open with an approved plan or merged code (#697 C-2).
const startGate = (facts: FlowFacts) => blockerGate(facts, "start");

// Whether the issue's current labels give the Worker route, without Product and the Architect.
function workerLabels(facts: FlowFacts): boolean {
  const labels = recordLabels(facts.issueLabels);
  return firstStep({ repository: facts.repository, issue: facts.issue, parent: null, labels }, true, "").step === "Worker";
}

// Whether the issue is top-level: no sub-issue of the flow, and its card in the board read, when it has one, has no parent.
function topLevel(facts: FlowFacts): boolean {
  if (hubChildOf(facts.facts.issue.body, facts.facts.issue.author, facts.agentLogin)) return false;
  return (facts.items?.find((item) => item.issue === facts.issue)?.parent ?? null) === null;
}

// The delivery gate (Book chapter 22, "The delivery gate and the merge gate"): before the split stage and the first @worker of a top-level issue, while it
// has no Worker command since its admission, no sub-issue of the flow, and no split comment of the plan, each open blocker's code must
// have merged.
function deliveryGate(facts: FlowFacts, split?: SplitPlan): FlowStep | null {
  return deliveryStarted(facts, split) ? null : blockerGate(facts, "delivery");
}

// Whether the delivery of a top-level issue started: a Worker command since its admission, a sub-issue of the flow, or the split
// comment of the plan.
function deliveryStarted(facts: FlowFacts, split?: SplitPlan): boolean {
  if (facts.events.some((event) => event.role === "Worker")) return true;
  const subIssues = facts.items?.find((item) => item.issue === facts.issue)?.subIssues ?? [];
  if (subIssues.some((child) => hubChildOf(child.firstLine, child.author, facts.agentLogin)?.parent === facts.issue)) return true;
  return split !== undefined && splitComment(facts.comments, facts.agentLogin, split) !== null;
}

// The key prefix of a drift @architect.
const driftPrefix = "architect@drift-";

// The command key of a role event's comment, or null.
function eventCommandKey(facts: FlowFacts, event: RoleEvent): string | null {
  const body = facts.facts.comments.find((comment) => comment.id === event.id)?.body;
  return body ? commandKey(body) : null;
}

// The drift check (Book chapter 22, "The drift check", #697 C-3): before the first delivery write of an approved plan of a top-level
// issue with a blocker on its card, the changes of origin/<baseBranch> since the commit of the plan's end marker. A changed file counts
// when its full path occurs in the plan between two characters outside [A-Za-z0-9._/-]. A counted file, a plan without a commit, or
// changes with a reason give @architect with the key architect@drift-r<R> and a relay that names them. The plan of a run that a drift
// @architect started gets no check: one check per approval chain. null when the check does not apply or finds no counted file.
function driftCheck(facts: FlowFacts, out: Output, split: SplitPlan): FlowStep | null {
  const blockedBy = facts.items?.find((item) => item.issue === facts.issue)?.blockedBy;
  if (!blockedBy || blockedBy.length === 0 || deliveryStarted(facts, split)) return null;
  const architect = facts.events.filter((event) => event.role === "Architect").at(-1);
  if (architect && eventCommandKey(facts, architect)?.startsWith(driftPrefix)) return null;
  const branch = `origin/${facts.baseBranch ?? "main"}`;
  const base = endMarkers(out.body, "architect")[0]?.commit;
  const relay = [`The blockers of #${facts.issue} merged their code.`];
  if (base === undefined) relay[0] += ` YADA cannot compare the plan with ${branch}: its end marker names no base commit.`;
  else {
    const changes = facts.changes?.[base];
    if (changes === undefined) return { reads: { pulls: [], states: [], changes: [base] } };
    if ("reason" in changes) relay[0] += ` YADA cannot compare the plan with ${branch}: ${changes.reason}`;
    else {
      const named = changes.files.filter((file) => namesPath(out.body, file));
      if (named.length === 0) return null;
      relay[0] += ` ${branch} moved from ${base}, the base of the approved plan revision ${out.revision} (${out.url}), to ${changes.head}. These files that the plan names changed:`;
      relay.push(...named.map((file) => `- \`${file}\``));
    }
  }
  return command("Architect", `${driftPrefix}r${out.revision}`, relay, {}, roleBrief(facts, "Architect"));
}

// Whether the text names the full path: an occurrence between two characters outside [A-Za-z0-9._/-], or the text's start or end.
function namesPath(text: string, path: string): boolean {
  const part = /[A-Za-z0-9._/-]/;
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    const before = text[at - 1];
    const after = text[at + path.length];
    if ((before === undefined || !part.test(before)) && (after === undefined || !part.test(after))) return true;
  }
  return false;
}

// The removal of the stale agent:approved while the newest command is a drift @architect (#697 C-3): the issue has the label, and its
// newest event did not add it after that command. A stale label would stop the gate of the new plan.
function staleApproval(facts: FlowFacts, latest: RoleEvent): FlowStep | null {
  if (latest.role !== "Architect" || !eventCommandKey(facts, latest)?.startsWith(driftPrefix) || !facts.issueLabels?.includes(planLabel)) return null;
  const last = facts.labels.filter((event) => event.label === planLabel).at(-1);
  if (last?.added && Date.parse(last.createdAt) > Date.parse(latest.createdAt)) return null;
  return { action: { type: "Unlabel", label: planLabel } };
}

// The open pull request of issue N with the lowest number that a run on an earlier scope of N opened, when a read gave N's pull
// requests: its notice, which the runner follows with its close.
function earlierPull(facts: FlowFacts): FlowStep | null {
  const pr = (facts.pulls?.[facts.issue] ?? []).filter((one) => one.state === "OPEN" && earlierScope(one.body, facts.issue, facts.admittedAt))
    .sort((a, b) => a.number - b.number)[0];
  if (pr === undefined) return null;
  const body = earlierScopeNoticeBody({ repository: facts.repository, issue: facts.issue, pr: pr.number, admittedAt: facts.admittedAt });
  return { action: { type: "Withdraw", id: earlierScopeNoticeId(facts.repository, facts.issue, pr.number), body, pullRequest: { number: pr.number, id: pr.id, url: pr.url } } };
}

// The note about the oldest comment without one that names a question ID but has no decision marker (#627, Book chapter 22, "Unmarked
// decisions"): by the owner or the author app, on the issue or on a pull request of it that is not merged. An answer, a comment of YADA
// or of a role, and a comment after which a marked decision exists get none. null when no such comment needs a note.
function decisionNote(facts: FlowFacts): FlowStep | null {
  const { logins } = facts;
  const pulls = facts.facts.pullRequests.filter((pr) => pr.merged === undefined);
  const owned = [...facts.facts.comments, ...pulls.flatMap((pr) => pr.comments)]
    .filter((item) => item.body !== null && ownerText({ author: item.author, body: item.body }, logins));
  const decided = owned.filter((item) => decisionMarker(item.body!) !== null).map((item) => Date.parse(item.createdAt));
  const signed = [signature, ...Object.values(signatures)];
  const due = owned.filter((item) => {
    const body = item.body!;
    const head = body.split(/\r?\n/, 3);
    if (decisionMarker(body) !== null || /^yada q-[0-9a-f]{16} /.test(head[0].trim())) return false;
    if (head.some((line) => line.startsWith("<!-- yada-") || signed.some((sign) => line.startsWith(sign)))) return false;
    return questionIds(body).length > 0 && !decided.some((at) => at > Date.parse(item.createdAt));
  }).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .find((item) => askingComment(facts.comments, facts.agentLogin, "notice", decisionNoteId(facts.repository, facts.issue, item.url)) === null);
  if (due === undefined) return null;
  const body = decisionNoteBody({ repository: facts.repository, issue: facts.issue, owner: facts.owner, comment: due.url, questions: questionIds(due.body!) });
  return { action: { type: "Notice", id: decisionNoteId(facts.repository, facts.issue, due.url), body, stays: true } };
}

// The question IDs that a text names, each once, in their order.
const questionIds = (text: string) => [...new Set(text.match(/\bq-[0-9a-f]{16}\b/g) ?? [])];

// The facts without the pull requests of runs on an earlier scope: in the role facts of the issue, and in the reads of the issue and of
// each other admitted issue by its own admission. They give no subtask pull request and no role result. The role facts also lose each
// [paseo-worker:blocked] comment of a run on an earlier scope, which names its brief: it is no result of the current Worker.
function currentScope(facts: FlowFacts): FlowFacts {
  const admittedAt = (issue: number) => issue === facts.issue ? facts.admittedAt : facts.admitted?.[issue]?.admittedAt;
  const current = (issue: number) => (pr: Readonly<{ body: string }>) => {
    const at = admittedAt(issue);
    return at === undefined || !earlierScope(pr.body, issue, at);
  };
  const pulls = facts.pulls && Object.fromEntries(Object.entries(facts.pulls).map(([issue, prs]) => [issue, prs.filter(current(Number(issue)))]));
  const comments = facts.facts.comments.filter((comment) =>
    comment.body === null || !comment.body.includes("[paseo-worker:blocked]") || !earlierScope(comment.body, facts.issue, facts.admittedAt));
  const role = { ...facts.facts, comments, pullRequests: facts.facts.pullRequests.filter(current(facts.issue)) };
  return { ...facts, facts: role, ...pulls ? { pulls } : {} };
}

// The delivery without a plan (Book chapter 22, "Delivery without a plan"), on a route without the Architect: the Worker builds its
// brief, the approved spec or else the admitted issue text, as one pull request ST-1 of #N or of the issue's own brief, which then goes
// through the review, the merge rule, the Book check, the closure, and the close of a one-subtask plan. The pull requests come first, so an open or merged ST-1
// pull request continues the delivery and no second @worker follows, also after a readmission. tag names the brief in keys and IDs.
function deliverBrief(facts: FlowFacts, relay: readonly string[]): FlowStep {
  const spec = approvedOutput(facts, "Product");
  const tag = spec ? `spec-r${spec.revision}` : `admission-${facts.admittedAt}`;
  const briefUrl = spec ? spec.url : facts.facts.issue.url;
  const brief = () => spec ? specBrief(spec) : issueBrief(facts);
  const { pulls, states } = facts;
  if (!pulls?.[facts.issue] || !states?.[facts.issue]) return { reads: { pulls: [facts.issue], states: [facts.issue] } };
  const own = pulls[facts.issue].filter((pr) => pr.st === 1 || pr.st === "brief");
  const merged = mergedBrief(own);
  if (merged) {
    const state = states[facts.issue];
    if (state.state === "CLOSED" && state.stateReason !== "COMPLETED") return closedWait(facts.issue, state);
    const id = briefClosureId(facts.repository, facts.issue, tag);
    if (askingComment(facts.comments, facts.agentLogin, "closure", id)) return closeStep(facts.issue, state);
    const docs = documenterStep(facts, {
      after: spec ? spec.createdAt : facts.admittedAt, url: briefUrl, subject: `book@${facts.repository}#${facts.issue}:${tag}`, documenter: `documenter@${tag}`,
      merged: `The pull request of the brief ${briefUrl} merged: PR ${merged.url}.`, title: `the merged pull request of the brief ${briefUrl} for the Book check`,
    }, [merged]);
    if (docs !== null) return docs;
    const body = briefClosureBody({ repository: facts.repository, issue: facts.issue, tag, briefUrl, pullRequest: { url: merged.url, head: merged.head } });
    return { action: { type: "Closure", id, body } };
  }
  const open = own.filter((pr) => pr.state === "OPEN").sort((a, b) => a.number - b.number).at(-1);
  if (open) return openPull(facts, open);
  // Every Worker command after the spec, or after the admission, counts for ST-1. The newest one's run decides, with the Stack line of
  // its blocker's state on a stack.
  const after = spec ? Date.parse(spec.createdAt) : Date.parse(facts.admittedAt);
  const latest = facts.events.filter((event) => event.role === "Worker" && Date.parse(event.createdAt) > after).at(-1);
  const stack = stackOf(facts);
  if (latest && stack) return stackStep(facts, "ST-1", latest, stack);
  if (latest) return workerRun(facts, latest, "ST-1", brief, false);
  // The delivery gate replaces the start gate on a route without Product and the Architect. A stack-ready blocker passes it with the
  // Stack line of its pull request.
  const early = earlyStart(facts, deliveryGate(facts));
  if (early !== null && typeof early !== "string") return early;
  return command("Worker", `worker@${tag}`, relay, {}, early === null ? brief() : withLine(brief(), early));
}

// The reads of a delivery: the subtask pull requests of the issue, of each of its sub-issues, and of each issue that a `#M ST-k`
// predecessor names, and the state of the issue and of each issue that a `#M` predecessor names.
function deliveryReads(issue: number, tasks: readonly HubSubtask[], children: readonly number[]): FlowReads {
  const others = (pattern: RegExp) => tasks.flatMap((task) => task.dependsOn.flatMap((other) => {
    const match = pattern.exec(other);
    return match ? [Number(match[1])] : [];
  }));
  const sorted = (numbers: readonly number[]) => [...new Set(numbers)].filter((number) => number !== issue).sort((a, b) => a - b);
  return { pulls: [issue, ...sorted([...others(/^#(\d+) ST-\d+$/), ...children])], states: [issue, ...sorted(others(/^#(\d+)$/))] };
}

// The subtasks that a Worker command names on its first line, right after the command, as the coordinator wrote them: `@worker ST-2`.
export function commandSubtasks(body: string): readonly number[] {
  const named = /^@worker((?:[ ,]+ST-\d+\b)*)/.exec(body.split(/\r?\n/, 1)[0]);
  return [...(named?.[1] ?? "").matchAll(/ST-(\d+)/g)].map((match) => Number(match[1]));
}

// A subtask on the issue without an open or merged pull request. The newest Worker command after the plan that names it decides, or
// else an earlier one that names it and whose run has not ended: a new revision starts no second Worker. Without one, a ready subtask
// of a plan with one subtask gets its `@worker ST-n`: every predecessor is satisfied, and no Worker command that names no subtask still
// runs. The first Worker command after the plan carries the relay of its approval.
function workerStep(
  facts: FlowFacts, out: Output, task: HubSubtask, relay: readonly string[], merged: (issue: number, st: number) => SubtaskPull | null,
  workers: readonly RoleEvent[], body: (event: RoleEvent) => string, stacked?: string,
): Readonly<{ step: FlowStep; start: boolean }> {
  const names = (event: RoleEvent) => event.role === "Worker" && commandSubtasks(body(event)).includes(task.number);
  const latest = workers.filter(names).at(-1) ?? facts.events.filter((event) => names(event) && unfinishedWorker(facts, event)).at(-1);
  const stack = latest ? stackLine(body(latest)) : null;
  if (latest && stack) return { step: stackStep(facts, task.id, latest, stack), start: false };
  if (latest) return { step: workerRun(facts, latest, task.id, () => subtaskBrief(out, task.id), true), start: false };
  for (const other of task.dependsOn) {
    const subtask = /^(?:#(\d+) )?ST-(\d+)$/.exec(other);
    const state = subtask ? null : facts.states![Number(other.slice(1))];
    const satisfied = subtask ? merged(subtask[1] ? Number(subtask[1]) : facts.issue, Number(subtask[2])) !== null
      : state!.state === "CLOSED" && state!.stateReason === "COMPLETED";
    if (!satisfied) return { step: { waits: `It waits for ${other}.` }, start: false };
  }
  const plain = workers.find((event) => commandSubtasks(body(event)).length === 0 && active(facts.runs[event.id] ?? "unknown"));
  if (plain) return { step: { waits: `The Worker run of ${plain.url} names no subtask and has not ended.` }, start: false };
  const brief = subtaskBrief(out, task.id);
  const step = command("Worker", `worker-${task.id}@plan-r${out.revision}`, workers.length === 0 ? relay : [], { subtask: task.id },
    stacked === undefined ? brief : [...brief, stacked]);
  return { step, start: true };
}

// A run that has not ended: it waits for its start, runs, is idle within its grace, or its state is unknown.
// An idle Worker with its output finished. It cannot keep a later plan on the parent or select an earlier retry again.
function unfinishedWorker(facts: FlowFacts, event: RoleEvent): boolean {
  const state = facts.runs[event.id] ?? "unknown";
  return active(state) && !(state === "idle" && roleResult("Worker", event, facts.facts, facts.logins).result !== "none");
}

const active = (state: RunState) => state === "waiting" || state === "running" || state === "idle" || state === "unknown";
const runWait = (run: string, state: "waiting" | "running" | "idle" | "unknown") => ({
  waiting: `${run} has not started yet.`, running: `${run} runs.`, idle: `${run} is idle and may resume.`, unknown: `${run} has an unknown state.`,
})[state];

// The newest Worker run of a subtask without an open or merged pull request. A blocked Worker asks the owner, and its retry runs the
// Architect again, or the Worker for a delivery without a plan. A run that did not start, or that ended without a pull request, asks a
// failed question, and its retry runs the Worker again: `@worker ST-n` with its brief, or `@worker` with the brief of a delivery
// without a plan. The question of a run that ended without a pull request also offers done, which closes the issue as completed (#348).
// Each caller has read the issue's state.
function workerRun(facts: FlowFacts, event: RoleEvent, st: string, brief: () => Brief, plan: boolean): FlowStep {
  const run = `The Worker run of ${event.url}`;
  const state = facts.runs[event.id] ?? "unknown";
  if (state === "waiting" || state === "running" || state === "unknown") return { waits: runWait(run, state) };
  const key = roleKey(facts.repository, "Worker", event.id);
  const target = plan ? { subtask: st } : {};
  const failed = (resultUrl: string | null, reason: string) =>
    ask(facts, question(facts, { kind: "failed", operationId: key, role: "Worker", resultUrl, reason }), "Worker", target, brief);
  if (typeof state === "object") return failed(null, `${run} did not start. ${state.failed}`);
  const result = roleResult("Worker", event, facts.facts, facts.logins);
  if (result.result === "blocked" && !plan) return failed(result.comment, `${run} reported blocked in ${result.comment}. Your retry runs the Worker again with your answer.`);
  if (result.result === "blocked") {
    const reason = `${run} reported blocked in ${result.comment}. Your retry runs the Architect again with your answer.`;
    return ask(facts, question(facts, { kind: "failed", operationId: key, role: "Architect", resultUrl: result.comment, reason }), "Architect", {}, () => roleBrief(facts, "Architect"));
  }
  if (state === "idle") return { waits: `${run} is idle without a pull request for ${st} and may resume.` };
  const reply = result.result === "none" ? result.reply : null;
  const reason = `${run} ended without an open or merged pull request for ${st}.${reply === null ? " It left no reply." : ` Its reply: ${reply}.`}`;
  const close = { number: facts.issue, id: facts.states![facts.issue].id };
  return ask(facts, question(facts, { kind: "failed", operationId: key, role: "Worker", resultUrl: reply, reason }), "Worker", target, brief, close);
}

// An open subtask pull request. While an agent of it has not ended, it waits. An idle run whose role output exists after its event has
// ended, as an issue role's run has. The newest Reviewer or Fixer run decides: a manual verdict, also an approval with gaps (Book
// chapter 20), a blocked Fixer, a run that did not start, and a run without its output ask the owner, and a retry posts on the pull
// request with the answer: `@fix` for a blocked Fixer, else `@review`. A required check that GitHub queued without a run takes its own
// path for a held Reviewer and for a Reviewer without its review (#601). Otherwise the merge rule decides. stack is the pull request's
// stack, or null when it has none, for the pull request of an issue's delivery; a docs pull request gives none.
function pullStep(facts: FlowFacts, pr: SubtaskPull, stack?: Stack | null): FlowStep {
  const events = facts.events.filter((event) => (event.role === "Reviewer" || event.role === "Fixer") && event.item.type === "pull_request"
    && event.item.number === pr.number);
  const target: Target = { pullRequest: { number: pr.number, id: pr.id } };
  const latest = events.at(-1);
  const queued = queuedCheck(pr, facts.merge);
  for (const event of events) {
    const state = facts.runs[event.id] ?? "unknown";
    if (state === "idle" && roleResult(event.role, event, facts.facts, facts.logins).result !== "none") continue;
    // The hub pass holds a Reviewer whose head has a queued check without a run (#601).
    if (queued && event === latest && event.role === "Reviewer" && state === "waiting") return heldReview(facts, pr, queued, event);
    if (typeof state === "string" && active(state)) return { waits: runWait(`The ${event.role} run of ${event.url}`, state as "waiting") };
  }
  const adopt = adoptStep(facts, pr, events, target);
  if (adopt) return adopt;
  // A base that no stack explains: no actor ends the wait for its approval, so the owner decides. The
  // question belongs to the newest Reviewer or Fixer event, so that each retry asks again when the base stays.
  const baseBranch = facts.baseBranch ?? "main";
  if (stack === null && pr.base !== undefined && pr.base !== baseBranch) {
    const reason = `PR ${pr.url} targets ${pr.base}, not ${baseBranch}, and is not on a stack that YADA knows. `
      + `Retarget it, or your retry runs the Reviewer again with your answer.`;
    const operationId = `base@${facts.repository}#${pr.number}:${latest?.id ?? "none"}`;
    return ask(facts, question(facts, { kind: "failed", operationId, role: "Reviewer", resultUrl: pr.url, reason }), "Reviewer", target);
  }
  const restacked = restackReview(facts, pr, events, target, stack);
  if (restacked) return restacked;
  if (latest) {
    const run = `The ${latest.role} run of ${latest.url}`;
    const state = facts.runs[latest.id];
    const failed = (resultUrl: string | null, reason: string, role: "Reviewer" | "Fixer" = "Reviewer") => ask(facts, question(facts, {
      kind: "failed", operationId: roleKey(facts.repository, latest.role, latest.id), role, resultUrl, reason,
    }), role, target);
    if (typeof state === "object") return failed(null, `${run} did not start. ${state.failed}`);
    const result = roleResult(latest.role, latest, facts.facts, facts.logins);
    if (result.result === "verdict" && result.kind === "manual" && result.gaps) {
      const causes = [
        ...result.gaps.includes("row") ? ['its map has a row that is not "present", "after merge", or "approved scope change"'] : [],
        ...result.gaps.includes("limit") ? ["it names a verification limit"] : [],
      ];
      return failed(result.review, `The Reviewer approved PR ${pr.url} in ${result.review}, but ${causes.join(" and ")}. Your retry runs the Reviewer again with your answer.`);
    }
    if (result.result === "verdict" && result.kind === "manual") {
      return failed(result.review, `The Reviewer asks for your decision on PR ${pr.url} in ${result.review}. Your retry runs the Reviewer again with your answer.`);
    }
    if (latest.role === "Fixer" && result.result === "blocked") {
      return failed(result.comment, `${run} reported blocked in ${result.comment}. Your retry runs the Fixer again with your answer.`, "Fixer");
    }
    if (result.result === "none" && latest.role === "Reviewer" && queued) return queuedReview(facts, pr, queued, latest, result.reply, target);
    if (result.result === "none") {
      const missing = latest.role === "Reviewer" ? "review" : "comment";
      return failed(result.reply, `${run} ended without its ${missing}.${result.reply === null ? " It left no reply." : ` Its reply: ${result.reply}.`}`);
    }
  }
  return mergeStep(facts, pr, target, latest, stack);
}

// The adoption of a pull request opened before the admission (Book chapter 22, "Pull requests"): an open
// pull request of the brief or of ST-1, which the role facts show created before the admission, without a Reviewer or Fixer event since
// the admission and without a review of the Reviewer of its head, gets YADA's @review, keyed by its head. null otherwise.
function adoptStep(facts: FlowFacts, pr: SubtaskPull, events: readonly RoleEvent[], target: Target): FlowStep | null {
  if ((pr.st !== 1 && pr.st !== "brief") || events.length > 0) return null;
  const read = facts.facts.pullRequests.find((other) => other.number === pr.number);
  if (!read || Date.parse(read.createdAt) >= Date.parse(facts.admittedAt)) return null;
  const reviewed = read.reviews.some((review) => reviewerReview(review, facts.logins) && review.submittedAt !== null
    && reviewVerdict(review.body, review.url)?.head === pr.head);
  return reviewed ? null : command("Reviewer", `review@adopt-${pr.head.slice(0, 8)}`, [], target);
}

// The review of a rebuilt head (Book chapter 22, "The stack of a sub-issue", "The review of a rebuilt head"): a restack pushes a new head
// to an open stacked pull request, and its Worker posts the stacked comment on the issue, not @review on the pull request. The issue's
// newest stacked comment since the admission, after the pull request opened, names the pull request's branch and its head as the read
// gives it. No review of the Reviewer names that head, and each Reviewer or Fixer event of the pull request at or after that comment is
// for another head by the precedence of elsewhere below. Then YADA's @review, keyed by the full head. Any other event at or after the comment, such as the request of that head or a request that ended
// without a verdict, goes the pull request path. null otherwise: a push gives no request until its stacked comment shows it on the head.
function restackReview(facts: FlowFacts, pr: SubtaskPull, events: readonly RoleEvent[], target: Target, stack?: Stack | null): FlowStep | null {
  if (!stack) return null;
  const read = facts.facts.pullRequests.find((other) => other.number === pr.number);
  if (!read) return null;
  const rebuilt = facts.facts.comments.filter((comment) => comment.author === facts.logins.author && comment.body !== null
    && Date.parse(comment.createdAt) >= Date.parse(facts.admittedAt)).sort((x, y) => Date.parse(x.createdAt) - Date.parse(y.createdAt))
    .flatMap((comment) => {
      const stacked = stackedComment(comment.body!, comment.url);
      return stacked ? [{ ...stacked, at: comment.createdAt }] : [];
    }).at(-1);
  if (!rebuilt || rebuilt.head !== pr.head || rebuilt.branch !== pr.branch || Date.parse(rebuilt.at) <= Date.parse(read.createdAt)) return null;
  const reviewed = read.reviews.some((review) => reviewerReview(review, facts.logins) && review.submittedAt !== null
    && reviewVerdict(review.body, review.url)?.head === pr.head);
  if (reviewed) return null;
  const key = `review@restack-${pr.head}`;
  // The head that an event is for, by this precedence: the full head of YADA's command key; a short key of another head; the
  // authenticated review of the event, which is the review itself for a review event, or for a Reviewer event the first review of the
  // Reviewer after it, which ends its round; else unknown. An @fix comment of the Fixer stays unknown.
  const reviews = read.reviews.filter((review) => reviewerReview(review, facts.logins) && review.submittedAt !== null)
    .sort((x, y) => Date.parse(x.submittedAt!) - Date.parse(y.submittedAt!));
  const elsewhere = (event: RoleEvent) => {
    const body = read.comments.find((comment) => comment.id === event.id && comment.author === facts.logins.author)?.body;
    const keyed = body ? /^review@(?:restack-|adopt-)?([0-9a-f]{8}|[0-9a-f]{40})$/.exec(commandKey(body) ?? "")?.[1] : undefined;
    if (keyed?.length === 40) return keyed !== pr.head;
    if (keyed !== undefined && !pr.head.startsWith(keyed)) return true;
    const review = event.kind === "pull_request_review" ? reviews.find((other) => other.id === event.id)
      : event.role === "Reviewer" ? reviews.find((other) => Date.parse(other.submittedAt!) > Date.parse(event.createdAt)) : undefined;
    const head = review ? reviewVerdict(review.body, review.url)?.head : undefined;
    return head !== undefined && head !== pr.head;
  };
  if (events.some((event) => Date.parse(event.createdAt) >= Date.parse(rebuilt.at) && !elsewhere(event))) return null;
  return command("Reviewer", key,
    [`RESTACK: the Worker rebuilt PR ${pr.url} at head ${pr.head} in ${rebuilt.comment}. Review this head: a review of an earlier head does not count.`], target);
}

// A check that stays queued (Book chapter 22, "A queued check"): after queuedLimitMs YADA runs it again with one empty commit per head.
export const queuedLimitMs = 15 * 60_000;
export const rerunMessage = (check: string) => `ci: run ${check} again`;
export type QueuedCheck = Readonly<{ name: string; since: string }>;

// The required check of the head that GitHub queued and did not start (#601): a check of requiredChecks whose app trustedChecks names,
// other than Paseo review, has no run of that app on the head, while a check suite of that app is queued with no check run. since is the
// creation of the oldest such suite. A pull request from another repository has none: YADA cannot push to its branch. null without one.
export function queuedCheck(
  pr: Readonly<{ checks: readonly HeadCheck[]; suites?: readonly HeadSuite[]; branch?: string | null }>, merge: MergeSettings | undefined,
): QueuedCheck | null {
  if (typeof pr.branch !== "string" || merge === undefined) return null;
  for (const [name, app] of Object.entries(watchedChecks(merge))) {
    if (pr.checks.some((check) => check.name === name && check.app === app)) continue;
    const since = (pr.suites ?? []).filter((suite) => suite.app === app && suite.status === "queued" && suite.runs === 0)
      .map((suite) => suite.at).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    if (since !== undefined) return { name, since };
  }
  return null;
}

// The first watched check of the head without a result (#606): its newest run of its app (headCheck) is missing, has not completed, or
// was cancelled. A success and a terminal failure are results. The hub pass holds a Reviewer start until each watched check has one.
// queuedCheck alone decides the recovery. null when each watched check has a result.
export function unfinishedCheck(checks: readonly HeadCheck[], merge: MergeSettings): string | null {
  for (const [name, app] of Object.entries(watchedChecks(merge))) {
    const newest = newestCheck(checks, name, app);
    if (newest === null || newest.result === "pending" || newest.cancelled) return name;
  }
  return null;
}

// The checks whose queued run YADA watches, with the app that each must come from: each required check from a named app, other than
// Paseo review. The pull request read and the hub pass read a head's check suites only while one of them has no run of its app.
export function watchedChecks(merge: MergeSettings): Readonly<Record<string, string>> {
  return Object.fromEntries(merge.requiredChecks.filter((name) => name !== reviewCheck && Object.hasOwn(merge.trustedChecks, name))
    .map((name) => [name, merge.trustedChecks[name]]));
}

// The Reviewer that the hub pass holds while its head's check is queued. It waits up to queuedLimitMs. Then YADA pushes one empty commit
// on the head's branch, so GitHub runs the check again, and the held Reviewer starts on the new head. When the head is such an empty commit
// already, YADA asks the owner instead, one question per head, and the retry pushes one more empty commit.
function heldReview(facts: FlowFacts, pr: SubtaskPull, queued: QueuedCheck, event: RoleEvent): FlowStep {
  const cause = `${queued.name} for head ${pr.head} is queued since ${queued.since}.`;
  if (Date.parse(facts.now) - Date.parse(queued.since) <= queuedLimitMs) return { waits: cause };
  const message = rerunMessage(queued.name);
  if (firstLine(pr.message) !== message) return rerun(pr, message);
  const operationId = `rerun@${facts.repository}#${pr.number}@${pr.head}`;
  const reason = `${cause} YADA ran it again with an empty commit, and it did not start. The Reviewer run of ${event.url} waits for its result.`;
  const retryEffect = `push one empty commit "${message}" on the branch of PR ${pr.url}, which runs ${queued.name} again. The Reviewer then reviews the new head.`;
  const asked = question(facts, { kind: "failed", operationId, role: "Reviewer", resultUrl: null, reason, retryEffect });
  const id = questionId(operationId, "failed");
  const comment = askingComment(facts.comments, facts.agentLogin, "question", id);
  if (!comment) return { action: questionAction(asked) };
  if (findAnswer(answerable(facts), { id, kind: "failed", asked: comment }, facts.answerLogin)?.answer === "retry") return rerun(pr, message);
  return { waits: `Question ${id} waits for an answer: ${comment.url}`, column: "Stuck" };
}

// A Reviewer that ended without its review while its head's check is queued: its failed question names the cause instead of a plain
// retry, because a new Reviewer would wait for the same queued run. Its retry pushes one empty commit, and once an empty commit after
// the answer is the head, or the check has a run, it posts @review with the answer.
function queuedReview(facts: FlowFacts, pr: SubtaskPull, queued: QueuedCheck, event: RoleEvent, reply: string | null, target: Target): FlowStep {
  const message = rerunMessage(queued.name);
  const operationId = roleKey(facts.repository, "Reviewer", event.id);
  const reason = `${queued.name} for head ${pr.head} is queued since ${queued.since}. The Reviewer run of ${event.url} ended without its review.`
    + (reply === null ? " It left no reply." : ` Its reply: ${reply}.`);
  const retryEffect = `push one empty commit "${message}" on the branch of PR ${pr.url}, which runs ${queued.name} again, and then run Reviewer again. `
    + "Lines after the first line go to the new run.";
  const asked = question(facts, { kind: "failed", operationId, role: "Reviewer", resultUrl: reply, reason, retryEffect });
  const id = questionId(operationId, "failed");
  const comment = askingComment(facts.comments, facts.agentLogin, "question", id);
  if (!comment) return { action: questionAction(asked) };
  const answer = findAnswer(answerable(facts), { id, kind: "failed", asked: comment }, facts.answerLogin);
  if (answer?.answer !== "retry") return { waits: `Question ${id} waits for an answer: ${comment.url}`, column: "Stuck" };
  const pushed = firstLine(pr.message) === message && pr.committedAt !== undefined && Date.parse(pr.committedAt) >= Date.parse(answer.comment.createdAt);
  return pushed ? command("Reviewer", `review@${id}`, answerRelay(answer, id), target) : rerun(pr, message);
}

const firstLine = (text: string | undefined) => text?.split("\n", 1)[0].trim();
function rerun(pr: SubtaskPull, message: string): FlowStep {
  return { action: { type: "Rerun", message, pullRequest: { id: pr.id, number: pr.number, url: pr.url, head: pr.head, branch: pr.branch! } } };
}

// The merge rule, on this pass's read of the pull request: the newest review of the reviewer app approves its
// head; the P2 triage of its reviews is done for the head; the Paseo review check and every required check succeed on the head; GitHub
// shows it CLEAN; and it closes no issue but this one. A conflict, a failed check, or another issue that it would close gets `@review`
// once per head, so that the Reviewer's gates hand it to the Fixer. In hub mode YADA
// merges without a merge question. In login mode the review is the Reviewer's signed one, and only requiredChecks count. With
// humanMerge YADA posts a notice for a person's merge instead, also while GitHub shows BLOCKED. With its humanGates, a human gate that
// failed or is pending counts as passed, and every other check of the head counts as well, as the final check counts them.
function mergeStep(facts: FlowFacts, pr: SubtaskPull, target: Target, latest: RoleEvent | undefined, stacked?: Stack | null): FlowStep {
  const child = hubChildOf(facts.facts.issue.body, facts.facts.issue.author, facts.agentLogin);
  // A top-level issue's pull request on a stack waits for the merge of the pull request under it, before its review counts
  //.
  if (!child && stacked) {
    const under = facts.pulls?.[stacked.blocker]?.find((other) => other.number === stacked.pr);
    if (under?.state !== "MERGED") return { waits: `PR ${pr.url} is stacked on PR ${stacked.url} of #${stacked.blocker}, which has not merged.` };
  }
  const read = facts.facts.pullRequests.find((other) => other.number === pr.number);
  const reviews = (read?.reviews ?? []).filter((review) => reviewerReview(review, facts.logins) && review.submittedAt !== null);
  const review = reviews.reduce<(typeof reviews)[number] | null>((last, next) =>
    last === null || Date.parse(next.submittedAt!) >= Date.parse(last.submittedAt!) ? next : last, null);
  const verdict = review ? reviewVerdict(review.body, review.url) : null;
  if (verdict?.round == null || verdict.kind !== "approved" || verdict.head !== pr.head) {
    return { waits: `PR ${pr.url} has no approving review of its head ${pr.head}.` };
  }
  const triage = p2Step(facts, pr, read!, reviews, target.pullRequest!);
  if (triage !== null) return triage;
  const settings = facts.merge ?? { requiredChecks: [], trustedChecks: {} };
  const reviewer = facts.logins.reviewer.replace(/\[bot\]$/, "");
  // Only an app creates a check run, so in login mode the Paseo review check is not implied: only requiredChecks count.
  const implied = singleLogin(facts.logins) ? [] : [reviewCheck];
  const appOf = (name: string) => name === reviewCheck ? reviewer : Object.hasOwn(settings.trustedChecks, name) ? settings.trustedChecks[name] : null;
  const gates = settings.humanMerge ? settings.humanGates ?? [] : [];
  // A required check that is a human gate passes once it has a result or a run; without one it still has no result.
  const required = [...new Set([...implied, ...settings.requiredChecks])].map((name) => {
    const result = headCheck(pr.checks, name, appOf(name));
    return { name, result: gates.includes(name) && result !== "missing" ? "success" as const : result };
  });
  // With human gates, each check run and each commit status of the head that is not a gate counts too, one by one, as the final check
  // reads them: a skipped or neutral run passes, and a cancelled one fails.
  const scanned = gates.length === 0 ? [] : pr.checks.filter((check) => !gates.includes(check.name) && !check.skipped)
    .map((check) => ({ name: check.name, result: check.result }));
  const checks = [...required, ...scanned];
  const failed = [...new Set(checks.filter((check) => check.result === "failure").map((check) => check.name))].map((name) => ({ name }));
  const others = pr.closes.filter((issue) => issue !== `${facts.repository}#${facts.issue}`);
  if (pr.mergeState === "DIRTY" || failed.length > 0 || others.length > 0) {
    const key = `review@${pr.head.slice(0, 8)}`;
    const posted = read?.comments.find((comment) => comment.author === facts.logins.author && comment.body !== null && commandKey(comment.body) === key);
    if (posted) {
      // The Reviewer approved this head again after YADA's @review, and the conflict or the failed check stays: the owner decides. The
      // question belongs to the newest Reviewer run, so that each retry that ends the same way asks again.
      const causes = [
        ...pr.mergeState === "DIRTY" ? ["it still conflicts with its base"] : [],
        ...failed.map((check) => `check ${check.name} still fails`),
        ...others.length > 0 ? [`it would still close ${others.join(", ")}`] : [],
      ];
      const operationId = roleKey(facts.repository, "Reviewer", latest?.id ?? posted.id);
      const reason = `The Reviewer approved head ${pr.head} of PR ${pr.url} in ${review!.url} after YADA's @review in ${posted.url}, but ${causes.join(" and ")}. `
        + "Your retry runs the Reviewer again with your answer.";
      return ask(facts, question(facts, { kind: "failed", operationId, role: "Reviewer", resultUrl: review!.url, reason }), "Reviewer", target);
    }
    const lines = [
      ...pr.mergeState === "DIRTY" ? [`PR ${pr.url} conflicts with its base at head ${pr.head}.`] : [],
      ...failed.map((check) => `Check ${check.name} failed on ${pr.head}.`),
      ...others.length > 0 ? [`PR ${pr.url} would close ${others.join(", ")}. Name each other issue in its body with "Refs #N", not with a closing keyword.`] : [],
    ];
    return command("Reviewer", key, lines, target);
  }
  const waiting = checks.find((check) => check.result !== "success");
  if (waiting) return { waits: `Check ${waiting.name} ${waiting.result === "missing" ? "has no result" : "is pending"} on ${pr.head}.` };
  // A person merges past the branch rules that wait for a person's approval, so BLOCKED and the other states that GitHub lets a person
  // merge in also hold for the human merge.
  if (settings.humanMerge && !humanStates.includes(pr.mergeState)) return { waits: `GitHub shows PR ${pr.url} as ${pr.mergeState}, which a human cannot merge yet.` };
  if (!settings.humanMerge && pr.mergeState !== "CLEAN") return { waits: `GitHub shows PR ${pr.url} as ${pr.mergeState}, not CLEAN.` };
  // The merge gate: the blockers of the top-level issue, the parent of a sub-issue of the flow, hold each merge until their close.
  const held = blockerGate(facts, { merge: pr.url }, child?.parent ?? facts.issue);
  if (held) return held;
  // The stack of a sub-issue merges together (Book chapter 22, "The stack of a sub-issue"): its notice names the other pull requests,
  // and the merge waits for the pull request of its own Stack line and for each other pull request of the stack to be ready.
  const own = child ? stacked === undefined ? stackOf(facts) : stacked : null;
  const members = child ? stackMembers(facts) : [];
  const stack = members.length > 0 ? stackNote(facts, members) : undefined;
  const hold = own || members.length > 0 ? stackHold(facts, pr, own, members) : null;
  // The human gates whose newest context on the head did not pass: the notice names them, and the gates get them.
  const open = gates.filter((name) => !["success", "missing"].includes(headCheck(pr.checks, name, appOf(name))));
  // The gates (Book chapter 22, "Gates"), each after the one before it passed. A gate that does not pass gives the step, and holds the
  // notice and the merge.
  const gated = gateSteps(facts, pr, read!, review!.url, settings, open, target);
  if (!Array.isArray(gated)) return gated as FlowStep;
  const passes = gated as readonly GatePass[];
  if (settings.humanMerge) {
    // With mergeWhenClean, YADA merges after the notice: GitHub shows the head CLEAN, so each branch rule holds with the approvals of
    // the people, and no human gate of the head failed or is pending. A gate whose newest run was cancelled does not hold it, and GitHub
    // shows such a head UNSTABLE: each other check passed above, so YADA merges it at UNSTABLE too.
    const cancelled = open.filter((name) => newestCheck(pr.checks, name, appOf(name))?.cancelled);
    const states = cancelled.length > 0 ? ["CLEAN", "UNSTABLE"] : ["CLEAN"];
    const clean: CleanMerge | undefined = settings.mergeWhenClean === undefined ? undefined
      : { method: settings.mergeWhenClean, now: states.includes(pr.mergeState) && open.length === cancelled.length, id: pr.id };
    return humanMerge(facts, pr, review!.url, open, passes, clean, stack, hold);
  }
  if (hold) {
    // Without humanMerge, the stack-ready notice is the record that the other pull requests of the stack read: only while one of them
    // is not done.
    if (stack && members.some((issue) => memberState(facts, issue) !== "done")) {
      const id = stackReadyNoticeId(facts.repository, facts.issue, pr.number, pr.head, stack);
      if (!askingComment(facts.comments, facts.agentLogin, "notice", id)) {
        const body = stackReadyNoticeBody({ repository: facts.repository, issue: facts.issue, pr: { number: pr.number, url: pr.url, head: pr.head }, review: review!.url, stack });
        return { action: { type: "Notice", id, body, review: true } };
      }
    }
    return hold;
  }
  return { action: { type: "Merge", pullRequest: { id: pr.id, number: pr.number, url: pr.url, head: pr.head } } };
}

// The merge states in which a person can merge: GitHub shows BLOCKED while a branch rule waits for a person's approving review.
const humanStates: readonly string[] = ["CLEAN", "BLOCKED", "HAS_HOOKS", "UNSTABLE", "BEHIND"];

// The human merge (Book chapter 22, "The human merge"): one notice per pull request and head that it is ready for a person's review and
// merge, and then the wait in Waiting for domain review. YADA never merges, except with clean (Book chapter 22, "The merge of a clean
// pull request"): after the notice it merges the head with clean's method once clean.now holds and its stack does not hold it. Before the
// stack hold and the wait, the project's hooks on review-ready run (Book chapter 22, "Hooks"). A new head needs a new approving review, and
// then gets its own notice. stack names the other pull requests of a stacked pull request's stack.
type CleanMerge = Readonly<{ method: "MERGE" | "SQUASH"; now: boolean; id: string }>;
function humanMerge(
  facts: FlowFacts, pr: SubtaskPull, review: string, gates: readonly string[], passes: readonly GatePass[], clean?: CleanMerge, stack?: readonly StackMember[], hold?: FlowStep | null,
): FlowStep {
  const id = mergeReadyNoticeId(facts.repository, facts.issue, pr.number, pr.head, passes.flatMap((pass) => pass.id ?? []), stack);
  const notice = askingComment(facts.comments, facts.agentLogin, "notice", id);
  if (notice) {
    // A hook never delays a merge, and runs before the stack hold (Book chapter 22, "Hooks").
    if (!hold && clean?.now) return { action: { type: "Merge", pullRequest: { id: clean.id, number: pr.number, url: pr.url, head: pr.head, method: clean.method } } };
    const hook = reviewReadyHook(facts, pr, notice.url, gates);
    if (hook) return hook;
    if (hold) return hold;
    return { waits: `PR ${pr.url} at head ${pr.head} waits for a human review and merge: ${notice.url}`, column: reviewColumn };
  }
  const body = mergeReadyNoticeBody({
    repository: facts.repository, issue: facts.issue, owner: facts.owner, pr: { number: pr.number, url: pr.url, head: pr.head }, review,
    ...gates.length > 0 ? { gates } : {}, ...passes.length > 0 ? { passes } : {}, ...clean ? { merges: true as const } : {}, ...stack ? { stack } : {},
  });
  return { action: { type: "Notice", id, body, review: true } };
}

// The event review-ready of a pull request's head (Book chapter 22, "Hooks"): its ready notice exists. The step is the run of the first
// hook of the project on review-ready, in list order, without a run record of YADA for the pull request and head, or null when each one
// has its record. The input names the notice, the human gates of the head that did not pass, as the notice names them, and each other
// head of the pull request that has a run record of the hook, oldest first.
function reviewReadyHook(facts: FlowFacts, pr: SubtaskPull, notice: string, gates: readonly string[]): FlowStep | null {
  const hooks = facts.merge?.hooks;
  const event = "review-ready";
  const hook = hooks?.list.find((candidate) => candidate.on === event
    && !askingComment(facts.comments, facts.agentLogin, "hook", hookRunId(candidate.name, event, facts.repository, facts.issue, pr.number, pr.head)));
  if (!hooks || !hook) return null;
  const id = hookRunId(hook.name, event, facts.repository, facts.issue, pr.number, pr.head);
  const input = JSON.stringify({
    version: 1, id, hook: hook.name, event, project: hooks.project, repository: facts.repository,
    issue: { number: facts.issue, url: facts.facts.issue.url },
    pullRequest: { number: pr.number, url: pr.url, title: pr.title, head: pr.head, branch: pr.branch ?? null, base: pr.base ?? null },
    notice, gates, earlier: earlierHookHeads(facts.comments, facts.agentLogin, { name: hook.name, event, url: pr.url, head: pr.head }),
  });
  const body = hookRecordBody({ name: hook.name, event, repository: facts.repository, issue: facts.issue, pr: { number: pr.number, url: pr.url, head: pr.head } });
  return { action: { type: "Hook", id, hook: hook.name, run: hook.run, timeoutSeconds: hook.timeoutSeconds, input, body } };
}

// The gates of a head (Book chapter 22, "Gates"), after the core's merge rule holds: the loaded gates of the project, in the order of
// its declared gates. Each gate gets the facts of the head and gives a result. The passes of all gates, or the step of the first gate that
// does not pass: its reads, its wait, the validated action of its proposal, or its question. Loaded gates that do not agree with the
// declared gates by name, order, and count, and a gate that throws, that gives a result outside the contract, or that asks again for a
// read that it has fail closed: the step waits, and YADA posts no notice and merges nothing.
function gateSteps(
  facts: FlowFacts, pr: SubtaskPull, read: EventPullRequest, review: string, settings: MergeSettings, open: readonly string[], target: Target,
): FlowStep | readonly GatePass[] {
  const gates = settings.gates ?? [];
  const declared = settings.gateNames ?? [];
  if (gates.length !== declared.length || gates.some((gate, at) => gate.name !== declared[at])) {
    const list = (names: readonly string[]) => names.length === 0 ? "none" : names.join(", ");
    return { waits: `The gates of the project are not all loaded on head ${pr.head} of PR ${pr.url}: it declares ${list(declared)}, and the pass loaded ${list(gates.map((gate) => gate.name))}. YADA posts no notice and merges nothing.` };
  }
  const passes: GatePass[] = [];
  const threads = facts.threads?.[pr.number];
  // YADA's own command comments on the pull request, oldest first.
  const commands = read.comments.flatMap((item) => {
    const key = item.author === facts.logins.author && item.body !== null ? commandKey(item.body) : null;
    return key === null ? [] : [{ key, url: item.url, createdAt: item.createdAt }];
  }).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const gate of gates) {
    const input: GateInput = {
      repository: facts.repository, issue: facts.issue, baseBranch: facts.baseBranch ?? "main", pr: { number: pr.number, url: pr.url, head: pr.head },
      read, review, commands, open, ...gate.settings === undefined ? {} : { settings: gate.settings },
      ...facts.workflowRuns ? { runs: facts.workflowRuns } : {}, ...threads === undefined ? {} : { threads },
    };
    const closed = (detail: string): FlowStep =>
      ({ waits: `The gate ${gate.name} failed on head ${pr.head} of PR ${pr.url}: ${detail}${/[.!?]$/.test(detail) ? "" : "."} YADA posts no notice and merges nothing.` });
    let given: unknown;
    try {
      given = gate.decide(input);
    } catch (error) {
      return closed(error instanceof Error ? error.message : String(error));
    }
    const result = gateResult(given);
    if (result === null) return closed("it gave an unknown result.");
    if ("passes" in result) {
      passes.push(result.passes);
      continue;
    }
    if ("reads" in result) {
      const runs = [...new Set(result.reads.flatMap((due) => "runs" in due && facts.workflowRuns?.[due.runs] === undefined ? [due.runs] : []))];
      const thread = result.reads.some((due) => "threads" in due) && threads === undefined;
      if (runs.length === 0 && !thread) return closed("it asked again for a read that it has.");
      return { reads: { pulls: [], states: [], ...runs.length > 0 ? { workflowRuns: runs } : {}, ...thread ? { threads: [pr.number] } : {} } };
    }
    if ("waits" in result) return { waits: result.waits, ...result.column ? { column: result.column } : {} };
    const effect = (proposed: GateEffect): FlowStep => {
      if ("fix" in proposed) return command("Fixer", proposed.fix.key, proposed.fix.lines, target);
      if (gate.workflow === undefined) return closed("it proposed a dispatch without a declared workflow.");
      if (Object.hasOwn(proposed.dispatch.inputs, gate.workflow.labelInput)) return closed(`it proposed the label input ${gate.workflow.labelInput}, which YADA sets.`);
      return gateDispatch(facts, pr, gate.name, gate.workflow, proposed.dispatch.inputs);
    };
    if ("propose" in result) return effect(result.propose);
    const { kind, operationId, role, resultUrl, reason, retryEffect } = result.ask;
    return gateQuestion(facts, question(facts, { kind, operationId, role, resultUrl, reason, retryEffect }), effect(result.retry));
  }
  return passes;
}

// The time after a dispatch record within which its run can still appear in GitHub's runs list.
const dispatchGraceMs = 10 * 60_000;

// Record each attempt before sending it. Only the latest attempt is outstanding: its own run label
// or a retry answer to its own question can release it. Neither is a budget for a later attempt.
function gateDispatch(facts: FlowFacts, pr: SubtaskPull, name: string, workflow: GateWorkflow, inputs: Readonly<Record<string, string>>): FlowStep {
  const runs = facts.workflowRuns?.[workflow.file];
  if (runs === undefined) return { reads: { pulls: [], states: [], workflowRuns: [workflow.file] } };
  if ("reason" in runs) return { waits: `The runs of workflow ${workflow.file} are unknown: ${runs.reason}` };
  const scope = { project: facts.project ?? facts.repository, repository: facts.repository, issue: facts.issue, gate: name, workflow: workflow.file,
    pr: { number: pr.number, url: pr.url, head: pr.head } };
  let attempt = 1;
  let last: IssueComment | null = null;
  for (;; attempt++) {
    const found = askingComment(facts.comments, facts.agentLogin, "dispatch", dispatchRecordId({ ...scope, attempt }));
    if (!found) break;
    last = found;
  }
  const id = dispatchRecordId({ ...scope, attempt });
  const dispatch: FlowStep = { action: {
    type: "Dispatch", workflow: workflow.file, ref: facts.baseBranch ?? "main", inputs: { ...inputs, [workflow.labelInput]: `${id} yada@${pr.head}` },
    pullRequest: { number: pr.number, url: pr.url, head: pr.head }, record: { id, body: dispatchRecordBody({ ...scope, attempt }) },
  } };
  if (!last) return dispatch;
  const previous = dispatchRecordId({ ...scope, attempt: attempt - 1 });
  const where = `workflow ${workflow.file} for head ${pr.head} of PR ${pr.url}`;
  const waiting: FlowStep = { waits: `The dispatch of ${where} (attempt ${attempt - 1}) has no run yet: ${last.url}`, column: "In work" };
  const sent = Date.parse(last.createdAt), now = Date.parse(facts.now);
  if (!Number.isFinite(sent) || !Number.isFinite(now) || now < sent) return waiting;
  const label = new RegExp(`(?:^|\\s)${previous} yada@${pr.head}(?=\\s|$)`);
  if (runs.some((run) => label.test(run.title) && Date.parse(run.createdAt) >= sent && Date.parse(run.createdAt) <= now)) return dispatch;
  if (now - sent < dispatchGraceMs) return waiting;
  const reason = `The dispatch of ${where} (attempt ${attempt - 1}) shows no run after 10 minutes: ${last.url}. GitHub's answer to the dispatch is unknown, so YADA does not dispatch again without your answer.`;
  return gateQuestion(facts, question(facts, { kind: "failed", operationId: `dispatch@${previous}`, role: "Reviewer", resultUrl: last.url, reason,
    retryEffect: `dispatch ${where} again.` }), dispatch);
}

// A question of a gate: asked once, and its retry answer takes the gate's effect.
function gateQuestion(facts: FlowFacts, asked: QuestionFacts, retry: FlowStep): FlowStep {
  const id = questionId(asked.operationId, asked.kind);
  const comment = askingComment(facts.comments, facts.agentLogin, "question", id);
  if (!comment) return { action: questionAction(asked) };
  if (findAnswer(answerable(facts), { id, kind: asked.kind, asked: comment }, facts.answerLogin)?.answer === "retry") return retry;
  return { waits: `Question ${id} waits for an answer: ${comment.url}`, column: "Stuck" };
}

// The P2 triage before a merge (Book chapter 22, "P2 triage"), as the coordinator did it, without a follow-up round: the P2 advisories of every
// review of the reviewer app, oldest first, a repeated one once, are judged once per pull request, and the judgment is recorded on the
// pull request. Each advisory that is not a sure skip becomes one backlog issue per pass, found again by its marker among the
// repository's issues that YADA created. Then the triage comment of the head. null without an advisory, or once that comment exists.
function p2Step(facts: FlowFacts, pr: SubtaskPull, read: EventPullRequest, reviews: readonly EventReview[], target: Readonly<{ number: number; id: string }>): FlowStep | null {
  const ordered = [...reviews].sort((a, b) => Date.parse(a.submittedAt!) - Date.parse(b.submittedAt!));
  const bodies = ordered.map((review) => review.body);
  const items = p2Items(bodies);
  if (items.length === 0) return null;
  // The pull request's comments as created. YADA's comments there are the author app's.
  const comments: IssueComment[] = read.comments.flatMap((comment) => comment.body === null ? [] : [{ ...comment, body: comment.body, editor: null, lastEditedAt: null }]);
  if (askingComment(comments, facts.logins.author, "triage", pr.head)) return null;
  if (!facts.filed) return { reads: { pulls: [], states: [], issues: true } };
  const advisoryDigest = digest(JSON.stringify(items));
  const subject: JudgmentSubject = {
    operationId: `p2@${facts.repository}#${pr.number}:${advisoryDigest.slice("sha256:".length, "sha256:".length + 16)}`, point: "Reviewer", resultUrl: pr.url,
    digest: advisoryDigest, questions: p2TriageQuestions(items),
  };
  const recorded = recordedJudgment(comments, facts.logins.author, subject);
  // A permanent failure of the call counts as answers that do not count: every advisory is filed.
  let answers: DecisionAnswers;
  if (recorded) answers = recorded.answers;
  else if (facts.judging?.permanent) answers = {};
  else if (facts.judging) return { waits: facts.judging.reason };
  else {
    return {
      action: {
        type: "Judge", id: judgmentId(subject.operationId), subject, title: `the P2 advisories of PR ${pr.url}`, pullRequest: target,
        body: p2TriageRequest({ number: pr.number, title: read.title, body: read.body }, bodies)!,
      },
    };
  }
  const lines: string[] = [];
  for (const item of p2Filings(items, answers)) {
    const hash = createHash("sha256").update(item.advisory).digest("hex").slice(0, 16);
    const marker = `<!-- yada-p2:v1 ${JSON.stringify({ pr: pr.number, advisory: hash })} -->`;
    const issue = facts.filed.find((candidate) => candidate.author !== null && [facts.agentLogin, `${facts.agentLogin}[bot]`].includes(candidate.author)
      && candidate.body.split(/\r?\n/).some((line) => line.trim() === marker));
    if (issue) lines.push(`- #${issue.number}: ${item.advisory}`);
    else if (item.choice === "skip") lines.push(`- skipped: ${item.advisory}`);
    else {
      const review = ordered.find((candidate) => p2Advisories(candidate.body).includes(item.advisory))!;
      const title = item.advisory.length <= 120 ? item.advisory : `${item.advisory.slice(0, 119)}…`;
      return {
        action: {
          type: "File", id: `#${pr.number}/p2-${hash}`, title: `[agent-review] ${title}`, labels: ["agent:backlog", item.kind!],
          body: backlogBody(item.advisory, item.kind!, pr.url, review.url, marker),
        },
      };
    }
  }
  const judged = recorded ? `: ${recorded.url}.` : ` without a judgment: ${facts.judging!.reason}`;
  return {
    action: { type: "Triage", head: pr.head, pullRequest: target, body: [triageMarker(pr.head), `YADA triaged the P2 advisories of PR ${pr.url} at head ${pr.head}${judged}`, "", ...lines].join("\n") },
  };
}

// A backlog issue of a P2 advisory, after the sections of the bug template that projects can share: YADA's signature on
// the first line, the advisory, the pull request and the review where the Reviewer found it, and the marker on the last line.
function backlogBody(advisory: string, kind: "bug" | "enhancement", pullRequest: string, review: string, marker: string): string {
  return [
    signature, "", "## Observed behavior", "", advisory, "", "## Expected behavior", "", "The advisory is resolved, as the review describes.", "",
    "## Steps to reproduce", "", `The review ${review} of PR ${pullRequest} gives the evidence.`, "",
    "## Impact and severity", "", `P2 minor: a P2 advisory of the Reviewer that YADA filed as ${kind === "bug" ? "a bug" : "an enhancement"} for the backlog.`, "",
    "## Found in", "", `PR ${pullRequest}, review ${review}.`, "", marker,
  ].join("\n");
}

// What a delivery merged, for the Book check and the Documenter: after, the time after which a Documenter command counts, the plan's or
// the brief's URL, the Book check's subject, the Documenter command's key, the relay's line of the merged pull requests, and the
// judgment's title.
type Delivered = Readonly<{ after: string; url: string; subject: string; documenter: string; merged: string; title: string }>;

// The Documenter's step before the closure (Book chapter 22, "Documenter"), once every subtask of the approved plan, or the brief of a
// delivery without a plan, has a merged pull request. Without a Documenter command after the plan or the brief, the Book check decides.
// With one, its run and its docs pull requests decide. null when the closure may follow.
function documenterStep(facts: FlowFacts, done: Delivered, prs: readonly SubtaskPull[]): FlowStep | null {
  const docs = (step: FlowStep | null): FlowStep | null => step !== null && "waits" in step ? { ...step, waits: `Docs: ${step.waits}` } : step;
  const event = facts.events.filter((candidate) => candidate.role === "Documenter" && Date.parse(candidate.createdAt) > Date.parse(done.after)).at(-1);
  if (!event) return docs(bookCheck(facts, done, prs));
  // Each open docs pull request goes through the review, the P2 triage, and the merge rule, as a subtask pull request does, also while
  // the Documenter still runs.
  const docsPulls = facts.pulls![facts.issue].filter((pr) => pr.st === "docs").sort((a, b) => a.number - b.number);
  const waits: string[] = [];
  let stuck = false;
  for (const pr of docsPulls.filter((candidate) => candidate.state === "OPEN")) {
    const step = pullStep(facts, pr);
    if ("action" in step || "reads" in step) return step;
    waits.push(step.waits);
    stuck ||= step.column === "Stuck";
  }
  const run = `The Documenter run of ${event.url}`;
  const state = facts.runs[event.id] ?? "unknown";
  if (state === "waiting" || state === "running" || state === "unknown") waits.push(runWait(run, state));
  if (waits.length > 0) return { waits: `Docs: ${waits.join(" ")}`, ...stuck ? { column: "Stuck" as const } : {} };
  const key = roleKey(facts.repository, "Documenter", event.id);
  const failed = (reason: string) => docs(ask(facts, question(facts, { kind: "failed", operationId: key, role: "Documenter", resultUrl: null, reason }), "Documenter"));
  if (typeof state === "object") return failed(`${run} did not start. ${state.failed}`);
  // Its report, or its docs pull request, merged or closed by now, ends the Documenter's step.
  const result = roleResult("Documenter", event, facts.facts, facts.logins);
  if (result.result === "report" || (result.result === "docs-pr" && docsPulls.some((pr) => pr.number === result.number))) return null;
  if (state === "idle") return { waits: `Docs: ${run} is idle without a report and may resume.` };
  return failed(`${run} ended without a report or a docs pull request labeled agent:docs.`);
}

// The Book check of the merged pull requests of the approved plan or the brief, judged once and recorded on the issue. No change: null,
// so that the closure follows. A change, an answer that does not count, or a permanent failure of the call: @documenter.
function bookCheck(facts: FlowFacts, done: Delivered, prs: readonly SubtaskPull[]): FlowStep | null {
  const subject: JudgmentSubject = {
    operationId: done.subject, point: "Documenter", resultUrl: done.url, digest: digest(JSON.stringify(prs.map((pr) => [pr.number, pr.head]))),
    questions: [bookQuestion],
  };
  const documenter = (line: string) => command("Documenter", done.documenter, [done.merged, line]);
  const recorded = recordedJudgment(facts.comments, facts.agentLogin, subject);
  if (recorded) {
    if (bookNoChange(recorded.answers)) return null;
    return documenter(recorded.result === "problems" ? `YADA's Book check found a change to the Book's map: ${recorded.url}.`
      : `YADA's Book check could not decide whether the Book's map changes: ${recorded.url}.`);
  }
  if (facts.judging) return facts.judging.permanent ? documenter(`YADA's Book check is unavailable: ${facts.judging.reason}`) : { waits: facts.judging.reason };
  // The texts of the subtask pull requests' read: a sub-issue's pull request is not among the issue's role facts.
  const texts = prs.map((pr) => ({ number: pr.number, title: pr.title, body: pr.body }));
  return {
    action: {
      type: "Judge", id: judgmentId(subject.operationId), subject, title: done.title,
      body: bookCheckRequest(texts),
    },
  };
}

// The result of a check on the head: its newest context of that name, from the app when one is named. A run that has not started is
// the newest. missing without one.
export function headCheck(checks: readonly HeadCheck[], name: string, app: string | null): HeadCheck["result"] | "missing" {
  return newestCheck(checks, name, app)?.result ?? "missing";
}

function newestCheck(checks: readonly HeadCheck[], name: string, app: string | null): HeadCheck | null {
  return checks.filter((check) => check.name === name && (app === null || check.app === app)).reduce<HeadCheck | null>((last, next) =>
    last === null || next.at === null || (last.at !== null && Date.parse(next.at) >= Date.parse(last.at)) ? next : last, null);
}

// The card moves of one admitted issue's pass (Book chapter 22, "The board"): its own card to Stuck while a question waits or is due,
// or a blocker notice is due or holds the issue, to Done once it is closed as completed, and to In work while a command is due or a run of its events waits, runs, or is idle. An open
// issue with sub-issues of the flow stays In work otherwise. The card of a sub-issue that gets its first @worker goes to In work, and the
// card of each sub-issue of the flow that is closed as completed to Done. Otherwise a card stays.
// An issue whose own pull request is open is in AI review instead of In work (the owner, 2026-11-24): the implementation is done, and
// the checks, the Reviewer, the Fixer, and the AI review work on the pull request. A pass that did not read the issue's pull requests
// keeps a card that is in AI review there. After the ready notice, the pull request waits in Waiting for domain review.
export function flowCards(facts: FlowFacts, step: FlowStep): readonly Readonly<{ issue: number; column: FlowColumn }>[] {
  const subIssues = (facts.items?.find((item) => item.issue === facts.issue)?.subIssues ?? [])
    .filter((child) => hubChildOf(child.firstLine, child.author, facts.agentLogin)?.parent === facts.issue);
  // A comment of the admission record or a note that stays is the issue's one write in its pass: its card stays.
  if ("action" in step && (step.action.type === "Admission" || (step.action.type === "Notice" && step.action.stays))) return [];
  const command = "action" in step && step.action.type === "Command" ? step.action : null;
  const own = "reads" in step ? null
    : "waits" in step && step.column ? step.column
    : "action" in step && ((step.action.type === "Notice" && step.action.review) || step.action.type === "Hook") ? reviewColumn
    : "action" in step && (step.action.type === "Question" || step.action.type === "Notice") ? "Stuck"
    : command || ("action" in step && step.action.type === "Dispatch") ? "In work"
    : Object.values(facts.runs).some((state) => state === "waiting" || state === "running" || state === "idle") ? "In work"
    : subIssues.length > 0 && facts.states?.[facts.issue]?.state !== "CLOSED" ? "In work"
    : null;
  const pulls = facts.pulls?.[facts.issue];
  const inReview = pulls === undefined ? facts.items?.find((item) => item.issue === facts.issue)?.status === "AI review" : pulls.some((pr) => pr.state === "OPEN");
  const shown = own === "In work" && inReview ? "AI review" as const : own;
  const started = command?.issue ? [{ issue: command.issue.number, column: "In work" as const }] : [];
  const done = subIssues.filter((child) => child.state === "CLOSED" && child.stateReason === "COMPLETED"
    && facts.items!.some((item) => item.issue === child.number && item.status !== "Done"));
  return [...shown ? [{ issue: facts.issue, column: shown }] : [], ...started, ...done.map((child) => ({ issue: child.number, column: "Done" as const }))];
}
