import { createHash } from "node:crypto";
import type { IssueComment } from "./github.ts";
import { markerFields, trusted } from "./questions.ts";
import type { Role } from "./request.ts";

// The ruleset of the Decisions API judgments: the model, the questions and their wording, the input layout, the result rule, and
// the item follow-up. Any change to one of them changes the ruleset, so a new judgment ID applies.
export const ruleset = "yada.judgment.v2";
// The rulesets of hub mode's gates: each gate recognizes only its own, the spec gate v3 and the plan gate v4.
export const hubRuleset = "yada.judgment.v3";
export const planRuleset = "yada.judgment.v4";
// The earlier ruleset. Its records are still recognized and are never followed up (plan C-1, D-1).
export const rulesetV1 = "yada.judgment.v1";
// The rulesets of the legacy chain, whose subjects name no ruleset.
const legacy: readonly string[] = [rulesetV1, ruleset];
const recognized: readonly string[] = [...legacy, hubRuleset, planRuleset];
const model = "gpt-6-luna";
// An answer counts only when its top probability reaches this value (the 0.9 rule).
const sureAt = 0.9;

export type PredicateQuestion = Readonly<{ type: "predicate"; name: string; instructions: string }>;
// A choice question offers its options in a fixed order, because the order changes the probabilities.
export type ChoiceQuestion = Readonly<{
  type: "choice"; name: string; instructions: string; choices: readonly Readonly<{ value: string; description: string }>[];
}>;
export type JudgmentQuestion = PredicateQuestion | ChoiceQuestion;
// The complete request body. The API refuses any other field.
export type DecisionsBody = Readonly<{ model: string; input: string; questions: readonly JudgmentQuestion[] }>;
// One answer as YADA keeps it: the probability of yes, the chosen option with the probabilities of the offered options, or a
// refusal. Any answer that does not have the asked question's valid form is a refusal.
export type DecisionAnswer =
  | Readonly<{ type: "predicate"; probability: number }>
  | Readonly<{ type: "choice"; choice: string; probabilities: Readonly<Record<string, number>> }>
  | Readonly<{ type: "refusal" }>;
// The answers by question name. A question without an answer is absent.
export type DecisionAnswers = Readonly<Record<string, DecisionAnswer>>;
export type JudgmentResult = "passed" | "problems" | "uncertain";
// The task structure that an Architect judgment found declared: single or split only when plan_mode is sure.
export type PlanMode = "single" | "split" | "not declared";
// A judgment comment that YADA posted. Its result, and the plan's mode for an Architect judgment, are computed from its
// answers, never read from its text.
// ruleset is the ruleset that the comment names, and createdAt the comment's creation time.
export type RecordedJudgment = Readonly<{
  id: string; url: string; ruleset: string; createdAt: string; answers: DecisionAnswers; result: JudgmentResult; mode?: PlanMode;
}>;
// What one judgment covers: the operation, its result comment, and the digest of the judged artifact.
export type JudgmentSubject = Readonly<{ operationId: string; point: Role; resultUrl: string; digest: string; questions: readonly JudgmentQuestion[]; ruleset?: string }>;

const predicate = (name: string, instructions: string): PredicateQuestion => ({ type: "predicate", name, instructions });

// The questions whose favorable answer is no. Every other predicate is favorable at yes.
const favorableNo = new Set(["spec_needs_mockups", "spec_has_mockups"]);

// The Architect questions, in this order. plan_mode is a choice. Ruleset v2 rewords plan_tasks_bounded (#15 spec section 7).
export const architectQuestions: readonly JudgmentQuestion[] = [
  {
    type: "choice", name: "plan_mode", instructions: "Which task structure does the plan declare?",
    choices: [
      { value: "single", description: "The plan explicitly declares single: one task for the current issue." },
      { value: "split", description: "The plan explicitly declares split: two or more tasks with task keys and dependency edges." },
      { value: "undeclared", description: "The plan declares neither, declares both, or its declaration contradicts its task list." },
    ],
  },
  predicate("plan_builds_only_requested", "Does the plan build only what the issue and the specification ask for? Answer yes when every task and step serves the admitted issue and, when one is given, the Product specification, and the plan adds no feature, user-visible behavior, or product change that they do not ask for. Tests, documentation, and refactoring that the work needs are part of it."),
  predicate("plan_covers_criteria", "Does the plan cover every acceptance criterion? Answer yes when each acceptance criterion of the specification, or each requirement of the issue when no specification is given, belongs to a task with a check that verifies it. Answer no when one is missing or has no check."),
  predicate("plan_no_open_product_question", "Does the plan leave no product question open? Answer yes when no part of the plan asks the owner to choose what users see or how the product behaves before or during the build. An engineering question with a stated default, which changes nothing that users see, is not a product question."),
  predicate("plan_tasks_bounded", "Is every task bounded and safe on its own? Answer yes when each task has a scope, acceptance criteria, checks, and a blocked-by list, every edge in a blocked-by list names a task that the plan declares, and the main branch stays usable after each task merges. Acceptance criteria can be references to the specification's criteria by ID, such as 'AC-1'. An empty blocked-by list declares that the task has no edges. It is not a missing part. A single-task plan has one task and no edges. Answer no when a task has no scope, no acceptance criteria, no checks, or no blocked-by list, when an edge names a task that the plan does not declare, or when the main branch would not be usable after a task merges."),
];
// The options of each choice question that are favorable. A choice question without favorable options, such as the P2 triage's, has no
// unfavorable answer.
const favorableChoices: Readonly<Record<string, readonly string[]>> = { plan_mode: ["single", "split"] };

