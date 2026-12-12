import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { IssueComment } from "../src/github.ts";

import {
  answerLines, architectQuestions, decisionsBody, judgmentBlock, judgmentBody, judgmentId, judgmentResult, normalizeAnswers, planMode, recordedJudgment, ruleset, unavailableBlock,
} from "../src/judgment.ts";
import type { DecisionAnswers, JudgmentSubject, PredicateQuestion, RecordedJudgment } from "../src/judgment.ts";
import { createRequest } from "./agent-request.ts";

// Sample predicate questions for the tests of the judgment rules. With mockups the last one is not asked.
const predicate = (name: string, instructions: string): PredicateQuestion => ({ type: "predicate", name, instructions });
const productQuestionList: readonly PredicateQuestion[] = [
  predicate("spec_addresses_issue", "Does the specification solve the problem that the admitted issue describes? Answer yes when its problem, flows, and acceptance criteria address what the issue asks for, and it keeps each decision that the issue states as made. Answer no when it solves a different problem, omits a part that the issue puts in scope, or changes a stated decision."),
  predicate("spec_stays_in_scope", "Does the specification stay inside the scope of the admitted issue? Answer yes when every flow, rule, and acceptance criterion serves what the issue asks for, or is failure, recovery, or access behavior that this needs. Answer no when it adds a feature or user-visible behavior that the issue does not ask for, or includes something that the issue puts out of scope."),
  predicate("spec_criteria_testable", "Can every acceptance criterion be checked by observation? Answer yes when each criterion states a starting situation, an action, and a result that a person or a test can observe, and each rule of the specification is cited by at least one criterion. A criterion can give its situation, action, or result by reference to the ID of a rule, flow, section, or other criterion, such as 'the conditions of R-4'. A cited ID such as '(R-2, P1)', or a range such as 'R-1 to R-4', makes the criterion cover those rules. A comparison with the behavior at a named commit can be observed. Answer no when a criterion depends on opinion, such as 'clear' or 'easy', has no result that can be observed, or when no criterion cites a rule."),
  predicate("spec_no_open_product_question", "Does the specification leave no product decision open? Answer yes when it decides every behavior that a user sees, or marks a minor default as an assumption that can safely change later. Answer no when it leaves a decision about scope, privacy, cost, publication, or an action that cannot be undone, or asks the implementer to choose user-visible behavior."),
  predicate("spec_needs_mockups", "Does the specification change something visual that a person must see to approve it? Answer yes when it adds or changes a screen, page, visual component, or layout that text alone cannot specify. Answer no when the change is text, a command, an API, a file, a comment, or other behavior that the specification's text fully specifies."),
];
const productQuestions = (mockups: boolean): readonly PredicateQuestion[] =>
  mockups ? productQuestionList.filter((question) => question.name !== "spec_needs_mockups") : productQuestionList;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const target = { repository: "example/one", project: 7, owner: "alice", issue: 4 };
const product = createRequest(target, "Product", { id: "I_4", title: "Judge results", body: "Ask the Decisions API." }, "Common\n\nProduct", null);
const url = "https://github.test/4#IC_result";

const specText = "# Spec\n\n## 1. Problem\n\nThe text.\n";
const spec = (changes: Record<string, unknown> = {}) => ({ kind: "spec", ref: "self#specification", revision: "r1", digest: `sha256:${sha256(specText)}`, ...changes });

// Answers as normalizeAnswers keeps them.
const yes = (probability = 0.97) => ({ type: "predicate", probability });
const favorable = { spec_addresses_issue: yes(), spec_stays_in_scope: yes(), spec_criteria_testable: yes(), spec_no_open_product_question: yes(), spec_needs_mockups: yes(0.02) };
const comment = (id: string, body: string, changes: Partial<IssueComment> = {}): IssueComment => ({
  id, url: `https://github.test/4#${id}`, body, author: "agent-bot", editor: null, createdAt: "2026-10-23T10:00:00Z", lastEditedAt: null, ...changes,
});

