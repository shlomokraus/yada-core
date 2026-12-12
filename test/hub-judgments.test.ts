import assert from "node:assert/strict";
import test from "node:test";
const judgments = () => import("../src/hub-judgments.ts");

const model = "gpt-6-luna";
const predicate = (name: string, instructions: string) => ({ type: "predicate", name, instructions });
const choice = (name: string, instructions: string, choices: readonly (readonly [string, string])[]) =>
  ({ type: "choice", name, instructions, choices: choices.map(([value, description]) => ({ value, description })) });

// API answers.
const yes = (name: string, probability: number) => ({ name, type: "predicate", probability });
const chose = (name: string, value: string, probability: number) => ({ name, type: "choice", choice: value, probabilities: [{ value, probability }] });
const response = (...answers: unknown[]) => ({ answers });
const refused = (name: string) => ({ name, type: "refusal" });

test("the Architect gate checks work, blockers, and the brief, not quality", async () => {
  const { planGateQuestions } = await judgments();
  assert.deepEqual(planGateQuestions.map(({ name }) => name), ["plan_written", "architect_not_stuck", "plan_keeps_brief"]);
  // T8: plan_written does not ask about coverage, which plan_keeps_brief judges.
  assert.doesNotMatch(planGateQuestions[0].instructions, /coverage/);
});

// The spec judgment's predicates, in this order and with this wording.
const specQuestions = [
  predicate("spec_written", "Did Product write a specification with substantive content? Answer no only if the text is missing, is only a template, or does not describe any intended work. Do not judge the solution, scope, detail, wording, or acceptance criteria."),
  predicate("product_not_stuck", "Can the work continue from this specification? Answer no only if the specification explicitly says Product is blocked or needs an answer before Architect can start. Do not infer a blocker from the quality of the text."),
  predicate("spec_has_mockups", "Does this specification contain an actual mockup or a link to one? Answer yes for a mockup that exists in the text. Do not answer yes because a mockup might be useful or should be made."),
];
const specYes = (overrides: Record<string, number> = {}) => response(...specQuestions.map(({ name }) =>
  yes(name, overrides[name] ?? (name === "spec_has_mockups" ? 0.03 : 0.97))));

const planQuestions = [
  predicate("plan_written", "Did Architect write a plan with at least one implementation task or step? Answer no only if the plan is missing, is only a template, or names no work. Do not judge the plan's quality, scope, or task structure."),
  predicate("architect_not_stuck", "Can work start from this plan? Answer no only if the plan explicitly says Architect is blocked or needs an answer before work can start. Do not infer a blocker from the quality of the plan."),
  predicate("plan_keeps_brief", "Does each requirement and each Done-when item of the brief map to a subtask and a check, or to a quoted scope decision? Answer yes when each item maps. Answer no when the plan drops an item, also with its own reason, such as that a part does not exist yet."),
];

