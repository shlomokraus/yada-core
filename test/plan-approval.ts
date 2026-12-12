import assert from "node:assert/strict";
import test from "node:test";
import { planGateQuestions, planGateRequest, specQuestions, specRequest } from "../src/hub-judgments.ts";
import { hubRuleset, judgmentBlock, judgmentId, judgmentRecord } from "../src/judgment.ts";
import { questionBody, questionId } from "../src/questions.ts";
import { flow, posted, url, specBody, pm, spec, architect, plan, productKey, architectKey, digest, specSubject, planRuleset, planSubject, issue, sure, judged, record, facts, issueBrief, commandOf, skipPm, keeps } from "./flow-facts.ts";

// Run these decisions on synthetic input or a recorded brief and plan.
export function checkPlanApproval(brief: string, proposalText: string) {
  const split = brief.indexOf("\n\n");
  const admission = { title: brief.slice(0, split), text: brief.slice(split + 2) };
  const proposal = posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:30:00Z", proposalText);
  const subject = { ...planSubject, digest: digest(proposalText) };

  // T2: the judgment that answers no for the brief and plan asks the owner, and the owner's retry gives the Architect the judgment.
  test("a plan that drops an item of the brief goes to the owner, and the retry gives @architect the judgment's answers", async () => {
    const { flowStep } = await flow();
    const base = [architect, proposal];
    const given = { route: skipPm, record: admission };
    assert.deepEqual(flowStep(facts(base, given)), {
      action: { type: "Judge", id: judgmentId(architectKey, planRuleset), subject: subject, body: planGateRequest(brief, proposalText) },
    });
    const answers = keeps(0.03);
    const judgment = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", subject, answers);
    const recorded = judgmentRecord({ id: judgmentId(architectKey, planRuleset), url: url("IC_plan_judgment"), ruleset: planRuleset, createdAt: "2026-10-26T10:40:00Z", answers }, planGateQuestions);
    const block = judgmentBlock(recorded, planGateQuestions);
    assert.match(block, /^- plan_keeps_brief: no, 0\.97 \(problem\)$/m);
    const id = questionId(architectKey, "approval");
    const body = questionBody({
      kind: "approval", operationId: architectKey, owner: "alice", role: "Architect", resultUrl: url("issuecomment-4002"), reason: "", roleQuestions: [],
      approveEffect: "add agent:approved and start the Worker.", judgment: { result: "problems", block, mockups: false },
    });
    // The step is the owner's question, not the label.
    assert.deepEqual(flowStep(facts([...base, judgment], given)), { action: { type: "Question", id, kind: "approval", operationId: architectKey, body } });
    const asked = posted("IC_question", "example-author[bot]", "2026-10-26T10:45:00Z", body);
    assert.deepEqual(flowStep(facts([...base, judgment, asked], given)), { waits: `Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
    // The retry's command holds the answer's relay, a blank line, and the judgment block. Its key does not change.
    const retry = posted("IC_retry", "alice", "2026-10-26T10:50:00Z", `yada ${id} retry`);
    const key = `architect@${id}`;
    const relay = [`alice answered question ${id} with retry on 2026-10-26T10:50:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`, "", block];
    assert.deepEqual(flowStep(facts([...base, judgment, asked, retry], given)), {
      action: { type: "Command", role: "Architect", key, body: commandOf("@architect", key, relay, issueBrief) },
    });
    // The owner's approve answer adds the label, as before.
    const approve = posted("IC_approve", "alice", "2026-10-26T10:50:00Z", `yada ${id} approve`);
    assert.deepEqual(flowStep(facts([...base, judgment, asked, approve], given)), { action: { type: "Label", label: "agent:approved" } });
  });

  // T3 in the flow: plan_keeps_brief at 0.90 or more with two sure yes answers adds the label. 0.89 asks the owner.
  test("a sure yes of plan_keeps_brief approves the plan, and an uncertain one asks the owner", async () => {
    const { flowStep } = await flow();
    const given = { route: skipPm, record: admission };
    for (const probability of [0.95, 0.9]) {
      const judgment = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", subject, keeps(probability));
      assert.deepEqual(flowStep(facts([architect, proposal, judgment], given)), { action: { type: "Label", label: "agent:approved" } }, String(probability));
    }
    const judgment = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", subject, keeps(0.89));
    const step = flowStep(facts([architect, proposal, judgment], given));
    assert.ok("action" in step && step.action.type === "Question" && step.action.kind === "approval");
    assert.match(step.action.body, /^- plan_keeps_brief: yes, 0\.89 \(uncertain\)$/m);
  });

  // T5: each gate accepts only its own ruleset. A v3 record of a plan does not count, and the gate judges again under v4.
  test("the plan gate ignores a v3 judgment and judges under v4, and the spec gate keeps v3", async () => {
    const { flowStep } = await flow();
    const given = { route: skipPm, record: admission };
    const v3 = judged("IC_plan_v3", "2026-10-26T10:40:00Z", { ...subject, ruleset: hubRuleset }, keeps(0.98));
    assert.deepEqual(flowStep(facts([architect, proposal, v3], given)), {
      action: { type: "Judge", id: judgmentId(architectKey, planRuleset), subject: subject, body: planGateRequest(brief, proposalText) },
    });
    // A v4 record of the spec does not count for the spec gate, and a v3 one does.
    const specV4 = judged("IC_spec_v4", "2026-10-26T09:40:00Z", { ...specSubject, ruleset: planRuleset }, sure(specQuestions));
    assert.deepEqual(flowStep(facts([pm, spec, specV4])), { action: { type: "Judge", id: judgmentId(productKey, hubRuleset), subject: specSubject, body: specRequest(issue, specBody())! } });
    const specV3 = judged("IC_spec_v3", "2026-10-26T09:40:00Z", specSubject, sure(specQuestions));
    assert.deepEqual(flowStep(facts([pm, spec, specV3])), { action: { type: "Label", label: "agent:spec-approved" } });
  });
}
