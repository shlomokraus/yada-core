// The judgments of Hub-format results (Book chapter 10): for each, a pure request builder and a pure answer reader that applies the
// 0.9 rule of src/judgment.ts. The spec judgment, the plan gate, the P2 triage, the Book check, and the agent
// check. Hub mode's flow uses all but the agent check (Book chapter 22).
import { hubPlan } from "./hub-plan.ts";
import { answerLines, decisionsBody, normalizeAnswers, read } from "./judgment.ts";
import type { ChoiceQuestion, DecisionAnswers, DecisionsBody, JudgmentQuestion, PredicateQuestion } from "./judgment.ts";

export type HubIssue = Readonly<{ repository: string; number: number; title: string; body: string }>;
export type PullRequestText = Readonly<{ number: number; title: string; body: string }>;
// The owner decides, for the reasons: the answer line of each answer that does not count, or why the answers cannot be read.
export type Owner = Readonly<{ outcome: "owner"; reasons: readonly string[] }>;

// The characters of one pull request or review text in an input.
const maxText = 12_000;
const predicate = (name: string, instructions: string): PredicateQuestion => ({ type: "predicate", name, instructions });
const choice = (name: string, instructions: string, choices: readonly (readonly [string, string])[]): ChoiceQuestion =>
  ({ type: "choice", name, instructions, choices: choices.map(([value, description]) => ({ value, description })) });
const prText = (pr: PullRequestText) => `Pull request #${pr.number}: ${pr.title}\n\n${pr.body.slice(0, maxText)}`;
const byNumber = (ids: Iterable<string>) => [...new Set(ids)].sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));

// The answers when each asked question's answer counts: sure, and for a gate also favorable. Otherwise the owner.
function counted(response: unknown, questions: readonly JudgmentQuestion[], gate: boolean): Readonly<{ answers: DecisionAnswers }> | Owner {
  const answers = normalizeAnswers(response, questions);
  if (answers === null) return { outcome: "owner", reasons: ["The Decisions API answer has no answers list."] };
  return doubted(answers, questions, gate) ?? { answers };
}

// The owner with the answer lines of the questions whose answer does not count, or null when every answer counts.
function doubted(answers: DecisionAnswers, questions: readonly JudgmentQuestion[], gate: boolean): Owner | null {
  const failed = questions.filter((question) => {
    const reading = read(answers, question);
    return !("value" in reading) || !reading.sure || (gate && !reading.favorable);
  });
  return failed.length === 0 ? null : { outcome: "owner", reasons: answerLines(answers, failed).map((line) => line.slice("- ".length)) };
}
// The answer's value: yes or no, or the chosen option. null for a refusal or a missing answer.
const chosen = (answers: DecisionAnswers, question: JudgmentQuestion) => {
  const reading = read(answers, question);
  return "value" in reading ? reading.value : null;
};

// Verify that Product finished its work. A spec with mockups always goes to the owner.
export const specQuestions: readonly PredicateQuestion[] = [
  predicate("spec_written", "Did Product write a specification with substantive content? Answer no only if the text is missing, is only a template, or does not describe any intended work. Do not judge the solution, scope, detail, wording, or acceptance criteria."),
  predicate("product_not_stuck", "Can the work continue from this specification? Answer no only if the specification explicitly says Product is blocked or needs an answer before Architect can start. Do not infer a blocker from the quality of the text."),
  predicate("spec_has_mockups", "Does this specification contain an actual mockup or a link to one? Answer yes for a mockup that exists in the text. Do not answer yes because a mockup might be useful or should be made."),
];
// The spec template's line that links the mockups.
const hasMockups = (spec: string) => /^\s*\*\*Mockups:\*\*\s*(?!None\.?\s*$)\S/im.test(spec);

export function specRequest(_issue: HubIssue, spec: string): DecisionsBody | null {
  return hasMockups(spec) ? null : decisionsBody(`The Product specification:\n\n${spec}`, specQuestions);
}

export type SpecOutcome = Readonly<{ outcome: "approve" | "mockups" }> | Owner;
export function specOutcome(spec: string, response: unknown): SpecOutcome {
  if (hasMockups(spec)) return { outcome: "mockups" };
  const result = counted(response, specQuestions, true);
  return "answers" in result ? { outcome: "approve" } : result;
}

// Verify that Architect finished its work and kept each item of its brief. Do not judge the plan's quality.
export const planGateQuestions: readonly PredicateQuestion[] = [
  predicate("plan_written", "Did Architect write a plan with at least one implementation task or step? Answer no only if the plan is missing, is only a template, or names no work. Do not judge the plan's quality, scope, or task structure."),
  predicate("architect_not_stuck", "Can work start from this plan? Answer no only if the plan explicitly says Architect is blocked or needs an answer before work can start. Do not infer a blocker from the quality of the plan."),
  predicate("plan_keeps_brief", "Does each requirement and each Done-when item of the brief map to a subtask and a check, or to a quoted scope decision? Answer yes when each item maps. Answer no when the plan drops an item, also with its own reason, such as that a part does not exist yet."),
];