test("each code check of the plan gate", async () => {
  const { planChecks } = await judgments();
  const plan = (subtasks: string, blocked = false, extra = "") =>
    `[paseo-architect:plan]\n\n## Goal\n\nBuild it.\n${extra}\n## Subtasks\n\n${subtasks}\n## Test plan\n\nAC-2 and AC-10 in tests.\n\n<!-- paseo-architect:v1 revision=2 blocked=${blocked} -->\n`;
  const st = (number: number, criteria: string) => `### ST-${number}: Part ${number}\n\n- Acceptance criteria: ${criteria}\n- Depends on: None.\n\n`;
  const spec = "## Acceptance criteria\n\n- AC-1: Given a, then b.\n- AC-2: Given c, then d.\n- AC-10: Given e, then f.\n";
  assert.deepEqual(planChecks(plan(st(1, "AC-1, AC-10.") + st(2, "AC-2.")), spec), []);
  assert.deepEqual(planChecks(plan(st(1, "AC-1.")), spec), ["no subtask has AC-2, AC-10"]);
  assert.deepEqual(planChecks(plan(st(1, "AC-1, AC-2, AC-10."), true), spec), ["the plan is blocked"]);
  assert.deepEqual(planChecks(plan(st(1, "AC-1, AC-2, AC-10."), false, "\n## Open questions for Alex\n\n1. Blocking: Spec change needed: AC-2 cannot be built.\n"), spec),
    ["the plan says 'Spec change needed'"]);
  for (const negated of ["No spec change needed.", "no spec change is needed", "NO SPEC CHANGE NEEDED"]) {
    assert.deepEqual(planChecks(plan(st(1, "AC-1, AC-2, AC-10."), false, `\n## Behavior\n\n${negated}\n`), spec), []);
  }
  assert.deepEqual(planChecks(plan(st(1, "AC-1, AC-2, AC-10."), false, "\nA spec change is needed for AC-2.\n"), spec), ["the plan says 'Spec change needed'"]);
  assert.deepEqual(planChecks(plan("No subtasks yet.\n\n"), spec), ["the plan cannot be read: it has no ST-n heading under ## Subtasks", "no subtask has AC-1, AC-2, AC-10"]);
  assert.deepEqual(planChecks(plan(st(1, "None.")), "## Acceptance criteria\n\nNone.\n"), ["the spec has no AC-n"]);
  assert.deepEqual(planChecks(plan(st(1, "None.")), null), []);
});

// T1: the brief that the plan follows, then the plan, on widget-app#1717: its text at the admission and its plan revision 1, which
// dropped R7.
const planYes = (keeps: number) => response(yes("plan_written", 0.97), yes("architect_not_stuck", 0.95), yes("plan_keeps_brief", keeps));

// T3: plan_keeps_brief counts as the two others do: a sure yes at 0.90 or more.
test("the plan gate outcome: approve only when the three answers are a sure yes", async () => {
  const { planGateOutcome } = await judgments();
  assert.deepEqual(planGateOutcome(planYes(0.95)), { outcome: "approve" });
  assert.deepEqual(planGateOutcome(planYes(0.9)), { outcome: "approve" });
  assert.deepEqual(planGateOutcome(planYes(0.89)), { outcome: "owner", reasons: ["plan_keeps_brief: yes, 0.89 (uncertain)"] });
  assert.deepEqual(planGateOutcome(planYes(0.03)), { outcome: "owner", reasons: ["plan_keeps_brief: no, 0.97 (problem)"] });
  assert.deepEqual(planGateOutcome(response(yes("plan_written", 0.9), yes("architect_not_stuck", 0.9), yes("plan_keeps_brief", 0.9))), { outcome: "approve" });
  assert.deepEqual(planGateOutcome(response(yes("plan_written", 0.89), yes("architect_not_stuck", 0.95), yes("plan_keeps_brief", 0.95))), {
    outcome: "owner", reasons: ["plan_written: yes, 0.89 (uncertain)"],
  });
  assert.deepEqual(planGateOutcome(response(yes("plan_written", 0.97), yes("architect_not_stuck", 0.03), yes("plan_keeps_brief", 0.95))), {
    outcome: "owner", reasons: ["architect_not_stuck: no, 0.97 (problem)"],
  });
  assert.deepEqual(planGateOutcome(response(refused("plan_written"))), {
    outcome: "owner", reasons: ["plan_written: unknown (refusal)", "architect_not_stuck: unknown (missing)", "plan_keeps_brief: unknown (missing)"],
  });
});

// The P2 triage's options, in this order and with this wording.
const bookQuestion = predicate("no_book_change", "Do the merged pull requests add, remove or reshape nothing on the Book map? The Book map is the context map of the project: its parts, their connections, the outside services, the main flows, the boundaries, and what users see. Answer yes when nothing of these changes, for example a telemetry signal, a refactor inside a module, or tuning. Answer no when a part, connection, outside service, main flow, boundary, or something that users see is added, removed or reshaped.");