test("answers are normalized per asked question: valid predicates, refusals, and absent questions", () => {
  const questions = productQuestions(false);
  assert.equal(normalizeAnswers({ answers: "none" }, questions), null);
  assert.equal(normalizeAnswers({}, questions), null);
  assert.equal(normalizeAnswers(null, questions), null);
  assert.deepEqual(normalizeAnswers({ answers: [
    { name: "spec_stays_in_scope", type: "predicate", probability: 0.25, confidence: 0.5 },
    { name: "spec_addresses_issue", type: "predicate", probability: 1 },
    { name: "spec_addresses_issue", type: "predicate", probability: 0 },
    { name: "spec_criteria_testable", type: "refusal", reason: "No." },
    { name: "spec_no_open_product_question", type: "predicate", probability: 1.2 },
    { name: "unasked", type: "predicate", probability: 0.5 },
    "not an object",
  ] }, questions), {
    spec_addresses_issue: { type: "predicate", probability: 1 },
    spec_stays_in_scope: { type: "predicate", probability: 0.25 },
    spec_criteria_testable: { type: "refusal" },
    spec_no_open_product_question: { type: "refusal" },
  });
  assert.deepEqual(normalizeAnswers({ answers: [{ name: "spec_addresses_issue", type: "predicate", probability: "0.9" }, { name: "spec_stays_in_scope", type: "choice" }] }, questions), {
    spec_addresses_issue: { type: "refusal" }, spec_stays_in_scope: { type: "refusal" },
  });
});

test("a judgment passes only when every asked answer is sure at 0.9 or more and favorable; a sure unfavorable answer is a problem", () => {
  const questions = productQuestions(false);
  assert.equal(judgmentResult(favorable, questions), "passed");
  // Top probability 0.9 counts, also for a No; 0.89 does not.
  assert.equal(judgmentResult({ ...favorable, spec_addresses_issue: yes(0.9), spec_needs_mockups: yes(0.1) }, questions), "passed");
  assert.equal(judgmentResult({ ...favorable, spec_addresses_issue: yes(0.89) }, questions), "uncertain");
  assert.equal(judgmentResult({ ...favorable, spec_needs_mockups: yes(0.11) }, questions), "uncertain");
  // A refusal or a missing answer is unknown, never No.
  assert.equal(judgmentResult({ ...favorable, spec_criteria_testable: { type: "refusal" } }, questions), "uncertain");
  const { spec_needs_mockups: _, ...missing } = favorable;
  assert.equal(judgmentResult(missing, questions), "uncertain");
  assert.equal(judgmentResult(missing, productQuestions(true)), "passed");
  assert.equal(judgmentResult({ ...favorable, spec_addresses_issue: yes(0.05) }, questions), "problems");
  assert.equal(judgmentResult({ ...favorable, spec_needs_mockups: yes(0.95) }, questions), "problems");
  assert.equal(judgmentResult({ ...favorable, spec_addresses_issue: yes(0.05), spec_stays_in_scope: { type: "refusal" } }, questions), "problems");
});