// The spec's acceptance criteria in number order: each line that starts with AC-n, after a list mark or in bold, names the IDs before its
// first colon. A line whose IDs are marked (retired), or whose text after the colon starts with Retired, names retired criteria.
export function specCriteria(spec: string): string[] {
  return byNumber(spec.split("\n").flatMap((line) => {
    if (!/^\s*(?:[-*+]\s+)?(?:\*\*)?AC-\d/.test(line)) return [];
    const colon = line.indexOf(":");
    const head = colon === -1 ? line : line.slice(0, colon);
    const retired = /\bretired\b/i.test(head) || (colon !== -1 && /^\s*(?:\*\*)?retired\b/i.test(line.slice(colon + 1)));
    return retired ? [] : head.match(/AC-\d+/g) ?? [];
  }));
}

// The criteria that the plan's subtasks name: the AC-n after "Acceptance criteria" on a line of the plan's ## Subtasks section.
function subtaskCriteria(plan: string): Set<string> {
  const lines = plan.split(/\r?\n/);
  const start = lines.findIndex((line) => /^## +Subtasks\b/.test(line));
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  const section = start === -1 ? [] : lines.slice(start + 1, end === -1 ? lines.length : end);
  return new Set(section.flatMap((line) => /Acceptance criteria\b(.*)/i.exec(line)?.[1].match(/AC-\d+/g) ?? []));
}

// The reasons why the plan goes to the owner without a request, or none. spec is the approved spec, or null without one.
export function planChecks(plan: string, spec: string | null): string[] {
  const reasons: string[] = [];
  const parsed = hubPlan(plan);
  if (typeof parsed === "string") reasons.push(`the plan cannot be read: ${parsed}`);
  else if (parsed.blocked) reasons.push("the plan is blocked");
  // A negated mention, such as "No spec change is needed", is not one.
  if (/(?<!\bno\s+)spec change (?:is )?needed/i.test(plan)) reasons.push("the plan says 'Spec change needed'");
  if (spec !== null) {
    const wanted = specCriteria(spec);
    const covered = subtaskCriteria(plan);
    const missing = wanted.filter((id) => !covered.has(id));
    if (wanted.length === 0) reasons.push("the spec has no AC-n");
    if (missing.length > 0) reasons.push(`no subtask has ${missing.join(", ")}`);
  }
  return reasons;
}

// brief is the text of the plan's brief: the approved spec, or the issue's title and text at its admission.
export function planGateRequest(brief: string, plan: string): DecisionsBody {
  return decisionsBody(`The brief:\n\n${brief}\n\n---\n\nThe Architect plan:\n\n${plan}`, planGateQuestions);
}

export type PlanGateOutcome = Readonly<{ outcome: "approve" }> | Owner;
export function planGateOutcome(response: unknown): PlanGateOutcome {
  const result = counted(response, planGateQuestions, true);
  return "answers" in result ? { outcome: "approve" } : result;
}

// The P2 triage of a pull request's reviews.
const p2Options = [
  ["issue", "A real problem that matters now or later, such as a bug, a false statement in docs, or a real break of the user experience: file it as a backlog issue."],
  ["skip", "Anything else: wording, links, style, and nice-to-have changes that are not worth an issue."],
] as const;
const kindOptions = [["bug", "Something is wrong: a defect, a false statement, a broken behavior."], ["enhancement", "An improvement: new work, a clean-up, a better way."]] as const;

// The P2 advisories of a review: the top-level list items, first line only, of the section under the first heading of level 1 to 4 that
// names P2 or an advisory, up to a heading of the same or a higher level or a line that starts with <!--.
export function p2Advisories(review: string): string[] {
  const lines = review.split(/\r?\n/);
  const at = lines.findIndex((line) => /^#{1,4}\s+.*(?:\bP2\b|advisor)/i.test(line));
  if (at === -1) return [];
  const level = /^#+/.exec(lines[at])![0].length;
  const end = lines.findIndex((line, index) => index > at && (/^#{1,4}\s/.test(line) && /^#+/.exec(line)![0].length <= level || line.startsWith("<!--")));
  return lines.slice(at + 1, end === -1 ? lines.length : end).flatMap((line) => /^(?:\d+[.)]|[-*])\s+(.*\S)/.exec(line)?.[1] ?? []);
}

// The advisories of the reviews, oldest first. A repeated advisory counts once.
export const p2Items = (reviews: readonly string[]) => [...new Set(reviews.flatMap(p2Advisories))];
export const p2TriageQuestions = (items: readonly string[]): ChoiceQuestion[] => items.flatMap((text, index) => [
  choice(`p2_${index + 1}`, `What does the team do with P2 advisory ${index + 1} of the review? The advisory: ${text}`, p2Options),
  choice(`p2_${index + 1}_kind`, `If P2 advisory ${index + 1} of the review is filed as an issue, is it a bug or an enhancement? The advisory: ${text}`, kindOptions),
]);

// null when the reviews have no P2 advisory: nothing to triage.
export function p2TriageRequest(pullRequest: PullRequestText, reviews: readonly string[]): DecisionsBody | null {
  const items = p2Items(reviews);
  if (items.length === 0) return null;
  const withItems = reviews.filter((review) => p2Advisories(review).length > 0).map((review) => review.slice(0, maxText));
  return decisionsBody(`${prText(pullRequest)}\n\n---\n\nThe reviews of each round with their P2 advisories:\n\n${withItems.join("\n\n---\n\n")}`, p2TriageQuestions(items));
}

export type P2Item = Readonly<{ advisory: string; choice: "issue" | "skip"; kind?: "bug" | "enhancement" }>;
export type P2Outcome = Readonly<{ outcome: "triaged"; items: readonly P2Item[] }> | Owner;
// Each choice counts, and the kind of each advisory that becomes an issue. The kind of a skipped advisory is not used.
export function p2TriageOutcome(reviews: readonly string[], response: unknown): P2Outcome {
  const items = p2Items(reviews);
  const questions = p2TriageQuestions(items);
  const answers = normalizeAnswers(response, questions);
  if (answers === null) return { outcome: "owner", reasons: ["The Decisions API answer has no answers list."] };
  const pairs = items.map((advisory, index) => ({ advisory, pick: questions[2 * index], kind: questions[2 * index + 1] }));
  const owner = doubted(answers, pairs.flatMap(({ pick, kind }) => chosen(answers, pick) === "issue" ? [pick, kind] : [pick]), false);
  if (owner) return owner;
  return {
    outcome: "triaged",
    items: pairs.map(({ advisory, pick, kind }) => {
      const choice = chosen(answers, pick) as P2Item["choice"];
      return choice === "skip" ? { advisory, choice } : { advisory, choice, kind: chosen(answers, kind) as NonNullable<P2Item["kind"]> };
    }),
  };
}

// The flow's filings of the advisories, in order: a sure skip is skipped. Every other advisory becomes an issue, also when its answer does
// not count, because filing is cheap and the owner triages the backlog. Its kind is the chosen one, sure or not, or bug without one.
export function p2Filings(items: readonly string[], answers: DecisionAnswers): P2Item[] {
  const questions = p2TriageQuestions(items);
  return items.map((advisory, index) => {
    const pick = read(answers, questions[2 * index]);
    if ("value" in pick && pick.sure && pick.value === "skip") return { advisory, choice: "skip" };
    const kind = chosen(answers, questions[2 * index + 1]);
    return { advisory, choice: "issue", kind: kind === "enhancement" ? "enhancement" : "bug" };
  });
}

// The Book check of an issue's merged pull requests.
export const bookQuestion = predicate("no_book_change", "Do the merged pull requests add, remove or reshape nothing on the Book map? The Book map is the context map of the project: its parts, their connections, the outside services, the main flows, the boundaries, and what users see. Answer yes when nothing of these changes, for example a telemetry signal, a refactor inside a module, or tuning. Answer no when a part, connection, outside service, main flow, boundary, or something that users see is added, removed or reshaped.");

export function bookCheckRequest(pullRequests: readonly PullRequestText[]): DecisionsBody {
  return decisionsBody(`The merged pull requests of the issue:\n\n${pullRequests.map(prText).join("\n\n---\n\n")}`, [bookQuestion]);
}

// no-change needs no docs pass, change needs one.
export type BookOutcome = Readonly<{ outcome: "no-change" | "change" }> | Owner;
export function bookCheckOutcome(response: unknown): BookOutcome {
  const result = counted(response, [bookQuestion], false);
  return "answers" in result ? { outcome: chosen(result.answers, bookQuestion) === "yes" ? "no-change" : "change" } : result;
}

// The flow's reading of a recorded Book check: no change only at a sure yes. A change, and an answer that does not count, start the
// Documenter.
export function bookNoChange(answers: DecisionAnswers): boolean {
  const reading = read(answers, bookQuestion);
  return "value" in reading && reading.sure && reading.value === "yes";
}

// The agent check of a running agent.
const agentOptions = [
  ["on-task", "The agent works on its task and makes progress."],
  ["hanging", "The agent waits for something that does not come, or repeats the same step with no progress."],
  ["drifting", "The agent works on something that is not its task, or asks a question that needs a person."],
  ["finished", "The agent says that its task is done, or it gave its final result."],
] as const;
export type AgentState = (typeof agentOptions)[number][0];
const agentQuestion = (role: string, task: string) =>
  choice("agent_state", `What is the state of this ${role} agent? Its task: ${task}. Read the end of its log in the input.`, agentOptions);

// timeline is the agent's timeline, one line each. The input has its last 40 lines.
export function agentCheckRequest(agent: Readonly<{ role: string; task: string; timeline: readonly string[] }>): DecisionsBody {
  return decisionsBody(`The end of the agent log:\n\n${agent.timeline.slice(-40).join("\n")}`, [agentQuestion(agent.role, agent.task)]);
}

export type AgentOutcome = Readonly<{ outcome: AgentState }> | Owner;
// Reading the answer needs only the question's name and options, not the agent's role and task.
export function agentCheckOutcome(response: unknown): AgentOutcome {
  const question = agentQuestion("", "");
  const result = counted(response, [question], false);
  return "answers" in result ? { outcome: chosen(result.answers, question) as AgentState } : result;
}