test("the Book check request: one predicate on the merged pull requests", async () => {
  const { bookCheckRequest } = await judgments();
  const prs = [{ number: 1499, title: "feat(ui): tokens", body: "ST-1 of #1487" }, { number: 1503, title: "docs(book): rules", body: "z".repeat(12_001) }];
  assert.deepEqual(bookCheckRequest(prs), {
    model, questions: [bookQuestion],
    input: `The merged pull requests of the issue:\n\nPull request #1499: feat(ui): tokens\n\nST-1 of #1487\n\n---\n\nPull request #1503: docs(book): rules\n\n${"z".repeat(12_000)}`,
  });
});

test("the Book check outcome: no change at a sure yes, a change at a sure no", async () => {
  const { bookCheckOutcome } = await judgments();
  assert.deepEqual(bookCheckOutcome(response(yes("no_book_change", 0.9))), { outcome: "no-change" });
  assert.deepEqual(bookCheckOutcome(response(yes("no_book_change", 0.98))), { outcome: "no-change" });
  assert.deepEqual(bookCheckOutcome(response(yes("no_book_change", 0.1))), { outcome: "change" });
  assert.deepEqual(bookCheckOutcome(response(yes("no_book_change", 0.89))), { outcome: "owner", reasons: ["no_book_change: yes, 0.89 (uncertain)"] });
  assert.deepEqual(bookCheckOutcome(response(yes("no_book_change", 0.11))), { outcome: "owner", reasons: ["no_book_change: no, 0.89 (uncertain)"] });
});

test("the flow's Book check: no change only at a sure yes", async () => {
  const { bookNoChange } = await judgments();
  const { normalizeAnswers } = await import("../src/judgment.ts");
  const answers = (probability: number) => normalizeAnswers(response(yes("no_book_change", probability)), [bookQuestion])!;
  assert.equal(bookNoChange(answers(0.9)), true);
  assert.equal(bookNoChange(answers(0.89)), false);
  assert.equal(bookNoChange(answers(0.04)), false);
  assert.equal(bookNoChange({}), false);
});

const agentOptions = [
  ["on-task", "The agent works on its task and makes progress."],
  ["hanging", "The agent waits for something that does not come, or repeats the same step with no progress."],
  ["drifting", "The agent works on something that is not its task, or asks a question that needs a person."],
  ["finished", "The agent says that its task is done, or it gave its final result."],
] as const;

test("the agent check request: one choice on the last 40 timeline lines", async () => {
  const { agentCheckRequest } = await judgments();
  const timeline = Array.from({ length: 45 }, (_, index) => `line ${index + 1}`);
  assert.deepEqual(agentCheckRequest({ role: "Worker", task: "ST-2 of #1487", timeline }), {
    model, input: `The end of the agent log:\n\n${timeline.slice(5).join("\n")}`,
    questions: [choice("agent_state", "What is the state of this Worker agent? Its task: ST-2 of #1487. Read the end of its log in the input.", agentOptions)],
  });
  assert.equal(agentCheckRequest({ role: "Worker", task: "ST-2", timeline: ["only"] }).input, "The end of the agent log:\n\nonly");
});

test("the agent check outcome: the state at 0.9 or more", async () => {
  const { agentCheckOutcome } = await judgments();
  for (const [state] of agentOptions) assert.deepEqual(agentCheckOutcome(response(chose("agent_state", state, 0.9))), { outcome: state });
  assert.deepEqual(agentCheckOutcome(response(chose("agent_state", "hanging", 0.99))), { outcome: "hanging" });
  assert.deepEqual(agentCheckOutcome(response(chose("agent_state", "hanging", 0.89))), { outcome: "owner", reasons: ["agent_state: hanging, 0.89 (uncertain)"] });
  assert.deepEqual(agentCheckOutcome(response()), { outcome: "owner", reasons: ["agent_state: unknown (missing)"] });
});