test("each answer line shows the value and its top probability truncated to two decimals, and marks problems, uncertain, and unknown answers", () => {
  const { spec_needs_mockups: _, ...rest } = favorable;
  assert.deepEqual(answerLines({
    ...rest, spec_addresses_issue: yes(0.899), spec_stays_in_scope: yes(0.29), spec_criteria_testable: yes(1), spec_no_open_product_question: { type: "refusal" },
  }, productQuestions(false)), [
    "- spec_addresses_issue: yes, 0.89 (uncertain)",
    "- spec_stays_in_scope: no, 0.71 (uncertain)",
    "- spec_criteria_testable: yes, 1.00",
    "- spec_no_open_product_question: unknown (refusal)",
    "- spec_needs_mockups: unknown (missing)",
  ]);
  assert.deepEqual(answerLines({ ...favorable, spec_addresses_issue: yes(0.03), spec_needs_mockups: yes(0.71) }, productQuestions(false)), [
    "- spec_addresses_issue: no, 0.97 (problem)",
    "- spec_stays_in_scope: yes, 0.97",
    "- spec_criteria_testable: yes, 0.97",
    "- spec_no_open_product_question: yes, 0.97",
    "- spec_needs_mockups: yes, 0.71 (uncertain)",
  ]);
  assert.deepEqual(answerLines({ spec_addresses_issue: yes(0.71) }, productQuestions(true)).slice(0, 1), ["- spec_addresses_issue: yes, 0.71 (uncertain)"]);
  assert.deepEqual(answerLines({ spec_addresses_issue: yes(0.29) }, productQuestions(true)).slice(0, 1), ["- spec_addresses_issue: no, 0.71 (uncertain)"]);
});

test("a judgment ID is j- and 16 hex digits of the operation key and the ruleset, so a v2 ID differs from the v1 ID of the same operation", () => {
  assert.equal(judgmentId(product.operationId), `j-${sha256(JSON.stringify(["yada.judgment.v1", product.operationId, "yada.judgment.v2"])).slice(0, 16)}`);
  assert.equal(judgmentId(product.operationId, "yada.judgment.v1"), `j-${sha256(JSON.stringify(["yada.judgment.v1", product.operationId, "yada.judgment.v1"])).slice(0, 16)}`);
  assert.notEqual(judgmentId(product.operationId, "yada.judgment.v1"), judgmentId(product.operationId));
  assert.notEqual(judgmentId("0".repeat(64)), judgmentId(product.operationId));
});

// The facts of a Product judgment over the five questions.
const judged = (): JudgmentSubject & { answers: DecisionAnswers } => ({ operationId: product.operationId, point: "Product", resultUrl: url, digest: spec().digest, answers: favorable, questions: productQuestions(false) });

test("the judgment comment starts with its marker line and states the result and each answer", () => {
  const id = judgmentId(product.operationId);
  assert.equal(judgmentBody({ ...judged(), answers: { ...favorable, spec_stays_in_scope: yes(0.04) } }), [
    `<!-- yada-judgment:v1 {"id":"${id}","operation_id":"${product.operationId}","ruleset":"yada.judgment.v2","point":"Product","result_url":"${url}",` +
      `"digest":"${spec().digest}","answers":{"spec_addresses_issue":{"type":"predicate","probability":0.97},"spec_stays_in_scope":{"type":"predicate","probability":0.04},` +
      `"spec_criteria_testable":{"type":"predicate","probability":0.97},"spec_no_open_product_question":{"type":"predicate","probability":0.97},` +
      `"spec_needs_mockups":{"type":"predicate","probability":0.02}}} -->`,
    `YADA judged the Product result ${url}: found problems.`,
    "",
    "- spec_addresses_issue: yes, 0.97",
    "- spec_stays_in_scope: no, 0.96 (problem)",
    "- spec_criteria_testable: yes, 0.97",
    "- spec_no_open_product_question: yes, 0.97",
    "- spec_needs_mockups: no, 0.98",
    "",
    "Ruleset yada.judgment.v2. An answer counts only at 0.90 or more. YADA does not ask again for this result.",
  ].join("\n"));
  assert.ok(judgmentBody(judged()).includes(`\nYADA judged the Product result ${url}: passed.\n`));
  assert.ok(judgmentBody({ ...judged(), answers: {} }).includes(`\nYADA judged the Product result ${url}: uncertain.\n`));
});