export function decisionsBody(input: string, questions: readonly JudgmentQuestion[]): DecisionsBody {
  return { model, input, questions };
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isProbability = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;
const options = (question: JudgmentQuestion) => question.type === "choice" ? question.choices.map(({ value }) => value) : [];

// Whether a kept answer has a valid form, and, for an asked question, the form of that question: a predicate's probability, or
// a choice among the offered options with probabilities of offered options only, including the chosen one.
function keptAnswer(answer: unknown, question?: JudgmentQuestion): answer is DecisionAnswer {
  if (!isObject(answer)) return false;
  if (answer.type === "refusal") return true;
  if (question && answer.type !== question.type) return false;
  if (answer.type === "predicate") return isProbability(answer.probability);
  if (answer.type !== "choice" || typeof answer.choice !== "string" || !isObject(answer.probabilities)) return false;
  const offered = question ? options(question) : null;
  return Object.entries(answer.probabilities).every(([value, probability]) => isProbability(probability) && (!offered || offered.includes(value)))
    && isProbability(answer.probabilities[answer.choice]);
}

// A choice item from the API: probabilities is a list of { value, probability } for distinct offered options, and the choice is
// the stated one, or the most probable option when none is stated (on a tie, the first in the question's order). null when the
// item does not have this form.
function choiceAnswer(item: Record<string, unknown>, question: ChoiceQuestion): DecisionAnswer | null {
  const offered = options(question);
  if (!Array.isArray(item.probabilities)) return null;
  const given = new Map<string, number>();
  for (const entry of item.probabilities) {
    if (!isObject(entry) || typeof entry.value !== "string" || !offered.includes(entry.value) || given.has(entry.value) || !isProbability(entry.probability)) return null;
    given.set(entry.value, entry.probability);
  }
  const probabilities = Object.fromEntries(offered.filter((value) => given.has(value)).map((value) => [value, given.get(value)!]));
  const ranked = Object.keys(probabilities);
  const choice = item.choice === undefined ? ranked.reduce<string | null>((best, value) => best === null || probabilities[value] > probabilities[best] ? value : best, null)
    : item.choice;
  return typeof choice === "string" && choice in probabilities ? { type: "choice", choice, probabilities } : null;
}

// Each asked question's answer from the API response, in the order of the questions. The first item of a name counts.
// Items for other names are ignored. null when the response has no answers list.
export function normalizeAnswers(response: unknown, questions: readonly JudgmentQuestion[]): DecisionAnswers | null {
  if (!isObject(response) || !Array.isArray(response.answers)) return null;
  const items = response.answers.filter(isObject);
  const answers: Record<string, DecisionAnswer> = {};
  for (const question of questions) {
    const item = items.find((candidate) => candidate.name === question.name);
    if (!item) continue;
    const answer = item.type !== question.type ? null
      : question.type === "choice" ? choiceAnswer(item, question)
      : isProbability(item.probability) ? { type: "predicate" as const, probability: item.probability } : null;
    answers[question.name] = answer ?? { type: "refusal" };
  }
  return answers;
}

// How one answer reads: its value, its top probability, whether it is sure (the 0.9 rule), and whether it is favorable.
// A predicate's value is yes or no, and its top probability the larger of p and 1 - p. A choice's value is the chosen option,
// and its top probability that option's probability.
export type Reading = Readonly<{ unknown: "refusal" | "missing" }> | Readonly<{ value: string; top: number; sure: boolean; favorable: boolean }>;
export function read(answers: DecisionAnswers, question: JudgmentQuestion): Reading {
  const answer = answers[question.name];
  if (answer === undefined) return { unknown: "missing" };
  if (answer.type === "choice" && question.type === "choice") {
    const top = answer.probabilities[answer.choice];
    return { value: answer.choice, top, sure: top >= sureAt, favorable: favorableChoices[question.name]?.includes(answer.choice) ?? true };
  }
  if (answer.type !== "predicate" || question.type !== "predicate") return { unknown: "refusal" };
  const value = answer.probability >= 0.5 ? "yes" : "no";
  const top = Math.max(answer.probability, 1 - answer.probability);
  return { value, top, sure: top >= sureAt, favorable: (value === "no") === favorableNo.has(question.name) };
}

// The plan's mode: single or split when the plan_mode answer is sure and names one of them, otherwise not declared.
export function planMode(answers: DecisionAnswers): PlanMode {
  const reading = read(answers, architectQuestions[0]);
  return "value" in reading && reading.sure && (reading.value === "single" || reading.value === "split") ? reading.value : "not declared";
}

// passed when every asked answer is sure and favorable, problems when one is sure and unfavorable, and uncertain otherwise.
// A refusal or a missing answer is unknown, never No.
export function judgmentResult(answers: DecisionAnswers, questions: readonly JudgmentQuestion[]): JudgmentResult {
  const readings = questions.map((question) => read(answers, question));
  if (readings.some((reading) => "value" in reading && reading.sure && !reading.favorable)) return "problems";
  return readings.every((reading) => "value" in reading && reading.sure) ? "passed" : "uncertain";
}

// The probability truncated to two decimals, after rounding to six decimals removes binary error: 0.899 shows as 0.89.
const shown = (probability: number) => (Math.floor(Math.round(probability * 1e6) / 1e4) / 100).toFixed(2);

// One line per asked question, in order.
export function answerLines(answers: DecisionAnswers, questions: readonly JudgmentQuestion[]): string[] {
  return questions.map((question) => {
    const reading = read(answers, question);
    if ("unknown" in reading) return `- ${question.name}: unknown (${reading.unknown})`;
    const mark = !reading.sure ? " (uncertain)" : reading.favorable ? "" : " (problem)";
    return `- ${question.name}: ${reading.value}, ${shown(reading.top)}${mark}`;
  });
}

// One judgment per operation and ruleset. The first element is a fixed domain tag, not the ruleset.
export function judgmentId(operationId: string, version = ruleset): string {
  return `j-${createHash("sha256").update(JSON.stringify(["yada.judgment.v1", operationId, version])).digest("hex").slice(0, 16)}`;
}

const marker = "yada-judgment:v1";
const resultWords: Readonly<Record<JudgmentResult, string>> = { passed: "passed", problems: "found problems", uncertain: "uncertain" };

// The judgment comment: its marker line with the answers in a form that a later pass reads back, then the wording of spec section 7.
// title names what a judgment of hub mode's flow judged, instead of the role's result (Book chapter 22).
export function judgmentBody(facts: JudgmentSubject & Readonly<{ answers: DecisionAnswers; title?: string }>): string {
  const version = facts.ruleset ?? ruleset;
  const fields = {
    id: judgmentId(facts.operationId, version), operation_id: facts.operationId, ruleset: version, point: facts.point, result_url: facts.resultUrl, digest: facts.digest,
    answers: facts.answers,
  };
  return [
    `<!-- ${marker} ${JSON.stringify(fields)} -->`,
    `YADA judged ${facts.title ?? `the ${facts.point} result ${facts.resultUrl}`}: ${resultWords[judgmentResult(facts.answers, facts.questions)]}.`,
    "",
    ...answerLines(facts.answers, facts.questions),
    "",
    `Ruleset ${version}. An answer counts only at 0.90 or more. YADA does not ask again for this result.`,
  ].join("\n");
}

// Whether a marker's answers object has the kept form of the asked questions.
const keptAnswers = (answers: unknown, questions: readonly JudgmentQuestion[]): answers is DecisionAnswers =>
  isObject(answers) && Object.entries(answers).every(([name, answer]) => keptAnswer(answer, questions.find((question) => question.name === name)));

// The earliest trusted comment that records this judgment: written by login, last edited by nobody or by login, with a marker
// whose fields name the same judgment, operation, ruleset, point, result, and digest, and whose answers have the kept form.
// The ID uses the record's ruleset. A subject with a ruleset accepts only that ruleset, and one without accepts only the legacy rulesets.
// null when there is none. Comments that do not meet every condition are ignored.
export function recordedJudgment(comments: readonly IssueComment[], login: string, subject: JudgmentSubject): RecordedJudgment | null {
  for (const comment of comments) {
    const fields = trusted(comment, login) ? markerFields(comment.body, marker) : null;
    const version = fields?.ruleset;
    if (!fields || typeof version !== "string" || !recognized.includes(version)) continue;
    if (subject.ruleset ? version !== subject.ruleset : !legacy.includes(version)) continue;
    const expected: Readonly<Record<string, string>> = {
      id: judgmentId(subject.operationId, version), operation_id: subject.operationId, point: subject.point, result_url: subject.resultUrl, digest: subject.digest,
    };
    if (!Object.entries(expected).every(([name, value]) => fields[name] === value) || !keptAnswers(fields.answers, subject.questions)) continue;
    return judgmentRecord({ id: expected.id, url: comment.url, ruleset: version, createdAt: comment.createdAt, answers: fields.answers }, subject.questions);
  }
  return null;
}

// The URL of YADA's earliest recorded judgment of the output that passed under any recognized ruleset: a trusted comment whose marker names
// the same operation, point, result, and digest, with the ID of its own ruleset, at least one answer, and each answer sure and favorable.
// A ruleset change does not undo a judgment that passed, so it uses neither the current ruleset nor its questions (#441). null when none.
export function passedJudgment(comments: readonly IssueComment[], login: string, subject: Omit<JudgmentSubject, "questions" | "ruleset">): string | null {
  return comments.find((comment) => {
    const fields = trusted(comment, login) ? markerFields(comment.body, marker) : null;
    const version = fields?.ruleset;
    if (!fields || typeof version !== "string" || !recognized.includes(version) || !keptAnswers(fields.answers, [])) return false;
    const expected: Readonly<Record<string, string>> = {
      id: judgmentId(subject.operationId, version), operation_id: subject.operationId, point: subject.point, result_url: subject.resultUrl, digest: subject.digest,
    };
    const answers = Object.entries(fields.answers);
    return Object.entries(expected).every(([name, value]) => fields[name] === value) && answers.length > 0
      && answers.every(([name, answer]) => {
        const question: JudgmentQuestion = answer.type === "choice" ? { type: "choice", name, instructions: "", choices: [] } : predicate(name, "");
        const reading = read(fields.answers as DecisionAnswers, question);
        return "value" in reading && reading.sure && reading.favorable;
      });
  })?.url ?? null;
}

// A recorded judgment from its answers: the result over the asked questions, and the plan's mode when plan_mode was asked.
export function judgmentRecord(
  facts: Readonly<{ id: string; url: string; ruleset: string; createdAt: string; answers: DecisionAnswers }>, questions: readonly JudgmentQuestion[],
): RecordedJudgment {
  return {
    ...facts, result: judgmentResult(facts.answers, questions),
    ...questions.some((question) => question.name === "plan_mode") ? { mode: planMode(facts.answers) } : {},
  };
}

// What a question shows about the items of a judgment: the follow-ups with their recorded answers, or why the items are unavailable.
// A follow-up without a question shows that the judged texts define no IDs for it. Its answers are then not needed.
export type ItemsShown = Readonly<{ followUps: readonly FollowUp[]; answers: DecisionAnswers }> | Readonly<{ unavailable: string }>;

// The judgment as a question shows it: its ID, result, and link, then the answer lines of the judgment comment. With items, the
// line of each followed-up question ends with its item; with unavailable items, the line Items: unavailable follows (plan C-7).
export function judgmentBlock(judgment: RecordedJudgment, questions: readonly JudgmentQuestion[], items: ItemsShown | null = null): string {
  return [
    `Judgment ${judgment.id}: ${resultWords[judgment.result]} (${judgment.url})`,
    ...shownLines(judgment, questions, items),
    ...items && "unavailable" in items ? [`Items: unavailable. ${items.unavailable}`] : [],
  ].join("\n");
}

// The answer lines as a question shows them, with the item of each followed-up question.
function shownLines(judgment: RecordedJudgment, questions: readonly JudgmentQuestion[], items: ItemsShown | null): string[] {
  const lines = answerLines(judgment.answers, questions);
  if (!items || !("followUps" in items)) return lines;
  return questions.map((question, index) => {
    const followUp = items.followUps.find((candidate) => candidate.name === question.name);
    return followUp ? `${lines[index]}; ${itemText(followUp, items.answers)}` : lines[index];
  });
}

// The item of one followed-up question: item <ID|none>, <p>, marked uncertain when it is not sure; item unknown (refusal|missing);
// or item: no IDs to choose from.
function itemText(followUp: FollowUp, answers: DecisionAnswers): string {
  if (followUp.question === null) return "item: no IDs to choose from";
  const reading = read(answers, followUp.question);
  if ("unknown" in reading) return `item unknown (${reading.unknown})`;
  return `item ${reading.value}, ${shown(reading.top)}${reading.sure ? "" : " (uncertain)"}`;
}

// A follow-up of a predicate question whose answer is not sure and favorable: its choice question <name>_item, or null when the
// judged texts define no IDs to choose from.
export type FollowUp = Readonly<{ name: string; question: ChoiceQuestion | null }>;

// What a question shows when YADA could not judge the result.
export function unavailableBlock(reason: string): string {
  return `Judgment: unavailable. ${reason}`;
}