test("a judgment comment of the flow names what it judged, and a choice question without favorable options has no unfavorable answer", () => {
  const question = { type: "choice" as const, name: "p2_1", instructions: "What?", choices: [{ value: "issue", description: "File it." }, { value: "skip", description: "Skip it." }] };
  const subject = { operationId: "p2@example/one#10", point: "Reviewer" as const, resultUrl: "https://github.test/pull/10", digest: "sha256:0", questions: [question] };
  const answers = { p2_1: { type: "choice" as const, choice: "skip", probabilities: { issue: 0.03, skip: 0.97 } } };
  const body = judgmentBody({ ...subject, answers, title: "the P2 advisories of PR https://github.test/pull/10" });
  assert.deepEqual(body.split("\n").slice(1, 4), ["YADA judged the P2 advisories of PR https://github.test/pull/10: passed.", "", "- p2_1: skip, 0.97"]);
  assert.equal(judgmentResult({ p2_1: { ...answers.p2_1, probabilities: { issue: 0.4, skip: 0.6 } } }, [question]), "uncertain");
  // plan_mode keeps its favorable options.
  assert.equal(judgmentResult({ plan_mode: { type: "choice", choice: "undeclared", probabilities: { undeclared: 0.95 } } }, [architectQuestions[0]]), "problems");
});

// T5 of #365 ST-2: each Hub gate accepts only its own ruleset, the spec gate v3 and the plan gate v4, and the legacy chain only v1 and v2.
test("a recorded judgment counts only under the ruleset of its gate", () => {
  const expected = { operationId: product.operationId, point: "Product", resultUrl: url, digest: spec().digest, questions: productQuestions(false) };
  const record = (version: string) => comment(`IC_${version}`, `<!-- yada-judgment:v1 ${JSON.stringify({
    id: judgmentId(product.operationId, version), operation_id: product.operationId, ruleset: version, point: "Product", result_url: url, digest: spec().digest, answers: favorable,
  })} -->\nYADA judged the Product result ${url}: passed.`);
  const versions = ["yada.judgment.v1", "yada.judgment.v2", "yada.judgment.v3", "yada.judgment.v4"];
  const found = (subject: JudgmentSubject) => versions.filter((version) => recordedJudgment([record(version)], "agent-bot", subject)?.ruleset === version);
  assert.deepEqual(found(expected as JudgmentSubject), ["yada.judgment.v1", "yada.judgment.v2"]);
  assert.deepEqual(found({ ...expected, ruleset: "yada.judgment.v3" } as JudgmentSubject), ["yada.judgment.v3"]);
  assert.deepEqual(found({ ...expected, ruleset: "yada.judgment.v4" } as JudgmentSubject), ["yada.judgment.v4"]);
});

test("a recorded judgment is the earliest trusted comment whose marker names the same judgment, and its result is computed again from its answers", () => {
  const expected = { operationId: product.operationId, point: "Product", resultUrl: url, digest: spec().digest, questions: productQuestions(false) };
  const id = judgmentId(product.operationId);
  const body = judgmentBody(judged());
  const marker = (fields: Record<string, unknown>) => `<!-- yada-judgment:v1 ${JSON.stringify({
    id, operation_id: product.operationId, ruleset: "yada.judgment.v2", point: "Product", result_url: url, digest: spec().digest, answers: favorable, ...fields,
  })} -->\nYADA judged the Product result ${url}: passed.`;
  const at = "2026-10-23T10:00:00Z";
  const ignored = [
    comment("IC_other_author", body, { author: "mallory" }),
    comment("IC_deleted_author", body, { author: null }),
    comment("IC_edited", body, { editor: "mallory", lastEditedAt: "2026-10-23T10:05:00Z" }),
    comment("IC_second_line", `Judgment\n${body}`),
    comment("IC_digest", marker({ digest: `sha256:${"c".repeat(64)}` })),
    comment("IC_url", marker({ result_url: "https://github.test/4#IC_other" })),
    comment("IC_operation", marker({ operation_id: "0".repeat(64) })),
    comment("IC_ruleset", marker({ ruleset: "yada.judgment.v0" })),
    comment("IC_point", marker({ point: "Architect" })),
    comment("IC_id", marker({ id: "j-0000000000000000" })),
    // Each ruleset has its own ID: a v1 marker with the v2 ID, or a v2 marker with the v1 ID, records nothing.
    comment("IC_v1_with_v2_id", marker({ ruleset: "yada.judgment.v1" })),
    comment("IC_v2_with_v1_id", marker({ id: judgmentId(product.operationId, "yada.judgment.v1") })),
    comment("IC_answers", marker({ answers: { spec_addresses_issue: { type: "predicate", probability: 2 } } })),
    comment("IC_answers_list", marker({ answers: [] })),
    comment("IC_json", `<!-- yada-judgment:v1 {"id":"${id}" -->`),
  ];
  for (const other of ignored) assert.equal(recordedJudgment([other], "agent-bot", expected), null, other.id);
  // A judgment marker that claims a result is not trusted for it: the answers decide.
  const recorded = comment("IC_judgment", marker({ answers: { ...favorable, spec_addresses_issue: yes(0.01) } }), { editor: "agent-bot", lastEditedAt: "2026-10-23T10:01:00Z" });
  assert.deepEqual(recordedJudgment([...ignored, recorded, comment("IC_later", body)], "agent-bot", expected), {
    id, url: recorded.url, ruleset: "yada.judgment.v2", createdAt: at, answers: { ...favorable, spec_addresses_issue: yes(0.01) }, result: "problems",
  });
  assert.deepEqual(recordedJudgment([comment("IC_crlf", body.replace("\n", "\r\n"))], "agent-bot", expected), {
    id, url: "https://github.test/4#IC_crlf", ruleset: "yada.judgment.v2", createdAt: at, answers: favorable, result: "passed",
  });
  // A v1 record, as YADA posted it before ruleset v2, is still recognized with its own ID and ruleset (plan C-1).
  const v1 = comment("IC_v1", marker({ id: judgmentId(product.operationId, "yada.judgment.v1"), ruleset: "yada.judgment.v1" }), { createdAt: "2026-10-23T09:00:00Z" });
  assert.deepEqual(recordedJudgment([...ignored, v1, comment("IC_later", body)], "agent-bot", expected), {
    id: judgmentId(product.operationId, "yada.judgment.v1"), url: v1.url, ruleset: "yada.judgment.v1", createdAt: "2026-10-23T09:00:00Z", answers: favorable, result: "passed",
  });
  // Without spec_needs_mockups, the same answers are judged over the four questions that were asked.
  const { spec_needs_mockups: _, ...four } = favorable;
  const withMockups = comment("IC_mockups", marker({ answers: { ...four, spec_needs_mockups: yes(0.99) } }));
  assert.equal(recordedJudgment([withMockups], "agent-bot", { ...expected, questions: productQuestions(true) }).result, "passed");
});

test("a question shows the judgment block with its ID, result, link, and answer lines, or the unavailable line with its reason", () => {
  const id = judgmentId(product.operationId);
  const recorded = {
    id, url: "https://github.test/4#IC_judgment", ruleset, createdAt: "2026-10-23T10:00:00Z", answers: { ...favorable, spec_stays_in_scope: { type: "refusal" } }, result: "uncertain",
  } as RecordedJudgment;
  assert.equal(judgmentBlock(recorded, productQuestions(false)), [
    `Judgment ${id}: uncertain (https://github.test/4#IC_judgment)`,
    "- spec_addresses_issue: yes, 0.97",
    "- spec_stays_in_scope: unknown (refusal)",
    "- spec_criteria_testable: yes, 0.97",
    "- spec_no_open_product_question: yes, 0.97",
    "- spec_needs_mockups: no, 0.98",
  ].join("\n"));
  assert.match(judgmentBlock({ ...recorded, result: "problems" }, productQuestions(false)), new RegExp(`^Judgment ${id}: found problems \\(`));
  assert.equal(unavailableBlock("The Decisions API returned HTTP 400."), "Judgment: unavailable. The Decisions API returned HTTP 400.");
});

// The Architect questions of ruleset yada.judgment.v2: plan_mode is a choice with its options in this order, then four predicates.
// plan_tasks_bounded has the v2 text of #15 spec section 7; the others keep their v1 text.
const architectWording = [
  {
    type: "choice", name: "plan_mode", instructions: "Which task structure does the plan declare?",
    choices: [
      { value: "single", description: "The plan explicitly declares single: one task for the current issue." },
      { value: "split", description: "The plan explicitly declares split: two or more tasks with task keys and dependency edges." },
      { value: "undeclared", description: "The plan declares neither, declares both, or its declaration contradicts its task list." },
    ],
  },
  ...[
    ["plan_builds_only_requested", "Does the plan build only what the issue and the specification ask for? Answer yes when every task and step serves the admitted issue and, when one is given, the Product specification, and the plan adds no feature, user-visible behavior, or product change that they do not ask for. Tests, documentation, and refactoring that the work needs are part of it."],
    ["plan_covers_criteria", "Does the plan cover every acceptance criterion? Answer yes when each acceptance criterion of the specification, or each requirement of the issue when no specification is given, belongs to a task with a check that verifies it. Answer no when one is missing or has no check."],
    ["plan_no_open_product_question", "Does the plan leave no product question open? Answer yes when no part of the plan asks the owner to choose what users see or how the product behaves before or during the build. An engineering question with a stated default, which changes nothing that users see, is not a product question."],
    ["plan_tasks_bounded", "Is every task bounded and safe on its own? Answer yes when each task has a scope, acceptance criteria, checks, and a blocked-by list, every edge in a blocked-by list names a task that the plan declares, and the main branch stays usable after each task merges. Acceptance criteria can be references to the specification's criteria by ID, such as 'AC-1'. An empty blocked-by list declares that the task has no edges. It is not a missing part. A single-task plan has one task and no edges. Answer no when a task has no scope, no acceptance criteria, no checks, or no blocked-by list, when an edge names a task that the plan does not declare, or when the main branch would not be usable after a task merges."],
  ].map(([name, instructions]) => ({ type: "predicate", name, instructions })),
];
const architect = createRequest(target, "Architect", { id: "I_4", title: "Judge results", body: "Ask the Decisions API." }, "Common\n\nArchitect", null);
const planUrl = "https://github.test/4#IC_plan";
const planText = "# Plan\n\nMode: split.\n";
// A choice answer as normalizeAnswers keeps it, and Architect answers that are all sure and favorable.
const chose = (choice: string, probabilities: Record<string, number>) => ({ type: "choice", choice, probabilities });
const split = chose("split", { single: 0.02, split: 0.95, undeclared: 0.03 });
const planFavorable = {
  plan_mode: split, plan_builds_only_requested: yes(), plan_covers_criteria: yes(), plan_no_open_product_question: yes(), plan_tasks_bounded: yes(),
};

test("Architect asks plan_mode as a choice with its options in order, then four predicates, with the spec wording", () => {
  assert.deepEqual(architectQuestions, architectWording);
  assert.equal(JSON.stringify(decisionsBody("Input.", architectQuestions)), `{"model":"gpt-6-luna","input":"Input.","questions":${JSON.stringify(architectWording)}}`);
});

test("a choice answer keeps the stated or the most probable offered option and the offered probabilities; anything else is a refusal", () => {
  const item = (changes: Record<string, unknown>) => ({ answers: [{
    name: "plan_mode", type: "choice", choice: "split", probabilities: [
      { value: "single", probability: 0.02 }, { value: "split", probability: 0.95 }, { value: "undeclared", probability: 0.03 },
    ], ...changes,
  }] });
  const mode = (changes: Record<string, unknown>) => normalizeAnswers(item(changes), architectQuestions)!.plan_mode;
  assert.deepEqual(mode({}), split);
  // Without a stated choice, the most probable option counts; on a tie, the first in the question's order. Probabilities keep that order.
  assert.deepEqual(mode({ choice: undefined, probabilities: [{ value: "undeclared", probability: 0.1 }, { value: "single", probability: 0.6 }, { value: "split", probability: 0.3 }] }),
    chose("single", { single: 0.6, split: 0.3, undeclared: 0.1 }));
  assert.deepEqual(mode({ choice: undefined, probabilities: [{ value: "split", probability: 0.5 }, { value: "single", probability: 0.5 }] }), chose("single", { single: 0.5, split: 0.5 }));
  assert.deepEqual(mode({ choice: "single", probabilities: [{ value: "single", probability: 0.97, rank: 1 }] }), chose("single", { single: 0.97 }));
  const refused = [
    { choice: "both" },
    { choice: 1 },
    { choice: "single", probabilities: [{ value: "split", probability: 0.95 }] },
    { probabilities: "split" },
    { choice: undefined, probabilities: [] },
    { probabilities: [{ value: "split", probability: 0.95 }, { value: "other", probability: 0.05 }] },
    { probabilities: [{ value: "split", probability: 1.5 }] },
    { probabilities: [{ value: "split", probability: "0.95" }] },
    { probabilities: [{ value: "split", probability: 0.95 }, { value: "split", probability: 0.05 }] },
    { probabilities: [{ value: "split", probability: 0.95 }, "single"] },
    { type: "predicate", probability: 0.95 },
  ];
  for (const changes of refused) assert.deepEqual(mode(changes), { type: "refusal" }, JSON.stringify(changes));
  // A choice answer to a predicate question is a refusal too.
  assert.deepEqual(normalizeAnswers({ answers: [{ ...item({}).answers[0], name: "plan_tasks_bounded" }] }, architectQuestions), { plan_tasks_bounded: { type: "refusal" } });
});

test("an Architect judgment passes with a sure single or split and sure yes answers; undeclared is a problem; the mode is declared only when single or split is sure", () => {
  assert.equal(judgmentResult(planFavorable, architectQuestions), "passed");
  assert.equal(judgmentResult({ ...planFavorable, plan_mode: chose("single", { single: 0.9 }) }, architectQuestions), "passed");
  assert.equal(judgmentResult({ ...planFavorable, plan_mode: chose("undeclared", { undeclared: 0.93 }) }, architectQuestions), "problems");
  assert.equal(judgmentResult({ ...planFavorable, plan_mode: chose("split", { split: 0.89 }) }, architectQuestions), "uncertain");
  assert.equal(judgmentResult({ ...planFavorable, plan_mode: { type: "refusal" } }, architectQuestions), "uncertain");
  assert.equal(judgmentResult({ ...planFavorable, plan_covers_criteria: yes(0.04) }, architectQuestions), "problems");
  assert.equal(planMode(planFavorable), "split");
  assert.equal(planMode({ ...planFavorable, plan_mode: chose("single", { single: 0.9 }) }), "single");
  for (const plan_mode of [chose("split", { split: 0.89 }), chose("undeclared", { undeclared: 0.99 }), { type: "refusal" }, undefined]) {
    assert.equal(planMode({ ...planFavorable, plan_mode } as DecisionAnswers), "not declared", JSON.stringify(plan_mode));
  }
  assert.deepEqual(answerLines({ ...planFavorable, plan_covers_criteria: yes(0.04), plan_tasks_bounded: { type: "refusal" } }, architectQuestions), [
    "- plan_mode: split, 0.95",
    "- plan_builds_only_requested: yes, 0.97",
    "- plan_covers_criteria: no, 0.96 (problem)",
    "- plan_no_open_product_question: yes, 0.97",
    "- plan_tasks_bounded: unknown (refusal)",
  ]);
  assert.deepEqual(answerLines({ plan_mode: chose("undeclared", { undeclared: 0.951 }) }, architectQuestions)[0], "- plan_mode: undeclared, 0.95 (problem)");
  assert.deepEqual(answerLines({ plan_mode: chose("single", { single: 0.899 }) }, architectQuestions)[0], "- plan_mode: single, 0.89 (uncertain)");
  assert.deepEqual(answerLines({}, architectQuestions)[0], "- plan_mode: unknown (missing)");
});

test("an Architect judgment comment records the choice answer, and its record is recognized with the plan's mode", () => {
  const subject = { operationId: architect.operationId, point: "Architect", resultUrl: planUrl, digest: `sha256:${sha256(planText)}`, questions: architectQuestions };
  const id = judgmentId(architect.operationId);
  const body = judgmentBody({ ...subject, answers: planFavorable } as JudgmentSubject & { answers: DecisionAnswers });
  assert.equal(body.split("\n")[0], `<!-- yada-judgment:v1 ${JSON.stringify({
    id, operation_id: architect.operationId, ruleset: "yada.judgment.v2", point: "Architect", result_url: planUrl, digest: subject.digest, answers: planFavorable,
  })} -->`);
  assert.equal(body.split("\n").slice(1).join("\n"), [
    `YADA judged the Architect result ${planUrl}: passed.`,
    "",
    "- plan_mode: split, 0.95",
    "- plan_builds_only_requested: yes, 0.97",
    "- plan_covers_criteria: yes, 0.97",
    "- plan_no_open_product_question: yes, 0.97",
    "- plan_tasks_bounded: yes, 0.97",
    "",
    "Ruleset yada.judgment.v2. An answer counts only at 0.90 or more. YADA does not ask again for this result.",
  ].join("\n"));
  const at = "2026-10-23T10:00:00Z";
  assert.deepEqual(recordedJudgment([comment("IC_judgment", body)], "agent-bot", subject as JudgmentSubject), {
    id, url: "https://github.test/4#IC_judgment", ruleset: "yada.judgment.v2", createdAt: at, answers: planFavorable, result: "passed", mode: "split",
  });
  const undeclared = { ...planFavorable, plan_mode: chose("undeclared", { undeclared: 0.97 }) };
  assert.deepEqual(recordedJudgment([comment("IC_undeclared", judgmentBody({ ...subject, answers: undeclared } as JudgmentSubject & { answers: DecisionAnswers }))], "agent-bot", subject as JudgmentSubject), {
    id, url: "https://github.test/4#IC_undeclared", ruleset: "yada.judgment.v2", createdAt: at, answers: undeclared, result: "problems", mode: "not declared",
  });
  // A recorded choice that the question does not offer, or an answer of another type, does not have the kept form.
  const forged = (plan_mode: unknown) => comment("IC_forged", body.replace(JSON.stringify(split), JSON.stringify(plan_mode)));
  for (const plan_mode of [
    chose("both", { both: 0.97 }), chose("split", { single: 0.97 }), chose("split", { split: "0.97" }), chose("split", { split: 0.97, other: 0.03 }),
    { type: "predicate", probability: 0.97 }, { type: "choice", probabilities: { split: 0.97 } },
  ]) {
    assert.equal(recordedJudgment([forged(plan_mode)], "agent-bot", subject as JudgmentSubject), null, JSON.stringify(plan_mode));
  }
  assert.equal(recordedJudgment([comment("IC_predicate", body.replace(JSON.stringify(yes()), JSON.stringify(split)))], "agent-bot", subject as JudgmentSubject), null);
  // The Product subject of a judgment has no mode.
  assert.equal("mode" in recordedJudgment([comment("IC_product", judgmentBody(judged()))], "agent-bot", { ...judged(), questions: productQuestions(false) })!, false);
});

// A choice answer that names an item.
const item = (choice: string, probability: number) => ({ type: "choice", choice, probabilities: { [choice]: probability } });

