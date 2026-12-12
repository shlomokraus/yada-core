import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { roleEvents } from "../src/events.ts";
import type { EventPullRequest, RoleFacts } from "../src/events.ts";
import type { IssueComment } from "../src/github.ts";
import { bookQuestion, planGateQuestions, planGateRequest, specQuestions, specRequest } from "../src/hub-judgments.ts";
import { hubRuleset, judgmentBlock, judgmentBody, judgmentId, judgmentRecord } from "../src/judgment.ts";
import type { AgentState, CreationReceipt } from "../src/paseo.ts";
import { admissionComments } from "../src/admission.ts";
import { questionBody, questionId } from "../src/questions.ts";
import type { QuestionFacts } from "../src/questions.ts";
import { derivedAgentId } from "../src/request.ts";
import { roleKey } from "../src/role-start.ts";
import { checkPlanApproval } from "./plan-approval.ts";
import { flow, repository, logins, rule, admittedAt, now, issueUrl, doneEffect, posted, url, specBody, planBody, pm, spec, architect, plan, productKey, architectKey, digest, specSubject, planRuleset, planSubject, issue, issueText, sure, judged, labeled, record, facts, marker, open, issueBrief, specBrief, planBrief, commandOf, skipPm, keeps } from "./flow-facts.ts";

test("an admitted issue without a command gets @pm, or @architect when its labels at the admission skip Product, keyed by its admission", async () => {
  const { flowStep } = await flow();
  const key = "pm@admission-2026-10-26T09:00:00Z";
  assert.deepEqual(flowStep(facts([])), { action: { type: "Command", role: "Product", key, body: commandOf("@pm", key, [], issueBrief) } });
  const bug = "architect@admission-2026-10-26T09:00:00Z";
  assert.deepEqual(flowStep(facts([], { route: { product: false, architect: true } })), { action: { type: "Command", role: "Architect", key: bug, body: commandOf("@architect", bug, [], issueBrief) } });
  // A command before the admission does not count. A comment that only mentions a command is no command.
  const before = posted("IC_before", "alice", "2026-10-26T08:00:00Z", "@pm please");
  const mention = posted("IC_mention", "alice", "2026-10-26T09:10:00Z", "Please run @pm");
  assert.deepEqual(flowStep(facts([before, mention])), flowStep(facts([])));
  // Unknown labels at the admission give no route.
  const reason = "Issue example/one#1 has more than 50 labels or more than 100 label changes. Its labels at the admission are unknown.";
  assert.deepEqual(flowStep(facts([], { route: { reason } })), { waits: reason });
  // The issue text at the admission comes from the admission record, and a record without it waits with the reason.
  assert.deepEqual(flowStep(facts([], { record: { title: null, text: null } })),
    { waits: `The text of issue #1 at its admission of 2026-10-26T09:00:00Z is unknown: The admission record ${url("IC_record")} holds no text.` });
});

test("an admitted issue without its admission record gets one comment of the record as its one write, from its current labels and text at the pass time, and none once the record exists", async () => {
  const { flowStep } = await flow();
  const head = (values: Partial<Parameters<typeof admissionComments>[0]> = {}) =>
    admissionComments({ at: now, labels: [], title: "One", text: "Body of one", ...values }).at(-1)!.body;
  // The head is the one write, before any command, at the pass time.
  assert.deepEqual(flowStep(facts([], { record: false })), { action: { type: "Admission", id: "head", at: now, body: head() } });
  // Only the route labels of the current labels count. Unknown labels give null, and no wait.
  assert.deepEqual(flowStep(facts([], { record: false, issueLabels: ["skip-pm", "enhancement"] })),
    { action: { type: "Admission", id: "head", at: now, body: head({ labels: ["skip-pm"] }) } });
  assert.deepEqual(flowStep(facts([], { record: false, issueLabels: null })), { action: { type: "Admission", id: "head", at: now, body: head({ labels: null }) } });
  // An issue in its flow gets the record first too: here, before the spec gate's judgment.
  assert.deepEqual(flowStep(facts([pm, spec], { record: false })), { action: { type: "Admission", id: "head", at: now, body: head() } });
  // A long text gets its parts first, one for each pass.
  const long = facts([], { record: false });
  const body = "x".repeat(130_000);
  const [part2] = admissionComments({ at: now, labels: [], title: "One", text: body });
  assert.deepEqual(flowStep({ ...long, facts: { ...long.facts, issue: { ...long.facts.issue, body } } }), { action: { type: "Admission", id: part2.id, at: now, body: part2.body } });
  // With the record, the flow goes on.
  assert.equal((flowStep(facts([pm, spec])) as { action: { type: string } }).action.type, "Judge");
  // A record by another account is no record.
  const forged = { ...facts([], { record: false }) };
  const foreign = { id: "IC_x", url: url("IC_x"), body: head(), createdAt: now, author: "mallory", editor: null, lastEditedAt: null };
  assert.equal((flowStep({ ...forged, comments: [foreign] }) as { action: { type: string } }).action.type, "Admission");
});

// A command comment names its brief in one line and quotes none of its text (Book chapter 22, "Briefs"): YADA gives the text to the agent
// in its first message or its message (Book chapter 18). Only new text, such as an answer, is quoted.
test("a command comment names its brief in one line and does not quote the brief's text", async () => {
  const { flowStep } = await flow();
  const step = flowStep(facts([], { record: { title: "A long title", text: "A long body\nwith a second line." } }));
  assert.ok("action" in step && step.action.type === "Command");
  const body = (step as { action: { body: string } }).action.body;
  assert.deepEqual(body.split("\n").filter((line) => line.startsWith("Brief:")), ["Brief: the text of issue #1 at its admission of 2026-10-26T09:00:00Z."]);
  for (const text of ["A long title", "A long body", "with a second line."]) assert.ok(!body.includes(text), text);
  assert.ok(!body.split("\n").some((line) => line.startsWith(">")));
});

test("the newest command decides: a command posted but not started, a running run, and an unknown state wait, also for the owner's own command", async () => {
  const { flowStep } = await flow();
  for (const [state, text] of [["waiting", "has not started yet."], ["running", "runs."], ["unknown", "has an unknown state."]] as const) {
    assert.deepEqual(flowStep(facts([pm], { runs: { IC_pm: state } })), { waits: `The Product run of ${url("IC_pm")} ${text}` }, state);
  }
  assert.deepEqual(flowStep(facts([pm], { runs: {} })), { waits: `The Product run of ${url("IC_pm")} has an unknown state.` });
  // The owner posted @architect by hand after the spec: YADA posts no command of its own for the spec, and waits for that run.
  const own = posted("IC_own", "alice", "2026-10-26T09:45:00Z", "@architect go ahead");
  assert.deepEqual(flowStep(facts([pm, spec, own], { runs: { IC_pm: "ended", IC_own: "running" } })), { waits: `The Architect run of ${url("IC_own")} runs.` });
  // A Worker's command leads to the delivery of the newest plan. Without a plan it waits.
  const worker = posted("IC_work", "alice", "2026-10-26T11:00:00Z", "@worker");
  assert.deepEqual(flowStep(facts([pm, spec, worker])), { waits: `The Worker command ${url("IC_work")} follows no plan of an Architect run.` });
});

test("the spec gate judges a spec once, and a spec with mockups asks the owner", async () => {
  const { flowStep } = await flow();
  assert.deepEqual(flowStep(facts([pm, spec])), {
    action: { type: "Judge", id: judgmentId(productKey, hubRuleset), subject: specSubject, body: specRequest(issue, specBody())! },
  });
  // An idle run with its spec has ended: it is judged.
  assert.deepEqual(flowStep(facts([pm, spec], { runs: { IC_pm: "idle" } })), flowStep(facts([pm, spec])));
  const mockups = posted("IC_spec", "example-reviewer[bot]", "2026-10-26T09:30:00Z", specBody(3, "**Mockups:** https://github.test/mockups"));
  assert.deepEqual(flowStep(facts([pm, mockups])), {
    action: {
      type: "Question", id: questionId(productKey, "review"), kind: "review", operationId: productKey,
      body: questionBody({
        kind: "review", operationId: productKey, owner: "alice", role: "Product", resultUrl: url("IC_spec"), reason: "", roleQuestions: [],
        approveEffect: "add agent:spec-approved and start the Architect.",
      }),
    },
  });
});

test("the verification gate ignores an older Hub judgment and sends reported mockups to the owner", async () => {
  const { flowStep } = await flow();
  const old = posted("IC_old", "example-author[bot]", "2026-10-26T09:40:00Z", judgmentBody({
    ...specSubject, ruleset: "yada.judgment.v2", answers: sure(specQuestions),
  }));
  assert.deepEqual(flowStep(facts([pm, spec, old])), {
    action: { type: "Judge", id: judgmentId(productKey, hubRuleset), subject: specSubject, body: specRequest(issue, specBody())! },
  });
  const mockups = judged("IC_mockups", "2026-10-26T09:40:00Z", specSubject,
    sure(specQuestions, () => 0.98));
  const step = flowStep(facts([pm, spec, mockups]));
  assert(step.action?.type === "Question");
  assert.equal(step.action.kind, "review");
  assert.match(step.action.body, /spec_has_mockups: yes, 0\.98 \(problem\)/);
});

test("an approving judgment adds agent:spec-approved, and the label then gives @architect with the relay of the owner's standing rule", async () => {
  const { flowStep } = await flow();
  const judgment = judged("IC_judgment", "2026-10-26T09:40:00Z", specSubject, sure(specQuestions));
  // Judged but not acted on: the label comes first.
  assert.deepEqual(flowStep(facts([pm, spec, judgment])), { action: { type: "Label", label: "agent:spec-approved" } });
  // The label was added, and the command was not posted yet.
  const label = [labeled("agent:spec-approved", "2026-10-26T09:41:00Z")];
  const key = "architect@spec-r3";
  assert.deepEqual(flowStep(facts([pm, spec, judgment], { labels: label })), {
    action: {
      type: "Command", role: "Architect", key,
      body: [
        "@architect",
        "🤖 **YADA**",
        "",
        `YADA added the label agent:spec-approved for spec revision 3 (${url("IC_spec")}): the Decisions API approved it in ${url("IC_judgment")}, under alice's standing decision of 2026-10-20T09:00:00Z:`,
        "",
        "> YADA may approve a spec or a plan for me when the Decisions API approves every answer.",
        "> It quotes this rule.",
        "",
        ...specBrief,
        "",
        marker(key),
      ].join("\n"),
    },
  });
  // The command is posted: its event moves the flow to the Architect's run.
  const command = posted("IC_arch", "example-author[bot]", "2026-10-26T09:42:00Z", `@architect\n🤖 **YADA**\n\n${marker(key)}`);
  assert.deepEqual(flowStep(facts([pm, spec, judgment, command], { labels: label, runs: { IC_pm: "ended", IC_arch: "waiting" } })),
    { waits: `The Architect run of ${url("IC_arch")} has not started yet.` });
});

test("the relay of the owner's standing rule links the rule's decision when the rule has a url", async () => {
  const { flowStep } = await flow();
  const judgment = judged("IC_judgment", "2026-10-26T09:40:00Z", specSubject, sure(specQuestions));
  const linked = { ...rule, url: "https://github.test/issues/43#issuecomment-1" };
  const key = "architect@spec-r3";
  assert.deepEqual(flowStep(facts([pm, spec, judgment], { labels: [labeled("agent:spec-approved", "2026-10-26T09:41:00Z")], rule: linked })), {
    action: {
      type: "Command", role: "Architect", key,
      body: [
        "@architect",
        "🤖 **YADA**",
        "",
        `YADA added the label agent:spec-approved for spec revision 3 (${url("IC_spec")}): the Decisions API approved it in ${url("IC_judgment")}, under alice's standing decision of 2026-10-20T09:00:00Z (https://github.test/issues/43#issuecomment-1):`,
        "",
        "> YADA may approve a spec or a plan for me when the Decisions API approves every answer.",
        "> It quotes this rule.",
        "",
        ...specBrief,
        "",
        marker(key),
      ].join("\n"),
    },
  });
});

test("a judgment with problems asks the owner with its lines; approve adds the label and relays the answer word for word, and retry runs @pm again with it", async () => {
  const { flowStep } = await flow();
  const answers = sure(specQuestions, (name) => name === "product_not_stuck" ? 0.05 : name === "spec_has_mockups" ? 0.02 : 0.98);
  const judgment = judged("IC_judgment", "2026-10-26T09:40:00Z", specSubject, answers);
  const record = judgmentRecord({ id: judgmentId(productKey, hubRuleset), url: url("IC_judgment"), ruleset: "yada.judgment.v3", createdAt: "2026-10-26T09:40:00Z", answers }, specQuestions);
  const id = questionId(productKey, "review");
  const body = questionBody({
    kind: "review", operationId: productKey, owner: "alice", role: "Product", resultUrl: url("IC_spec"), reason: "", roleQuestions: [],
    approveEffect: "add agent:spec-approved and start the Architect.", judgment: { result: "problems", block: judgmentBlock(record, specQuestions), mockups: false },
  });
  assert.deepEqual(flowStep(facts([pm, spec, judgment])), { action: { type: "Question", id, kind: "review", operationId: productKey, body } });
  assert.match(body, /^- product_not_stuck: no, 0\.95 \(problem\)$/m);
  assert.doesNotMatch(body, /Scope revision/);

  const asked = posted("IC_question", "example-author[bot]", "2026-10-26T09:41:00Z", body);
  assert.deepEqual(flowStep(facts([pm, spec, judgment, asked])), { waits: `Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });

  const approve = posted("IC_approve", "alice", "2026-10-26T10:00:00Z", `yada ${id} approve\nThe criteria are fine.`);
  assert.deepEqual(flowStep(facts([pm, spec, judgment, asked, approve])), { action: { type: "Label", label: "agent:spec-approved" } });
  const label = [labeled("agent:spec-approved", "2026-10-26T10:01:00Z")];
  assert.deepEqual(flowStep(facts([pm, spec, judgment, asked, approve], { labels: label })), {
    action: {
      type: "Command", role: "Architect", key: "architect@spec-r3",
      body: [
        "@architect", "🤖 **YADA**", "",
        `YADA added the label agent:spec-approved for spec revision 3 (${url("IC_spec")}) on alice's answer of 2026-10-26T10:00:00Z (${url("IC_approve")}):`,
        "", `> yada ${id} approve`, "> The criteria are fine.", "", ...specBrief, "", marker("architect@spec-r3"),
      ].join("\n"),
    },
  });

  const retry = posted("IC_retry", "alice", "2026-10-26T10:00:00Z", `yada ${id} retry\nMake AC-1 testable.\n\nKeep the rest.`);
  const key = `pm@${id}`;
  assert.deepEqual(flowStep(facts([pm, spec, judgment, asked, retry])), {
    action: {
      type: "Command", role: "Product", key,
      body: [
        "@pm", "🤖 **YADA**", "", `alice answered question ${id} with retry on 2026-10-26T10:00:00Z (${url("IC_retry")}):`,
        "", `> yada ${id} retry`, "> Make AC-1 testable.", ">", "> Keep the rest.", "", ...issueBrief, "", marker(key),
      ].join("\n"),
    },
  });
});

test("an approval label counts only when added after the spec by the owner or the author app; the owner's own label needs no relay", async () => {
  const { flowStep, labelState } = await flow();
  const judgment = judged("IC_judgment", "2026-10-26T09:40:00Z", specSubject, sure(specQuestions));
  const reason = `The label agent:spec-approved does not count for ${url("IC_spec")}: it was added before it, or by another account, or GitHub does not show the event that added it. Remove it so that YADA can add it.`;
  for (const label of [labeled("agent:spec-approved", "2026-10-26T09:20:00Z", "alice"), labeled("agent:spec-approved", "2026-10-26T09:50:00Z", "mallory")]) {
    assert.deepEqual(flowStep(facts([pm, spec, judgment], { labels: [label] })), { waits: reason });
  }
  // The author app's label before the spec counts only with YADA's passed judgment of that spec (#430).
  assert.deepEqual(flowStep(facts([pm, spec], { labels: [labeled("agent:spec-approved", "2026-10-26T09:20:00Z")] })), { waits: reason });
  // A label removed after it was added is absent.
  const removed = [labeled("agent:spec-approved", "2026-10-26T09:41:00Z"), labeled("agent:spec-approved", "2026-10-26T09:42:00Z", "alice", false)];
  assert.deepEqual(flowStep(facts([pm, spec, judgment], { labels: removed })), { action: { type: "Label", label: "agent:spec-approved" } });
  // The owner added the label: no judgment is needed, and the command carries no relay.
  const own = [labeled("agent:spec-approved", "2026-10-26T09:50:00Z", "alice")];
  assert.deepEqual(flowStep(facts([pm, spec], { labels: own })), {
    action: { type: "Command", role: "Architect", key: "architect@spec-r3", body: commandOf("@architect", "architect@spec-r3", [], specBrief) },
  });
  assert.deepEqual(labelState([], [], "agent:approved", "2026-10-26T09:00:00Z", ["alice"]), { state: "absent" });
  assert.deepEqual(labelState(own, ["agent:spec-approved"], "agent:spec-approved", "2026-10-26T09:50:00Z", ["alice"]), { state: "stale" });
  assert.deepEqual(labelState(own, ["agent:spec-approved"], "agent:spec-approved", "2026-10-26T09:49:59Z", ["alice"]), { state: "fresh", actor: "alice" });
});

test("an approval label counts only while the issue has it now: a late or missing label event, or a removed label, never approves", async () => {
  const { flowStep, labelState, approvedRoles } = await flow();
  const judgment = judged("IC_judgment", "2026-10-26T09:40:00Z", specSubject, sure(specQuestions));
  const fresh = labeled("agent:spec-approved", "2026-10-26T09:41:00Z");
  // The approval of the earlier test: the Architect's command with the relay.
  const approved = flowStep(facts([pm, spec, judgment], { labels: [fresh] }));
  assert.equal("action" in approved && approved.action.type === "Command" && approved.action.key, "architect@spec-r3");
  const stale = { waits: `The label agent:spec-approved does not count for ${url("IC_spec")}: it was added before it, or by another account, or GitHub does not show the event that added it. Remove it so that YADA can add it.` };
  const step = (labels: readonly Label[], issueLabels: readonly string[] | null) => flowStep(facts([pm, spec, judgment], { labels, issueLabels }));
  assert.deepEqual(step([fresh], ["agent:spec-approved"]), approved);
  // The label is on the issue, but GitHub does not show its event yet, or its newest event is an older removal: it does not count.
  assert.deepEqual(step([], ["agent:spec-approved"]), stale);
  assert.deepEqual(step([fresh, labeled("agent:spec-approved", "2026-10-26T09:42:00Z", "example-author[bot]", false)], ["agent:spec-approved"]), stale);
  // A fresh event of a label that the issue no longer has: the label is absent, and the passed judgment adds it again.
  assert.deepEqual(step([fresh], []), { action: { type: "Label", label: "agent:spec-approved" } });
  assert.deepEqual(approvedRoles(facts([pm, spec], { labels: [fresh], issueLabels: [] })), []);
  // Unknown current labels never approve, and the issue waits.
  assert.deepEqual(step([fresh], null), { waits: "The labels of issue #1 are unknown, so the label agent:spec-approved does not count yet." });
  assert.deepEqual(approvedRoles(facts([pm, spec], { labels: [fresh], issueLabels: null })), []);
  // Once GitHub shows the event, the next pass approves.
  assert.deepEqual(step([fresh], ["agent:spec-approved"]), approved);
  assert.deepEqual(labelState([fresh], [], "agent:spec-approved", "2026-10-26T09:00:00Z", ["example-author[bot]"]), { state: "absent" });
  assert.deepEqual(labelState([], ["agent:spec-approved"], "agent:spec-approved", "2026-10-26T09:00:00Z", ["example-author[bot]"]), { state: "stale" });
  assert.deepEqual(labelState([fresh], null, "agent:spec-approved", "2026-10-26T09:00:00Z", ["example-author[bot]"]), { state: "unknown" });
});

test("YADA's own approval label counts after its passed judgment of the same plan or spec, also when GitHub gives the output a later time (#430)", async () => {
  const { flowStep, approvedRoles } = await flow();
  // GitHub gives the plan a time after YADA's judgment of it and after YADA's label (WIDGET #2066).
  const late = posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:50:00Z", planBody());
  const base = [pm, spec, architect, late];
  const judgment = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", planSubject, sure(planGateQuestions));
  const specLabel = labeled("agent:spec-approved", "2026-10-26T09:41:00Z");
  const labels = [specLabel, labeled("agent:approved", "2026-10-26T10:41:00Z")];
  const step = flowStep(facts([...base, judgment], { labels, pulls: { 1: [] }, states: { 1: open } }));
  assert.ok("action" in step && step.action.type === "Command", JSON.stringify(step));
  assert.equal(step.action.key, "worker-ST-1@plan-r2");
  assert.ok(step.action.body.endsWith(`\n\n${planBrief(1)[0]}\n\n${marker("worker-ST-1@plan-r2")}`));
  assert.deepEqual(approvedRoles(facts([...base, judgment], { labels })), ["Product", "Architect"]);
  // The spec gate too: YADA's label after its passed judgment of the spec starts the Architect.
  const lateSpec = posted("IC_spec", "example-reviewer[bot]", "2026-10-26T09:50:00Z", specBody());
  const specJudgment = judged("IC_judgment", "2026-10-26T09:40:00Z", specSubject, sure(specQuestions));
  const started = flowStep(facts([pm, lateSpec, specJudgment], { labels: [specLabel] }));
  assert.equal("action" in started && started.action.type === "Command" && started.action.key, "architect@spec-r3");
  const stale = { waits: `The label agent:approved does not count for ${url("issuecomment-4002")}: it was added before it, or by another account, or GitHub does not show the event that added it. Remove it so that YADA can add it.` };
  // Without YADA's passed judgment of this plan, YADA's early label still does not count: a judgment that did not pass, or one of
  // another digest.
  const doubted = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", planSubject, sure(planGateQuestions, () => 0.04));
  const other = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", { ...planSubject, digest: digest(planBody(1)) }, sure(planGateQuestions));
  for (const judgedPlan of [doubted, other]) assert.deepEqual(flowStep(facts([...base, judgedPlan], { labels })), stale);
  assert.deepEqual(flowStep(facts(base, { labels })), stale);
  // A label that a person added before the output does not count, also after YADA's passed judgment.
  const person = [specLabel, labeled("agent:approved", "2026-10-26T10:41:00Z", "alice")];
  assert.deepEqual(flowStep(facts([...base, judgment], { labels: person })), stale);
  assert.deepEqual(approvedRoles(facts([...base, judgment], { labels: person })), ["Product"]);
  // A removal is the label's newest event: the label is absent, and the passed judgment adds it again.
  const removed = [...labels, labeled("agent:approved", "2026-10-26T10:42:00Z", "alice", false)];
  assert.deepEqual(flowStep(facts([...base, judgment], { labels: removed })), { action: { type: "Label", label: "agent:approved" } });
});

test("YADA's own approval label counts after its passed judgment of the same plan under an older ruleset (#441)", async () => {
  const { flowStep, approvedRoles } = await flow();
  // YADA judged the plan with ruleset v3 and added its label. GitHub gives the plan a later time, and the plan gate now uses v4 (WIDGET #2066).
  const late = posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:50:00Z", planBody());
  const base = [pm, spec, architect, late];
  const older = { ...planSubject, ruleset: hubRuleset };
  const judgment = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", older, sure(planGateQuestions.slice(0, -1)));
  const labels = [labeled("agent:spec-approved", "2026-10-26T09:41:00Z"), labeled("agent:approved", "2026-10-26T10:41:00Z")];
  const step = flowStep(facts([...base, judgment], { labels, pulls: { 1: [] }, states: { 1: open } }));
  assert.ok("action" in step && step.action.type === "Command", JSON.stringify(step));
  assert.equal(step.action.key, "worker-ST-1@plan-r2");
  // The first Worker command relays the rule with the older judgment's comment.
  assert.equal(step.action.body, [
    "@worker ST-1", "🤖 **YADA**", "",
    `YADA added the label agent:approved for plan revision 2 (${url("issuecomment-4002")}): the Decisions API approved it in ${url("IC_plan_judgment")}, under alice's standing decision of 2026-10-20T09:00:00Z:`,
    "", "> YADA may approve a spec or a plan for me when the Decisions API approves every answer.", "> It quotes this rule.", "", ...planBrief(1), "", marker("worker-ST-1@plan-r2"),
  ].join("\n"));
  assert.deepEqual(approvedRoles(facts([...base, judgment], { labels })), ["Product", "Architect"]);
  // The spec gate too: YADA's label after its passed judgment of the spec under an older ruleset starts the Architect with the relay.
  const lateSpec = posted("IC_spec", "example-reviewer[bot]", "2026-10-26T09:50:00Z", specBody());
  const specJudgment = judged("IC_judgment", "2026-10-26T09:40:00Z", { ...specSubject, ruleset: "yada.judgment.v2" }, sure(specQuestions));
  const started = flowStep(facts([pm, lateSpec, specJudgment], { labels: [labeled("agent:spec-approved", "2026-10-26T09:41:00Z")] }));
  assert.ok("action" in started && started.action.type === "Command", JSON.stringify(started));
  assert.equal(started.action.key, "architect@spec-r3");
  assert.ok(started.action.body.includes(
    `YADA added the label agent:spec-approved for spec revision 3 (${url("IC_spec")}): the Decisions API approved it in ${url("IC_judgment")}, under alice's standing decision of 2026-10-20T09:00:00Z:`,
  ), started.action.body);
  const stale = { waits: `The label agent:approved does not count for ${url("issuecomment-4002")}: it was added before it, or by another account, or GitHub does not show the event that added it. Remove it so that YADA can add it.` };
  // An older judgment that did not pass, or one of another digest or result comment, does not make the label count.
  const doubted = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", older, sure(planGateQuestions.slice(0, -1), () => 0.04));
  const refused = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", older, { ...sure(planGateQuestions.slice(0, -1)), [planGateQuestions[0].name]: { type: "refusal" } });
  const other = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", { ...older, digest: digest(planBody(1)) }, sure(planGateQuestions));
  const elsewhere = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", { ...older, resultUrl: url("issuecomment-4001") }, sure(planGateQuestions));
  for (const judgedPlan of [doubted, refused, other, elsewhere]) assert.deepEqual(flowStep(facts([...base, judgedPlan], { labels })), stale);
  // A label that a person added before the plan still does not count.
  const person = [labels[0], labeled("agent:approved", "2026-10-26T10:41:00Z", "alice")];
  assert.deepEqual(flowStep(facts([...base, judgment], { labels: person })), stale);
  assert.deepEqual(approvedRoles(facts([...base, judgment], { labels: person })), ["Product"]);
});

test("a failed judgment call waits, and asks the owner with the judgment unavailable when it is permanent or an hour after the spec", async () => {
  const { flowStep } = await flow();
  const transient = { reason: "The Decisions API returned HTTP 503.", permanent: false };
  assert.deepEqual(flowStep(facts([pm, spec], { judging: transient, now: "2026-10-26T09:45:00Z" })), { waits: transient.reason });
  const question = (reason: string) => ({
    action: {
      type: "Question", id: questionId(productKey, "review"), kind: "review", operationId: productKey,
      body: questionBody({
        kind: "review", operationId: productKey, owner: "alice", role: "Product", resultUrl: url("IC_spec"), reason: "", roleQuestions: [],
        approveEffect: "add agent:spec-approved and start the Architect.", judgment: { result: "unavailable", block: `Judgment: unavailable. ${reason}`, mockups: false },
      }),
    },
  });
  assert.deepEqual(flowStep(facts([pm, spec], { judging: { reason: "HTTP 422", permanent: true } })), question("HTTP 422"));
  assert.deepEqual(flowStep(facts([pm, spec], { judging: transient, now: "2026-10-26T10:29:59Z" })), { waits: transient.reason });
  assert.deepEqual(flowStep(facts([pm, spec], { judging: transient, now: "2026-10-26T10:30:00Z" })), question(transient.reason));
});

test("a run that ended without its output asks a failed question that names the role, the event, and the reply, and retry posts the command again", async () => {
  const { flowStep } = await flow();
  const reply = posted("IC_reply", "example-reviewer[bot]", "2026-10-26T09:20:00Z", "📋 **Product Manager**\nThe issue needs a decision first.");
  const id = questionId(productKey, "failed");
  const body = [
    `<!-- yada-question:v1 {"id":"${id}","operation_id":"${productKey}","kind":"failed"} -->`,
    "@alice YADA needs your decision on this issue.",
    "",
    `Question ${id}: The Product run of ${url("IC_pm")} ended without its spec. Its reply: ${url("IC_reply")}.`,
    "",
    "Reply with a new comment whose first line is one of these:",
    "",
    `- \`yada ${id} retry\`: run Product again. Lines after the first line go to the new run.`,
    "",
    "Do not edit your reply. YADA ignores edited comments.",
    "To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.",
  ].join("\n");
  assert.deepEqual(flowStep(facts([pm, reply])), { action: { type: "Question", id, kind: "failed", operationId: productKey, body } });
  const silent = flowStep(facts([pm]));
  assert.ok("action" in silent && silent.action.type === "Question");
  assert.match(silent.action.body, new RegExp(`ended without its spec\\. It left no reply\\.$`, "m"));
  // An idle run without its spec may still resume.
  assert.deepEqual(flowStep(facts([pm], { runs: { IC_pm: "idle" } })), { waits: `The Product run of ${url("IC_pm")} is idle without its spec and may resume.` });
  // The asked question waits for a valid answer.
  const asked = posted("IC_question", "example-author[bot]", "2026-10-26T09:25:00Z", body);
  assert.deepEqual(flowStep(facts([pm, reply, asked])), { waits: `Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
  const retry = posted("IC_retry", "alice", "2026-10-26T09:50:00Z", `yada ${id} retry`);
  const key = `pm@${id}`;
  assert.deepEqual(flowStep(facts([pm, reply, asked, retry])), {
    action: {
      type: "Command", role: "Product", key,
      body: commandOf("@pm", key, [`alice answered question ${id} with retry on 2026-10-26T09:50:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`], issueBrief),
    },
  });
  // An answer by another account than the project's answer login does not count.
  assert.deepEqual(flowStep(facts([pm, reply, asked, retry], { answerLogin: "bob" })), { waits: `Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
});

test("the plan gate judges a plan against the approved spec, adds agent:approved on approval, and then gives @worker with the relay", async () => {
  const { flowStep } = await flow();
  const specLabel = labeled("agent:spec-approved", "2026-10-26T09:41:00Z");
  const base = [pm, spec, architect, plan];
  assert.deepEqual(flowStep(facts(base, { labels: [specLabel] })), {
    action: { type: "Judge", id: judgmentId(architectKey, planRuleset), subject: planSubject, body: planGateRequest(specBody(), planBody()) },
  });
  // Without a Product run, as for a bug, the plan is judged against the issue text at its admission.
  assert.deepEqual(flowStep(facts([architect, plan], { route: { product: false, architect: true } })), {
    action: { type: "Judge", id: judgmentId(architectKey, planRuleset), subject: planSubject, body: planGateRequest(issueText, planBody()) },
  });
  // A spec without a counting agent:spec-approved is not the brief: the issue text is.
  assert.deepEqual(flowStep(facts(base)), {
    action: { type: "Judge", id: judgmentId(architectKey, planRuleset), subject: planSubject, body: planGateRequest(issueText, planBody()) },
  });
  const judgment = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", planSubject, sure(planGateQuestions));
  assert.deepEqual(flowStep(facts([...base, judgment], { labels: [specLabel] })), { action: { type: "Label", label: "agent:approved" } });
  const labels = [specLabel, labeled("agent:approved", "2026-10-26T10:41:00Z")];
  // The approved plan's delivery first reads the issue's subtask pull requests and its state. Then its one subtask gets @worker ST-1.
  assert.deepEqual(flowStep(facts([...base, judgment], { labels })), { reads: { pulls: [1], states: [1] } });
  assert.deepEqual(flowStep(facts([...base, judgment], { labels, pulls: { 1: [] }, states: { 1: open } })), {
    action: {
      type: "Command", role: "Worker", key: "worker-ST-1@plan-r2",
      body: [
        "@worker ST-1", "🤖 **YADA**", "",
        `YADA added the label agent:approved for plan revision 2 (${url("issuecomment-4002")}): the Decisions API approved it in ${url("IC_plan_judgment")}, under alice's standing decision of 2026-10-20T09:00:00Z:`,
        "", "> YADA may approve a spec or a plan for me when the Decisions API approves every answer.", "> It quotes this rule.", "", ...planBrief(1), "", marker("worker-ST-1@plan-r2"),
      ].join("\n"),
    },
  });
  // A judgment that did not pass asks for the owner's approval.
  const answers = sure(planGateQuestions, (name) => name === "architect_not_stuck" ? 0.6 : 0.98);
  const doubted = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", planSubject, answers);
  const record = judgmentRecord({ id: judgmentId(architectKey, planRuleset), url: url("IC_plan_judgment"), ruleset: planRuleset, createdAt: "2026-10-26T10:40:00Z", answers }, planGateQuestions);
  assert.deepEqual(flowStep(facts([...base, doubted], { labels: [specLabel] })), {
    action: {
      type: "Question", id: questionId(architectKey, "approval"), kind: "approval", operationId: architectKey,
      body: questionBody({
        kind: "approval", operationId: architectKey, owner: "alice", role: "Architect", resultUrl: url("issuecomment-4002"), reason: "", roleQuestions: [],
        approveEffect: "add agent:approved and start the Worker.", judgment: { result: "uncertain", block: judgmentBlock(record, planGateQuestions), mockups: false },
      }),
    },
  });
});

test("a quality concern does not block plan verification, but a blocked plan asks for a retry", async () => {
  const { flowStep } = await flow();
  const spec2 = posted("IC_spec", "example-reviewer[bot]", "2026-10-26T09:30:00Z", specBody(3, "- AC-2: Given a widget, when it plays, then the time shows."));
  const changed = posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:30:00Z", planBody(2, false, "\nSpec change needed: AC-2 cannot be built."));
  assert.deepEqual(flowStep(facts([pm, spec2, architect, changed])), {
    action: { type: "Judge", id: judgmentId(architectKey, planRuleset), subject: { ...planSubject, digest: digest(planBody(2, false, "\nSpec change needed: AC-2 cannot be built.")) }, body: planGateRequest(issueText, planBody(2, false, "\nSpec change needed: AC-2 cannot be built.")) },
  });
  const blocked = posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:30:00Z", planBody(2, true));
  const id = questionId(architectKey, "failed");
  const reason = `The plan ${url("issuecomment-4002")} of revision 2 is blocked. YADA does not approve a blocked plan yet: answer its blocking questions in your retry.`;
  // Even an approval label does not start the Worker for a blocked plan.
  const labels = [labeled("agent:approved", "2026-10-26T10:41:00Z", "alice")];
  assert.deepEqual(flowStep(facts([pm, spec, architect, blocked], { labels })), {
    action: {
      type: "Question", id, kind: "failed", operationId: architectKey,
      body: questionBody({ kind: "failed", operationId: architectKey, owner: "alice", role: "Architect", resultUrl: url("issuecomment-4002"), reason, roleQuestions: [] }),
    },
  });
  const asked = posted("IC_question", "example-author[bot]", "2026-10-26T10:35:00Z", "<!-- yada-question:v1 {\"id\":\"" + id + "\"} -->\nAsked.");
  const retry = posted("IC_retry", "alice", "2026-10-26T10:50:00Z", `yada ${id} retry\n1: A. 2: B.`);
  const key = `architect@${id}`;
  assert.deepEqual(flowStep(facts([pm, spec, architect, blocked, asked, retry])), {
    action: {
      type: "Command", role: "Architect", key,
      body: `@architect\n🤖 **YADA**\n\nalice answered question ${id} with retry on 2026-10-26T10:50:00Z (${url("IC_retry")}):\n\n> yada ${id} retry\n> 1: A. 2: B.\n\n${issueBrief.join("\n")}\n\n${marker(key)}`,
    },
  });
});

test("an Architect command carries the approved spec as its brief, or the admitted issue text without one", async () => {
  const { flowStep } = await flow();
  // The Architect run ended without a plan, and the owner answered retry.
  const id = questionId(architectKey, "failed");
  const asked = posted("IC_question", "example-author[bot]", "2026-10-26T10:35:00Z", `<!-- yada-question:v1 {"id":"${id}"} -->\nAsked.`);
  const retry = posted("IC_retry", "alice", "2026-10-26T10:50:00Z", `yada ${id} retry`);
  const relay = [`alice answered question ${id} with retry on 2026-10-26T10:50:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`];
  const key = `architect@${id}`;
  const expected = (brief: readonly string[]) => ({ action: { type: "Command", role: "Architect", key, body: commandOf("@architect", key, relay, brief) } });
  // The spec counts as approved while its label counts for it.
  assert.deepEqual(flowStep(facts([pm, spec, architect, asked, retry], { labels: [labeled("agent:spec-approved", "2026-10-26T09:41:00Z")] })), expected(specBrief));
  assert.deepEqual(flowStep(facts([pm, spec, architect, asked, retry], { labels: [labeled("agent:spec-approved", "2026-10-26T09:41:00Z", "mallory")] })), expected(issueBrief));
  // Without a Product run, as for skip-pm, the brief is the admitted issue text of the admission record.
  assert.deepEqual(flowStep(facts([architect, asked, retry], { route: { product: false, architect: true } })), expected(issueBrief));
  // The command names the issue text at the admission in one line and quotes none of it.
  const recorded = { title: "Two words", text: "First line.\n\n> A quote.\r\nLast line.\n" };
  const named = flowStep(facts([architect, asked, retry], { route: { product: false, architect: true }, record: recorded }));
  assert.deepEqual(named, expected(["Brief: the text of issue #1 at its admission of 2026-10-26T09:00:00Z."]));
  assert.ok(!JSON.stringify(named).includes("First line."));
});

test("a run's state comes from its lookup, the project's agents, and this pass's creation", async () => {
  const { runState } = await flow();
  const agentId = derivedAgentId(productKey);
  const receipt = (changes: Partial<CreationReceipt> = {}): CreationReceipt =>
    ({ idempotencyKey: productKey, phase: "completed", agentId, error: null, outcomeUnknown: false, ...changes });
  const agent = (changes: Partial<AgentState> = {}): AgentState => ({
    id: agentId, labels: {}, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null,
    updatedAt: "2026-10-26T11:59:00Z", createdAt: "2026-10-26T11:00:00Z", archivedAt: null, workspaceId: null, ...changes,
  });
  const idle = { status: "idle" as const, activeTurnId: null };
  const cases: [Parameters<typeof runState>, unknown][] = [
    [[null, [], agentId, now, true], "running"],
    [[null, [], agentId, now, false], "waiting"],
    [[undefined, null, agentId, now, false], "unknown"],
    [[{ reason: "timeout" }, [], agentId, now, false], "unknown"],
    [[receipt({ phase: "failed", error: "refused" }), [], agentId, now, false], { failed: "Paseo creation failed: refused" }],
    [[receipt({ phase: "failed", error: "lost", outcomeUnknown: true }), [], agentId, now, false], "unknown"],
    [[receipt({ phase: "pending" as CreationReceipt["phase"] }), [], agentId, now, false], "unknown"],
    [[receipt({ agentId: "another" }), [agent()], agentId, now, false], "unknown"],
    [[receipt(), { reason: "listing failed" }, agentId, now, false], "unknown"],
    [[receipt(), [agent()], agentId, now, false], "running"],
    [[receipt(), [], agentId, now, false], "ended"],
    [[receipt(), [agent({ ...idle, archivedAt: "2026-10-26T11:58:00Z" })], agentId, now, false], "ended"],
    [[receipt(), [agent(idle)], agentId, now, false], "idle"],
    // An agent idle for 30 minutes may still wait for its background job (#493); past the 45 minutes of the idle grace its run ended.
    [[receipt(), [agent({ ...idle, updatedAt: "2026-10-26T11:30:00Z" })], agentId, now, false], "idle"],
    [[receipt(), [agent({ ...idle, updatedAt: "2026-10-26T11:15:00.001Z" })], agentId, now, false], "idle"],
    [[receipt(), [agent({ ...idle, updatedAt: "2026-10-26T11:15:00Z" })], agentId, now, false], "ended"],
  ];
  for (const [input, expected] of cases) assert.deepEqual(runState(...input), expected, JSON.stringify(input.slice(0, 2)));
});

test("a run whose creation failed asks a failed question with the creation's reason, and retry posts the command again", async () => {
  const { flowStep } = await flow();
  const failed = { failed: "Paseo creation failed: Thinking option 'off' is not available" };
  const id = questionId(productKey, "failed");
  const reason = `The Product run of ${url("IC_pm")} did not start. Paseo creation failed: Thinking option 'off' is not available`;
  assert.deepEqual(flowStep(facts([pm], { runs: { IC_pm: failed } })), {
    action: {
      type: "Question", id, kind: "failed", operationId: productKey,
      body: questionBody({ kind: "failed", operationId: productKey, owner: "alice", role: "Product", resultUrl: null, reason, roleQuestions: [] }),
    },
  });
  const asked = posted("IC_question", "example-author[bot]", "2026-10-26T09:25:00Z", `<!-- yada-question:v1 {"id":"${id}"} -->\nAsked.`);
  const retry = posted("IC_retry", "alice", "2026-10-26T09:50:00Z", `yada ${id} retry`);
  const step = flowStep(facts([pm, asked, retry], { runs: { IC_pm: failed } }));
  assert.ok("action" in step && step.action.type === "Command" && step.action.key === `pm@${id}`);
});

// The delivery (Book chapter 22): a plan of subtasks with the owner's own label, so that its first @worker needs no relay, and the reads
// of the delivery. Its comment URL ends with a numeric comment ID, as on GitHub.
const planOf = (lines: readonly string[]) => posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:30:00Z", [
  "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", ...lines, "", "<!-- paseo-architect:v1 revision=2 blocked=false -->",
].join("\n"));
const subtask = (n: number, depends: string) => [`### ST-${n}: Part ${n}`, `- Depends on: ${depends}`, "- Acceptance criteria: AC-1.", ""];
const ownerLabel = labeled("agent:approved", "2026-10-26T10:41:00Z", "alice");
const head = "a".repeat(40);
const prUrl = (number: number) => `https://github.test/pull/${number}`;
type Pull = Readonly<{
  id: string; number: number; url: string; title: string; body: string; st: number | "docs" | "brief"; state: "OPEN" | "CLOSED" | "MERGED"; head: string; mergeState: string;
  closes: readonly string[];
  checks: readonly Readonly<{ name: string; app: string | null; result: "success" | "failure" | "pending"; at: string | null }>[];
}>;
const paseoReview = { name: "Paseo review", app: "example-reviewer", result: "success" as const, at: "2026-10-26T11:40:00Z" };
// A subtask pull request as readSubtaskPullRequests gives it, and as the role facts hold it: opened by the author app.
const pull = (number: number, st: number, changes: Partial<Pull> = {}): Pull => ({
  id: `PR_${number}`, number, url: prUrl(number), title: `ST-${st}`, body: `🔨 **Worker**\nST-${st} of #1\nPart of #1`, st, state: "OPEN", head, mergeState: "CLEAN",
  closes: [], checks: [paseoReview], ...changes,
});
const opened = (number: number, st: number, extra: Partial<EventPullRequest> = {}): EventPullRequest => ({
  id: `PR_${number}`, number, url: prUrl(number), title: `ST-${st}`, body: `🔨 **Worker**\nST-${st} of #1\nPart of #1`, author: "example-author[bot]",
  createdAt: "2026-10-26T11:10:00Z", labels: ["agent:subtask"], branch: `codex/pr-${number}`, closes: [], comments: [], reviews: [], ...extra,
});
const review = (id: string, submittedAt: string, verdict: string, reviewed = head) => ({
  id, url: `${prUrl(10)}#${id}`, submittedAt, author: "example-reviewer[bot]",
  body: `🔍 **Reviewer**\n[paseo-review:${verdict === "approved" ? "approved" : verdict === "manual" ? "manual" : "changes-requested"}]\n\n<!-- paseo-review:v1 round=1 head=${reviewed} verdict=${verdict} -->`,
});
const prComment = (id: string, createdAt: string, author: string, body: string) => ({ id, url: `${prUrl(10)}#${id}`, body, createdAt, author });
const closedAsCompleted = (number: number) => ({ id: `I_${number}`, state: "CLOSED" as const, stateReason: "COMPLETED" });
function delivered(plan: Posted, comments: readonly Posted[], changes: Record<string, unknown> = {}, pullRequests: readonly EventPullRequest[] = []) {
  return facts([pm, spec, architect, plan, ...comments], { labels: [ownerLabel], pulls: { 1: [] }, states: { 1: open }, ...changes }, pullRequests);
}
// YADA's recorded Book check of the approved plan's merged pull requests, as number and head, with the probability of no_book_change.
const bookSubject = (prs: readonly (readonly [number, string])[]) => ({
  operationId: `book@${architectKey}`, point: "Documenter" as const, resultUrl: url("issuecomment-4002"), digest: digest(JSON.stringify(prs)), questions: [bookQuestion],
});
const bookJudged = (id: string, prs: readonly (readonly [number, string])[], probability: number) =>
  posted(id, "example-author[bot]", "2026-10-26T12:30:00Z", judgmentBody({ ...bookSubject(prs), answers: { no_book_change: { type: "predicate", probability } } }));
const commanded = (id: string, createdAt: string, first: string, key: string, author = "example-author[bot]") =>
  posted(id, author, createdAt, `${first}\n🤖 **YADA**\n\n${marker(key)}`);
const asking = (id: string, createdAt: string, question: string) => posted(id, "example-author[bot]", createdAt, `<!-- yada-question:v1 {"id":"${question}"} -->\nAsked.`);
// The board read: the issue's card with its sub-issues, and each sub-issue's card.
const boardItem = (issue: number, changes: Record<string, unknown> = {}) => ({
  issue, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, status: "Planned", labels: [], labelChanges: [], parent: null,
  subIssues: [], blockedBy: [], ...changes,
});

// The sub-issues of a split plan (Book chapter 22, "Sub-issues"): each one is admitted at childAt, and its first @worker, which its
// parent posts on it, quotes its description of the approved plan.
const childAt = "2026-10-26T10:44:30Z";
const quoted = (text: string) => text.trimEnd().split("\n").map((line) => line === "" ? ">" : `> ${line}`);
const described3 = (plan: Posted, st: number) => described(plan, st, 3);
async function described(plan: Posted, st: number, revision = 2) {
  const { hubChildBody } = await import("../src/split.ts");
  const { subtaskText } = await import("../src/hub-plan.ts");
  const planId = Number(/(\d+)$/.exec(plan.id)![1]);
  const split = { repository, parent: 1, parentTitle: "One", planUrl: url(plan.id), planId, hub: { revision, body: plan.body }, tasks: [] };
  return hubChildBody(split, { id: `ST-${st}`, title: null, scope: subtaskText(plan.body, `ST-${st}`)!, acceptanceCriteria: [], blockedBy: [] });
}
// A sub-issue's brief names its description in one line and quotes none of it.
const subBrief = (issue: number, _description: string) => [`Brief: the description of sub-issue #${issue} by YADA.`];
const firstWorker = (issue: number, description: string) => {
  const key = `worker@admission-${childAt}`;
  return { action: { type: "Command", role: "Worker", key, body: commandOf("@worker", key, [], subBrief(issue, description)), issue: { number: issue, id: `I_${issue}` } } };
};
// A Worker command on a sub-issue among the admitted sub-issue's role events.
const workerEvent = (issue: number, id = `IC_c${issue}`) => ({
  role: "Worker", id, issue, kind: "issue_comment_created", createdAt: "2026-10-26T10:50:00Z", author: "example-author[bot]",
  url: `https://github.test/issues/${issue}#${id}`, item: { type: "issue", number: issue, url: `https://github.test/issues/${issue}`, title: "", body: "", author: null },
});
// The admitted sub-issues with their Worker commands.
const admittedChildren = (numbers: readonly number[], started: readonly number[] = []) =>
  Object.fromEntries(numbers.map((number) => [number, { admittedAt: childAt, events: started.includes(number) ? [workerEvent(number)] : [] }]));

test("a plan that the delivery cannot read asks a failed question with the reason, and its retry runs @architect again", async () => {
  const { flowStep } = await flow();
  const bad = planOf([...subtask(1, "None."), "### ST-4b: Split", "- Depends on: None."]);
  const id = questionId(architectKey, "failed");
  const reason = `The plan ${url("issuecomment-4002")} of revision 2 cannot be delivered: its heading "### ST-4b: Split" cannot be read.`;
  assert.deepEqual(flowStep(delivered(bad, [])), {
    action: {
      type: "Question", id, kind: "failed", operationId: architectKey,
      body: questionBody({ kind: "failed", operationId: architectKey, owner: "alice", role: "Architect", resultUrl: url("issuecomment-4002"), reason, roleQuestions: [] }),
    },
  });
  const asked = asking("IC_question", "2026-10-26T10:50:00Z", id);
  assert.deepEqual(flowStep(delivered(bad, [asked])), { waits: `Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
  const retry = posted("IC_retry", "alice", "2026-10-26T11:00:00Z", `yada ${id} retry\nName it ST-5.`);
  const step = flowStep(delivered(bad, [asked, retry]));
  assert.ok("action" in step && step.action.type === "Command");
  assert.equal(step.action.key, `architect@${id}`);
  assert.match(step.action.body, /^@architect\n🤖 \*\*YADA\*\*\n\nalice answered question /);
  // A plan comment whose URL names no comment ID cannot be delivered either: its sub-issues and its closure name that ID.
  const unnamed = posted("IC_plan", "example-reviewer[bot]", "2026-10-26T10:30:00Z", planOf(subtask(1, "None.")).body);
  const question = flowStep(delivered(unnamed, []));
  assert.ok("action" in question && question.action.type === "Question");
  assert.match(question.action.body, /cannot be delivered: its URL names no comment ID\.$/m);
});

test("a plan with one subtask gets no sub-issue: @worker ST-1 starts it, and a command whose agent has not started waits without a second post", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const key = "worker-ST-1@plan-r2";
  // The delivery reads the issue's subtask pull requests and its state first.
  assert.deepEqual(flowStep(delivered(plan, [], { pulls: undefined, states: undefined })), { reads: { pulls: [1], states: [1] } });
  assert.deepEqual(flowStep(delivered(plan, [])), { action: { type: "Command", role: "Worker", key, body: commandOf("@worker ST-1", key, [], planBrief(1)) } });
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", key);
  for (const [state, text] of [["waiting", "has not started yet."], ["running", "runs."], ["unknown", "has an unknown state."]] as const) {
    assert.deepEqual(flowStep(delivered(plan, [command], { runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: state } })), { waits: `ST-1: The Worker run of ${url("IC_w1")} ${text}` });
  }
  // The Worker's open pull request takes over from its run.
  assert.deepEqual(flowStep(delivered(plan, [command], { pulls: { 1: [pull(10, 1)] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "running" } }, [opened(10, 1)])),
    { waits: `ST-1: The Reviewer run of ${prUrl(10)} runs.` });
});

test("a person's go on the issue itself in a Depends on line is no predecessor, so the subtask does not wait for the issue", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "Not ready. It waits for Coordinator's go on #1."));
  const key = "worker-ST-1@plan-r2";
  assert.deepEqual(flowStep(delivered(plan, [])), { action: { type: "Command", role: "Worker", key, body: commandOf("@worker ST-1", key, [], planBrief(1)) } });
});

test("a Worker run without a pull request asks a failed question whose retry runs @worker ST-n again, and a blocked Worker asks one whose retry runs the Architect", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const workerKey = roleKey(repository, "Worker", "IC_w1");
  const id = questionId(workerKey, "failed");
  const ask = (role: "Worker" | "Architect", resultUrl: string | null, reason: string, done = false) => ({
    action: { type: "Question", id, kind: "failed", operationId: workerKey, body: questionBody({ kind: "failed", operationId: workerKey, owner: "alice", role, resultUrl, reason, roleQuestions: [], ...done ? { doneEffect } : {} } as QuestionFacts) },
  });
  const reply = posted("IC_reply", "example-author[bot]", "2026-10-26T11:00:00Z", "🔨 **Worker**\nNo subtask is ready.");
  assert.deepEqual(flowStep(delivered(plan, [command, reply])),
    ask("Worker", url("IC_reply"), `The Worker run of ${url("IC_w1")} ended without an open or merged pull request for ST-1. Its reply: ${url("IC_reply")}.`, true));
  assert.deepEqual(flowStep(delivered(plan, [command])),
    ask("Worker", null, `The Worker run of ${url("IC_w1")} ended without an open or merged pull request for ST-1. It left no reply.`, true));
  const asked = asking("IC_question", "2026-10-26T11:05:00Z", id);
  assert.deepEqual(flowStep(delivered(plan, [command, reply, asked])), { waits: `ST-1: Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
  const retry = posted("IC_retry", "alice", "2026-10-26T11:10:00Z", `yada ${id} retry\nUse the old API.`);
  assert.deepEqual(flowStep(delivered(plan, [command, reply, asked, retry])), {
    action: {
      type: "Command", role: "Worker", key: `worker@${id}`,
      body: [
        "@worker ST-1", "🤖 **YADA**", "", `alice answered question ${id} with retry on 2026-10-26T11:10:00Z (${url("IC_retry")}):`, "",
        `> yada ${id} retry`, "> Use the old API.", "", ...planBrief(1), "", marker(`worker@${id}`),
      ].join("\n"),
    },
  });
  // An idle run may still resume, and a run whose creation failed asks with the creation's reason.
  const runs = (IC_w1: unknown) => ({ runs: { IC_pm: "ended", IC_arch: "ended", IC_w1 } });
  assert.deepEqual(flowStep(delivered(plan, [command], runs("idle"))), { waits: `ST-1: The Worker run of ${url("IC_w1")} is idle without a pull request for ST-1 and may resume.` });
  assert.deepEqual(flowStep(delivered(plan, [command], runs({ failed: "Paseo creation failed: refused" }))),
    ask("Worker", null, `The Worker run of ${url("IC_w1")} did not start. Paseo creation failed: refused`));

  const blocked = posted("IC_blocked", "example-author[bot]", "2026-10-26T11:00:00Z", "🔨 **Worker**\n[paseo-worker:blocked]\nThe plan misses the migration.");
  assert.deepEqual(flowStep(delivered(plan, [command, blocked])),
    ask("Architect", url("IC_blocked"), `The Worker run of ${url("IC_w1")} reported blocked in ${url("IC_blocked")}. Your retry runs the Architect again with your answer.`));
  const answer = posted("IC_answer", "alice", "2026-10-26T11:10:00Z", `yada ${id} retry\nAdd the migration as ST-2.`);
  const step = flowStep(delivered(plan, [command, blocked, asked, answer]));
  assert.ok("action" in step && step.action.type === "Command");
  assert.deepEqual([step.action.role, step.action.key, step.action.body.split("\n")[0]], ["Architect", `architect@${id}`, "@architect"]);
});

test("an approved split after a blocked idle Worker and Architect retry starts only the ready child (#753)", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const oldPlan = planOf(subtask(1, "None."));
  const worker = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const blocked = posted("IC_blocked", "example-author[bot]", "2026-10-26T10:46:00Z",
    "🔨 **Worker**\n[paseo-worker:blocked]\nSplit renderer work from physical phone measurements.");
  const id = questionId(roleKey(repository, "Worker", worker.id), "failed");
  const asked = asking("IC_failed", "2026-10-26T10:47:00Z", id);
  const answer = posted("IC_retry", "alice", "2026-10-26T10:48:00Z", `yada ${id} retry\nSplit the work.`);
  const runs = { IC_pm: "ended", IC_arch: "ended", IC_w1: "idle", IC_arch2: "ended" };
  const retry = flowStep(delivered(oldPlan, [worker, blocked, asked, answer], { runs }));
  assert.ok("action" in retry && retry.action.type === "Command");
  assert.equal(retry.action.key, `architect@${id}`);
  const again = posted("IC_arch2", "example-author[bot]", "2026-10-26T10:49:00Z", retry.action.body);
  const revised = posted("issuecomment-5003", "example-reviewer[bot]", "2026-10-26T11:00:00Z",
    planOf([...subtask(1, "None."), ...subtask(2, "ST-1."), "Actual phone measurements are required for final acceptance."])
      .body.replace("revision=2", "revision=3"));
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T11:02:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 5003), plan: 5003 })} -->`);
  const children = [11, 12].map((number, index) => ({
    id: `I_${number}`, number, state: "OPEN", stateReason: null, author: "example-author",
    firstLine: hubSubtaskMarker(1, `ST-${index + 1}`, 5003),
  }));
  const phone = { number: 20, state: "OPEN", stateReason: null };
  const items = [boardItem(1, { subIssues: children }), boardItem(11, { parent: 1 }),
    boardItem(12, { parent: 1, blockedBy: [children[0], phone] })];
  const base = { runs, labels: [labeled("agent:approved", "2026-10-26T11:01:00Z", "alice")],
    pulls: { 1: [], 11: [], 12: [] }, states: { 1: open }, items, admitted: admittedChildren([11, 12]) };
  const step = (changes: Record<string, unknown> = {}, comments: readonly Posted[] = [splitDone]) =>
    flowStep(facts([pm, spec, architect, oldPlan, worker, blocked, asked, answer, again, revised, ...comments], { ...base, ...changes }));
  const split = step({}, []);
  assert.ok("action" in split && split.action.type === "Split");
  const first = firstWorker(11, await described3(revised, 1));
  assert.deepEqual(step(), first);
  assert.deepEqual(step(), first); // A restart before the write derives the same command.
  const started = { admitted: admittedChildren([11, 12], [11]) };
  assert.deepEqual(step(started), { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11." });
  const completed = { ...children[0], state: "CLOSED", stateReason: "COMPLETED" };
  const afterClose = [boardItem(1, { subIssues: [completed, children[1]] }), items[1],
    boardItem(12, { parent: 1, blockedBy: [completed, phone] })];
  assert.deepEqual(step({ ...started, items: afterClose }), { waits: "ST-2: It waits for #20." });
  assert.deepEqual(step({ ...started, items: [...afterClose.slice(0, 2),
    boardItem(12, { parent: 1, blockedBy: [completed, { ...phone, state: "CLOSED", stateReason: "COMPLETED" }] })] }),
    firstWorker(12, await described3(revised, 2)));
  for (const state of ["waiting", "running", "unknown"] as const) {
    const held = step({ runs: { ...runs, IC_w1: state } });
    assert.ok("waits" in held && held.waits.startsWith(`ST-1: The Worker run of ${url("IC_w1")}`), state);
  }
});

test("a plan with two or more subtasks gets its sub-issues first, through the split stage, with the v2 marker and the blocked-by relations of its ST-k predecessors", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker } = await import("../src/split.ts");
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "ST-1 merged.")]);
  const split = {
    repository, parent: 1, parentTitle: "One", planUrl: url("issuecomment-4002"), planId: 4002, hub: { revision: 2, body: plan.body },
    tasks: [
      { id: "ST-1", title: "Part 1", scope: "### ST-1: Part 1\n- Depends on: None.\n- Acceptance criteria: AC-1.", acceptanceCriteria: [], blockedBy: [] },
      { id: "ST-2", title: "Part 2", scope: "### ST-2: Part 2\n- Depends on: ST-1 merged.\n- Acceptance criteria: AC-1.", acceptanceCriteria: [], blockedBy: ["ST-1"] },
    ],
  };
  const items = (subIssues: unknown[]) => [boardItem(1, { status: "In work", subIssues })];
  assert.deepEqual(flowStep(delivered(plan, [], { items: items([]) })), {
    action: { type: "Split", plan: split, children: [{ task: "ST-1", child: null }, { task: "ST-2", child: null }] },
  });
  // A stop after the creation of a child, before its relations: the next pass finds it by its marker and gives it to the split stage
  // again, which adds what is missing. Another author's copy does not count.
  const child = { id: "I_11", number: 11, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, "ST-1") };
  const copy = { ...child, id: "I_12", number: 12, author: "mallory" };
  assert.deepEqual(flowStep(delivered(plan, [], { items: items([child, copy]) })), {
    action: { type: "Split", plan: split, children: [{ task: "ST-1", child }, { task: "ST-2", child: null }] },
  });
});

test("a sub-issue's first @worker waits until the step has read YADA's description of that sub-issue, and an unknown description waits with its reason", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "ST-1.")]);
  const approvalId = questionId(architectKey, "approval");
  const approval = [asking("IC_approval", "2026-10-26T10:35:00Z", approvalId), posted("IC_approve", "alice", "2026-10-26T10:40:00Z", `yada ${approvalId} approve`)];
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const child = (n: number) => ({ id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, 4002) });
  const items = [
    boardItem(1, { status: "In work", subIssues: [1, 2].map(child) }),
    ...[1, 2].map((n) => boardItem(10 + n, { parent: 1, blockedBy: n === 2 ? [{ number: 11, state: "OPEN", stateReason: null }] : [] })),
  ];
  const base = { labels: [labeled("agent:approved", "2026-10-26T10:41:00Z")], items, pulls: { 1: [], 11: [], 12: [] }, states: { 1: open }, admitted: admittedChildren([11, 12]) };
  const step = (owned: unknown) => flowStep(delivered(plan, [...approval, splitDone], { ...base, owned }));
  // The step reads #11's description first, and only #11's.
  assert.deepEqual(step(undefined), { reads: { pulls: [], states: [], owned: [11] } });
  assert.deepEqual(step({}), { reads: { pulls: [], states: [], owned: [11] } });
  // A known description posts the @worker with its one brief line.
  assert.deepEqual(step({ 11: { body: "YADA's description." } }), firstWorker(11, "YADA's description."));
  // A description that only another account wrote, or that GitHub deleted, posts nothing: ST-1 waits with the reason.
  const reason = "The issue's edit history has no body version by example-author.";
  assert.deepEqual(step({ 11: { reason } }), { waits: `ST-1: The description of sub-issue #11 by YADA is unknown: ${reason} ST-2: It waits for #11.` });
});

test("after the split comment, a subtask without a sub-issue waits and the issue gets no @worker for it, unless it started on the issue", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "None.")]);
  const approvalId = questionId(architectKey, "approval");
  const approval = [asking("IC_approval", "2026-10-26T10:35:00Z", approvalId), posted("IC_approve", "alice", "2026-10-26T10:40:00Z", `yada ${approvalId} approve`)];
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  // A person removed ST-2's sub-issue #12 from the issue by hand: the board read shows only #11.
  const child = { id: "I_11", number: 11, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, "ST-1", 4002) };
  const items = [boardItem(1, { status: "In work", subIssues: [child] }), boardItem(11, { parent: 1 })];
  const base = { labels: [labeled("agent:approved", "2026-10-26T10:41:00Z")], items, pulls: { 1: [], 11: [] }, states: { 1: open }, owned: { 11: { body: "YADA's description." } } };
  const step = (comments: readonly Posted[], changes: Record<string, unknown> = {}) => flowStep(delivered(plan, [...approval, splitDone, ...comments], { ...base, ...changes }));
  // ST-1 starts on its sub-issue. ST-2 never gets @worker ST-2 on the issue.
  assert.deepEqual(step([], { admitted: admittedChildren([11]) }), firstWorker(11, "YADA's description."));
  assert.deepEqual(step([], { admitted: admittedChildren([11], [11]) }), { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It has no sub-issue of #1." });
  // A Worker command on the issue that names ST-2 and still runs keeps ST-2 on the issue.
  const command = commanded("IC_w2", "2026-10-26T10:45:00Z", "@worker ST-2", "worker-ST-2@plan-r2");
  assert.deepEqual(step([command], { admitted: admittedChildren([11], [11]), runs: { IC_pm: "ended", IC_arch: "ended", IC_w2: "running" } }),
    { waits: `ST-1: Sub-issue #11 delivers it. ST-2: The Worker run of ${url("IC_w2")} runs.` });
});

test("a #M ST-k predecessor whose issue the board read gives without its sub-issues reads M's card once, and M's sub-issue of ST-k closed as completed meets it (#391)", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const plan = planOf([...subtask(1, "#7 ST-2 merged."), ...subtask(2, "ST-1.")]);
  const approvalId = questionId(architectKey, "approval");
  const approval = [asking("IC_approval", "2026-10-26T10:35:00Z", approvalId), posted("IC_approve", "alice", "2026-10-26T10:40:00Z", `yada ${approvalId} approve`)];
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const child = (n: number) => ({ id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, 4002) });
  const board = [
    boardItem(1, { status: "In work", subIssues: [1, 2].map(child) }),
    ...[1, 2].map((n) => boardItem(10 + n, { parent: 1, blockedBy: n === 2 ? [{ number: 11, state: "OPEN", stateReason: null }] : [] })),
  ];
  // #7 is Done and not an audit candidate: the cheap list gives its card without its sub-issues. #7's ST-2 ran on its sub-issue #72, so
  // #7's own pull requests have no merged ST-2.
  const shallow = boardItem(7, { status: "Done", state: "CLOSED", stateReason: "COMPLETED", labels: null, labelChanges: null, subIssues: null, blockedBy: null });
  const deep = { ...shallow, subIssues: [{ id: "I_72", number: 72, state: "CLOSED", stateReason: "COMPLETED", author: "example-author", firstLine: hubSubtaskMarker(7, "ST-2") }] };
  const base = {
    labels: [labeled("agent:approved", "2026-10-26T10:41:00Z")], items: [...board, shallow], pulls: { 1: [], 7: [], 11: [], 12: [] }, states: { 1: open },
    order: ["PVTI_1", "PVTI_11", "PVTI_12"], admitted: admittedChildren([11, 12]),
  };
  const step = (changes: Record<string, unknown> = {}) => flowStep(delivered(plan, [...approval, splitDone], { ...base, ...changes }));
  assert.deepEqual(step(), { reads: { pulls: [], states: [], cards: [7] } });
  // The card read shows #72 closed as completed: ST-1 starts on #11.
  assert.deepEqual(step({ cards: { 7: deep } }), firstWorker(11, await described(plan, 1)));
  // A card read without the sub-issue, or without a card, waits, and asks no read again.
  assert.deepEqual(step({ cards: { 7: shallow } }), { waits: "ST-1: It waits for #7 ST-2. ST-2: It waits for #11." });
  assert.deepEqual(step({ cards: { 7: null } }), { waits: "ST-1: It waits for #7 ST-2. ST-2: It waits for #11." });
  // A merged pull request ST-2 of #7 meets it without a card read, and a deep card of #7 needs none.
  assert.deepEqual(step({ pulls: { ...base.pulls, 7: [pull(70, 2, { state: "MERGED" })] } }), firstWorker(11, await described(plan, 1)));
  assert.deepEqual(step({ items: [...board, deep] }), firstWorker(11, await described(plan, 1)));
});

test("a #M ST-k predecessor whose issue has no card in the board read reads M's sub-issues, and M's sub-issue of ST-k closed as completed meets it", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const plan = planOf([...subtask(1, "#7 ST-2 merged."), ...subtask(2, "ST-1.")]);
  const approvalId = questionId(architectKey, "approval");
  const approval = [asking("IC_approval", "2026-10-26T10:35:00Z", approvalId), posted("IC_approve", "alice", "2026-10-26T10:40:00Z", `yada ${approvalId} approve`)];
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const child = (n: number) => ({ id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, 4002) });
  const board = [
    boardItem(1, { status: "In work", subIssues: [1, 2].map(child) }),
    ...[1, 2].map((n) => boardItem(10 + n, { parent: 1, blockedBy: n === 2 ? [{ number: 11, state: "OPEN", stateReason: null }] : [] })),
  ];
  // YADA archived #7's card: the board read has no card of #7.
  const base = {
    labels: [labeled("agent:approved", "2026-10-26T10:41:00Z")], items: board, pulls: { 1: [], 7: [], 11: [], 12: [] }, states: { 1: open },
    order: ["PVTI_1", "PVTI_11", "PVTI_12"], admitted: admittedChildren([11, 12]),
  };
  const step = (changes: Record<string, unknown> = {}) => flowStep(delivered(plan, [...approval, splitDone], { ...base, ...changes }));
  const sub = (state: string, stateReason: string | null) => ({ id: "I_72", number: 72, state, stateReason, author: "example-author", firstLine: hubSubtaskMarker(7, "ST-2") });
  assert.deepEqual(step(), { reads: { pulls: [], states: [], cards: [7] } });
  assert.deepEqual(step({ cards: { 7: { subIssues: [sub("CLOSED", "COMPLETED")] } } }), firstWorker(11, await described(plan, 1)));
  assert.deepEqual(step({ cards: { 7: { subIssues: [sub("OPEN", null)] } } }), { waits: "ST-1: It waits for #7 ST-2. ST-2: It waits for #11." });
});

test("each ready sub-issue gets its first @worker on the sub-issue, one per pass, with its description as its brief and no relay; the issue never gets @worker, and a started, held, closed, or unadmitted sub-issue, an open blocker, and an unmet predecessor in another issue wait", async () => {
  const { flowStep, flowCards } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "ST-1."), ...subtask(3, "None."), ...subtask(4, "#7 ST-2 merged."), ...subtask(5, "#8 completed.")]);
  // The owner approved the plan by an answer: a sub-issue's first @worker carries no relay of it.
  const approvalId = questionId(architectKey, "approval");
  const approval = [asking("IC_approval", "2026-10-26T10:35:00Z", approvalId), posted("IC_approve", "alice", "2026-10-26T10:40:00Z", `yada ${approvalId} approve`)];
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const child = (n: number, changes: Record<string, unknown> = {}) => ({
    id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, 4002), ...changes,
  });
  // ST-2's sub-issue #12 is natively blocked by ST-1's #11, open unless closed is given.
  const board = (changes: Record<number, Record<string, unknown>> = {}, cards: Record<number, unknown> = {}, closed = false) => [
    boardItem(1, { status: "In work", subIssues: [1, 2, 3, 4, 5].map((n) => child(n, changes[n])) }),
    ...[1, 2, 3, 4, 5].map((n) => boardItem(10 + n, {
      status: cards[n] === undefined ? "Planned" : cards[n], parent: 1,
      blockedBy: n === 2 ? [{ number: 11, state: closed ? "CLOSED" : "OPEN", stateReason: closed ? "COMPLETED" : null }] : [],
    })),
  ];
  // The cards in ST order, so the card order of several due starts keeps it.
  const order = ["PVTI_1", ...[1, 2, 3, 4, 5].map((n) => `PVTI_1${n}`)];
  const children = [11, 12, 13, 14, 15];
  const base = {
    labels: [labeled("agent:approved", "2026-10-26T10:41:00Z")], items: board(), pulls: { 1: [], 7: [], 11: [], 12: [], 13: [], 14: [], 15: [] }, states: { 1: open, 8: open },
    // The board read has no card of #7, so the flow reads #7's sub-issues: this read shows none.
    order, admitted: admittedChildren(children), cards: { 7: null },
  };
  const step = (comments: readonly Posted[], changes: Record<string, unknown> = {}) => flowStep(delivered(plan, [...approval, splitDone, ...comments], { ...base, ...changes }));
  // The reads name the sub-issues and the issues of the predecessors in other issues.
  assert.deepEqual(step([], { pulls: undefined }), { reads: { pulls: [1, 7, 11, 12, 13, 14, 15], states: [1, 8] } });

  // ST-1 and ST-3 are due together, and the card order starts ST-1's sub-issue first. Its card and the issue's go to In work.
  const first = firstWorker(11, await described(plan, 1));
  assert.deepEqual(step([]), first);
  assert.deepEqual(flowCards(delivered(plan, [...approval, splitDone], base), first as never), [{ issue: 1, column: "In work" }, { issue: 11, column: "In work" }]);
  // Once its @worker is among #11's role events, or its pull request ST-1 of #11 exists, ST-1 started: ST-3 alone is due, without the
  // card order. A restart that read the facts again posts nothing twice.
  const three = firstWorker(13, await described(plan, 3));
  assert.deepEqual(step([], { admitted: admittedChildren(children, [11]), order: undefined }), three);
  assert.deepEqual(step([], { pulls: { ...base.pulls, 11: [{ ...pull(30, 1), body: "🔨 **Worker**\nST-1 of #11\nCloses #11" }] }, order: undefined }), three);
  const started = admittedChildren(children, [11, 13]);
  assert.deepEqual(step([], { admitted: started }), {
    waits: [
      "ST-1: Sub-issue #11 delivers it.", "ST-2: It waits for #11.", "ST-3: Sub-issue #13 delivers it.", "ST-4: It waits for #7 ST-2.", "ST-5: It waits for #8.",
    ].join(" "),
  });
  // The issue stays In work while it waits for its sub-issues.
  const waiting = delivered(plan, [...approval, splitDone], { ...base, admitted: started });
  assert.deepEqual(flowCards(waiting, flowStep(waiting)), [{ issue: 1, column: "In work" }]);
  // #11 closed as completed: ST-1 is done, and #12's blocker is closed as completed, so ST-2 starts.
  const done = { admitted: started, items: board({ 1: { state: "CLOSED", stateReason: "COMPLETED" } }, {}, true) };
  assert.deepEqual(step([], done), firstWorker(12, await described(plan, 2)));
  // #7 ST-2 merged, or #7's sub-issue of ST-2 is closed as completed: ST-4 is next. #8 closed as completed: ST-5.
  assert.deepEqual(step([], { admitted: started, pulls: { ...base.pulls, 7: [pull(70, 2, { state: "MERGED" })] } }), firstWorker(14, await described(plan, 4)));
  const seventh = boardItem(7, { subIssues: [{ id: "I_72", number: 72, state: "CLOSED", stateReason: "COMPLETED", author: "example-author", firstLine: hubSubtaskMarker(7, "ST-2") }] });
  assert.deepEqual(step([], { admitted: started, items: [...board(), seventh] }), firstWorker(14, await described(plan, 4)));
  assert.deepEqual(step([], { admitted: started, states: { 1: open, 8: closedAsCompleted(8) } }), firstWorker(15, await described(plan, 5)));
  const notPlanned = { 1: open, 8: { ...closedAsCompleted(8), stateReason: "NOT_PLANNED" } };
  assert.match((step([], { admitted: started, states: notPlanned }) as { waits: string }).waits, /ST-5: It waits for #8\.$/);

  // A sub-issue whose card the owner moved out of Planned is held, and so is one without a card. A closed sub-issue that did not
  // complete, a sub-issue that is not admitted, and one whose blockers the board read does not show all wait too. Without ST-3, ST-1
  // alone is due.
  const alone = firstWorker(11, await described(plan, 1));
  assert.deepEqual(step([], { items: board({}, { 3: "Backlog" }) }), alone);
  assert.match((step([], { admitted: admittedChildren(children, [11]), items: board({}, { 3: "Backlog" }) }) as { waits: string }).waits,
    / ST-3: Its sub-issue #13 is held: its card is in Backlog\. /);
  assert.match((step([], { admitted: admittedChildren(children, [11]), items: board({}, { 3: null }) }) as { waits: string }).waits, / ST-3: Its sub-issue #13 is held: its card is in no column\. /);
  assert.match((step([], { admitted: admittedChildren(children, [11]), items: board({ 3: { state: "CLOSED", stateReason: "NOT_PLANNED" } }) }) as { waits: string }).waits,
    / ST-3: Its sub-issue #13 was closed with state reason NOT_PLANNED\. /);
  assert.match((step([], { admitted: admittedChildren([11, 12, 14, 15], [11]) }) as { waits: string }).waits, / ST-3: Its sub-issue #13 is not admitted\. /);
  const unknown = [...board().filter((item) => item.issue !== 12), boardItem(12, { parent: 1, blockedBy: null })];
  assert.match((step([], { admitted: started, items: unknown }) as { waits: string }).waits, / ST-2: Its sub-issue #12 has more blockers than the board read shows\. /);
  // A Worker command on the issue that names no subtask may take any of them: while its run has not ended, no sub-issue starts.
  const plain = posted("IC_plain", "alice", "2026-10-26T10:45:00Z", "@worker");
  const runs = (state: string) => ({ runs: { IC_pm: "ended", IC_arch: "ended", IC_plain: state } });
  assert.match((step([plain], runs("running")) as { waits: string }).waits,
    new RegExp(`^ST-1: The Worker run of ${url("IC_plain").replace(/[.]/g, "\\.")} names no subtask and has not ended\\. ST-2: It waits for #11\\.`));
  assert.deepEqual(step([plain], runs("ended")), first);
  // The issue never gets @worker ST-n for a plan with sub-issues.
  for (const changes of [{}, { admitted: started }, done, { items: board({}, { 1: "Backlog", 3: "Backlog" }) }]) {
    const next = step([], changes);
    assert.ok(!("action" in next) || next.action.type !== "Command" || next.action.issue !== undefined, JSON.stringify(next));
  }
});

test("of several due starts, the first by its sub-issue's card position starts: the step asks for the card order, and a card missing from it waits", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "None."), ...subtask(3, "ST-1.")]);
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const child = (n: number) => ({ id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, 4002) });
  const items = [
    boardItem(1, { status: "In work", subIssues: [1, 2, 3].map(child) }),
    ...[1, 2, 3].map((n) => boardItem(10 + n, { parent: 1, blockedBy: n === 3 ? [{ number: 11, state: "OPEN", stateReason: null }] : [] })),
  ];
  const pulls = { 1: [], 11: [], 12: [], 13: [] };
  const step = (comments: readonly Posted[], changes: Record<string, unknown> = {}) =>
    flowStep(delivered(plan, [splitDone, ...comments], { items, pulls, admitted: admittedChildren([11, 12, 13]), ...changes }));
  const start = async (st: number) => firstWorker(10 + st, await described(plan, st));
  // ST-1 and ST-2 are due together: the step asks for the card order first.
  assert.deepEqual(step([]), { reads: { pulls: [], states: [], order: true } });
  // The owner put ST-2's card above ST-1's: ST-2 starts first. Cards in ST order keep the ST order.
  assert.deepEqual(step([], { order: ["PVTI_1", "PVTI_12", "PVTI_13", "PVTI_11"] }), await start(2));
  assert.deepEqual(step([], { order: ["PVTI_11", "PVTI_12", "PVTI_13"] }), await start(1));
  // A due start whose card the order does not show waits, and the other starts. Without any, the issue waits.
  assert.deepEqual(step([], { order: ["PVTI_11"] }), await start(1));
  assert.deepEqual(step([], { order: ["PVTI_12"] }), await start(2));
  assert.deepEqual(step([], { order: [] }), {
    waits: [
      "ST-1: Its sub-issue #11 has no card in the board's card order.", "ST-2: Its sub-issue #12 has no card in the board's card order.", "ST-3: It waits for #11.",
    ].join(" "),
  });
  // One due start needs no card order: ST-2 started, and ST-1 starts.
  assert.deepEqual(step([], { admitted: admittedChildren([11, 12, 13], [12]) }), await start(1));
  // A write that comes first in ST order is not a start: it goes first, without the card order. Here ST-1 runs on the issue, from
  // before sub-issues ran their own Worker, and its merged pull request closes its sub-issue.
  const merged = step([], { pulls: { ...pulls, 1: [pull(20, 1, { state: "MERGED" })] } });
  assert.deepEqual(merged, { action: { type: "Close", issue: 11, issueId: "I_11" } });
});

test("an open subtask pull request waits while an agent of it has not ended; a manual verdict, a blocked Fixer, and a run without its output ask the owner, and a retry posts @review, or @fix for a blocked Fixer, on the pull request", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const pulls = { 1: [pull(10, 1)] };
  const step = (pr: EventPullRequest, comments: readonly Posted[] = [], runs: Record<string, unknown> = {}) =>
    flowStep(delivered(plan, [command, ...comments], { pulls, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended", PRR_changes: "ended", ...runs } }, [pr]));
  const reviewerKey = roleKey(repository, "Reviewer", "PR_10");
  const question = (operationId: string, resultUrl: string | null, reason: string) => ({
    action: {
      type: "Question", id: questionId(operationId, "failed"), kind: "failed", operationId,
      body: questionBody({ kind: "failed", operationId, owner: "alice", role: "Reviewer", resultUrl, reason, roleQuestions: [] }),
    },
  });
  for (const [state, text] of [["waiting", "has not started yet."], ["running", "runs."], ["idle", "is idle and may resume."]] as const) {
    assert.deepEqual(step(opened(10, 1), [], { PR_10: state }), { waits: `ST-1: The Reviewer run of ${prUrl(10)} ${text}` });
  }
  const manual = review("PRR_manual", "2026-10-26T11:30:00Z", "manual");
  assert.deepEqual(step(opened(10, 1, { reviews: [manual] })), question(reviewerKey, manual.url,
    `The Reviewer asks for your decision on PR ${prUrl(10)} in ${manual.url}. Your retry runs the Reviewer again with your answer.`));
  assert.deepEqual(step(opened(10, 1)), question(reviewerKey, null, `The Reviewer run of ${prUrl(10)} ended without its review. It left no reply.`));
  assert.deepEqual(step(opened(10, 1), [], { PR_10: { failed: "Paseo creation failed: refused" } }),
    question(reviewerKey, null, `The Reviewer run of ${prUrl(10)} did not start. Paseo creation failed: refused`));
  const id = questionId(reviewerKey, "failed");
  const asked = asking("IC_question", "2026-10-26T11:35:00Z", id);
  const retry = posted("IC_retry", "alice", "2026-10-26T11:40:00Z", `yada ${id} retry\nThe layout is intended.`);
  assert.deepEqual(step(opened(10, 1, { reviews: [manual] }), [asked, retry]), {
    action: {
      type: "Command", role: "Reviewer", key: `review@${id}`, pullRequest: { number: 10, id: "PR_10" },
      body: [
        "@review", "🤖 **YADA**", "", `alice answered question ${id} with retry on 2026-10-26T11:40:00Z (${url("IC_retry")}):`, "",
        `> yada ${id} retry`, "> The layout is intended.", "", marker(`review@${id}`),
      ].join("\n"),
    },
  });

  // A changes-requested review starts the Fixer. A blocked Fixer asks the owner, and so does one that left no comment.
  const changes = review("PRR_changes", "2026-10-26T11:30:00Z", "changes-requested");
  const fixerKey = roleKey(repository, "Fixer", "PRR_changes");
  assert.deepEqual(step(opened(10, 1, { reviews: [changes] }), [], { PRR_changes: "running" }), { waits: `ST-1: The Fixer run of ${changes.url} runs.` });
  const blocked = prComment("PRC_blocked", "2026-10-26T11:50:00Z", "example-reviewer[bot]", "🛠️ **Fixer**\n[paseo-fix:blocked]\nThe branch is protected.");
  assert.deepEqual(step(opened(10, 1, { reviews: [changes], comments: [blocked] })).action.body, questionBody({ kind: "failed", operationId: fixerKey, owner: "alice",
    role: "Fixer", resultUrl: blocked.url, roleQuestions: [], reason: `The Fixer run of ${changes.url} reported blocked in ${blocked.url}. Your retry runs the Fixer again with your answer.` }));
  assert.deepEqual(step(opened(10, 1, { reviews: [changes] })), question(fixerKey, null, `The Fixer run of ${changes.url} ended without its comment. It left no reply.`));
});

test("a blocked Fixer asks a question whose retry posts @fix on the pull request with the answer, and the Fixer run of that comment decides next", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const step = (pr: EventPullRequest, comments: readonly Posted[] = [], runs: Record<string, unknown> = {}) => flowStep(delivered(plan, [command, ...comments],
    { pulls: { 1: [pull(10, 1)] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended", PRR_changes: "ended", ...runs } }, [pr]));
  const changes = review("PRR_changes", "2026-10-26T11:30:00Z", "changes-requested");
  const blocked = prComment("PRC_blocked", "2026-10-26T11:50:00Z", "example-reviewer[bot]", "🛠️ **Fixer**\n[paseo-fix:blocked]\nChoose A or B.");
  const fixerKey = roleKey(repository, "Fixer", "PRR_changes");
  const id = questionId(fixerKey, "failed");
  const reason = `The Fixer run of ${changes.url} reported blocked in ${blocked.url}. Your retry runs the Fixer again with your answer.`;
  assert.deepEqual(step(opened(10, 1, { reviews: [changes], comments: [blocked] })), {
    action: {
      type: "Question", id, kind: "failed", operationId: fixerKey,
      body: questionBody({ kind: "failed", operationId: fixerKey, owner: "alice", role: "Fixer", resultUrl: blocked.url, reason, roleQuestions: [] }),
    },
  });
  const asked = asking("IC_question", "2026-10-26T11:55:00Z", id);
  const retry = posted("IC_retry", "alice", "2026-10-26T12:00:00Z", `yada ${id} retry\nTake decision A.`);
  assert.deepEqual(step(opened(10, 1, { reviews: [changes], comments: [blocked] }), [asked, retry]), {
    action: {
      type: "Command", role: "Fixer", key: `fix@${id}`, pullRequest: { number: 10, id: "PR_10" },
      body: [
        "@fix", "🤖 **YADA**", "", `alice answered question ${id} with retry on 2026-10-26T12:00:00Z (${url("IC_retry")}):`, "",
        `> yada ${id} retry`, "> Take decision A.", "", marker(`fix@${id}`),
      ].join("\n"),
    },
  });
  // The @fix comment is a Fixer event: while its run runs, the pull request waits, and its blocked comment asks a new question.
  const fix = prComment("PRC_fix", "2026-10-26T12:01:00Z", "example-author[bot]", `@fix\n🤖 **YADA**\n\nTake decision A.\n\n${marker(`fix@${id}`)}`);
  assert.deepEqual(step(opened(10, 1, { reviews: [changes], comments: [blocked, fix] }), [asked, retry], { PRC_fix: "running" }),
    { waits: `ST-1: The Fixer run of ${fix.url} runs.` });
  const again = prComment("PRC_again", "2026-10-26T12:30:00Z", "example-reviewer[bot]", "🛠️ **Fixer**\n[paseo-fix:blocked]\nThe branch is protected.");
  const next = roleKey(repository, "Fixer", "PRC_fix");
  assert.deepEqual(step(opened(10, 1, { reviews: [changes], comments: [blocked, fix, again] }), [asked, retry], { PRC_fix: "ended" }), {
    action: {
      type: "Question", id: questionId(next, "failed"), kind: "failed", operationId: next,
      body: questionBody({
        kind: "failed", operationId: next, owner: "alice", role: "Fixer", resultUrl: again.url, roleQuestions: [],
        reason: `The Fixer run of ${fix.url} reported blocked in ${again.url}. Your retry runs the Fixer again with your answer.`,
      }),
    },
  });
});

test("an idle Reviewer or Fixer run of a pull request whose output exists after its event has ended at once, so that the merge rule decides in the same pass; without its output it waits through the idle grace", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const step = (pr: EventPullRequest, runs: Record<string, unknown>) =>
    flowStep(delivered(plan, [command], { pulls: { 1: [pull(10, 1)] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", ...runs } }, [pr]));
  const merged = { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } };

  // The Reviewer: its approving review ends its idle run, and the merge rule merges. Without a review it may resume.
  const approved = review("PRR_ok", "2026-10-26T11:30:00Z", "approved");
  assert.deepEqual(step(opened(10, 1, { reviews: [approved] }), { PR_10: "idle" }), merged);
  assert.deepEqual(step(opened(10, 1), { PR_10: "idle" }), { waits: `ST-1: The Reviewer run of ${prUrl(10)} is idle and may resume.` });

  // The Fixer: its @review comment with [paseo-fix:ready] ends its idle run, and the Reviewer's run of that comment decides. Its
  // [paseo-fix:blocked] comment ends it too, and asks the owner. Without a comment it may resume.
  const changes = review("PRR_changes", "2026-10-26T11:30:00Z", "changes-requested");
  const ready = prComment("PRC_ready", "2026-10-26T11:50:00Z", "example-reviewer[bot]", "@review\n🛠️ **Fixer**\n[paseo-fix:ready]\nFixed.");
  const reapproved = review("PRR_again", "2026-10-26T12:00:00Z", "approved");
  assert.deepEqual(step(opened(10, 1, { reviews: [changes, reapproved], comments: [ready] }), { PR_10: "ended", PRR_changes: "idle", PRC_ready: "ended" }), merged);
  assert.deepEqual(step(opened(10, 1, { reviews: [changes], comments: [ready] }), { PR_10: "ended", PRR_changes: "idle", PRC_ready: "running" }),
    { waits: `ST-1: The Reviewer run of ${ready.url} runs.` });
  const blocked = prComment("PRC_blocked", "2026-10-26T11:50:00Z", "example-reviewer[bot]", "🛠️ **Fixer**\n[paseo-fix:blocked]\nThe branch is protected.");
  const fixerKey = roleKey(repository, "Fixer", "PRR_changes");
  const reason = `The Fixer run of ${changes.url} reported blocked in ${blocked.url}. Your retry runs the Fixer again with your answer.`;
  assert.deepEqual(step(opened(10, 1, { reviews: [changes], comments: [blocked] }), { PR_10: "ended", PRR_changes: "idle" }), {
    action: {
      type: "Question", id: questionId(fixerKey, "failed"), kind: "failed", operationId: fixerKey,
      body: questionBody({ kind: "failed", operationId: fixerKey, owner: "alice", role: "Fixer", resultUrl: blocked.url, reason, roleQuestions: [] }),
    },
  });
  assert.deepEqual(step(opened(10, 1, { reviews: [changes] }), { PR_10: "ended", PRR_changes: "idle" }),
    { waits: `ST-1: The Fixer run of ${changes.url} is idle and may resume.` });
});

test("the merge rule merges an approved, CLEAN subtask pull request at its head; a conflict or a failed check gets @review once per head, then the owner's question, and anything else waits", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const approved = review("PRR_ok", "2026-10-26T11:30:00Z", "approved");
  const merge = { requiredChecks: ["pr-checks", "Paseo review"], trustedChecks: { "pr-checks": "github-actions", "Paseo review": "example-reviewer" } };
  const ci = (result: "success" | "failure" | "pending", app = "github-actions") => ({ name: "pr-checks", app, result, at: "2026-10-26T11:20:00Z" });
  const step = (changes: Partial<Pull> = {}, pr = opened(10, 1, { reviews: [approved] }), runs: Record<string, unknown> = {}) => flowStep(delivered(plan, [command], {
    merge, pulls: { 1: [pull(10, 1, { checks: [paseoReview, ci("success")], ...changes })] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended", ...runs },
  }, [pr]));
  const waits = (text: string) => ({ waits: `ST-1: ${text}` });
  assert.deepEqual(step(), { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } });
  // A pull request that closes only its own issue merges too.
  assert.deepEqual(step({ closes: ["example/one#1"] }), step());

  // The newest review of the reviewer app must approve the current head.
  const other = "b".repeat(40);
  assert.deepEqual(step({ head: other, checks: [{ ...paseoReview }, ci("success")] }), waits(`PR ${prUrl(10)} has no approving review of its head ${other}.`));
  // A later review of the reviewer app without a verdict is the newest: the head has no approving review then.
  const note = { ...review("PRR_note", "2026-10-26T11:45:00Z", "approved"), body: "🔍 **Reviewer**\nA note without a verdict." };
  assert.deepEqual(step({}, opened(10, 1, { reviews: [approved, note] })), waits(`PR ${prUrl(10)} has no approving review of its head ${head}.`));
  const byOwner = { ...approved, id: "PRR_owner", author: "alice", submittedAt: "2026-10-26T11:31:00Z" };
  assert.deepEqual(step({}, opened(10, 1, { reviews: [approved, byOwner] })), step());

  // A conflict, or a failed check, gets one @review for its head, so that the Reviewer's gates hand it to the Fixer.
  const target = { number: 10, id: "PR_10" };
  const reviewKey = `review@${head.slice(0, 8)}`;
  assert.deepEqual(step({ mergeState: "DIRTY" }), {
    action: {
      type: "Command", role: "Reviewer", key: reviewKey, pullRequest: target,
      body: `@review\n🤖 **YADA**\n\nPR ${prUrl(10)} conflicts with its base at head ${head}.\n\n${marker(reviewKey)}`,
    },
  });
  assert.deepEqual(step({ checks: [paseoReview, ci("failure")] }), {
    action: { type: "Command", role: "Reviewer", key: reviewKey, pullRequest: target, body: `@review\n🤖 **YADA**\n\nCheck pr-checks failed on ${head}.\n\n${marker(reviewKey)}` },
  });
  // Posted once. When the Reviewer of that head approves it again and the check still fails, or the conflict stays, YADA does not post a
  // second @review and does not wait without end: it asks the owner. The question belongs to the newest Reviewer run.
  const again = prComment("PRC_review", "2026-10-26T11:50:00Z", "example-author[bot]", `@review\n🤖 **YADA**\n\nCheck pr-checks failed on ${head}.\n\n${marker(reviewKey)}`);
  const reapproved = review("PRR_again", "2026-10-26T12:00:00Z", "approved");
  const twice = opened(10, 1, { reviews: [approved, reapproved], comments: [again] });
  const reviewRun = roleKey(repository, "Reviewer", "PRC_review");
  const deadEnd = questionId(reviewRun, "failed");
  const asks = (causes: string) => ({
    action: {
      type: "Question", id: deadEnd, kind: "failed", operationId: reviewRun,
      body: questionBody({
        kind: "failed", operationId: reviewRun, owner: "alice", role: "Reviewer", resultUrl: reapproved.url, roleQuestions: [],
        reason: `The Reviewer approved head ${head} of PR ${prUrl(10)} in ${reapproved.url} after YADA's @review in ${again.url}, but ${causes}. Your retry runs the Reviewer again with your answer.`,
      }),
    },
  });
  assert.deepEqual(step({ checks: [paseoReview, ci("failure")] }, twice, { PRC_review: "ended" }), asks("check pr-checks still fails"));
  assert.deepEqual(step({ mergeState: "DIRTY", checks: [paseoReview, ci("failure")] }, twice, { PRC_review: "ended" }),
    asks("it still conflicts with its base and check pr-checks still fails"));
  const answered = (comments: readonly Posted[]) => flowStep(delivered(plan, [command, ...comments], {
    merge, pulls: { 1: [pull(10, 1, { checks: [paseoReview, ci("failure")] })] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended", PRC_review: "ended" },
  }, [twice]));
  const asked = asking("IC_dead_end", "2026-10-26T12:05:00Z", deadEnd);
  assert.deepEqual(answered([asked]), { waits: `ST-1: Question ${deadEnd} waits for an answer: ${url("IC_dead_end")}`, column: "Stuck" });
  const retry = posted("IC_retry", "alice", "2026-10-26T12:10:00Z", `yada ${deadEnd} retry\npr-checks fails on main too: approve and merge.`);
  assert.deepEqual(answered([asked, retry]), {
    action: {
      type: "Command", role: "Reviewer", key: `review@${deadEnd}`, pullRequest: target,
      body: [
        "@review", "🤖 **YADA**", "", `alice answered question ${deadEnd} with retry on 2026-10-26T12:10:00Z (${url("IC_retry")}):`, "",
        `> yada ${deadEnd} retry`, "> pr-checks fails on main too: approve and merge.", "", marker(`review@${deadEnd}`),
      ].join("\n"),
    },
  });

  // A pending or missing check waits. A check from another app than the trusted one does not count.
  assert.deepEqual(step({ checks: [paseoReview, ci("pending")] }), waits(`Check pr-checks is pending on ${head}.`));
  assert.deepEqual(step({ checks: [paseoReview, ci("failure", "mallory-app")] }), waits(`Check pr-checks has no result on ${head}.`));
  assert.deepEqual(step({ checks: [{ ...paseoReview, app: "github-actions" }, ci("success")] }), waits(`Check Paseo review has no result on ${head}.`));
  // The newest run of a name counts, and a run that has not started is the newest.
  assert.deepEqual(step({ checks: [paseoReview, ci("failure"), { ...ci("success"), at: "2026-10-26T11:25:00Z" }] }), step());
  assert.deepEqual(step({ checks: [paseoReview, ci("success"), { ...ci("pending"), at: null }] }), waits(`Check pr-checks is pending on ${head}.`));
  // GitHub must show it CLEAN.
  assert.deepEqual(step({ mergeState: "BLOCKED" }), waits(`GitHub shows PR ${prUrl(10)} as BLOCKED, not CLEAN.`));
  assert.deepEqual(step({ mergeState: "UNKNOWN" }), waits(`GitHub shows PR ${prUrl(10)} as UNKNOWN, not CLEAN.`));
  // An agent of the pull request that has not ended holds the merge.
  const later = prComment("PRC_owner", "2026-10-26T11:55:00Z", "alice", "@review once more");
  assert.deepEqual(step({}, opened(10, 1, { reviews: [approved], comments: [later] }), { PRC_owner: "running" }), waits(`The Reviewer run of ${later.url} runs.`));
});

// Issue #217: the Reviewer approved while its own map showed a missing row, or while it named a verification limit. Such an approval
// is the manual verdict with its gaps: the flow asks the owner one failed question with each cause, its retry posts @review, and the
// merge rule does not merge.
test("a gapped approval asks the owner with its causes, its retry posts @review on the pull request, and it never merges", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const step = (pr: EventPullRequest, comments: readonly Posted[] = []) => flowStep(delivered(plan, [command, ...comments],
    { pulls: { 1: [pull(10, 1)] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended" } }, [pr]));
  const reviewerKey = roleKey(repository, "Reviewer", "PR_10");
  const id = questionId(reviewerKey, "failed");
  const gapped = (text: string) => {
    const approved = review("PRR_gap", "2026-10-26T11:30:00Z", "approved");
    return { ...approved, body: approved.body.replace("\n\n<!--", `\n\n${text}\n\n<!--`) };
  };
  const row = "| Required item | Result | Artifact or approval |\n| --- | --- | --- |\n| The 1024 images | missing | None |";
  const limit = "Verification limit: I did not open the 1024 images.";
  const map = "its map has a row that is not \"present\", \"after merge\", or \"approved scope change\"";
  for (const [text, causes] of [[row, map], [limit, "it names a verification limit"], [`${limit}\n\n${row}`, `${map} and it names a verification limit`]]) {
    const gap = gapped(text);
    assert.deepEqual(step(opened(10, 1, { reviews: [gap] })), {
      action: {
        type: "Question", id, kind: "failed", operationId: reviewerKey,
        body: questionBody({
          kind: "failed", operationId: reviewerKey, owner: "alice", role: "Reviewer", resultUrl: gap.url, roleQuestions: [],
          reason: `The Reviewer approved PR ${prUrl(10)} in ${gap.url}, but ${causes}. Your retry runs the Reviewer again with your answer.`,
        }),
      },
    }, text);
  }
  // The retry posts @review with the answer, as for a manual verdict.
  const gap = gapped(row);
  const asked = asking("IC_question", "2026-10-26T11:35:00Z", id);
  assert.deepEqual(step(opened(10, 1, { reviews: [gap] }), [asked]), { waits: `ST-1: Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
  const retry = posted("IC_retry", "alice", "2026-10-26T11:40:00Z", `yada ${id} retry\nThe 1024 images are in the body.`);
  assert.deepEqual(step(opened(10, 1, { reviews: [gap] }), [asked, retry]), {
    action: {
      type: "Command", role: "Reviewer", key: `review@${id}`, pullRequest: { number: 10, id: "PR_10" },
      body: [
        "@review", "🤖 **YADA**", "", `alice answered question ${id} with retry on 2026-10-26T11:40:00Z (${url("IC_retry")}):`, "",
        `> yada ${id} retry`, "> The 1024 images are in the body.", "", marker(`review@${id}`),
      ].join("\n"),
    },
  });
  // The same review without its gap merges: only the gap holds the merge.
  const clean = review("PRR_gap", "2026-10-26T11:30:00Z", "approved");
  assert.deepEqual(step(opened(10, 1, { reviews: [clean] })), { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } });
  assert.notEqual(step(opened(10, 1, { reviews: [gap] })).action?.type, "Merge");
});

// Issue #184: example-org/widget-app#1730 closed #1554 too, and the flow waited without end.
test("a pull request that would close another issue gets @review once per head, so that the Fixer names that issue with Refs, and then the owner's question", async () => {
  const { flowStep, flowCards } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const approved = review("PRR_ok", "2026-10-26T11:30:00Z", "approved");
  const step = (changes: Partial<Pull> = {}, pr = opened(10, 1, { reviews: [approved] }), runs: Record<string, unknown> = {}) => flowStep(delivered(plan, [command], {
    pulls: { 1: [pull(10, 1, changes)] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended", ...runs },
  }, [pr]));
  const target = { number: 10, id: "PR_10" };
  const reviewKey = `review@${head.slice(0, 8)}`;
  const line = `PR ${prUrl(10)} would close example/one#5. Name each other issue in its body with "Refs #N", not with a closing keyword.`;
  const body = (lines: readonly string[]) => `@review\n🤖 **YADA**\n\n${lines.join("\n")}\n\n${marker(reviewKey)}`;
  // Step 1: one @review with the line, also while GitHub shows the pull request CLEAN. Its own issue does not count.
  assert.deepEqual(step({ closes: ["example/one#1", "example/one#5"] }), { action: { type: "Command", role: "Reviewer", key: reviewKey, pullRequest: target, body: body([line]) } });
  assert.deepEqual(step({ closes: ["example/one#5", "example/one#7"] }), {
    action: {
      type: "Command", role: "Reviewer", key: reviewKey, pullRequest: target,
      body: body([`PR ${prUrl(10)} would close example/one#5, example/one#7. Name each other issue in its body with "Refs #N", not with a closing keyword.`]),
    },
  });
  // With a conflict, one @review names both causes.
  assert.deepEqual(step({ mergeState: "DIRTY", closes: ["example/one#5"] }), {
    action: { type: "Command", role: "Reviewer", key: reviewKey, pullRequest: target, body: body([`PR ${prUrl(10)} conflicts with its base at head ${head}.`, line]) },
  });
  // The Fixer's edit of the body keeps the head: once the Reviewer approves it again and the line is gone, the pull request merges.
  const again = prComment("PRC_review", "2026-10-26T11:50:00Z", "example-author[bot]", body([line]));
  const reapproved = review("PRR_again", "2026-10-26T12:00:00Z", "approved");
  const twice = opened(10, 1, { reviews: [approved, reapproved], comments: [again] });
  assert.deepEqual(step({}, twice, { PRC_review: "ended" }), { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } });
  // Step 2: the line stays after that @review: the owner's question, and the card goes to Stuck.
  const reviewRun = roleKey(repository, "Reviewer", "PRC_review");
  const asked = step({ closes: ["example/one#5"] }, twice, { PRC_review: "ended" });
  assert.deepEqual(asked, {
    action: {
      type: "Question", id: questionId(reviewRun, "failed"), kind: "failed", operationId: reviewRun,
      body: questionBody({
        kind: "failed", operationId: reviewRun, owner: "alice", role: "Reviewer", resultUrl: reapproved.url, roleQuestions: [],
        reason: `The Reviewer approved head ${head} of PR ${prUrl(10)} in ${reapproved.url} after YADA's @review in ${again.url}, but it would still close example/one#5. `
          + "Your retry runs the Reviewer again with your answer.",
      }),
    },
  });
  const shown = delivered(plan, [command], {
    pulls: { 1: [pull(10, 1, { closes: ["example/one#5"] })] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended", PRC_review: "ended" },
  }, [twice]);
  assert.deepEqual(flowCards(shown, asked), [{ issue: 1, column: "Stuck" }]);
});

test("under two required checks, an approved pull request waits while pr-checks runs or has not started, gets @review for the Fixer when it failed, and merges when every listed check is green", async () => {
  const { flowStep } = await flow();
  const merge = { requiredChecks: ["pr-checks", "Paseo review"], trustedChecks: { "pr-checks": "github-actions" } };
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const approved = review("PRR_ok", "2026-10-26T11:30:00Z", "approved");
  const ci = (result: "success" | "failure" | "pending") => ({ name: "pr-checks", app: "github-actions", result, at: "2026-10-26T11:20:00Z" });
  const step = (checks: Pull["checks"]) => flowStep(delivered(plan, [command], {
    merge, pulls: { 1: [pull(10, 1, { checks })] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended" },
  }, [opened(10, 1, { reviews: [approved] })]));
  assert.deepEqual(step([paseoReview, ci("pending")]), { waits: `ST-1: Check pr-checks is pending on ${head}.` });
  assert.deepEqual(step([paseoReview]), { waits: `ST-1: Check pr-checks has no result on ${head}.` });
  assert.deepEqual(step([ci("success")]), { waits: `ST-1: Check Paseo review has no result on ${head}.` });
  // A failed listed check gets @review: the Reviewer's checks gate hands it to the Fixer, as a review finding.
  const key = `review@${head.slice(0, 8)}`;
  assert.deepEqual(step([paseoReview, ci("failure")]), {
    action: { type: "Command", role: "Reviewer", key, pullRequest: { number: 10, id: "PR_10" }, body: `@review\n🤖 **YADA**\n\nCheck pr-checks failed on ${head}.\n\n${marker(key)}` },
  });
  assert.deepEqual(step([paseoReview, ci("success")]), { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } });
});

// A walk of a split plan through its sub-issues, pass by pass, as the parent's flow sees it. Each sub-issue is planned, started (its
// @worker is among its role events), done (closed as completed by its merged pull request ST-n of #c), or closed without completing it.
// Each card shows where the board stage last moved it, and each native blocked-by relation follows the plan.
async function splitWalk(plan: Posted, blockedBy: Readonly<Record<number, readonly number[]>>) {
  const { flowStep, flowCards } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const numbers = Object.keys(blockedBy).map(Number);
  type Phase = "planned" | "started" | "done" | "dropped";
  const head = (n: number) => String(n % 10).repeat(40);
  const mergedPull = (n: number) => ({ ...pull(30 + n, n - 10, { state: "MERGED", head: head(n) }), body: `🔨 **Worker**\nST-${n - 10} of #${n}\nCloses #${n}` });
  const facts = (phases: Readonly<Record<number, Phase>>, cards: Readonly<Record<number, string>>, comments: readonly Posted[] = [], changes: Record<string, unknown> = {}) => {
    const closed = (n: number) => phases[n] === "done" || phases[n] === "dropped";
    const reason = (n: number) => phases[n] === "done" ? "COMPLETED" : phases[n] === "dropped" ? "NOT_PLANNED" : null;
    return delivered(plan, [splitDone, ...comments], {
      items: [
        boardItem(1, { status: "In work", subIssues: numbers.map((n) => ({
          id: `I_${n}`, number: n, state: closed(n) ? "CLOSED" : "OPEN", stateReason: reason(n), author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n - 10}`, 4002),
        })) }),
        ...numbers.map((n) => boardItem(n, {
          status: cards[n] ?? "Planned", parent: 1,
          blockedBy: blockedBy[n].map((other) => ({ number: other, state: closed(other) ? "CLOSED" : "OPEN", stateReason: reason(other) })),
        })),
      ],
      pulls: { 1: [], ...Object.fromEntries(numbers.map((n) => [n, phases[n] === "done" ? [mergedPull(n)] : []])) },
      admitted: Object.fromEntries(numbers.map((n) => [n, { admittedAt: childAt, events: phases[n] === "planned" ? [] : [workerEvent(n)] }])),
      order: ["PVTI_1", ...numbers.map((n) => `PVTI_${n}`)], ...changes,
    });
  };
  // One pass: the issue's step, which never is a command on the issue itself, and its card moves.
  const pass = (phases: Readonly<Record<number, Phase>>, cards: Readonly<Record<number, string>>, comments: readonly Posted[] = [], changes: Record<string, unknown> = {}) => {
    const shown = facts(phases, cards, comments, changes);
    const step = flowStep(shown);
    assert.ok(!("action" in step) || step.action.type !== "Command" || step.action.issue !== undefined || step.action.role !== "Worker", JSON.stringify(step));
    return { step, cards: flowCards(shown, step) };
  };
  return { pass, mergedPull, head };
}

test("a plan with three subtasks in a chain goes pass by pass through its sub-issues: each card moves through In work to Done, and the issue gets one Book check, its closure, its close, and Done", async () => {
  const { bookCheckRequest } = await import("../src/hub-judgments.ts");
  const { splitClosureId } = await import("../src/questions.ts");
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "ST-1."), ...subtask(3, "ST-2.")]);
  const { pass, mergedPull, head: headOf } = await splitWalk(plan, { 11: [], 12: [11], 13: [12] });
  const inWork = { issue: 1, column: "In work" };
  // ST-1's sub-issue starts first. ST-2 and ST-3 wait for their blockers.
  assert.deepEqual(pass({ 11: "planned", 12: "planned", 13: "planned" }, {}), {
    step: firstWorker(11, await described(plan, 1)), cards: [inWork, { issue: 11, column: "In work" }],
  });
  assert.deepEqual(pass({ 11: "started", 12: "planned", 13: "planned" }, { 11: "In work" }), {
    step: { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11. ST-3: It waits for #12." }, cards: [inWork],
  });
  // #11's pull request merged and closed it: its card goes to Done, and ST-2's sub-issue starts.
  assert.deepEqual(pass({ 11: "done", 12: "planned", 13: "planned" }, { 11: "In work" }), {
    step: firstWorker(12, await described(plan, 2)), cards: [inWork, { issue: 12, column: "In work" }, { issue: 11, column: "Done" }],
  });
  assert.deepEqual(pass({ 11: "done", 12: "started", 13: "planned" }, { 11: "Done", 12: "In work" }), {
    step: { waits: "ST-2: Sub-issue #12 delivers it. ST-3: It waits for #12." }, cards: [inWork],
  });
  assert.deepEqual(pass({ 11: "done", 12: "done", 13: "planned" }, { 11: "Done", 12: "In work" }), {
    step: firstWorker(13, await described(plan, 3)), cards: [inWork, { issue: 13, column: "In work" }, { issue: 12, column: "Done" }],
  });
  // A sub-issue that the owner closed as not planned holds the issue open and In work.
  assert.deepEqual(pass({ 11: "done", 12: "done", 13: "dropped" }, { 11: "Done", 12: "Done", 13: "In work" }), {
    step: { waits: "ST-3: Its sub-issue #13 was closed with state reason NOT_PLANNED." }, cards: [inWork],
  });
  // Every sub-issue closed as completed: the issue's one Book check judges their merged pull requests, from the subtask pull request read.
  const done = { 11: "done", 12: "done", 13: "done" } as const;
  const prs = [11, 12, 13].map((n) => [30 + n, headOf(n)] as const);
  const subject = { ...bookSubject(prs) };
  const judged = pass(done, { 11: "Done", 12: "Done", 13: "In work" });
  assert.deepEqual(judged.step, {
    action: {
      type: "Judge", id: judgmentId(subject.operationId), subject, title: `the merged pull requests of the approved plan ${url("issuecomment-4002")} for the Book check`,
      body: bookCheckRequest([11, 12, 13].map((n) => ({ number: 30 + n, title: `ST-${n - 10}`, body: mergedPull(n).body }))),
    },
  });
  assert.deepEqual(judged.cards, [inWork, { issue: 13, column: "Done" }]);
  // A change: @documenter names the sub-issues. No change: the closure lists each sub-issue with its pull request.
  const change = pass(done, {}, [bookJudged("IC_book", prs, 0.04)]).step;
  assert.ok("action" in change && change.action.type === "Command");
  assert.match(change.action.body, new RegExp(`^Every sub-issue of the approved plan ${url("issuecomment-4002").replace(/[.]/g, "\\.")} is closed as completed: PR https://github\\.test/pull/41, PR https://github\\.test/pull/42, PR https://github\\.test/pull/43\\.$`, "m"));
  const id = splitClosureId(repository, 1, 4002);
  assert.deepEqual(pass(done, {}, [bookJudged("IC_book", prs, 0.97)]).step, {
    action: {
      type: "Closure", id,
      body: [
        `<!-- yada-closure:v1 {"id":"${id}","plan":"${url("issuecomment-4002")}"} -->`,
        `YADA closes this issue: every sub-issue of the approved plan ${url("issuecomment-4002")} is closed as completed.`,
        "",
        ...[11, 12, 13].map((n) => `- ST-${n - 10}: #${n}, PR ${prUrl(30 + n)} merged at head ${headOf(n)}.`),
      ].join("\n"),
    },
  });
  // A stop after the closure comment: the next pass closes the issue, and then its card goes to Done.
  const closure = posted("IC_closure", "example-author[bot]", "2026-10-26T13:00:00Z", `<!-- yada-closure:v1 {"id":"${id}","plan":"x"} -->\nClosed.`);
  assert.deepEqual(pass(done, {}, [closure]).step, { action: { type: "Close", issue: 1, issueId: "I_1" } });
  assert.deepEqual(pass(done, { 11: "Done", 12: "Done", 13: "Done" }, [closure], { states: { 1: closedAsCompleted(1) } }),
    { step: { waits: "Issue #1 is closed as completed.", column: "Done" }, cards: [{ issue: 1, column: "Done" }] });
});

test("a plan with two parallel subtasks starts both sub-issues, in card order, and each card moves through In work to Done on its own", async () => {
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "None.")]);
  const { pass } = await splitWalk(plan, { 11: [], 12: [] });
  const inWork = { issue: 1, column: "In work" };
  // Both are due: the owner's card order puts #12 first.
  assert.deepEqual(pass({ 11: "planned", 12: "planned" }, {}, [], { order: undefined }).step, { reads: { pulls: [], states: [], order: true } });
  assert.deepEqual(pass({ 11: "planned", 12: "planned" }, {}, [], { order: ["PVTI_12", "PVTI_11"] }), {
    step: firstWorker(12, await described(plan, 2)), cards: [inWork, { issue: 12, column: "In work" }],
  });
  assert.deepEqual(pass({ 11: "planned", 12: "started" }, { 12: "In work" }), {
    step: firstWorker(11, await described(plan, 1)), cards: [inWork, { issue: 11, column: "In work" }],
  });
  assert.deepEqual(pass({ 11: "started", 12: "started" }, { 11: "In work", 12: "In work" }).step, { waits: "ST-1: Sub-issue #11 delivers it. ST-2: Sub-issue #12 delivers it." });
  // #12 finishes first, on its own.
  assert.deepEqual(pass({ 11: "started", 12: "done" }, { 11: "In work", 12: "In work" }), {
    step: { waits: "ST-1: Sub-issue #11 delivers it." }, cards: [inWork, { issue: 12, column: "Done" }],
  });
  const both = pass({ 11: "done", 12: "done" }, { 11: "In work", 12: "Done" });
  assert.ok("action" in both.step && both.step.action.type === "Judge");
  assert.deepEqual(both.cards, [inWork, { issue: 11, column: "Done" }]);
});

test("a new revision rewrites the description of each kept open sub-issue: one that has not started gets it in its first @worker, and a running one gets no second Worker; a revision with one subtask runs on the issue unless its sub-issue started", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const revision = (id: string, createdAt: string, number: number, lines: readonly string[]) => posted(id, "example-reviewer[bot]", createdAt, [
    "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", ...lines, "", `<!-- paseo-architect:v1 revision=${number} blocked=false -->`,
  ].join("\n"));
  const r1 = revision("issuecomment-4002", "2026-10-26T10:30:00Z", 2, [...subtask(1, "None."), ...subtask(2, "ST-1.")]);
  const again = commanded("IC_arch2", "2026-10-26T11:00:00Z", "@architect", "architect@q-0000000000000000");
  const r2 = revision("issuecomment-5003", "2026-10-26T11:30:00Z", 3, [...subtask(1, "None."), "### ST-2: Part 2, changed", "- Depends on: ST-1.", "- Acceptance criteria: AC-2.", ""]);
  const splitDone = (plan: number, createdAt: string) => posted(`IC_split_${plan}`, "example-author[bot]", createdAt,
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, plan), plan })} -->\nYADA created the sub-issues.`);
  const child = (n: number, plan: number, changes: Record<string, unknown> = {}) => ({
    id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, plan), ...changes,
  });
  const board = (one: unknown, two: unknown, eleven = "OPEN") => [
    boardItem(1, { status: "In work", subIssues: [one, two] }), boardItem(11, { status: "In work", parent: 1 }),
    boardItem(12, { parent: 1, blockedBy: [{ number: 11, state: eleven, stateReason: eleven === "OPEN" ? null : "COMPLETED" }] }),
  ];
  const step = (items: unknown, changes: Record<string, unknown> = {}) => flowStep(facts([pm, spec, architect, r1, splitDone(4002, "2026-10-26T10:44:00Z"), again, r2, splitDone(5003, "2026-10-26T11:45:00Z")], {
    labels: [labeled("agent:approved", "2026-10-26T11:41:00Z", "alice")], pulls: { 1: [], 11: [], 12: [] }, states: { 1: open },
    runs: { IC_pm: "ended", IC_arch: "ended", IC_arch2: "ended" }, items, admitted: admittedChildren([11, 12], [11]), ...changes,
  }));
  // ST-1's Worker runs on #11. Revision 3 changes ST-2. Both open sub-issues get revision 3's description, one per pass.
  const d1 = step(board(child(1, 4002, { title: "One / ST-1: Part 1" }), child(2, 4002, { title: "One / ST-2: Part 2, changed" })));
  assert.ok("action" in d1 && d1.action.type === "Describe" && d1.action.issue === 11);
  const d2 = step(board(child(1, 5003, { title: "One / ST-1: Part 1" }), child(2, 4002, { title: "One / ST-2: Part 2, changed" })));
  assert.ok("action" in d2 && d2.action.type === "Describe" && d2.action.issue === 12);
  assert.equal(d2.action.body, await described3(r2, 2));
  // ST-1 gets no second Worker, and ST-2 waits for it. Once #11 is done, ST-2's first @worker quotes revision 3.
  const described2 = [child(1, 5003, { title: "One / ST-1: Part 1" }), child(2, 5003, { title: "One / ST-2: Part 2, changed" })] as const;
  assert.deepEqual(step(board(...described2)), { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11." });
  const closed = [{ ...described2[0], state: "CLOSED", stateReason: "COMPLETED" }, described2[1]] as const;
  assert.deepEqual(step(board(...closed, "CLOSED")), firstWorker(12, await described3(r2, 2)));

  // A revision with one subtask: its started sub-issue goes on, and the issue gets no @worker. One that did not start runs on the issue.
  const r3 = revision("issuecomment-6004", "2026-10-26T12:30:00Z", 4, subtask(1, "None."));
  const single = (admitted: unknown) => flowStep(facts([pm, spec, architect, r1, splitDone(4002, "2026-10-26T10:44:00Z"), again, r3], {
    labels: [labeled("agent:approved", "2026-10-26T12:41:00Z", "alice")], pulls: { 1: [], 11: [] }, states: { 1: open },
    runs: { IC_pm: "ended", IC_arch: "ended", IC_arch2: "ended" }, items: [boardItem(1, { subIssues: [child(1, 6004, { title: "One / ST-1: Part 1" })] }), boardItem(11, { parent: 1 })],
    admitted,
  }));
  assert.deepEqual(single(admittedChildren([11], [11])), { waits: "ST-1: Sub-issue #11 delivers it." });
  assert.deepEqual(single(admittedChildren([11])), {
    action: { type: "Command", role: "Worker", key: "worker-ST-1@plan-r4", body: commandOf("@worker ST-1", "worker-ST-1@plan-r4", [], planBrief(1, 4, "issuecomment-6004")) },
  });
});

test("a subtask that runs on the issue closes its sub-issue once its pull request merges, and once every sub-issue is closed as completed the issue gets its closure comment, its close as completed, and Done", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const { splitClosureId } = await import("../src/questions.ts");
  const plan = planOf([...subtask(1, "None."), ...subtask(2, "ST-1.")]);
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const child = (n: number, state = "OPEN", stateReason: string | null = null) => ({
    id: `I_1${n}`, number: 10 + n, state, stateReason, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, 4002),
  });
  const items = (one: ReturnType<typeof child>, two: ReturnType<typeof child>) => [
    boardItem(1, { status: "In work", subIssues: [one, two] }), boardItem(11, { status: "Planned" }), boardItem(12, { status: "In work" }),
  ];
  const merged = (number: number, st: number) => pull(number, st, { state: "MERGED", head: String(st).repeat(40) });
  // The Book check found no change to the Book's map, so the closure follows without the Documenter.
  const noChange = bookJudged("IC_book", [[20, "1".repeat(40)], [21, "2".repeat(40)]], 0.97);
  const step = (changes: Record<string, unknown>) => flowStep(delivered(plan, [splitDone, noChange], changes));
  // Both subtasks started on the issue, before sub-issues ran their own Worker: they finish there. A stop after the merge, before the
  // close of the sub-issue: the next pass closes it.
  assert.deepEqual(step({ items: items(child(1), child(2)), pulls: { 1: [merged(20, 1), pull(21, 2)], 11: [], 12: [] } }), { action: { type: "Close", issue: 11, issueId: "I_11" } });
  const done = { items: items(child(1, "CLOSED", "COMPLETED"), child(2, "CLOSED", "COMPLETED")), pulls: { 1: [merged(20, 1), merged(21, 2)], 11: [], 12: [] } };
  const id = splitClosureId(repository, 1, 4002);
  assert.deepEqual(step(done), {
    action: {
      type: "Closure", id,
      body: [
        `<!-- yada-closure:v1 {"id":"${id}","plan":"${url("issuecomment-4002")}"} -->`,
        `YADA closes this issue: every sub-issue of the approved plan ${url("issuecomment-4002")} is closed as completed.`,
        "",
        `- ST-1: #11, PR ${prUrl(20)} merged at head ${"1".repeat(40)}.`,
        `- ST-2: #12, PR ${prUrl(21)} merged at head ${"2".repeat(40)}.`,
      ].join("\n"),
    },
  });
  // A stop after the closure comment: the next pass closes the issue, and once GitHub shows it closed as completed, its card goes to Done.
  const closure = posted("IC_closure", "example-author[bot]", "2026-10-26T13:00:00Z", `<!-- yada-closure:v1 {"id":"${id}","plan":"x"} -->\nClosed.`);
  assert.deepEqual(flowStep(delivered(plan, [splitDone, closure], done)), { action: { type: "Close", issue: 1, issueId: "I_1" } });
  assert.deepEqual(flowStep(delivered(plan, [splitDone, closure], { ...done, states: { 1: closedAsCompleted(1) } })), { waits: "Issue #1 is closed as completed.", column: "Done" });
  assert.deepEqual(flowStep(delivered(plan, [splitDone, closure], { ...done, states: { 1: { ...closedAsCompleted(1), stateReason: "NOT_PLANNED" } } })),
    { waits: "Issue #1 was closed with state reason NOT_PLANNED. YADA leaves it closed." });
  // A sub-issue closed as completed without a merged pull request counts too, and the closure names it so.
  const byHand = flowStep(delivered(plan, [splitDone, bookJudged("IC_book", [[20, "1".repeat(40)]], 0.97)], { ...done, pulls: { 1: [merged(20, 1)], 11: [], 12: [] } }));
  assert.ok("action" in byHand && byHand.action.type === "Closure");
  assert.match(byHand.action.body, /^- ST-2: #12, closed as completed without a merged pull request\.$/m);
  // A plan with one subtask has no sub-issue: its closure names the pull request alone.
  const single = flowStep(delivered(planOf(subtask(1, "None.")), [bookJudged("IC_book", [[20, "1".repeat(40)]], 0.97)], { pulls: { 1: [merged(20, 1)] } }));
  assert.ok("action" in single && single.action.type === "Closure");
  assert.match(single.action.body, new RegExp(`^- ST-1: PR ${prUrl(20).replace(/[.]/g, "\\.")} merged at head 1{40}\\.$`, "m"));
});

test("a sub-issue of the flow runs its own Worker route, whatever its labels: it waits for its first @worker, its run, question, pull request, merge, and close are its own, and only its card moves", async () => {
  const { flowStep, flowCards } = await flow();
  const { hubSubtaskMarker } = await import("../src/split.ts");
  const description = `${hubSubtaskMarker(1, "ST-2", 4002)}\n### ST-2: Part 2\n- Depends on: ST-1.\n\nPlan: ${url("issuecomment-4002")}, revision 2 of #1.`;
  const childUrl = "https://github.test/issues/12";
  // Sub-issue #12 as the hub pass reads it: YADA wrote it, and the owner moved its card to Planned, which admits it. Its labels at the
  // admission name its parent, which would route an issue to the Architect.
  function child(comments: readonly Posted[], changes: Record<string, unknown> = {}, pullRequests: readonly EventPullRequest[] = []) {
    const roleFacts: RoleFacts = {
      issue: { number: 12, url: childUrl, title: "One / ST-2: Part 2", body: description, author: "example-author[bot]" },
      comments: comments.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author })), pullRequests,
    };
    const events = roleEvents(roleFacts, logins, childAt);
    assert.ok(typeof events !== "string");
    return {
      repository, issue: 12, admittedAt: childAt, route: { product: false, architect: true }, owner: "alice", logins, agentLogin: "example-author", rule,
      facts: roleFacts, events, runs: Object.fromEntries(events.map((event) => [event.id, "ended"])),
      comments: [record(), ...comments.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author: author.replace(/\[bot\]$/, ""), editor: null, lastEditedAt: null }))],
      labels: [], issueLabels: [], now, pulls: { 12: [] }, states: { 12: { id: "I_12", state: "OPEN", stateReason: null } }, ...changes,
    } as Parameters<typeof flowStep>[0];
  }
  // The sub-issue reads its own pull requests and state first, and waits for its parent's @worker.
  assert.deepEqual(flowStep(child([], { pulls: undefined, states: undefined })), { reads: { pulls: [12], states: [12] } });
  assert.deepEqual(flowStep(child([])), { waits: "Issue #12 waits for its first @worker from #1." });
  assert.deepEqual(flowCards(child([]), flowStep(child([]))), []);
  // Its parent posted @worker on it. The run waits and runs there, and its card goes to In work.
  const key = `worker@admission-${childAt}`;
  const command = posted("IC_c12", "example-author[bot]", "2026-10-26T10:50:00Z", commandOf("@worker", key, [], subBrief(12, description)));
  for (const [state, text] of [["waiting", "has not started yet."], ["running", "runs."], ["unknown", "has an unknown state."]] as const) {
    assert.deepEqual(flowStep(child([command], { runs: { IC_c12: state } })), { waits: `The Worker run of ${url("IC_c12")} ${text}` });
  }
  const running = child([command], { runs: { IC_c12: "running" } });
  assert.deepEqual(flowCards(running, flowStep(running)), [{ issue: 12, column: "In work" }]);
  // Its run ended without a pull request: the failed question is asked on the sub-issue, and only its card goes to Stuck.
  const workerKey = roleKey(repository, "Worker", "IC_c12");
  const id = questionId(workerKey, "failed");
  const reason = `The Worker run of ${url("IC_c12")} ended without an open or merged pull request for ST-2. It left no reply.`;
  const asked = flowStep(child([command]));
  assert.deepEqual(asked, {
    action: { type: "Question", id, kind: "failed", operationId: workerKey, body: questionBody({ kind: "failed", operationId: workerKey, owner: "alice", role: "Worker", resultUrl: null, reason, roleQuestions: [], doneEffect } as QuestionFacts) },
  });
  assert.deepEqual(flowCards(child([command]), asked), [{ issue: 12, column: "Stuck" }]);
  const question = asking("IC_question", "2026-10-26T11:05:00Z", id);
  assert.deepEqual(flowStep(child([command, question])), { waits: `Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
  // The owner's retry there posts @worker on it again, with YADA's newest description as its brief, which the step reads first. Another
  // account's edit of the description does not become the brief, and a description that GitHub cannot show waits.
  const retry = posted("IC_retry", "alice", "2026-10-26T11:10:00Z", `yada ${id} retry\nUse the old API.`);
  assert.deepEqual(flowStep(child([command, question, retry])), { reads: { pulls: [], states: [], owned: [12] } });
  const relay = [`alice answered question ${id} with retry on 2026-10-26T11:10:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`, "> Use the old API."];
  assert.deepEqual(flowStep(child([command, question, retry], { owned: { 12: { body: description } } })), {
    action: { type: "Command", role: "Worker", key: `worker@${id}`, body: commandOf("@worker", `worker@${id}`, relay, subBrief(12, description)) },
  });
  const unknown = "The issue's edit history has no body version by example-author.";
  assert.deepEqual(flowStep(child([command, question, retry], { owned: { 12: { reason: unknown } } })),
    { waits: `The description of sub-issue #12 by YADA is unknown: ${unknown}` });
  // A blocked Worker asks there too, and its retry runs the Worker again.
  const blocked = posted("IC_blocked", "example-author[bot]", "2026-10-26T11:00:00Z", "🔨 **Worker**\n[paseo-worker:blocked]\nThe plan misses the migration.");
  const stuck = flowStep(child([command, blocked]));
  assert.ok("action" in stuck && stuck.action.type === "Question");
  assert.match(stuck.action.body, /reported blocked in .*IC_blocked\. Your retry runs the Worker again with your answer\./);

  // Its pull request ST-2 of #12 closes it: the review, the P2 triage, and the merge rule act on it from the sub-issue's flow.
  const head12 = "c".repeat(40);
  const own = (changes: Partial<Pull> = {}) => ({
    ...pull(40, 2, { head: head12, closes: ["example/one#12"] }), body: "🔨 **Worker**\nST-2 of #12\nCloses #12", ...changes,
  });
  const opened40 = opened(40, 2, { body: "🔨 **Worker**\nST-2 of #12\nCloses #12", reviews: [{ ...review("PRR_ok", "2026-10-26T11:30:00Z", "approved", head12), url: `${prUrl(40)}#PRR_ok` }] });
  const reviewed = (changes: Partial<Pull> = {}) => child([command], { pulls: { 12: [own(changes)] }, runs: { IC_c12: "ended", PR_40: "ended" } }, [opened40]);
  assert.deepEqual(flowStep(reviewed()), { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: head12 } } });
  assert.deepEqual(flowStep(reviewed({ closes: ["example/one#12", "example/one#1"] })),
    { action: {
      type: "Command", role: "Reviewer", key: `review@${head12.slice(0, 8)}`, pullRequest: { number: 40, id: "PR_40" },
      body: `@review\n🤖 **YADA**\n\nPR ${prUrl(40)} would close example/one#1. Name each other issue in its body with "Refs #N", not with a closing keyword.\n\n${marker(`review@${head12.slice(0, 8)}`)}`,
    } });
  assert.deepEqual(flowStep(child([command], { pulls: { 12: [own()] }, runs: { IC_c12: "ended", PR_40: "running" } }, [opened40])), { waits: `The Reviewer run of ${prUrl(40)} runs.` });
  // Merged: the sub-issue closes as completed, without a Book check of its own, and its card goes to Done.
  assert.deepEqual(flowStep(child([command], { pulls: { 12: [own({ state: "MERGED" })] } })), { action: { type: "Close", issue: 12, issueId: "I_12" } });
  const closed = child([command], { pulls: { 12: [own({ state: "MERGED" })] }, states: { 12: { id: "I_12", state: "CLOSED", stateReason: "COMPLETED" } } });
  assert.deepEqual(flowStep(closed), { waits: "Issue #12 is closed as completed.", column: "Done" });
  assert.deepEqual(flowCards(closed, flowStep(closed)), [{ issue: 12, column: "Done" }]);

  // The same marker by another author is an ordinary issue.
  const copied = facts([], { facts: { issue: { number: 11, url: issueUrl, title: "Copy", body: `${hubSubtaskMarker(1, "ST-1")}\nCopy.`, author: "mallory" }, comments: [], pullRequests: [] } });
  assert.ok("action" in flowStep(copied));
});

test("the board follows the step: Stuck for a question, In work for a command or a run, Done when closed", async () => {
  const { flowStep, flowCards } = await flow();
  const { hubSubtaskMarker } = await import("../src/split.ts");
  const plain = facts([pm], { runs: { IC_pm: "running" } });
  assert.deepEqual(flowCards(plain, { waits: "Question q-1 waits for an answer: x", column: "Stuck" }), [{ issue: 1, column: "Stuck" }]);
  assert.deepEqual(flowCards(plain, flowStep(facts([]))), [{ issue: 1, column: "In work" }]);
  assert.deepEqual(flowCards(plain, { waits: "runs" }), [{ issue: 1, column: "In work" }]);
  assert.deepEqual(flowCards(facts([pm]), { waits: "ended" }), []);
  assert.deepEqual(flowCards(facts([pm]), { reads: { pulls: [1], states: [1] } }), []);
  // A sub-issue of the flow closed as completed has its card moved to Done.
  const child = (number: number, state: string, author = "example-author") => ({
    id: `I_${number}`, number, state, stateReason: state === "CLOSED" ? "COMPLETED" : null, author, firstLine: hubSubtaskMarker(1, `ST-${number - 10}`),
  });
  const items = [
    boardItem(1, { subIssues: [child(11, "CLOSED"), child(12, "OPEN"), child(13, "CLOSED", "mallory"), child(14, "CLOSED")] }),
    boardItem(11, { status: "Planned" }), boardItem(12), boardItem(13), boardItem(14, { status: "Done" }),
  ];
  assert.deepEqual(flowCards(facts([pm], { items }), { waits: "Issue #1 is closed as completed.", column: "Done" }), [{ issue: 1, column: "Done" }, { issue: 11, column: "Done" }]);
});

test("a Worker command names its subtasks right after the command, and a check's newest context of its app decides", async () => {
  const { commandSubtasks, headCheck } = await flow();
  assert.deepEqual(commandSubtasks("@worker ST-2\n🤖 **YADA**"), [2]);
  assert.deepEqual(commandSubtasks("@worker ST-2, ST-3 and then ST-4"), [2, 3]);
  assert.deepEqual(commandSubtasks("@worker please do ST-2"), []);
  assert.deepEqual(commandSubtasks("@worker"), []);
  const check = (app: string | null, result: "success" | "failure" | "pending", at: string | null) => ({ name: "ci", app, result, at });
  assert.equal(headCheck([], "ci", null), "missing");
  assert.equal(headCheck([check("a", "failure", "2026-10-26T10:00:00Z"), check("a", "success", "2026-10-26T11:00:00Z")], "ci", "a"), "success");
  assert.equal(headCheck([check("a", "success", "2026-10-26T11:00:00Z"), check("b", "failure", "2026-10-26T12:00:00Z")], "ci", "a"), "success");
  assert.equal(headCheck([check("a", "success", "2026-10-26T11:00:00Z"), check("b", "failure", "2026-10-26T12:00:00Z")], "ci", null), "failure");
  assert.equal(headCheck([check(null, "pending", null), check("a", "success", "2026-10-26T11:00:00Z")], "ci", null), "pending");
});

test("a new plan revision keeps the open sub-issue of each subtask that it still has and retitles it, creates one for a new subtask, and retires one whose subtask it dropped", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const { retiredNoticeBody, retiredNoticeId } = await import("../src/questions.ts");
  const revision = (id: string, createdAt: string, number: number, lines: readonly string[]) => posted(id, "example-reviewer[bot]", createdAt, [
    "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", ...lines, "", `<!-- paseo-architect:v1 revision=${number} blocked=false -->`,
  ].join("\n"));
  // Revision 2 had ST-1 and ST-2, with their sub-issues and its split comment, and a Worker command for ST-1. The owner ran the Architect
  // again, and approved revision 3: ST-1 under a new heading, ST-2 dropped, and a new ST-3.
  const r1 = revision("issuecomment-4002", "2026-10-26T10:30:00Z", 2, [...subtask(1, "None."), ...subtask(2, "ST-1.")]);
  const splitComment = (plan: number, createdAt: string) => posted(`IC_split_${plan}`, "example-author[bot]", createdAt,
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, plan), plan })} -->\nYADA created the sub-issues.`);
  const oldWorker = commanded("IC_w1", "2026-10-26T10:50:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const again = commanded("IC_arch2", "2026-10-26T11:00:00Z", "@architect", "architect@q-0000000000000000");
  const r2 = revision("issuecomment-5003", "2026-10-26T11:30:00Z", 3, [
    "### ST-1: Show the new cover", "- Depends on: None.", "", ...subtask(3, "ST-1."),
  ]);
  const label = labeled("agent:approved", "2026-10-26T11:41:00Z", "alice");
  const child = (number: number, st: string, title: string, changes: Record<string, unknown> = {}) => ({
    id: `I_${number}`, number, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, st), title, ...changes,
  });
  // #11 was created under the earlier marker, which names the plan comment of revision 2.
  const eleven = child(11, "ST-1", "One / ST-1: Part 1", { firstLine: hubSubtaskMarker(1, "ST-1", 4002) });
  const twelve = child(12, "ST-2", "One / ST-2: Part 2");
  const board = (...children: unknown[]) => [
    boardItem(1, { status: "In work", subIssues: children }), ...[11, 12, 13].map((number) => boardItem(number, { parent: 1 })),
  ];
  const runs = { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", IC_arch2: "ended" };
  const step = (comments: readonly Posted[], items: unknown, changes: Record<string, unknown> = {}) => flowStep(facts([
    pm, spec, architect, r1, splitComment(4002, "2026-10-26T10:44:00Z"), oldWorker, again, r2, ...comments,
  ], { labels: [label], pulls: { 1: [], 11: [], 12: [], 13: [] }, states: { 1: open }, runs, items, order: ["PVTI_11", "PVTI_13"], admitted: admittedChildren([11, 13]), ...changes }));
  // The split stage gets revision 3's plan, with #11 for ST-1: no second sub-issue for a kept subtask, and a new one only for ST-3.
  assert.deepEqual(step([], board(eleven, twelve)), {
    action: {
      type: "Split", children: [{ task: "ST-1", child: eleven }, { task: "ST-3", child: null }],
      plan: {
        repository, parent: 1, parentTitle: "One", planUrl: url("issuecomment-5003"), planId: 5003, hub: { revision: 3, body: r2.body },
        tasks: [
          { id: "ST-1", title: "Show the new cover", scope: "### ST-1: Show the new cover\n- Depends on: None.", acceptanceCriteria: [], blockedBy: [] },
          { id: "ST-3", title: "Part 3", scope: "### ST-3: Part 3\n- Depends on: ST-1.\n- Acceptance criteria: AC-1.", acceptanceCriteria: [], blockedBy: ["ST-1"] },
        ],
      },
    },
  });
  // Once revision 3's split comment exists, #12, whose ST-2 the plan dropped, is retired with a comment and a close as not planned.
  const thirteen = child(13, "ST-3", "One / ST-3: Part 3", { firstLine: hubSubtaskMarker(1, "ST-3", 5003) });
  const done = splitComment(5003, "2026-10-26T11:45:00Z");
  const body = retiredNoticeBody({ repository, issue: 1, child: 12, st: "ST-2", planUrl: url("issuecomment-5003") });
  assert.equal(body, [
    `<!-- yada-notice:v1 {"id":"${retiredNoticeId(repository, 1, 12)}","plan":"${url("issuecomment-5003")}"} -->`,
    `YADA closes this sub-issue as not planned: the approved plan ${url("issuecomment-5003")} of #1 has no ST-2.`,
  ].join("\n"));
  assert.deepEqual(step([done], board(eleven, twelve, thirteen)), { action: { type: "Retire", issue: 12, issueId: "I_12", id: retiredNoticeId(repository, 1, 12), body } });
  // Then #11 gets the title of ST-1's new heading.
  const retired = { ...twelve, state: "CLOSED", stateReason: "NOT_PLANNED" };
  assert.deepEqual(step([done], board(eleven, retired, thirteen)), { action: { type: "Retitle", issue: 11, issueId: "I_11", title: "One / ST-1: Show the new cover" } });
  // Then #11 gets revision 3's description, once no other write is due: here #13 waits for #11.
  const renamed = { ...eleven, title: "One / ST-1: Show the new cover" };
  const waiting = board(renamed, retired, thirteen).map((item) => item.issue === 13 ? { ...item, blockedBy: [{ number: 11, state: "OPEN", stateReason: null }] } : item);
  const describe = step([done], waiting);
  assert.ok("action" in describe && describe.action.type === "Describe" && describe.action.issue === 11);
  assert.equal(describe.action.body.split("\n", 1)[0], hubSubtaskMarker(1, "ST-1", 5003));
  // Then ST-1 starts on its sub-issue under revision 3, with revision 3's description: the Worker command of revision 2 on the issue
  // ended, and does not count for it.
  const described = { ...renamed, firstLine: hubSubtaskMarker(1, "ST-1", 5003) };
  assert.deepEqual(step([done], board(described, retired, thirteen)), firstWorker(11, await described3(r2, 1)));
  // A sub-issue without a known title is not retitled.
  const { title: _, ...untitled } = described;
  assert.equal((step([done], board(untitled, retired, thirteen)) as { action: { type: string } }).action.type, "Command");
  // While the Worker of revision 2 still runs on the issue for ST-1, ST-1 finishes there: its sub-issue gets no @worker, and the
  // issue no second Worker. ST-3 waits for ST-1's sub-issue.
  const blocked = board(described, retired, thirteen).map((item) => item.issue === 13 ? { ...item, blockedBy: [{ number: 11, state: "OPEN", stateReason: null }] } : item);
  assert.deepEqual(step([done], blocked, { runs: { ...runs, IC_w1: "running" } }), { waits: `ST-1: The Worker run of ${url("IC_w1")} runs. ST-3: It waits for #11.` });
});

test("the run of an event delivered as a message to a living agent ends once the agent stops after a change since the message", async () => {
  const { runState } = await flow();
  const run = runState as (...input: unknown[]) => unknown;
  // The living agent A got the message at 11:00, the time of its newest message. The event's own key has no creation.
  const living = "11111111-2222-4333-8444-555555555555";
  const derived = derivedAgentId(productKey);
  const agent = (changes: Partial<AgentState> = {}): AgentState => ({
    id: living, labels: {}, status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null,
    updatedAt: "2026-10-26T11:55:00Z", createdAt: "2026-10-26T09:00:00Z", lastUserMessageAt: "2026-10-26T11:00:00Z", archivedAt: null, workspaceId: null, ...changes,
  } as AgentState);
  const cases: [unknown[], unknown][] = [
    // This pass sent it: it runs.
    [[null, [agent()], derived, now, true], "running"],
    // A timeline shows it: the agent's state decides.
    [[null, [agent({ status: "running", activeTurnId: "turn-2" })], derived, now, false, living], "running"],
    [[null, [agent()], derived, now, false, living], "idle"],
    [[null, [agent({ updatedAt: "2026-10-26T11:15:00.001Z" })], derived, now, false, living], "idle"],
    [[null, [agent({ updatedAt: "2026-10-26T11:15:00Z" })], derived, now, false, living], "ended"],
    // Not running, but nothing changed after the message: it has not run yet.
    [[null, [agent({ updatedAt: "2026-10-26T11:00:00Z" })], derived, now, false, living], "waiting"],
    // Archived, for example past its maxRuntime, or gone: ended.
    [[null, [agent({ archivedAt: "2026-10-26T11:58:00Z" })], derived, now, false, living], "ended"],
    [[null, [], derived, now, false, living], "ended"],
    [[null, { reason: "listing failed" }, derived, now, false, living], "unknown"],
    // Not delivered yet: it waits for the hub pass.
    [[null, [agent()], derived, now, false], "waiting"],
  ];
  for (const [input, expected] of cases) assert.deepEqual(run(...input), expected, JSON.stringify(input));
});

test("a role's living agent is done once the approval label counts for the newest spec or plan of the issue", async () => {
  const { approvedRoles } = await flow() as Record<string, any>;
  const specApproved = [labeled("agent:spec-approved", "2026-10-26T09:41:00Z")];
  assert.deepEqual(approvedRoles(facts([pm, spec])), []);
  assert.deepEqual(approvedRoles(facts([pm, spec], { labels: specApproved })), ["Product"]);
  // A label before the spec, or by another account, does not count.
  assert.deepEqual(approvedRoles(facts([pm, spec], { labels: [labeled("agent:spec-approved", "2026-10-26T09:20:00Z")] })), []);
  assert.deepEqual(approvedRoles(facts([pm, spec], { labels: [labeled("agent:spec-approved", "2026-10-26T09:41:00Z", "mallory")] })), []);
  // A newer Product run without its spec yet: the label counts for no newest spec.
  const again = posted("IC_again", "alice", "2026-10-26T09:50:00Z", "@pm more");
  assert.deepEqual(approvedRoles(facts([pm, spec, again], { labels: specApproved })), []);
  // The plan's label: both roles are done.
  const both = [...specApproved, labeled("agent:approved", "2026-10-26T10:31:00Z")];
  assert.deepEqual(approvedRoles(facts([pm, spec, architect, plan], { labels: both })), ["Product", "Architect"]);
  assert.deepEqual(approvedRoles(facts([pm, spec, architect, plan], { labels: specApproved })), ["Product"]);
});

// The P2 triage before a merge (Book chapter 22, "P2 triage"): an approving review of the reviewer app with a P2 section.
const sha16 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const p2Review = (id: string, submittedAt: string, advisories: readonly string[], reviewed = head, pr = 10) => ({
  ...review(id, submittedAt, "approved", reviewed), url: `${prUrl(pr)}#${id}`,
  body: [
    "🔍 **Reviewer**", "[paseo-review:approved]", "", "## P2 advisories", "", ...advisories.map((text) => `- ${text}`), "",
    `<!-- paseo-review:v1 round=1 head=${reviewed} verdict=approved -->`,
  ].join("\n"),
});
// The body of YADA's backlog issue of one advisory, after the sections of the project's bug template.
const backlogBody = (advisory: string, kind: "a bug" | "an enhancement", reviewUrl: string, pr = 10) => [
  "🤖 **YADA**", "", "## Observed behavior", "", advisory, "", "## Expected behavior", "", "The advisory is resolved, as the review describes.", "",
  "## Steps to reproduce", "", `The review ${reviewUrl} of PR ${prUrl(pr)} gives the evidence.`, "",
  "## Impact and severity", "", `P2 minor: a P2 advisory of the Reviewer that YADA filed as ${kind} for the backlog.`, "",
  "## Found in", "", `PR ${prUrl(pr)}, review ${reviewUrl}.`, "",
  `<!-- yada-p2:v1 {"pr":${pr},"advisory":"${sha16(advisory)}"} -->`,
].join("\n");

test("before the merge, the P2 advisories of the reviewer app's reviews are judged once on the pull request, each one that is not a sure skip becomes one [agent-review] issue per pass, and the triage comment of the head lets the merge go on", async () => {
  const { flowStep } = await flow();
  const { p2TriageQuestions, p2TriageRequest } = await import("../src/hub-judgments.ts");
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const [readme, rename, retry] = ["The README still names the old flag.", "Rename the helper for clarity.", "The retry has no upper bound."];
  // Two approving reviews of the reviewer app. The second repeats an advisory of the first, which counts once.
  const first = p2Review("PRR_1", "2026-10-26T11:20:00Z", [readme, rename]);
  const second = p2Review("PRR_2", "2026-10-26T11:30:00Z", [readme, retry]);
  const items = [readme, rename, retry];
  const target = { number: 10, id: "PR_10" };
  const step = (comments: readonly ReturnType<typeof prComment>[] = [], changes: Record<string, unknown> = {}) => flowStep(delivered(plan, [command], {
    pulls: { 1: [pull(10, 1)] }, filed: [], ...changes,
  }, [opened(10, 1, { reviews: [first, second], comments })]));

  // The triage reads the repository's issues that YADA created first, to find the ones that it filed.
  assert.deepEqual(step([], { filed: undefined }), { reads: { pulls: [], states: [], issues: true } });
  // One judgment per pull request and set of advisories, recorded on the pull request.
  const advisoryDigest = digest(JSON.stringify(items));
  const subject = { operationId: `p2@${repository}#10:${advisoryDigest.slice(7, 23)}`, point: "Reviewer" as const, resultUrl: prUrl(10), digest: advisoryDigest, questions: p2TriageQuestions(items) };
  const pr = opened(10, 1);
  assert.deepEqual(step(), {
    action: {
      type: "Judge", id: judgmentId(subject.operationId), subject, title: `the P2 advisories of PR ${prUrl(10)}`, pullRequest: target,
      body: p2TriageRequest({ number: 10, title: pr.title, body: pr.body }, [first.body, second.body]),
    },
  });
  // The judgment files the first advisory as a bug, skips the second for sure, and is not sure of the third: it is filed too.
  const choice = (value: string, probability: number) => ({ type: "choice" as const, choice: value, probabilities: { [value]: probability } });
  const answers = { p2_1: choice("issue", 0.95), p2_1_kind: choice("bug", 0.93), p2_2: choice("skip", 0.97), p2_3: choice("issue", 0.6), p2_3_kind: choice("enhancement", 0.7) };
  const judgment = prComment("PRC_judgment", "2026-10-26T11:40:00Z", "example-author[bot]", judgmentBody({ ...subject, answers }));
  const fileReadme = {
    action: { type: "File", id: `#10/p2-${sha16(readme)}`, title: `[agent-review] ${readme}`, labels: ["agent:backlog", "bug"], body: backlogBody(readme, "a bug", first.url) },
  };
  assert.deepEqual(step([judgment]), fileReadme);
  // One issue per pass: the next pass finds the first by its marker and files the next one. An issue of another author does not count.
  const filed = (number: number, advisory: string, author = "example-author", state = "OPEN") =>
    ({ id: `I_${number}`, number, state, body: backlogBody(advisory, "a bug", first.url), author, parent: null });
  assert.deepEqual(step([judgment], { filed: [filed(31, readme)] }), {
    action: { type: "File", id: `#10/p2-${sha16(retry)}`, title: `[agent-review] ${retry}`, labels: ["agent:backlog", "enhancement"], body: backlogBody(retry, "an enhancement", second.url) },
  });
  assert.deepEqual(step([judgment], { filed: [filed(31, readme, "mallory")] }), fileReadme);
  // A stop after the last issue, before the triage comment: the next pass posts the triage comment of the head, also when an issue
  // was closed since.
  const both = { filed: [filed(31, readme), filed(32, retry, "example-author", "CLOSED")] };
  const triage = [
    `<!-- yada-p2-triage:v1 {"head":"${head}"} -->`, `YADA triaged the P2 advisories of PR ${prUrl(10)} at head ${head}: ${judgment.url}.`, "",
    `- #31: ${readme}`, `- skipped: ${rename}`, `- #32: ${retry}`,
  ].join("\n");
  assert.deepEqual(step([judgment], both), { action: { type: "Triage", head, pullRequest: target, body: triage } });
  // The triage comment of the head lets the merge rule go on, without the issue read.
  const merge = { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } };
  const triaged = prComment("PRC_triage", "2026-10-26T11:50:00Z", "example-author[bot]", triage);
  assert.deepEqual(step([judgment, triaged], both), merge);
  assert.deepEqual(step([judgment, triaged], { filed: undefined }), merge);
  // A triage comment of another head, or by another author, does not count.
  const older = prComment("PRC_older", "2026-10-26T11:50:00Z", "example-author[bot]", triage.replace(`"head":"${head}"`, `"head":"${"b".repeat(40)}"`));
  const byOwner = prComment("PRC_owner", "2026-10-26T11:50:00Z", "alice", triage);
  assert.deepEqual(step([judgment, older, byOwner], both), step([judgment], both));

  // A failed call waits for a later pass. A permanent failure files every advisory as a bug, and the triage comment names the failure.
  const failure = (permanent: boolean) => ({ judging: { reason: "The Decisions API returned HTTP 422.", permanent } });
  assert.deepEqual(step([], failure(false)), { waits: "ST-1: The Decisions API returned HTTP 422." });
  assert.deepEqual(step([], failure(true)), fileReadme);
  const all = { filed: [filed(31, readme), filed(32, rename), filed(33, retry)] };
  assert.deepEqual(step([], { ...all, ...failure(true) }), {
    action: {
      type: "Triage", head, pullRequest: target,
      body: [
        `<!-- yada-p2-triage:v1 {"head":"${head}"} -->`,
        `YADA triaged the P2 advisories of PR ${prUrl(10)} at head ${head} without a judgment: The Decisions API returned HTTP 422.`, "",
        `- #31: ${readme}`, `- #32: ${rename}`, `- #33: ${retry}`,
      ].join("\n"),
    },
  });
  // A pull request whose reviews have no P2 advisory needs no triage and no issue read.
  const plain = flowStep(delivered(plan, [command], { pulls: { 1: [pull(10, 1)] } }, [opened(10, 1, { reviews: [review("PRR_ok", "2026-10-26T11:30:00Z", "approved")] })]));
  assert.deepEqual(plain, merge);
});

test("once every subtask merged, the Book check is judged once: no change goes on to the closure, and a change or an answer that does not count posts @documenter", async () => {
  const { flowStep, flowCards } = await flow();
  const { bookCheckRequest } = await import("../src/hub-judgments.ts");
  const plan = planOf(subtask(1, "None."));
  const merged = pull(20, 1, { state: "MERGED", head: "1".repeat(40) });
  const prs = [[20, "1".repeat(40)]] as const;
  const step = (comments: readonly Posted[] = [], changes: Record<string, unknown> = {}) =>
    flowStep(delivered(plan, comments, { pulls: { 1: [merged] }, ...changes }, [opened(20, 1)]));
  const subject = bookSubject(prs);
  assert.deepEqual(step(), {
    action: {
      type: "Judge", id: judgmentId(subject.operationId), subject, title: `the merged pull requests of the approved plan ${url("issuecomment-4002")} for the Book check`,
      body: bookCheckRequest([{ number: 20, title: "ST-1", body: opened(20, 1).body }]),
    },
  });
  // No change: the closure.
  const closure = step([bookJudged("IC_book", prs, 0.97)]);
  assert.ok("action" in closure && closure.action.type === "Closure");
  // A change, or an answer that does not count: @documenter, which names the merged pull requests and the judgment.
  const key = "documenter@plan-r2";
  const documenter = (line: string) => ({
    action: {
      type: "Command", role: "Documenter", key,
      body: ["@documenter", "🤖 **YADA**", "", `Every subtask of the approved plan ${url("issuecomment-4002")} has a merged pull request: PR ${prUrl(20)}.`, line, "", marker(key)].join("\n"),
    },
  });
  assert.deepEqual(step([bookJudged("IC_book", prs, 0.04)]), documenter(`YADA's Book check found a change to the Book's map: ${url("IC_book")}.`));
  assert.deepEqual(step([bookJudged("IC_book", prs, 0.6)]), documenter(`YADA's Book check could not decide whether the Book's map changes: ${url("IC_book")}.`));
  // A failed call waits for a later pass, and a permanent failure posts @documenter.
  assert.deepEqual(step([], { judging: { reason: "The Decisions API could not be reached.", permanent: false } }), { waits: "Docs: The Decisions API could not be reached." });
  assert.deepEqual(step([], { judging: { reason: "The Decisions API returned HTTP 422.", permanent: true } }), documenter("YADA's Book check is unavailable: The Decisions API returned HTTP 422."));
  // The command moves the card to In work.
  const changed = delivered(plan, [bookJudged("IC_book", prs, 0.04)], { pulls: { 1: [merged] } }, [opened(20, 1)]);
  assert.deepEqual(flowCards(changed, flowStep(changed)), [{ issue: 1, column: "In work" }]);
});

test("the Documenter's run waits while it has not ended, its docs pull requests go through the review, the P2 triage, and the merge rule, its report or its docs pull request leads to the closure, and a run without either asks the owner", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const merged = pull(20, 1, { state: "MERGED", head: "1".repeat(40) });
  const change = bookJudged("IC_book", [[20, "1".repeat(40)]], 0.04);
  const command = commanded("IC_doc", "2026-10-26T12:40:00Z", "@documenter", "documenter@plan-r2");
  const docsHead = "d".repeat(40);
  // The Documenter's docs pull request #30, labeled agent:docs, with its lead for the issue.
  const docs = (extra: Partial<EventPullRequest> = {}) =>
    opened(30, 1, { title: "docs: the cover", body: "📚 **Documenter**\nDocs for #1", labels: ["agent:docs"], createdAt: "2026-10-26T12:50:00Z", ...extra });
  const docsPull = (changes: Partial<Pull> = {}) => ({ ...pull(30, 1, { head: docsHead, ...changes }), st: "docs" });
  const step = (comments: readonly Posted[], runs: Record<string, unknown>, docsPulls: readonly unknown[] = [], prs: readonly EventPullRequest[] = [], changes: Record<string, unknown> = {}) => {
    const given = delivered(plan, [change, command, ...comments], { pulls: { 1: [merged, ...docsPulls] }, ...changes }, [opened(20, 1), ...prs]);
    return flowStep({ ...given, runs: { ...given.runs, ...runs } as never });
  };
  const run = `The Documenter run of ${url("IC_doc")}`;
  // A stop after @documenter, before its agent starts: the flow waits, and posts nothing again.
  assert.deepEqual(step([], { IC_doc: "waiting" }), { waits: `Docs: ${run} has not started yet.` });
  assert.deepEqual(step([], { IC_doc: "running" }), { waits: `Docs: ${run} runs.` });
  assert.deepEqual(step([], { IC_doc: "idle" }), { waits: `Docs: ${run} is idle without a report and may resume.` });
  // A run that did not start, or that ended without a report or a docs pull request, asks a failed question, whose retry posts
  // @documenter again with the answer.
  const documenterKey = roleKey(repository, "Documenter", "IC_doc");
  const id = questionId(documenterKey, "failed");
  const failed = (reason: string) => ({
    action: {
      type: "Question", id, kind: "failed", operationId: documenterKey,
      body: questionBody({ kind: "failed", operationId: documenterKey, owner: "alice", role: "Documenter", resultUrl: null, reason, roleQuestions: [] }),
    },
  });
  assert.deepEqual(step([], { IC_doc: { failed: "Paseo creation failed: boom" } }), failed(`${run} did not start. Paseo creation failed: boom`));
  const nothing = failed(`${run} ended without a report or a docs pull request labeled agent:docs.`);
  assert.deepEqual(step([], { IC_doc: "ended" }), nothing);
  const asked = asking("IC_q", "2026-10-26T13:00:00Z", id);
  assert.deepEqual(step([asked], { IC_doc: "ended" }), { waits: `Docs: Question ${id} waits for an answer: ${url("IC_q")}`, column: "Stuck" });
  const retry = posted("IC_retry", "alice", "2026-10-26T13:05:00Z", `yada ${id} retry\nDocument the cover.`);
  const retried = step([asked, retry], { IC_doc: "ended" });
  assert.ok("action" in retried && retried.action.type === "Command");
  assert.equal(retried.action.key, `documenter@${id}`);
  assert.match(retried.action.body, /^@documenter\n🤖 \*\*YADA\*\*\n\nalice answered question /);
  // A report without a docs pull request: the closure, also while the agent is idle after it.
  const report = posted("IC_report", "example-author[bot]", "2026-10-26T13:10:00Z", "📚 **Documenter**\nThe change needs no Book page.");
  for (const state of ["ended", "idle"]) {
    const closed = step([report], { IC_doc: state });
    assert.ok("action" in closed && closed.action.type === "Closure");
  }
  // Its open docs pull request goes through the review and the merge rule, also while the Documenter still runs.
  assert.deepEqual(step([], { IC_doc: "ended", PR_30: "running" }, [docsPull()], [docs()]), { waits: `Docs: The Reviewer run of ${prUrl(30)} runs.` });
  const approved = { ...review("PRR_docs", "2026-10-26T13:20:00Z", "approved", docsHead), url: `${prUrl(30)}#PRR_docs` };
  assert.deepEqual(step([], { IC_doc: "running" }, [docsPull()], [docs({ reviews: [approved] })]),
    { action: { type: "Merge", pullRequest: { id: "PR_30", number: 30, url: prUrl(30), head: docsHead } } });
  // It also gets the P2 triage.
  const advised = p2Review("PRR_docs", "2026-10-26T13:20:00Z", ["A link is stale."], docsHead, 30);
  assert.deepEqual(step([], { IC_doc: "ended" }, [docsPull()], [docs({ reviews: [advised] })]), { reads: { pulls: [], states: [], issues: true } });
  // Its docs pull request merged or closed, once the run ended: the closure. While the run has not ended, it waits.
  for (const state of ["MERGED", "CLOSED"] as const) {
    const closed = step([], { IC_doc: "ended" }, [docsPull({ state })], [docs()]);
    assert.ok("action" in closed && closed.action.type === "Closure");
  }
  assert.deepEqual(step([], { IC_doc: "running" }, [docsPull({ state: "MERGED" })], [docs()]), { waits: `Docs: ${run} runs.` });
  // A pull request with the Documenter's lead but without the label agent:docs is not a docs pull request.
  assert.deepEqual(step([], { IC_doc: "ended" }, [], [docs({ labels: [] })]), nothing);
});

// Routes without the Architect (Book chapter 22, "Delivery without a plan"): the labels at the admission skip roles, and a Worker
// builds its brief, the approved spec or the admitted issue text, as one pull request ST-1 of #1.
const withoutArchitect = { product: true, architect: false };
const workerOnly = { product: false, architect: false };
const issueTag = "admission-2026-10-26T09:00:00Z";
const specLabelName = "agent:spec-approved";
const briefed = (comments: readonly Posted[], changes: Record<string, unknown> = {}, pullRequests: readonly EventPullRequest[] = []) =>
  facts(comments, { route: workerOnly, pulls: { 1: [] }, states: { 1: open }, ...changes }, pullRequests);
const workerOf = (key: string, relay: readonly string[], brief: readonly string[]) => ({ action: { type: "Command", role: "Worker", key, body: commandOf("@worker", key, relay, brief) } });

test("the first step follows the route: @pm with Product, @architect from the issue text without it, and the Worker from the issue text without both", async () => {
  const { flowStep } = await flow();
  const pmKey = `pm@${issueTag}`;
  assert.deepEqual(flowStep(facts([], { route: { product: true, architect: true } })), { action: { type: "Command", role: "Product", key: pmKey, body: commandOf("@pm", pmKey, [], issueBrief) } });
  // skip-architect alone runs Product first.
  assert.deepEqual(flowStep(facts([], { route: withoutArchitect })), flowStep(facts([], { route: { product: true, architect: true } })));
  const architectKey = `architect@${issueTag}`;
  assert.deepEqual(flowStep(facts([], { route: { product: false, architect: true } })),
    { action: { type: "Command", role: "Architect", key: architectKey, body: commandOf("@architect", architectKey, [], issueBrief) } });
  // Without both, the delivery reads the pull requests and the state first, then posts @worker with the record's text as its brief.
  assert.deepEqual(flowStep(briefed([], { pulls: undefined, states: undefined })), { reads: { pulls: [1], states: [1] } });
  assert.deepEqual(flowStep(briefed([])), workerOf(`worker@${issueTag}`, [], issueBrief));
  assert.deepEqual(flowStep(briefed([], { record: { title: null, text: null } })),
    { waits: `The text of issue #1 at its admission of 2026-10-26T09:00:00Z is unknown: The admission record ${url("IC_record")} holds no text.` });
  // The brief names the admitted text and quotes none of it: the agent gets the text in its first message.
  const edited = briefed([], { record: { title: "One", text: "Admitted body" } });
  assert.deepEqual(flowStep(edited), workerOf(`worker@${issueTag}`, [], issueBrief));
});

test("without the Architect, the spec's approval gives @worker with the spec as its brief, and the review question's approve starts the Worker", async () => {
  const { flowStep } = await flow();
  const key = "worker@spec-r3";
  const route = { route: withoutArchitect, pulls: { 1: [] }, states: { 1: open } };
  // The owner's own label needs no relay.
  assert.deepEqual(flowStep(facts([pm, spec], { ...route, labels: [labeled(specLabelName, "2026-10-26T09:40:00Z", "alice")] })), workerOf(key, [], specBrief));
  // A passed judgment's label carries the relay of the owner's standing rule.
  const judgment = judged("IC_judgment", "2026-10-26T09:35:00Z", specSubject, sure(specQuestions));
  const step = flowStep(facts([pm, spec, judgment], { ...route, labels: [labeled(specLabelName, "2026-10-26T09:40:00Z")] }));
  assert.ok("action" in step && step.action.type === "Command");
  assert.equal(step.action.key, key);
  assert.match(step.action.body, /^@worker\n🤖 \*\*YADA\*\*\n\nYADA added the label agent:spec-approved for spec revision 3 /);
  assert.ok(step.action.body.endsWith(`\n\n${specBrief[0]}\n\n${marker(key)}`));
  // A judgment that did not pass asks the owner, whose approve starts the Worker, not the Architect.
  const problems = judged("IC_judgment", "2026-10-26T09:35:00Z", specSubject, sure(specQuestions, () => 0.04));
  const asked = flowStep(facts([pm, spec, problems], route));
  assert.ok("action" in asked && asked.action.type === "Question");
  assert.match(asked.action.body, /^- `yada q-[0-9a-f]{16} approve`: add agent:spec-approved and start the Worker\.$/m);
  // After @worker, the delivery goes on from the approved spec: its run decides.
  const worker = commanded("IC_w", "2026-10-26T09:45:00Z", "@worker", key);
  const labels = [labeled(specLabelName, "2026-10-26T09:40:00Z", "alice")];
  assert.deepEqual(flowStep(facts([pm, spec, worker], { ...route, labels, runs: { IC_pm: "ended", IC_w: "running" } })), { waits: `The Worker run of ${url("IC_w")} runs.` });
});

test("a Worker without a plan waits for its run, asks when it is blocked or ends without a pull request, and each retry runs @worker again with its brief", async () => {
  const { flowStep } = await flow();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const workerKey = roleKey(repository, "Worker", "IC_w");
  const id = questionId(workerKey, "failed");
  const runs = (IC_w: unknown) => ({ runs: { IC_w } });
  for (const [state, text] of [["waiting", "has not started yet."], ["running", "runs."], ["unknown", "has an unknown state."]] as const) {
    assert.deepEqual(flowStep(briefed([command], runs(state))), { waits: `The Worker run of ${url("IC_w")} ${text}` }, state);
  }
  // A Worker command that waits needs no read of the issue text.
  assert.deepEqual(flowStep(briefed([command], runs("running"))), { waits: `The Worker run of ${url("IC_w")} runs.` });
  assert.deepEqual(flowStep(briefed([command], runs("idle"))), { waits: `The Worker run of ${url("IC_w")} is idle without a pull request for ST-1 and may resume.` });
  const ask = (resultUrl: string | null, reason: string, done = false) => ({
    action: { type: "Question", id, kind: "failed", operationId: workerKey, body: questionBody({ kind: "failed", operationId: workerKey, owner: "alice", role: "Worker", resultUrl, reason, roleQuestions: [], ...done ? { doneEffect } : {} } as QuestionFacts) },
  });
  assert.deepEqual(flowStep(briefed([command], runs({ failed: "Paseo creation failed: refused" }))), ask(null, `The Worker run of ${url("IC_w")} did not start. Paseo creation failed: refused`));
  assert.deepEqual(flowStep(briefed([command])), ask(null, `The Worker run of ${url("IC_w")} ended without an open or merged pull request for ST-1. It left no reply.`, true));
  const blocked = posted("IC_blocked", "example-author[bot]", "2026-10-26T09:30:00Z", "🔨 **Worker**\n[paseo-worker:blocked]\nThe issue names no file.");
  assert.deepEqual(flowStep(briefed([command, blocked])),
    ask(url("IC_blocked"), `The Worker run of ${url("IC_w")} reported blocked in ${url("IC_blocked")}. Your retry runs the Worker again with your answer.`));
  const asked = asking("IC_question", "2026-10-26T09:35:00Z", id);
  assert.deepEqual(flowStep(briefed([command, blocked, asked])), { waits: `Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
  // The retry runs the Worker again, never the Architect or Product: the answer, then the brief.
  const retry = posted("IC_retry", "alice", "2026-10-26T09:40:00Z", `yada ${id} retry\nThe file is src/flow.ts.`);
  const relay = [`alice answered question ${id} with retry on 2026-10-26T09:40:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`, "> The file is src/flow.ts."];
  assert.deepEqual(flowStep(briefed([command, blocked, asked, retry])), workerOf(`worker@${id}`, relay, issueBrief));
  // Its retry command is the newest Worker command: its run decides.
  const again = commanded("IC_again", "2026-10-26T09:41:00Z", "@worker", `worker@${id}`);
  assert.deepEqual(flowStep(briefed([command, blocked, asked, retry, again], { runs: { IC_w: "ended", IC_again: "running" } })), { waits: `The Worker run of ${url("IC_again")} runs.` });
});

test("a Worker run that resumes after its failed question runs again: the question waits for no answer, and a retry starts no second Worker (#493)", async () => {
  const { flowStep } = await flow();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const id = questionId(roleKey(repository, "Worker", "IC_w"), "failed");
  const asked = asking("IC_question", "2026-10-26T10:00:00Z", id);
  const retry = posted("IC_retry", "alice", "2026-10-26T10:10:00Z", `yada ${id} retry`);
  // The run ended past its idle grace, and YADA asked. Then its background job ended, and the agent started a new turn.
  for (const comments of [[command, asked], [command, asked, retry]]) {
    for (const [state, text] of [["running", "runs."], ["idle", "is idle without a pull request for ST-1 and may resume."]] as const) {
      assert.deepEqual(flowStep(briefed(comments, { runs: { IC_w: state } })), { waits: `The Worker run of ${url("IC_w")} ${text}` }, `${comments.length} ${state}`);
    }
  }
  // Once the run ended again, the retry runs the Worker again.
  const step = flowStep(briefed([command, asked, retry], { runs: { IC_w: "ended" } }));
  assert.ok("action" in step && step.action.type === "Command" && step.action.key === `worker@${id}`, JSON.stringify(step));
});

// example-org/widget-app#2232 (#522): after a re-admission, the Worker of the earlier admission opened a pull request after the new admission
// time. Its body names the earlier admission, so it gives no Reviewer event, no subtask pull request, and no Worker result. YADA closes
// it with a notice. The pull request of the current Worker counts.
test("a pull request of a run on an earlier scope does not count after a re-admission, and the flow closes it with a notice", async () => {
  const { flowStep } = await flow();
  const { earlierScopeNoticeId } = await import("../src/questions.ts") as any;
  const readmittedAt = "2026-10-26T14:00:00Z";
  const command = commanded("IC_w2", "2026-10-26T14:01:00Z", "@worker", `worker@admission-${readmittedAt}`);
  const named = (at: string) => `🔨 **Worker**\n\nCloses #1\n\nBrief: the text of issue #1 at its admission of ${at}.`;
  const earlierBody = named("2026-10-26T09:00:00.000Z");
  const earlier = opened(12, 1, { body: earlierBody, labels: ["agent:subtask"], branch: "yada/issue-1-st-1-old", closes: [1], createdAt: "2026-10-26T14:20:00Z" });
  const current = opened(13, 1, { body: named(readmittedAt), labels: ["agent:subtask"], branch: "yada/issue-1-st-1-new", closes: [1], createdAt: "2026-10-26T14:30:00Z" });
  const readmitted = (pullRequests: readonly EventPullRequest[], pulls: readonly Pull[], runs: Record<string, unknown> = {}) => {
    const base = briefed([command], { pulls: { 1: pulls } }, pullRequests);
    const events = roleEvents(base.facts, logins, readmittedAt);
    assert.ok(typeof events !== "string");
    return { ...base, admittedAt: readmittedAt, events, runs: { IC_w2: "ended", ...runs } };
  };
  // No Reviewer event: the Worker command is the issue's one event.
  const open12 = pull(12, 1, { body: earlierBody, closes: ["example/one#1"] });
  assert.deepEqual(readmitted([earlier], [open12]).events.map((event) => event.id), ["IC_w2"]);
  // While it is open, the flow closes it first, with a notice on it.
  const id = earlierScopeNoticeId(repository, 1, 12);
  assert.match(id, /^n-[0-9a-f]{16}$/);
  assert.equal(id, `n-${createHash("sha256").update(JSON.stringify(["yada.notice.v1.earlier-scope", repository, 1, 12])).digest("hex").slice(0, 16)}`);
  assert.deepEqual(flowStep(readmitted([earlier], [open12])), {
    action: {
      type: "Withdraw", pullRequest: { number: 12, id: "PR_12", url: prUrl(12) }, id,
      body: [
        `<!-- yada-notice:v1 {"id":"${id}","admitted_at":"${readmittedAt}"} -->`,
        `YADA closes this PR: a run on the earlier scope of #1 opened it. The current scope is the text of issue #1 at its admission of ${readmittedAt}.`,
      ].join("\n"),
    },
  });
  // Closed or merged, it is no subtask pull request and no result of the current Worker: its run decides.
  for (const state of ["CLOSED", "MERGED"] as const) {
    assert.deepEqual(flowStep(readmitted([earlier], [{ ...open12, state }], { IC_w2: "running" })), { waits: `The Worker run of ${url("IC_w2")} runs.` }, state);
    const ended = flowStep(readmitted([earlier], [{ ...open12, state }]));
    assert.ok("action" in ended && ended.action.type === "Question", JSON.stringify(ended));
    assert.match(ended.action.body, /ended without an open or merged pull request for ST-1\. It left no reply\./);
  }
  // The pull request of the current Worker gives its Reviewer event and goes through the review.
  const open13 = pull(13, 1, { body: current.body, closes: ["example/one#1"] });
  const both = readmitted([earlier, current], [{ ...open12, state: "CLOSED" }, open13]);
  assert.deepEqual(both.events.map((event) => [event.role, event.id]), [["Worker", "IC_w2"], ["Reviewer", "PR_13"]]);
  assert.deepEqual(flowStep({ ...both, runs: { ...both.runs, PR_13: "running" } }), { waits: `The Reviewer run of ${prUrl(13)} runs.` });
});

// PR #524 round 1 (AR-002): after a re-admission, the Worker of the earlier admission blocked after the current @worker. Its blocked
// comment names its brief, the earlier admission, so it is no result of the current Worker. A blocked comment of the current scope is.
test("a blocked comment of a run on an earlier scope is no result of the current Worker after a re-admission", async () => {
  const { flowStep } = await flow();
  const readmittedAt = "2026-10-26T14:00:00Z";
  const command = commanded("IC_w2", "2026-10-26T14:01:00Z", "@worker", `worker@admission-${readmittedAt}`);
  const blockedOf = (id: string, at: string) =>
    posted(id, "example-author[bot]", "2026-10-26T14:20:00Z", `🔨 **Worker**\n[paseo-worker:blocked]\nBrief: the text of issue #1 at its admission of ${at}.\n\nThe issue names no file.`);
  const readmitted = (comments: readonly Posted[], runs: Record<string, unknown>) => {
    const base = briefed(comments, { pulls: { 1: [] } });
    const events = roleEvents(base.facts, logins, readmittedAt);
    assert.ok(typeof events !== "string");
    return { ...base, admittedAt: readmittedAt, events, runs };
  };
  const earlier = blockedOf("IC_old", "2026-10-26T09:00:00.000Z");
  assert.deepEqual(flowStep(readmitted([command, earlier], { IC_w2: "running" })), { waits: `The Worker run of ${url("IC_w2")} runs.` });
  const ended = flowStep(readmitted([command, earlier], { IC_w2: "ended" }));
  assert.ok("action" in ended && ended.action.type === "Question", JSON.stringify(ended));
  assert.match(ended.action.body, /ended without an open or merged pull request for ST-1\. It left no reply\./);
  // A blocked comment that names the current admission, or no admission, is the current Worker's result.
  for (const blocked of [blockedOf("IC_new", readmittedAt), posted("IC_new", "example-author[bot]", "2026-10-26T14:20:00Z", "🔨 **Worker**\n[paseo-worker:blocked]\nThe issue names no file.")]) {
    const step = flowStep(readmitted([command, earlier, blocked], { IC_w2: "ended" }));
    assert.ok("action" in step && step.action.type === "Question", JSON.stringify(step));
    assert.match(step.action.body, new RegExp(`reported blocked in ${url("IC_new").replace(/[.?]/g, "\\$&")}`));
  }
});

test("a missing cross-reference gives no merge and no close, and a late one lets the delivery go on (E-1)", async () => {
  const { flowStep } = await flow();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  // GitHub does not show the pull request's cross-reference yet: the Worker's run decides, and the issue gets no merge and no close.
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [] }, runs: { IC_w: "running" } })), { waits: `The Worker run of ${url("IC_w")} runs.` });
  const ended = flowStep(briefed([command], { pulls: { 1: [] } }));
  assert.ok("action" in ended && ended.action.type === "Question", JSON.stringify(ended));
  // Once GitHub shows it, the next pass merges the approved pull request.
  const approved = opened(10, 1, { reviews: [review("PRR_1", "2026-10-26T11:30:00Z", "approved")] });
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [pull(10, 1)] } }, [approved])),
    { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } });
});

test("a delivery without a plan takes the pull request ST-1 of #1 through review, the Book check, the closure, and the close, and never posts a second @worker", async () => {
  const { flowStep } = await flow();
  const { briefClosureId } = await import("../src/questions.ts") as any;
  const { bookCheckRequest } = await import("../src/hub-judgments.ts");
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  // An open pull request takes over from the Worker's run, which may still run.
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [pull(10, 1)] }, runs: { IC_w: "running", PR_10: "running" } }, [opened(10, 1)])),
    { waits: `The Reviewer run of ${prUrl(10)} runs.` });
  const approved = opened(10, 1, { reviews: [review("PRR_1", "2026-10-26T11:30:00Z", "approved")] });
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [pull(10, 1)] } }, [approved])),
    { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } });
  // Merged: the Book check of the brief, then the closure.
  const merged = pull(10, 1, { state: "MERGED", head: "1".repeat(40) });
  const subject = {
    operationId: `book@${repository}#1:${issueTag}`, point: "Documenter" as const, resultUrl: issueUrl, digest: digest(JSON.stringify([[10, "1".repeat(40)]])), questions: [bookQuestion],
  };
  const done = (comments: readonly Posted[], changes: Record<string, unknown> = {}) => flowStep(briefed([command, ...comments], { pulls: { 1: [merged] }, ...changes }, [opened(10, 1)]));
  assert.deepEqual(done([]), {
    action: {
      type: "Judge", id: judgmentId(subject.operationId), subject, title: `the merged pull request of the brief ${issueUrl} for the Book check`,
      body: bookCheckRequest([{ number: 10, title: "ST-1", body: opened(10, 1).body }]),
    },
  });
  const book = (probability: number) => posted("IC_book", "example-author[bot]", "2026-10-26T12:30:00Z", judgmentBody({ ...subject, answers: { no_book_change: { type: "predicate", probability } } }));
  const documenterKey = `documenter@${issueTag}`;
  assert.deepEqual(done([book(0.04)]), {
    action: {
      type: "Command", role: "Documenter", key: documenterKey,
      body: ["@documenter", "🤖 **YADA**", "", `The pull request of the brief ${issueUrl} merged: PR ${prUrl(10)}.`,
        `YADA's Book check found a change to the Book's map: ${url("IC_book")}.`, "", marker(documenterKey)].join("\n"),
    },
  });
  const id = briefClosureId(repository, 1, issueTag);
  assert.match(id, /^c-[0-9a-f]{16}$/);
  assert.equal(id, `c-${createHash("sha256").update(JSON.stringify(["yada.closure.v1.brief", repository, 1, issueTag])).digest("hex").slice(0, 16)}`);
  assert.deepEqual(done([book(0.97)]), {
    action: {
      type: "Closure", id,
      body: [
        `<!-- yada-closure:v1 {"id":"${id}","brief":"${issueUrl}"} -->`, `YADA closes this issue: the pull request of its brief ${issueUrl} merged.`, "",
        `- ST-1: PR ${prUrl(10)} merged at head ${"1".repeat(40)}.`,
      ].join("\n"),
    },
  });
  const closure = posted("IC_closure", "example-author[bot]", "2026-10-26T13:00:00Z", `<!-- yada-closure:v1 {"id":"${id}","brief":"x"} -->\nClosed.`);
  assert.deepEqual(done([book(0.97), closure]), { action: { type: "Close", issue: 1, issueId: "I_1" } });
  assert.deepEqual(done([book(0.97), closure], { states: { 1: closedAsCompleted(1) } }), { waits: "Issue #1 is closed as completed.", column: "Done" });
  // A readmission: no command after the new admission, and the pull request is open or merged. No second @worker follows.
  const readmitted = { admittedAt: "2026-10-26T14:00:00Z", events: [], runs: {} };
  const late = briefed([command], { ...readmitted, pulls: { 1: [pull(10, 1)] } }, [opened(10, 1)]);
  // The pull request opened before the new admission and has no Reviewer event since it: YADA adopts it with @review (demo-org/sample-app#5730 R-5).
  const adoptKey = `review@adopt-${head.slice(0, 8)}`;
  assert.deepEqual(flowStep({ ...late, ...readmitted }),
    { action: { type: "Command", role: "Reviewer", key: adoptKey, body: `@review\n🤖 **YADA**\n\n${marker(adoptKey)}`, pullRequest: { number: 10, id: "PR_10" } } });
  const after = flowStep({ ...briefed([command], { pulls: { 1: [merged] } }, [opened(10, 1)]), ...readmitted });
  assert.ok("action" in after && after.action.type === "Judge");
  assert.equal(after.action.subject.operationId, `book@${repository}#1:admission-2026-10-26T14:00:00Z`);
});

test("an issue that GitHub closed at the merge, through a closing keyword, still gets the Book check and its closure comment, and no close", async () => {
  const { flowStep } = await flow();
  const { briefClosureId } = await import("../src/questions.ts") as any;
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const merged = pull(10, "brief", { state: "MERGED", head: "1".repeat(40), body: "🔨 **Worker**\n\nCloses #1", closes: ["example/one#1"] });
  const subject = {
    operationId: `book@${repository}#1:${issueTag}`, point: "Documenter" as const, resultUrl: issueUrl, digest: digest(JSON.stringify([[10, "1".repeat(40)]])), questions: [bookQuestion],
  };
  const closed = (comments: readonly Posted[], stateReason = "COMPLETED") =>
    flowStep(briefed([command, ...comments], { pulls: { 1: [merged] }, states: { 1: { ...closedAsCompleted(1), stateReason } } }, [opened(10, 1)]));
  const judge = closed([]);
  assert.ok("action" in judge && judge.action.type === "Judge");
  assert.deepEqual(judge.action.subject, subject);
  const book = posted("IC_book", "example-author[bot]", "2026-10-26T12:30:00Z", judgmentBody({ ...subject, answers: { no_book_change: { type: "predicate", probability: 0.97 } } }));
  const id = briefClosureId(repository, 1, issueTag);
  assert.deepEqual(closed([book]), {
    action: {
      type: "Closure", id,
      body: [
        `<!-- yada-closure:v1 {"id":"${id}","brief":"${issueUrl}"} -->`, `YADA closes this issue: the pull request of its brief ${issueUrl} merged.`, "",
        `- ST-1: PR ${prUrl(10)} merged at head ${"1".repeat(40)}.`,
      ].join("\n"),
    },
  });
  // With its closure comment, the issue waits in Done: GitHub already closed it, so no close follows.
  const closure = posted("IC_closure", "example-author[bot]", "2026-10-26T13:00:00Z", `<!-- yada-closure:v1 {"id":"${id}","brief":"x"} -->\nClosed.`);
  assert.deepEqual(closed([book, closure]), { waits: "Issue #1 is closed as completed.", column: "Done" });
  // An issue closed with another reason gets no closure comment.
  assert.deepEqual(closed([book], "NOT_PLANNED"), { waits: "Issue #1 was closed with state reason NOT_PLANNED. YADA leaves it closed." });
});

test("a plan's issue that GitHub closed at the last merge still gets its closure comment, and no close", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const merged = pull(20, 1, { state: "MERGED", head: "1".repeat(40) });
  const noChange = bookJudged("IC_book", [[20, "1".repeat(40)]], 0.97);
  const step = (comments: readonly Posted[]) =>
    flowStep(delivered(plan, [noChange, ...comments], { pulls: { 1: [merged] }, states: { 1: closedAsCompleted(1) } }, [opened(20, 1)]));
  const closure = step([]);
  assert.ok("action" in closure && closure.action.type === "Closure", JSON.stringify(closure));
  const comment = posted("IC_closure", "example-author[bot]", "2026-10-26T13:00:00Z", `<!-- yada-closure:v1 {"id":"${closure.action.id}","plan":"x"} -->\nClosed.`);
  assert.deepEqual(step([comment]), { waits: "Issue #1 is closed as completed.", column: "Done" });
});

test("a pull request of the brief without its lead line continues the delivery to the review and the merge, and no question or second @worker follows", async () => {
  const { flowStep } = await flow();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  // As readSubtaskPullRequests gives it: found by agent:subtask and Closes #1, without a subtask on its branch.
  const found = pull(10, "brief", { body: "🔨 **Worker**\n\nCloses #1", closes: ["example/one#1"] });
  const bare = (extra: Partial<EventPullRequest> = {}) => opened(10, 1, { body: "🔨 **Worker**\n\nCloses #1", closes: [1], ...extra });
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [found] }, runs: { IC_w: "ended", PR_10: "running" } }, [bare()])),
    { waits: `The Reviewer run of ${prUrl(10)} runs.` });
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [found] } }, [bare({ reviews: [review("PRR_1", "2026-10-26T11:30:00Z", "approved")] })])),
    { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } });
  // Found by its branch's ST-1 alone.
  const branched = opened(10, 1, { body: "🔨 **Worker**\n\nThe brief.", labels: [], branch: "yada/issue-1-st-1-one" });
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [{ ...found, st: 1 }] }, runs: { IC_w: "ended", PR_10: "running" } }, [branched])),
    { waits: `The Reviewer run of ${prUrl(10)} runs.` });
  // Of two open pull requests of the brief, the highest number counts.
  assert.deepEqual(flowStep(briefed([command], { pulls: { 1: [{ ...found, number: 11, id: "PR_11", url: prUrl(11) }, pull(9, 1)] }, runs: { IC_w: "ended" } }, [bare()])),
    { waits: `PR ${prUrl(11)} has no approving review of its head ${head}.` });
  // The same facts give the same step on the next pass.
  const again = briefed([command], { pulls: { 1: [found] }, runs: { IC_w: "ended", PR_10: "running" } }, [bare()]);
  assert.deepEqual(flowStep(again), flowStep(again));
});

test("a sub-issue's pull request without its lead line goes to the review and the merge of the sub-issue", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker } = await import("../src/split.ts");
  const body = `${hubSubtaskMarker(1, "ST-2", 4002)}\n### ST-2: Part 2\n\nPlan: ${url("issuecomment-4002")}, revision 2 of #1.`;
  const command = posted("IC_c12", "example-author[bot]", "2026-10-26T10:50:00Z", commandOf("@worker", `worker@admission-${childAt}`, [], subBrief(12, body)));
  const head12 = "c".repeat(40);
  const own = opened(40, 2, { body: "🔨 **Worker**\n\nCloses #12", closes: [12], reviews: [{ ...review("PRR_ok", "2026-10-26T11:30:00Z", "approved", head12), url: `${prUrl(40)}#PRR_ok` }] });
  const roleFacts: RoleFacts = {
    issue: { number: 12, url: "https://github.test/issues/12", title: "One / ST-2: Part 2", body, author: "example-author[bot]" },
    comments: [{ id: command.id, url: url(command.id), body: command.body, createdAt: command.createdAt, author: command.author }], pullRequests: [own],
  };
  const events = roleEvents(roleFacts, logins, childAt);
  assert.ok(typeof events !== "string");
  const step = (st: number | "brief") => flowStep({
    ...facts([]), issue: 12, admittedAt: childAt, route: { product: false, architect: true }, facts: roleFacts, events,
    runs: Object.fromEntries(events.map((event) => [event.id, "ended"])), comments: [record()],
    pulls: { 12: [pull(40, 2, { st, head: head12, body: own.body, closes: ["example/one#12"] })] }, states: { 12: { id: "I_12", state: "OPEN", stateReason: null } },
  });
  for (const st of ["brief", 2] as const) assert.deepEqual(step(st), { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: head12 } } }, String(st));
  // A pull request of another subtask is not the sub-issue's.
  assert.ok(!("action" in step(3) && step(3).action.type === "Merge"));
});

test("a spec brief names the spec in its Book check, its Documenter, and its closure, and Worker commands count only after the spec", async () => {
  const { flowStep } = await flow();
  const { briefClosureId } = await import("../src/questions.ts") as any;
  const labels = [labeled(specLabelName, "2026-10-26T09:40:00Z", "alice")];
  const merged = pull(10, 1, { state: "MERGED", head: "1".repeat(40) });
  const worker = commanded("IC_w", "2026-10-26T09:45:00Z", "@worker", "worker@spec-r3");
  const step = flowStep(facts([pm, spec, worker], { route: withoutArchitect, labels, pulls: { 1: [merged] }, states: { 1: open } }, [opened(10, 1)]));
  assert.ok("action" in step && step.action.type === "Judge");
  assert.equal(step.action.subject.operationId, `book@${repository}#1:spec-r3`);
  assert.equal(step.action.subject.resultUrl, url("IC_spec"));
  const closureId = briefClosureId(repository, 1, "spec-r3");
  const book = posted("IC_book", "example-author[bot]", "2026-10-26T12:30:00Z", judgmentBody({ ...step.action.subject, answers: { no_book_change: { type: "predicate", probability: 0.97 } } }));
  const closure = flowStep(facts([pm, spec, worker, book], { route: withoutArchitect, labels, pulls: { 1: [merged] }, states: { 1: open } }, [opened(10, 1)]));
  assert.ok("action" in closure && closure.action.type === "Closure");
  assert.equal(closure.action.id, closureId);
  assert.match(closure.action.body, new RegExp(`"brief":"${url("IC_spec").replace(/[.]/g, "\\.")}"`));
  // A Worker command before the spec does not count for its brief: YADA posts its own.
  const early = commanded("IC_early", "2026-10-26T09:10:00Z", "@worker", "x");
  const fresh = flowStep(facts([pm, early, spec], { route: withoutArchitect, labels, pulls: { 1: [] }, states: { 1: open } }));
  assert.deepEqual(fresh, workerOf("worker@spec-r3", [], specBrief));
});

test("a route with the Architect keeps today's wait after @worker without a plan, and a route without it still gates an Architect plan that the owner started", async () => {
  const { flowStep } = await flow();
  const worker = posted("IC_work", "alice", "2026-10-26T11:00:00Z", "@worker");
  assert.deepEqual(flowStep(facts([pm, spec, worker], { route: { product: true, architect: true } })), { waits: `The Worker command ${url("IC_work")} follows no plan of an Architect run.` });
  // The owner ran the Architect by hand on a route without it: its plan goes through the plan gate.
  assert.deepEqual(flowStep(facts([pm, spec, architect, plan], { route: withoutArchitect })), flowStep(facts([pm, spec, architect, plan], { route: { product: true, architect: true } })));
});

test("a new plan revision writes its plan text into each kept open sub-issue's description, and removes each relation between its sub-issues that it no longer names", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const revision = (id: string, createdAt: string, number: number, lines: readonly string[]) => posted(id, "example-reviewer[bot]", createdAt, [
    "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", ...lines, "", `<!-- paseo-architect:v1 revision=${number} blocked=false -->`,
  ].join("\n"));
  // Revision 2 chained ST-1, ST-2 and ST-3. Revision 3 runs ST-2 in parallel with ST-1, and ST-3 after ST-1 only.
  const r1 = revision("issuecomment-4002", "2026-10-26T10:30:00Z", 2, [...subtask(1, "None."), ...subtask(2, "ST-1."), ...subtask(3, "ST-2.")]);
  const again = commanded("IC_arch2", "2026-10-26T11:00:00Z", "@architect", "architect@q-0000000000000000");
  const r2 = revision("issuecomment-5003", "2026-10-26T11:30:00Z", 3, [...subtask(1, "None."), ...subtask(2, "None."), ...subtask(3, "ST-1.")]);
  const label = labeled("agent:approved", "2026-10-26T11:41:00Z", "alice");
  const splitDone = (plan: number, createdAt: string) => posted(`IC_split_${plan}`, "example-author[bot]", createdAt,
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, plan), plan })} -->\nYADA created the sub-issues.`);
  const child = (n: number, plan: number | undefined, changes: Record<string, unknown> = {}) => ({
    id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, plan),
    title: `One / ST-${n}: Part ${n}`, ...changes,
  });
  const blockers = (...numbers: number[]) => numbers.map((number) => ({ number, state: "OPEN", stateReason: null }));
  // #12 is blocked by #11, and #13 by #11, by #12, and by #20, an issue outside the plan.
  const board = (children: readonly ReturnType<typeof child>[], blocked: Record<number, number[]> = { 12: [11], 13: [11, 12, 20] }) => [
    boardItem(1, { status: "In work", subIssues: children }),
    ...[11, 12, 13].map((number) => boardItem(number, { parent: 1, blockedBy: blockers(...blocked[number] ?? []) })),
  ];
  const runs = { IC_pm: "ended", IC_arch: "ended", IC_arch2: "ended" };
  const step = (items: unknown) => flowStep(facts([pm, spec, architect, r1, splitDone(4002, "2026-10-26T10:44:00Z"), again, r2, splitDone(5003, "2026-10-26T11:45:00Z")], {
    labels: [label], pulls: { 1: [], 11: [], 12: [], 13: [] }, states: { 1: open }, runs, items, order: ["PVTI_11", "PVTI_12", "PVTI_13"],
    admitted: admittedChildren([11, 12, 13]),
  }));
  const description = (n: number, depends: string) => [
    hubSubtaskMarker(1, `ST-${n}`, 5003), `### ST-${n}: Part ${n}`, `- Depends on: ${depends}`, "- Acceptance criteria: AC-1.", "",
    `Plan: ${url("issuecomment-5003")}, revision 3 of #1.`, "", r2.body,
  ].join("\n");
  // Each relation between two of the parent's sub-issues that revision 3 does not name goes, lowest blocked sub-issue first. The
  // relation of #13 to #11 stays, and so does its relation to #20, outside the plan.
  const older = [child(1, 4002), child(2, undefined), child(3, 4002)];
  const one = child(1, 5003);
  const described = [one, child(2, 5003), child(3, 5003)];
  for (const children of [older, described]) {
    assert.deepEqual(step(board(children)), { action: { type: "Unblock", issue: 12, issueId: "I_12", blocker: 11, blockerId: "I_11" } });
    assert.deepEqual(step(board(children, { 13: [11, 12, 20] })), { action: { type: "Unblock", issue: 13, issueId: "I_13", blocker: 12, blockerId: "I_12" } });
  }
  // A blocker of another repository with the number of a sub-issue is no relation between two sub-issues, so it stays (#335).
  const foreign = [boardItem(1, { status: "In work", subIssues: described }), boardItem(11, { parent: 1, blockedBy: [] }), boardItem(12, { parent: 1, blockedBy: [] }),
    boardItem(13, { parent: 1, blockedBy: [...blockers(11), { number: 12, state: "OPEN", stateReason: null, repository: "example-org/widget-app" }] })];
  const kept = step(foreign);
  assert.ok(!("action" in kept && kept.action.type === "Unblock"), JSON.stringify(kept));
  // Then each open sub-issue whose marker names an older plan, or no plan, gets revision 3's description, in plan order, before its
  // first @worker.
  const ordered = { 13: [11, 20] };
  assert.deepEqual(step(board(older, ordered)), { action: { type: "Describe", issue: 11, issueId: "I_11", body: description(1, "None.") } });
  assert.deepEqual(step(board([one, older[1], older[2]], ordered)), firstWorker(11, await described3(r2, 1)));
  const started = (items: unknown) => flowStep(facts([pm, spec, architect, r1, splitDone(4002, "2026-10-26T10:44:00Z"), again, r2, splitDone(5003, "2026-10-26T11:45:00Z")], {
    labels: [label], pulls: { 1: [], 11: [], 12: [], 13: [] }, states: { 1: open }, runs, items, order: ["PVTI_11", "PVTI_12", "PVTI_13"],
    admitted: admittedChildren([11, 12, 13], [11]),
  }));
  assert.deepEqual(started(board([one, older[1], older[2]], ordered)), { action: { type: "Describe", issue: 12, issueId: "I_12", body: description(2, "None.") } });
  // A closed sub-issue keeps its description.
  assert.deepEqual(started(board([one, child(2, 4002, { state: "CLOSED", stateReason: "COMPLETED" }), older[2]], ordered)),
    { action: { type: "Describe", issue: 13, issueId: "I_13", body: description(3, "ST-1.") } });
  // A sub-issue whose blockers the board read does not show all is left alone. Once the relations match, ST-1's sub-issue gets its first
  // @worker, with revision 3's description.
  const unknown = [boardItem(1, { status: "In work", subIssues: described }), boardItem(11, { parent: 1 }), boardItem(12, { parent: 1, blockedBy: null }), boardItem(13, { parent: 1, blockedBy: blockers(11, 20) })];
  for (const items of [board(described, { 13: [11, 20] }), unknown]) assert.deepEqual(step(items), firstWorker(11, await described3(r2, 1)));
  // A relation that the owner added by hand between two sub-issues also goes, and a sub-issue of another parent stays as it is.
  const other = { ...child(4, undefined), firstLine: hubSubtaskMarker(2, "ST-1") };
  assert.deepEqual(step([...board([...described, other], { 11: [13, 14] }), boardItem(14, { parent: 1 })]),
    { action: { type: "Unblock", issue: 11, issueId: "I_11", blocker: 13, blockerId: "I_13" } });
});

test("a sub-issue's description waits behind the other writes of the delivery, so a describe that GitHub keeps refusing holds only that sub-issue's first @worker", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  const revision = (id: string, createdAt: string, number: number, lines: readonly string[]) => posted(id, "example-reviewer[bot]", createdAt, [
    "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", ...lines, "", `<!-- paseo-architect:v1 revision=${number} blocked=false -->`,
  ].join("\n"));
  const r1 = revision("issuecomment-4002", "2026-10-26T10:30:00Z", 2, [...subtask(1, "None."), ...subtask(2, "ST-1.")]);
  const again = commanded("IC_arch2", "2026-10-26T11:00:00Z", "@architect", "architect@q-0000000000000000");
  const r2 = revision("issuecomment-5003", "2026-10-26T11:30:00Z", 3, [...subtask(1, "None."), ...subtask(2, "None.")]);
  const splitDone = (plan: number, createdAt: string) => posted(`IC_split_${plan}`, "example-author[bot]", createdAt,
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, plan), plan })} -->\nYADA created the sub-issues.`);
  const child = (n: number, plan: number) => ({
    id: `I_1${n}`, number: 10 + n, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, `ST-${n}`, plan), title: `One / ST-${n}: Part ${n}`,
  });
  const board = (one: number, two: number, blocked: readonly number[] = []) => [
    boardItem(1, { status: "In work", subIssues: [child(1, one), child(2, two)] }), boardItem(11, { parent: 1 }),
    boardItem(12, { parent: 1, blockedBy: blocked.map((number) => ({ number, state: "OPEN", stateReason: null })) }),
  ];
  const step = (items: unknown, changes: Record<string, unknown> = {}, pullRequests: readonly EventPullRequest[] = []) => flowStep(facts([pm, spec, architect, r1, splitDone(4002, "2026-10-26T10:44:00Z"), again, r2, splitDone(5003, "2026-10-26T11:45:00Z")], {
    labels: [labeled("agent:approved", "2026-10-26T11:41:00Z", "alice")], pulls: { 1: [], 11: [], 12: [] }, states: { 1: open },
    runs: { IC_pm: "ended", IC_arch: "ended", IC_arch2: "ended" }, items, order: ["PVTI_11", "PVTI_12"], admitted: admittedChildren([11, 12]), ...changes,
  }, pullRequests));
  // #12 still holds revision 2's description. #11 holds revision 3's, so its first @worker goes first, and #12 gets no @worker yet.
  assert.deepEqual(step(board(5003, 4002)), firstWorker(11, await described3(r2, 1)));
  // The removal of #12's relation to #11, which revision 3 no longer names, also goes first.
  assert.deepEqual(step(board(4002, 4002, [11])), { action: { type: "Unblock", issue: 12, issueId: "I_12", blocker: 11, blockerId: "I_11" } });
  // With no other write, #11 gets revision 3's description before its first @worker.
  assert.deepEqual(step(board(4002, 5003), { admitted: admittedChildren([11, 12], [12]) }), { action: { type: "Describe", issue: 11, issueId: "I_11", body: await described3(r2, 1) } });
  // An open pull request of ST-1 on the issue goes on with its review and merge: a stale description of #11 or #12 does not hold it.
  // Here the Reviewer approved its head, and YADA merges it.
  const ready = [{ pulls: { 1: [pull(10, 1)], 11: [], 12: [] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_arch2: "ended", PR_10: "ended" } },
    [opened(10, 1, { reviews: [review("PRR_ok", "2026-10-26T11:50:00Z", "approved")] })]] as const;
  const merge = { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } };
  assert.deepEqual(step(board(4002, 4002), ...ready), merge);
  assert.deepEqual(step(board(5003, 5003), ...ready), merge);
});

// The start gate (Book chapter 22, "The start gate"): before its first command, a top-level issue waits for the blockers that its card in
// the board read shows. A blocker closed with another reason than completed gets one notice to the owner, and keeps the issue in Stuck.
// On the Worker route, the delivery gate replaces it: its first command is the Worker's (#697 C-2).
const linked = (number: number, state: "OPEN" | "CLOSED" = "OPEN", stateReason: string | null = null) => ({ number, state, stateReason });
const blockedOn = (blockedBy: unknown) => ({ items: [boardItem(1, { blockedBy })] });
const routes = [
  ["@pm", (changes: Record<string, unknown>) => facts([], changes)],
  ["@architect", (changes: Record<string, unknown>) => facts([], { route: { product: false, architect: true }, ...changes })],
  ["@worker", (changes: Record<string, unknown>) => briefed([], changes)],
] as const;
// The wait of each route's gate for the open blockers refs.
const gateWait = (first: string, refs: string) => first === "@worker" ? `It waits for the code merge of ${refs}.` : `It waits for ${refs}.`;

test("before its first command, a top-level issue with an open blocker waits for it on each route, and writes nothing", async () => {
  const { flowStep } = await flow();
  for (const [first, of] of routes) {
    assert.deepEqual(flowStep(of(blockedOn([linked(7)]))), { waits: gateWait(first, "#7") }, first);
    // Each blocker that is not closed as completed, in GitHub's order.
    assert.deepEqual(flowStep(of(blockedOn([linked(7), linked(3, "CLOSED", "COMPLETED"), linked(5)]))), { waits: gateWait(first, "#7, #5") }, first);
  }
  // The Worker route reads the pull requests of its brief first: the gate applies only at its @worker.
  assert.deepEqual(flowStep(briefed([], { ...blockedOn([linked(7)]), pulls: undefined, states: undefined })), { reads: { pulls: [1], states: [1] } });
});

test("with each blocker closed as completed, with no blocker, or without the issue's card in the board read, the first command is today's", async () => {
  const { flowStep } = await flow();
  for (const [first, of] of routes) {
    const today = flowStep(of({}));
    assert.ok("action" in today && today.action.type === "Command", first);
    assert.deepEqual(flowStep(of(blockedOn([linked(3, "CLOSED", "COMPLETED"), linked(4, "CLOSED", "COMPLETED")]))), today, first);
    assert.deepEqual(flowStep(of(blockedOn([]))), today, first);
    assert.deepEqual(flowStep(of({ items: [boardItem(2, { blockedBy: [linked(7)] })] })), today, first);
  }
});

test("a board read that does not show every blocker holds the first command", async () => {
  const { flowStep } = await flow();
  for (const [first, of] of routes) assert.deepEqual(flowStep(of(blockedOn(null))), { waits: "It has more blockers than the board read shows." }, first);
});

test("after the first command, a new open blocker changes nothing: the run, the gates, and a readmitted brief's pull request go on", async () => {
  const { flowStep } = await flow();
  const blocked = blockedOn([linked(7)]);
  assert.deepEqual(flowStep(facts([pm], { runs: { IC_pm: "running" }, ...blocked })), { waits: `The Product run of ${url("IC_pm")} runs.` });
  const judge = flowStep(facts([pm, spec], blocked));
  assert.ok("action" in judge && judge.action.type === "Judge");
  assert.deepEqual(judge, flowStep(facts([pm, spec])));
  // A readmission on the Worker route: no command since the new admission, and the brief's pull request is open or merged.
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const readmitted = { admittedAt: "2026-10-26T14:00:00Z", events: [], runs: {} };
  const late = briefed([command], { pulls: { 1: [pull(10, 1)] }, ...blocked }, [opened(10, 1)]);
  // The pull request opened before the new admission and has no Reviewer event since it: YADA adopts it with @review (demo-org/sample-app#5730 R-5).
  const adoptKey = `review@adopt-${head.slice(0, 8)}`;
  assert.deepEqual(flowStep({ ...late, ...readmitted }),
    { action: { type: "Command", role: "Reviewer", key: adoptKey, body: `@review\n🤖 **YADA**\n\n${marker(adoptKey)}`, pullRequest: { number: 10, id: "PR_10" } } });
  const merged = briefed([command], { pulls: { 1: [pull(10, 1, { state: "MERGED", head: "1".repeat(40) })] }, ...blocked }, [opened(10, 1)]);
  const after = flowStep({ ...merged, ...readmitted });
  assert.ok("action" in after && after.action.type === "Judge");
});

test("a blocker closed with another reason gets one notice to the owner, and then the issue waits in Stuck with the notice's link", async () => {
  const { flowStep, flowCards } = await flow();
  const { blockerNoticeId, blockerNoticeBody } = await import("../src/questions.ts") as any;
  const notice = (blocker: number, stateReason: string) => ({
    action: { type: "Notice", id: blockerNoticeId(repository, 1, blocker), body: blockerNoticeBody({ repository, issue: 1, owner: "alice", blocker, stateReason }) },
  });
  const noticed = (id: string, blocker: number, stateReason: string) => posted(id, "example-author[bot]", "2026-10-26T09:10:00Z", notice(blocker, stateReason).action.body);
  const notPlanned = linked(9, "CLOSED", "NOT_PLANNED");
  for (const [first, of] of routes) {
    assert.deepEqual(flowStep(of(blockedOn([notPlanned]))), notice(9, "NOT_PLANNED"), first);
  }
  // The notice exists: no second notice, and the issue waits in Stuck.
  const n9 = noticed("IC_n9", 9, "NOT_PLANNED");
  const waiting = { waits: `It waits for #9. #9 was closed with state reason NOT_PLANNED: ${url("IC_n9")}.`, column: "Stuck" };
  assert.deepEqual(flowStep(facts([n9], blockedOn([notPlanned]))), waiting);
  // The Worker route's delivery gate names no open blocker.
  assert.deepEqual(flowStep(briefed([n9], blockedOn([notPlanned]))), { waits: `#9 was closed with state reason NOT_PLANNED: ${url("IC_n9")}.`, column: "Stuck" });
  // A comment with the marker that another account wrote is no notice.
  assert.deepEqual(flowStep(facts([{ ...n9, author: "mallory" }], blockedOn([notPlanned]))), notice(9, "NOT_PLANNED"));
  // An open blocker as well: the notice comes first, then the wait names both, in GitHub's order.
  assert.deepEqual(flowStep(facts([], blockedOn([linked(7), notPlanned]))), notice(9, "NOT_PLANNED"));
  assert.deepEqual(flowStep(facts([n9], blockedOn([linked(7), notPlanned]))),
    { waits: `It waits for #7, #9. #9 was closed with state reason NOT_PLANNED: ${url("IC_n9")}.`, column: "Stuck" });
  // GitHub gives no state reason: none.
  assert.deepEqual(flowStep(facts([], blockedOn([linked(9, "CLOSED", null)]))), notice(9, "none"));
  // A board read that does not show every blocker decides first.
  assert.deepEqual(flowStep(facts([], blockedOn(null))), { waits: "It has more blockers than the board read shows." });
  // The card goes to Stuck for the notice and for its wait, and stays for an open blocker.
  const plain = facts([], blockedOn([notPlanned]));
  assert.deepEqual(flowCards(plain, flowStep(plain)), [{ issue: 1, column: "Stuck" }]);
  assert.deepEqual(flowCards(plain, waiting as never), [{ issue: 1, column: "Stuck" }]);
  const open7 = facts([], blockedOn([linked(7)]));
  assert.deepEqual(flowCards(open7, flowStep(open7)), []);
});

test("two blockers closed with other reasons get two notices, one per pass in GitHub's order, and then the wait names both", async () => {
  const { flowStep } = await flow();
  const { blockerNoticeId, blockerNoticeBody } = await import("../src/questions.ts") as any;
  const body = (blocker: number, stateReason: string) => blockerNoticeBody({ repository, issue: 1, owner: "alice", blocker, stateReason });
  const both = blockedOn([linked(9, "CLOSED", "NOT_PLANNED"), linked(8, "CLOSED", "DUPLICATE")]);
  assert.deepEqual(flowStep(facts([], both)), { action: { type: "Notice", id: blockerNoticeId(repository, 1, 9), body: body(9, "NOT_PLANNED") } });
  const n9 = posted("IC_n9", "example-author[bot]", "2026-10-26T09:10:00Z", body(9, "NOT_PLANNED"));
  assert.deepEqual(flowStep(facts([n9], both)), { action: { type: "Notice", id: blockerNoticeId(repository, 1, 8), body: body(8, "DUPLICATE") } });
  const n8 = posted("IC_n8", "example-author[bot]", "2026-10-26T09:11:00Z", body(8, "DUPLICATE"));
  assert.deepEqual(flowStep(facts([n9, n8], both)), {
    waits: `It waits for #9, #8. #9 was closed with state reason NOT_PLANNED: ${url("IC_n9")}. #8 was closed with state reason DUPLICATE: ${url("IC_n8")}.`,
    column: "Stuck",
  });
});

test("a blocker in another repository holds the first command while open, lets it go once completed, and gets the notice once not planned", async () => {
  const { flowStep } = await flow();
  const { blockerNoticeId, blockerNoticeBody } = await import("../src/questions.ts") as any;
  const foreign = (number: number, state: "OPEN" | "CLOSED" = "OPEN", stateReason: string | null = null) =>
    ({ ...linked(number, state, stateReason), repository: "example-org/widget-app" });
  for (const [first, of] of routes) {
    assert.deepEqual(flowStep(of(blockedOn([foreign(2018)]))), { waits: gateWait(first, "example-org/widget-app#2018") }, first);
    assert.deepEqual(flowStep(of(blockedOn([foreign(2018, "CLOSED", "COMPLETED")]))), flowStep(of({})), first);
  }
  // Closed as not planned: one notice that names the full name, with its own ID, also beside a blocker #2018 of the project's repository.
  const body = blockerNoticeBody({ repository, issue: 1, owner: "alice", blocker: 2018, blockerRepository: "example-org/widget-app", stateReason: "NOT_PLANNED" });
  const id = blockerNoticeId(repository, 1, 2018, "example-org/widget-app");
  assert.notEqual(id, blockerNoticeId(repository, 1, 2018));
  const notPlanned = blockedOn([linked(2018, "CLOSED", "COMPLETED"), foreign(2018, "CLOSED", "NOT_PLANNED")]);
  assert.deepEqual(flowStep(facts([], notPlanned)), { action: { type: "Notice", id, body } });
  const noticed = posted("IC_n", "example-author[bot]", "2026-10-26T09:10:00Z", body);
  assert.deepEqual(flowStep(facts([noticed], notPlanned)), {
    waits: `It waits for example-org/widget-app#2018. example-org/widget-app#2018 was closed with state reason NOT_PLANNED: ${url("IC_n")}.`, column: "Stuck",
  });
});

test("a sub-issue of the flow keeps its own route: an open blocker on its card does not give it the start gate", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker } = await import("../src/split.ts");
  const base = facts([]);
  const description = `${hubSubtaskMarker(1, "ST-2", 4002)}\n### ST-2: Part 2\n- Depends on: ST-1.\n\nPlan: ${url("issuecomment-4002")}, revision 2 of #1.`;
  const child = {
    ...base, issue: 12, facts: { ...base.facts, issue: { ...base.facts.issue, number: 12, body: description, author: "example-author[bot]" } },
    pulls: { 12: [] }, states: { 12: { id: "I_12", state: "OPEN", stateReason: null } },
    items: [boardItem(12, { parent: 1, blockedBy: [linked(11), linked(9, "CLOSED", "NOT_PLANNED")] })],
  } as typeof base;
  assert.deepEqual(flowStep(child), { waits: "Issue #12 waits for its first @worker from #1." });
});

// Plan ahead (#697 plan C-2, T-1 and T-2): an open blocker that YADA follows passes the start gate once its plan is approved or its code
// merged. A blocker without an entry in blockers, such as one in another repository, holds the issue until its close, as before.
test("the start gate lets the first @pm or @architect go once each open blocker has an approved plan or merged code, and names only the blockers that hold it", async () => {
  const { flowStep } = await flow();
  const foreign = { ...linked(7), repository: "example-org/widget-app" };
  for (const [first, of] of routes.slice(0, 2)) {
    const today = flowStep(of({}));
    assert.ok("action" in today && today.action.type === "Command", first);
    assert.deepEqual(flowStep(of({ ...blockedOn([linked(7)]), blockers: { 7: { plan: true, code: false } } })), today, first);
    assert.deepEqual(flowStep(of({ ...blockedOn([linked(7)]), blockers: { 7: { plan: false, code: true } } })), today, first);
    // A blocker without progress holds the issue: the wait names it alone, also beside a completed blocker.
    const two = blockedOn([linked(7), linked(3, "CLOSED", "COMPLETED"), linked(8)]);
    assert.deepEqual(flowStep(of({ ...two, blockers: { 7: { plan: true, code: false } } })), { waits: "It waits for #8." }, first);
    assert.deepEqual(flowStep(of({ ...two, blockers: { 7: { plan: false, code: false }, 8: { plan: true, code: false } } })), { waits: "It waits for #7." }, first);
    // A blocker in another repository passes only at its close, also with progress of an issue with the same number.
    assert.deepEqual(flowStep(of({ ...blockedOn([foreign]), blockers: { 7: { plan: true, code: true } } })), { waits: "It waits for example-org/widget-app#7." }, first);
  }
  // A blocker closed with another reason still gets its notice first, and then keeps the issue in Stuck.
  const notPlanned = linked(9, "CLOSED", "NOT_PLANNED");
  const notice = flowStep(facts([], { ...blockedOn([linked(7), notPlanned]), blockers: { 7: { plan: true, code: false } } }));
  assert.ok("action" in notice && notice.action.type === "Notice");
});

test("the start gate applies before the admission record of a top-level issue: without a blocker's plan it waits with no record, and with it the record comes", async () => {
  const { flowStep } = await flow();
  const { admissionWait } = await import("../src/admission.ts");
  const unrecorded = (changes: Record<string, unknown>) => facts([], { record: false, route: { reason: admissionWait(1) }, ...changes });
  const recordOf = flowStep(unrecorded({}));
  assert.ok("action" in recordOf && recordOf.action.type === "Admission");
  assert.deepEqual(flowStep(unrecorded(blockedOn([linked(7)]))), { waits: "It waits for #7." });
  assert.deepEqual(flowStep(unrecorded({ ...blockedOn([linked(7)]), blockers: { 7: { plan: false, code: false } } })), { waits: "It waits for #7." });
  assert.deepEqual(flowStep(unrecorded(blockedOn(null))), { waits: "It has more blockers than the board read shows." });
  assert.deepEqual(flowStep(unrecorded({ ...blockedOn([linked(7)]), blockers: { 7: { plan: true, code: false } } })), recordOf);
  assert.deepEqual(flowStep(unrecorded(blockedOn([linked(3, "CLOSED", "COMPLETED")]))), recordOf);
  // A card with a parent keeps today's order: its record comes first.
  assert.deepEqual(flowStep(unrecorded({ items: [boardItem(1, { parent: 3, blockedBy: [linked(7)] })] })), recordOf);
});

// Blocker progress and the blocker gates (#697 plan C-1 and C-2): the delivery gate holds the first @worker and the split stage of a
// top-level issue until each open blocker's code merged, and the merge gate holds each merge of the issue and of its sub-issues until
// each blocker is closed as completed. blockers gives each followed blocker's progress, which the runner settles first in its pass.
const subOf = (number: number, st: number, state: "OPEN" | "CLOSED" = "OPEN", stateReason: string | null = null) =>
  ({ id: `I_${number}`, number, state, stateReason, author: "example-author", firstLine: `<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-${st}"} -->`, title: `One / ST-${st}: Part ${st}` });
const twoParts = () => planOf([...subtask(1, "None."), ...subtask(2, "ST-1.")]);

test("blockerProgress gives an issue's plan approval and its last code merge: of a plan on the issue, of a split plan on its sub-issues, and of a brief; a sub-issue of the flow and an unknown route give neither", async () => {
  const { blockerProgress } = await flow();
  const none = { plan: false, code: false };
  // Before an approved plan: neither, also with a plan whose label does not count.
  assert.deepEqual(blockerProgress(facts([pm, spec])), none);
  const one = planOf(subtask(1, "None."));
  assert.deepEqual(blockerProgress(delivered(one, [], { labels: [] })), none);
  // An approved plan with one subtask: its pull requests come first. Its code merged once its pull request ST-1 of #1 merged.
  assert.deepEqual(blockerProgress(delivered(one, [], { pulls: undefined })), { reads: { pulls: [1], states: [] } });
  assert.deepEqual(blockerProgress(delivered(one, [])), { plan: true, code: false });
  assert.deepEqual(blockerProgress(delivered(one, [], { pulls: { 1: [pull(10, 1)] } })), { plan: true, code: false });
  assert.deepEqual(blockerProgress(delivered(one, [], { pulls: { 1: [pull(10, 1, { state: "MERGED" })] } })), { plan: true, code: true });
  // A split plan: each subtask's sub-issue closed as completed, or its pull request merged on the sub-issue or on the issue. The step
  // reads the pull requests of each open sub-issue.
  const split = (subIssues: readonly unknown[], pulls: Record<number, unknown>) =>
    delivered(twoParts(), [], { items: [boardItem(1, { status: "In work", subIssues })], pulls });
  const children = [subOf(11, 1, "CLOSED", "COMPLETED"), subOf(12, 2)];
  assert.deepEqual(blockerProgress(split(children, { 1: [] })), { reads: { pulls: [12], states: [] } });
  assert.deepEqual(blockerProgress(split(children, { 1: [], 12: [] })), { plan: true, code: false });
  assert.deepEqual(blockerProgress(split(children, { 1: [], 12: [pull(40, 2)] })), { plan: true, code: false });
  assert.deepEqual(blockerProgress(split(children, { 1: [], 12: [pull(40, 2, { state: "MERGED" })] })), { plan: true, code: true });
  assert.deepEqual(blockerProgress(split(children, { 1: [pull(20, 2, { state: "MERGED" })], 12: [] })), { plan: true, code: true });
  // A sub-issue closed with another reason, or a subtask without a sub-issue or a merged pull request, did not merge its code.
  assert.deepEqual(blockerProgress(split([children[0], subOf(12, 2, "CLOSED", "NOT_PLANNED")], { 1: [] })), { plan: true, code: false });
  assert.deepEqual(blockerProgress(split([children[0]], { 1: [] })), { plan: true, code: false });
  // A brief without the Architect: a merged pull request ST-1 of #1 or of the brief. It has no plan.
  assert.deepEqual(blockerProgress(briefed([], { pulls: undefined })), { reads: { pulls: [1], states: [] } });
  assert.deepEqual(blockerProgress(briefed([])), none);
  assert.deepEqual(blockerProgress(briefed([], { pulls: { 1: [pull(10, 1)] } })), none);
  assert.deepEqual(blockerProgress(briefed([], { pulls: { 1: [pull(10, 1, { state: "MERGED" })] } })), { plan: false, code: true });
  assert.deepEqual(blockerProgress(briefed([], { pulls: { 1: [pull(10, 1, { st: "brief", state: "MERGED" })] } })), { plan: false, code: true });
  // A sub-issue of the flow, and a route that is unknown, give neither.
  const base = delivered(one, [], { pulls: { 1: [pull(10, 1, { state: "MERGED" })] } });
  const child = { ...base, facts: { ...base.facts, issue: { ...base.facts.issue, body: `${subOf(12, 2).firstLine}\nST-2.`, author: "example-author[bot]" } } };
  assert.deepEqual(blockerProgress(child), none);
  assert.deepEqual(blockerProgress({ ...base, route: { reason: "Unknown labels." } }), none);
});

test("the delivery gate holds the first @worker of an approved plan and its split stage until each open blocker's code merged, and gives the notice of a blocker closed with another reason", async () => {
  const { flowStep, flowCards } = await flow();
  const { blockerNoticeId, blockerNoticeBody } = await import("../src/questions.ts") as any;
  // Each plan names its base commit, and origin/main has no change since it, so the drift check after this gate passes (#697 C-3).
  const base = "b".repeat(40);
  const based = (plan: Posted) => ({ ...plan, body: plan.body.replace("blocked=false -->", `blocked=false commit=${base} -->`) });
  const one = based(planOf(subtask(1, "None.")));
  const twoParts = () => based(planOf([...subtask(1, "None."), ...subtask(2, "ST-1.")]));
  const on = (plan: Posted, blockedBy: unknown, changes: Record<string, unknown> = {}, comments: readonly Posted[] = []) =>
    delivered(plan, comments, { items: [boardItem(1, { status: "In work", blockedBy })], changes: { [base]: { head: "e".repeat(40), files: [] } }, ...changes });
  const today = flowStep(on(one, []));
  assert.ok("action" in today && today.action.type === "Command" && today.action.key === "worker-ST-1@plan-r2");
  // An open blocker without code merge waits, with or without its progress. Its plan alone does not pass.
  const waits = { waits: "It waits for the code merge of #7." };
  assert.deepEqual(flowStep(on(one, [linked(7)])), waits);
  assert.deepEqual(flowStep(on(one, [linked(7)], { blockers: { 7: { plan: true, code: false } } })), waits);
  assert.deepEqual(flowCards(on(one, [linked(7)]), waits as never), []);
  // Its code merged, or it is closed as completed: the first @worker is today's.
  assert.deepEqual(flowStep(on(one, [linked(7)], { blockers: { 7: { plan: true, code: true } } })), today);
  assert.deepEqual(flowStep(on(one, [linked(7, "CLOSED", "COMPLETED")])), today);
  // Each blocker that does not pass, in GitHub's order. A blocker in another repository has no progress.
  const foreign = { ...linked(2018), repository: "example-org/widget-app" };
  assert.deepEqual(flowStep(on(one, [linked(7), linked(8), foreign], { blockers: { 8: { plan: false, code: true }, 2018: { plan: true, code: true } } })),
    { waits: "It waits for the code merge of #7, example-org/widget-app#2018." });
  assert.deepEqual(flowStep(on(one, null)), { waits: "It has more blockers than the board read shows." });
  // A split plan: the split stage waits too, and starts once the code merged.
  const split = flowStep(on(twoParts(), []));
  assert.ok("action" in split && split.action.type === "Split");
  assert.deepEqual(flowStep(on(twoParts(), [linked(7)])), waits);
  assert.deepEqual(flowStep(on(twoParts(), [linked(7)], { blockers: { 7: { plan: true, code: true } } })), split);
  // A blocker closed with another reason: one notice, then the wait in Stuck, at this gate too.
  const notPlanned = linked(9, "CLOSED", "NOT_PLANNED");
  const body = blockerNoticeBody({ repository, issue: 1, owner: "alice", blocker: 9, stateReason: "NOT_PLANNED" });
  assert.deepEqual(flowStep(on(one, [linked(7), notPlanned])), { action: { type: "Notice", id: blockerNoticeId(repository, 1, 9), body } });
  const noticed = posted("IC_n9", "example-author[bot]", "2026-10-26T10:50:00Z", body);
  assert.deepEqual(flowStep(on(one, [linked(7), notPlanned], {}, [noticed])),
    { waits: `It waits for the code merge of #7. #9 was closed with state reason NOT_PLANNED: ${url("IC_n9")}.`, column: "Stuck" });
  assert.deepEqual(flowStep(on(one, [notPlanned], {}, [noticed])), { waits: `#9 was closed with state reason NOT_PLANNED: ${url("IC_n9")}.`, column: "Stuck" });
});

test("the delivery gate applies only before the delivery starts: a Worker command since the admission or a sub-issue of the flow lets it go", async () => {
  const { flowStep } = await flow();
  const { splitCommentId } = await import("../src/split.ts");
  const one = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const on = (plan: Posted, blockedBy: unknown, changes: Record<string, unknown> = {}, comments: readonly Posted[] = []) => {
    const { card, items, ...rest } = changes as { card?: object; items?: unknown[] };
    return delivered(plan, comments, { items: [boardItem(1, { status: "In work", blockedBy, ...card }), ...items ?? []], ...rest });
  };
  // The Worker command's run decides, as without the blocker.
  const running = { runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "running" } };
  assert.deepEqual(flowStep(on(one, [linked(7)], running, [command])), flowStep(on(one, [], running, [command])));
  // A split plan whose sub-issues exist, with its split comment: the first @worker of a ready sub-issue is today's.
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z", `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nDone.`);
  const subIssues = [subOf(11, 1), subOf(12, 2)];
  const cards = { card: { subIssues }, items: [boardItem(11, { parent: 1 }), boardItem(12, { parent: 1, blockedBy: [linked(11)] })], pulls: { 1: [], 11: [], 12: [] }, admitted: admittedChildren([11, 12]) };
  const started = flowStep(on(twoParts(), [linked(7)], cards, [splitDone]));
  assert.ok("action" in started && started.action.type === "Command" && started.action.role === "Worker");
  assert.deepEqual(started, flowStep(on(twoParts(), [], cards, [splitDone])));
});

test("without the Architect, the delivery gate holds the first @worker of the brief until each open blocker's code merged", async () => {
  const { flowStep } = await flow();
  const blocked = (blockedBy: unknown, changes: Record<string, unknown> = {}) => ({ items: [boardItem(1, { blockedBy })], ...changes });
  // The Worker route: its first command is the Worker's, so the delivery gate replaces the start gate.
  assert.deepEqual(flowStep(briefed([], blocked([linked(7)]))), { waits: "It waits for the code merge of #7." });
  assert.deepEqual(flowStep(briefed([], blocked([linked(7)], { blockers: { 7: { plan: false, code: true } } }))), workerOf(`worker@${issueTag}`, [], issueBrief));
  // Product without the Architect: after the spec's approval.
  const route = { route: withoutArchitect, pulls: { 1: [] }, states: { 1: open }, labels: [labeled(specLabelName, "2026-10-26T09:40:00Z", "alice")] };
  assert.deepEqual(flowStep(facts([pm, spec], { ...route, ...blocked([linked(7)]) })), { waits: "It waits for the code merge of #7." });
  assert.deepEqual(flowStep(facts([pm, spec], { ...route, ...blocked([linked(7)], { blockers: { 7: { plan: true, code: true } } }) })),
    workerOf("worker@spec-r3", [], specBrief));
  // A Worker command since the admission lets it go: its run decides.
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  assert.deepEqual(flowStep(briefed([command], { runs: { IC_w: "running" }, ...blocked([linked(7)]) })), { waits: `The Worker run of ${url("IC_w")} runs.` });
});

test("the merge gate holds the merge of an approved pull request of the issue, and of its sub-issue, until each blocker is closed as completed", async () => {
  const { flowStep, flowCards } = await flow();
  const { blockerNoticeId, blockerNoticeBody } = await import("../src/questions.ts") as any;
  const one = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const approved = review("PRR_ok", "2026-10-26T11:30:00Z", "approved");
  const step = (blockedBy: unknown, changes: Record<string, unknown> = {}, comments: readonly Posted[] = []) => flowStep(delivered(one, [command, ...comments], {
    items: [boardItem(1, { status: "In work", blockedBy })], pulls: { 1: [pull(10, 1)] }, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended" }, ...changes,
  }, [opened(10, 1, { reviews: [approved] })]));
  const merge = { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } };
  assert.deepEqual(step([]), merge);
  assert.deepEqual(step([linked(3, "CLOSED", "COMPLETED")]), merge);
  // An open blocker holds the merge, also once its code merged, and also when someone added it after the first command.
  const waits = { waits: `ST-1: PR ${prUrl(10)} waits for the close of #7 as completed.` };
  assert.deepEqual(step([linked(7)]), waits);
  assert.deepEqual(step([linked(7)], { blockers: { 7: { plan: true, code: true } } }), waits);
  assert.deepEqual(step([linked(7), { ...linked(2018), repository: "example-org/widget-app" }]),
    { waits: `ST-1: PR ${prUrl(10)} waits for the close of #7, example-org/widget-app#2018 as completed.` });
  assert.deepEqual(step(null), { waits: "ST-1: It has more blockers than the board read shows." });
  // A blocker closed with another reason: one notice, then the wait in Stuck.
  const body = blockerNoticeBody({ repository, issue: 1, owner: "alice", blocker: 9, stateReason: "NOT_PLANNED" });
  assert.deepEqual(step([linked(9, "CLOSED", "NOT_PLANNED")]), { action: { type: "Notice", id: blockerNoticeId(repository, 1, 9), body } });
  const noticed = posted("IC_n9", "example-author[bot]", "2026-10-26T11:50:00Z", body);
  const stuck = { waits: `ST-1: #9 was closed with state reason NOT_PLANNED: ${url("IC_n9")}.`, column: "Stuck" };
  assert.deepEqual(step([linked(9, "CLOSED", "NOT_PLANNED")], {}, [noticed]), stuck);
  const shown = delivered(one, [command, noticed], { items: [boardItem(1, { status: "In work", blockedBy: [linked(9, "CLOSED", "NOT_PLANNED")] })] });
  assert.deepEqual(flowCards(shown, stuck as never), [{ issue: 1, column: "Stuck" }]);

  // Sub-issue #12 of the flow: the blockers of its parent's card hold its merge. Its own card's blockers do not.
  const head12 = "c".repeat(40);
  const childBody = `${subOf(12, 2).firstLine}\nST-2.`;
  const roleFacts: RoleFacts = {
    issue: { number: 12, url: "https://github.test/issues/12", title: "One / ST-2: Part 2", body: childBody, author: "example-author[bot]" },
    comments: [{ id: "IC_c12", url: url("IC_c12"), body: `@worker\n🤖 **YADA**\n\n${marker(`worker@admission-${childAt}`)}`, createdAt: "2026-10-26T10:50:00Z", author: "example-author[bot]" }],
    pullRequests: [opened(40, 2, { body: "🔨 **Worker**\nST-2 of #12\nCloses #12", reviews: [{ ...review("PRR_ok", "2026-10-26T11:30:00Z", "approved", head12), url: `${prUrl(40)}#PRR_ok` }] })],
  };
  const events = roleEvents(roleFacts, logins, childAt);
  assert.ok(typeof events !== "string");
  const child = (parentBlockers: unknown, comments: readonly IssueComment[] = []) => flowStep({
    repository, issue: 12, admittedAt: childAt, route: { product: false, architect: true }, owner: "alice", logins, agentLogin: "example-author", rule,
    facts: roleFacts, events, runs: { IC_c12: "ended", PR_40: "ended" }, comments: [record(), ...comments], labels: [], issueLabels: [], now,
    pulls: { 12: [{ ...pull(40, 2, { head: head12, closes: ["example/one#12"] }), body: "🔨 **Worker**\nST-2 of #12\nCloses #12" }] },
    states: { 12: { id: "I_12", state: "OPEN", stateReason: null } },
    items: [boardItem(1, { status: "In work", subIssues: [subOf(12, 2)], blockedBy: parentBlockers }), boardItem(12, { parent: 1, status: "In work", blockedBy: [linked(11)] })],
  } as Parameters<typeof flowStep>[0]);
  const merge40 = { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: head12 } } };
  assert.deepEqual(child([]), merge40);
  assert.deepEqual(child([linked(7)]), { waits: `PR ${prUrl(40)} waits for the close of #7 as completed.` });
  // The notice of a parent's blocker closed with another reason goes on the sub-issue, whose merge it holds.
  const childNotice = blockerNoticeBody({ repository, issue: 12, owner: "alice", blocker: 9, stateReason: "NOT_PLANNED" });
  assert.deepEqual(child([linked(9, "CLOSED", "NOT_PLANNED")]), { action: { type: "Notice", id: blockerNoticeId(repository, 12, 9), body: childNotice } });
  const onChild = { id: "IC_n", url: url("IC_n"), body: childNotice, createdAt: "2026-10-26T11:50:00Z", author: "example-author", editor: null, lastEditedAt: null };
  assert.deepEqual(child([linked(9, "CLOSED", "NOT_PLANNED")], [onChild]), { waits: `#9 was closed with state reason NOT_PLANNED: ${url("IC_n")}.`, column: "Stuck" });
});

test("a run whose tool call hung asks its failed question with the reason tool call hung and the command; other questions keep their reason", async () => {
  const { flowStep } = await flow();
  // hung names the run's key: its last tool call started at 11:13 and had no result at the pass time, 12:00.
  const call = { command: "node scripts/capture.mjs", startedAt: "2026-10-26T11:13:00Z" };
  const hungText = "Tool call hung: the command `node scripts/capture.mjs` gave no result for 47 minutes, so YADA ended the run.";
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const workerKey = roleKey(repository, "Worker", "IC_w1");
  const id = questionId(workerKey, "failed");
  const reason = `${hungText} The Worker run of ${url("IC_w1")} ended without an open or merged pull request for ST-1. It left no reply.`;
  assert.deepEqual(flowStep(delivered(plan, [command], { hung: { [workerKey]: call } })), {
    action: { type: "Question", id, kind: "failed", operationId: workerKey, body: questionBody({ kind: "failed", operationId: workerKey, owner: "alice", role: "Worker", resultUrl: null, reason, roleQuestions: [], doneEffect } as QuestionFacts) },
  });
  // The Product run without its spec names the hung command too.
  const product = flowStep(facts([pm], { hung: { [productKey]: call } }));
  assert.ok("action" in product && product.action.type === "Question");
  assert.match(product.action.body, new RegExp(`^Question \\S+: ${hungText.replace(/[.*+?^${}()|[\]\\`]/g, "\\$&")} The Product run of `, "m"));
  // A hung call of another run changes nothing.
  assert.deepEqual(flowStep(delivered(plan, [command], { hung: { [productKey]: call } })), flowStep(delivered(plan, [command])));
});

test("a run whose permission request waited asks its failed question with the reason permission request pending, the tool, and the command", async () => {
  const { flowStep } = await flow();
  // The Bash request waited from 11:44 to the pass time, 12:00.
  const wait = { permission: "Bash", command: "rm -f $out/*", startedAt: "2026-10-26T11:44:00Z" };
  const text = "Permission request pending: Bash `rm -f $out/*` waited 16 minutes with no answer, so YADA ended the run.";
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const workerKey = roleKey(repository, "Worker", "IC_w1");
  const id = questionId(workerKey, "failed");
  const reason = `${text} The Worker run of ${url("IC_w1")} ended without an open or merged pull request for ST-1. It left no reply.`;
  assert.deepEqual(flowStep(delivered(plan, [command], { hung: { [workerKey]: wait } })), {
    action: { type: "Question", id, kind: "failed", operationId: workerKey, body: questionBody({ kind: "failed", operationId: workerKey, owner: "alice", role: "Worker", resultUrl: null, reason, roleQuestions: [], doneEffect } as QuestionFacts) },
  });
  // Without a command, the text has no command and no code span.
  const edit = flowStep(delivered(plan, [command], { hung: { [workerKey]: { permission: "Edit", command: null, startedAt: wait.startedAt } } }));
  assert.ok("action" in edit && edit.action.type === "Question");
  assert.match(edit.action.body, /: Permission request pending: Edit waited 16 minutes with no answer, so YADA ended the run\. The Worker run of /);
});

// Admission from the column and the record (#330 ST-4). The record's time is the time of the pass that writes it, and its values are the
// issue's current route labels, title, and body. The record decides the admission time, and so the keys of the commands.
const recordAt = (at: string, labels: readonly string[] = [], title = "One", text = "Body of one", id = "IC_new"): IssueComment => ({
  id, url: url(id), body: admissionComments({ at, labels, title, text }).at(-1)!.body, createdAt: at, author: "example-author", editor: null, lastEditedAt: null,
});
const waitsForRecord = { reason: "Issue #1 waits for its admission record." };

test("#327: an admitted issue without a record gets the head at the pass time, with its current labels and text, then the first command keyed by that time", async () => {
  const { flowStep, flowCards } = await flow();
  // The runner gives an issue without a record the pass time and no events.
  const first = facts([], { record: false, admittedAt: now, events: [], runs: {}, route: waitsForRecord, issueLabels: ["bug", "help wanted", "skip-pm"] });
  const head = recordAt(now, ["bug", "skip-pm"]);
  const step = flowStep(first);
  assert.deepEqual(step, { action: { type: "Admission", id: "head", at: now, body: head.body } });
  // The record is its one write: no card move and no read.
  assert.deepEqual(flowCards(first, step), []);
  // The next pass has the record: the admission time is the record's, and the first command follows.
  const key = `pm@admission-${now}`;
  const next = facts([], { comments: [head], admittedAt: now, events: [], runs: {} });
  assert.deepEqual(flowStep(next), { action: { type: "Command", role: "Product", key, body: commandOf("@pm", key, [], [`Brief: the text of issue #1 at its admission of ${now}.`]) } });
});

test("Planned again keeps the record and the keys: no second record and no second command", async () => {
  const { flowStep } = await flow();
  // The first @pm of the admission exists and its run ended without a spec. A move into Planned changes no fact that the flow reads.
  const command = posted("IC_pm", "example-author[bot]", "2026-10-26T09:01:00Z", commandOf("@pm", `pm@${issueTag}`, [], issueBrief));
  const step = flowStep(facts([command], { runs: { IC_pm: "running" } }));
  assert.deepEqual(step, { waits: `The Product run of ${url("IC_pm")} runs.` });
});

test("a deleted head gives a new record at the pass time, and the issue starts again at its first step with new keys", async () => {
  const { flowStep } = await flow();
  const later = "2026-10-27T08:00:00Z";
  // The owner deleted the head. The old @pm is before the new admission, so the runner gives no events.
  const command = posted("IC_pm", "example-author[bot]", "2026-10-26T09:01:00Z", commandOf("@pm", `pm@${issueTag}`, [], issueBrief));
  const again = facts([command], { record: false, admittedAt: later, now: later, events: [], runs: {}, route: waitsForRecord });
  assert.deepEqual(flowStep(again), { action: { type: "Admission", id: "head", at: later, body: recordAt(later).body } });
  const key = `pm@admission-${later}`;
  const restarted = facts([command], { comments: [recordAt(later)], admittedAt: later, now: later, events: [], runs: {} });
  assert.deepEqual(flowStep(restarted), { action: { type: "Command", role: "Product", key, body: commandOf("@pm", key, [], [`Brief: the text of issue #1 at its admission of ${later}.`]) } });
});

test("a later edit does not change the brief: the brief names the record, the step reads no issue text, and a record without its text waits", async () => {
  const { flowStep } = await flow();
  const edited = facts([], { route: workerOnly, pulls: { 1: [] }, states: { 1: open } });
  const changed = { ...edited, facts: { ...edited.facts, issue: { ...edited.facts.issue, title: "Edited", body: "Edited body" } } };
  assert.deepEqual(flowStep(changed), workerOf(`worker@${issueTag}`, [], issueBrief));
  // A record of an earlier pass without the text: the brief waits for it.
  const textless = { ...edited, comments: [{ ...record(), body: admissionComments({ at: admittedAt, labels: [], title: null, text: null }).at(-1)!.body }] };
  assert.deepEqual(flowStep(textless), { waits: `The text of issue #1 at its admission of ${admittedAt} is unknown: The admission record ${url("IC_record")} holds no text.` });
});

test("#345: a brief older than the newest move into Planned still counts: the record's time keys it, and the closed issue moves to Done", async () => {
  const { flowStep, flowCards } = await flow();
  const { briefClosureId } = await import("../src/questions.ts");
  // The record of the first admission keys the Worker command and its Book check. A later move into Planned gives no new key: YADA
  // reads no status events.
  const command = posted("IC_w", "example-author[bot]", "2026-10-26T09:05:00Z", commandOf("@worker", `worker@${issueTag}`, [], issueBrief));
  const merged = pull(10, 1, { state: "MERGED", head: "1".repeat(40) });
  const subject = {
    operationId: `book@${repository}#1:${issueTag}`, point: "Documenter" as const, resultUrl: issueUrl, digest: digest(JSON.stringify([[10, "1".repeat(40)]])), questions: [bookQuestion],
  };
  const book = posted("IC_book", "example-author[bot]", "2026-10-26T12:30:00Z", judgmentBody({ ...subject, answers: { no_book_change: { type: "predicate", probability: 0.97 } } }));
  const closure = posted("IC_closure", "example-author[bot]", "2026-10-26T13:00:00Z",
    `<!-- yada-closure:v1 {"id":"${briefClosureId(repository, 1, issueTag)}","brief":"${issueUrl}"} -->\nClosed.`);
  const closed = facts([command, book, closure], { route: workerOnly, pulls: { 1: [merged] }, states: { 1: closedAsCompleted(1) } }, [opened(10, 1)]);
  const step = flowStep(closed);
  assert.deepEqual(step, { waits: "Issue #1 is closed as completed.", column: "Done" });
  assert.deepEqual(flowCards(closed, step), [{ issue: 1, column: "Done" }]);
});

checkPlanApproval("Test widget\n\nR1: show a count. R2: keep the label.", planBody(1));

// T7: an unknown brief text makes only the judgment request wait, with the reason that a command brief gives.
test("an unknown brief text makes only the plan's judgment request wait", async () => {
  const { flowStep } = await flow();
  const unknown = { route: skipPm, record: { title: null, text: null } };
  const reason = `The text of issue #1 at its admission of 2026-10-26T09:00:00Z is unknown: The admission record ${url("IC_record")} holds no text.`;
  assert.deepEqual(flowStep(facts([architect, plan], unknown)), { waits: reason });
  // A recorded judgment asks the owner without the brief.
  const doubted = judged("IC_plan_judgment", "2026-10-26T10:40:00Z", planSubject, keeps(0.03));
  const asks = flowStep(facts([architect, plan, doubted], unknown));
  assert.ok("action" in asks && asks.action.type === "Question" && asks.action.kind === "approval");
  // A counting label goes on to the delivery without the brief.
  const labels = [labeled("agent:approved", "2026-10-26T10:41:00Z", "alice")];
  assert.deepEqual(flowStep(facts([architect, plan], { ...unknown, labels })), { reads: { pulls: [1], states: [1] } });
  // With a counting agent:spec-approved, the brief is the spec, which is known.
  const specLabel = [labeled("agent:spec-approved", "2026-10-26T09:41:00Z")];
  assert.deepEqual(flowStep(facts([pm, spec, architect, plan], { record: { title: null, text: null }, labels: specLabel })), {
    action: { type: "Judge", id: judgmentId(architectKey, planRuleset), subject: planSubject, body: planGateRequest(specBody(), planBody()) },
  });
});

// #348: the done answer of a Worker run that ended without a pull request, and the closed route of an issue closed as completed.
const questionsModule = () => import("../src/questions.ts") as Promise<any>;
const closedCard = (changes: Record<string, unknown> = {}) =>
  boardItem(1, { state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-26T11:30:00Z", status: "Stuck", ...changes });
const noPullQuestion = async (key: string, reason: string) => {
  const { noChangeDoneEffect } = await questionsModule();
  return {
    action: {
      type: "Question", id: questionId(key, "failed"), kind: "failed", operationId: key,
      body: questionBody({ kind: "failed", operationId: key, owner: "alice", role: "Worker", resultUrl: null, reason, roleQuestions: [], doneEffect: noChangeDoneEffect } as any),
    },
  };
};

test("a delivery without a plan: the no-PR question names done, and the answer done closes the issue", async () => {
  const { flowStep } = await flow();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const key = roleKey(repository, "Worker", "IC_w");
  const id = questionId(key, "failed");
  const question = flowStep(briefed([command]));
  assert.deepEqual(question, await noPullQuestion(key, `The Worker run of ${url("IC_w")} ended without an open or merged pull request for ST-1. It left no reply.`));
  assert.ok("action" in question && question.action.type === "Question");
  assert.match(question.action.body, new RegExp(`^- \`yada ${id} done\`: close this issue as completed without a pull request, because no change is necessary\\.$`, "m"));
  const asked = asking("IC_question", "2026-10-26T09:35:00Z", id);
  const done = posted("IC_done", "alice", "2026-10-26T09:40:00Z", `yada ${id} done\nThe fix is on main.`);
  assert.deepEqual(flowStep(briefed([command, asked, done])), { action: { type: "Close", issue: 1, issueId: "I_1" } });
  // A did-not-start question offers no done: the answer waits.
  const failed = flowStep(briefed([command], { runs: { IC_w: { failed: "Paseo creation failed: refused" } } }));
  assert.ok("action" in failed && failed.action.type === "Question");
  assert.doesNotMatch(failed.action.body, / done`/);
});

test("@worker ST-1 on the issue: the answer done closes the issue", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const key = roleKey(repository, "Worker", "IC_w1");
  const id = questionId(key, "failed");
  const reason = `The Worker run of ${url("IC_w1")} ended without an open or merged pull request for ST-1. It left no reply.`;
  assert.deepEqual(flowStep(delivered(plan, [command])), await noPullQuestion(key, reason));
  const asked = asking("IC_question", "2026-10-26T11:05:00Z", id);
  const done = posted("IC_done", "alice", "2026-10-26T11:10:00Z", `yada ${id} done`);
  assert.deepEqual(flowStep(delivered(plan, [command, asked, done])), { action: { type: "Close", issue: 1, issueId: "I_1" } });
});

test("a blocked Worker's question offers no done, and the answer done waits", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const blocked = posted("IC_blocked", "example-author[bot]", "2026-10-26T11:00:00Z", "🔨 **Worker**\n[paseo-worker:blocked]\nThe plan names no file.");
  const id = questionId(roleKey(repository, "Worker", "IC_w1"), "failed");
  const question = flowStep(delivered(plan, [command, blocked]));
  assert.ok("action" in question && question.action.type === "Question");
  assert.doesNotMatch(question.action.body, / done`/);
  const asked = asking("IC_question", "2026-10-26T11:05:00Z", id);
  const done = posted("IC_done", "alice", "2026-10-26T11:10:00Z", `yada ${id} done`);
  assert.deepEqual(flowStep(delivered(plan, [command, blocked, asked, done])), { waits: `ST-1: Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
});

test("a sub-issue: the answer done closes the sub-issue, which then waits in Done", async () => {
  const { flowStep, flowCards } = await flow();
  const { hubSubtaskMarker } = await import("../src/split.ts");
  const description = `${hubSubtaskMarker(1, "ST-2", 4002)}\n### ST-2: Part 2\n- Depends on: None.\n\nPlan: ${url("issuecomment-4002")}, revision 2 of #1.`;
  const childAt12 = childAt;
  const child = (comments: readonly Posted[], changes: Record<string, unknown> = {}) => {
    const roleFacts: RoleFacts = {
      issue: { number: 12, url: "https://github.test/issues/12", title: "One / ST-2: Part 2", body: description, author: "example-author[bot]" },
      comments: comments.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author })), pullRequests: [],
    };
    const events = roleEvents(roleFacts, logins, childAt12);
    assert.ok(typeof events !== "string");
    return {
      repository, issue: 12, admittedAt: childAt12, route: { product: false, architect: true }, owner: "alice", logins, agentLogin: "example-author", rule,
      facts: roleFacts, events, runs: Object.fromEntries(events.map((event) => [event.id, "ended"])),
      comments: [record(), ...comments.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author: author.replace(/\[bot\]$/, ""), editor: null, lastEditedAt: null }))],
      labels: [], issueLabels: [], now, pulls: { 12: [] }, states: { 12: { id: "I_12", state: "OPEN", stateReason: null } }, owned: { 12: { body: description } }, ...changes,
    } as Parameters<typeof flowStep>[0];
  };
  const command = commanded("IC_c12", "2026-10-26T10:50:00Z", "@worker", `worker@admission-${childAt}`);
  const key = roleKey(repository, "Worker", "IC_c12");
  const id = questionId(key, "failed");
  assert.deepEqual(flowStep(child([command])), await noPullQuestion(key, `The Worker run of ${url("IC_c12")} ended without an open or merged pull request for ST-2. It left no reply.`));
  const asked = asking("IC_question", "2026-10-26T11:05:00Z", id);
  const done = posted("IC_done", "alice", "2026-10-26T11:10:00Z", `yada ${id} done`);
  assert.deepEqual(flowStep(child([command, asked, done])), { action: { type: "Close", issue: 12, issueId: "I_12" } });
  // Closed as completed: no closure comment on a sub-issue, its card goes to Done, also with a closed card in the board read.
  const closed = child([command, asked, done], { states: { 12: closedAsCompleted(12) }, items: [boardItem(12, { parent: 1, state: "CLOSED", stateReason: "COMPLETED" })] });
  assert.deepEqual(flowStep(closed), { waits: "Issue #12 is closed as completed.", column: "Done" });
  assert.deepEqual(flowCards(closed, flowStep(closed)), [{ issue: 12, column: "Done" }]);
});

test("after done the passes give the Close, the closure comment, and the wait in Done", async () => {
  const { flowStep, flowCards } = await flow();
  const { closedClosureId, closedClosureBody } = await questionsModule();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const id = questionId(roleKey(repository, "Worker", "IC_w"), "failed");
  const asked = asking("IC_question", "2026-10-26T09:35:00Z", id);
  const done = posted("IC_done", "alice", "2026-10-26T09:40:00Z", `yada ${id} done`);
  // Pass 1: the close.
  assert.deepEqual(flowStep(briefed([command, asked, done], { items: [boardItem(1, { status: "Stuck", state: "OPEN", stateReason: null })] })),
    { action: { type: "Close", issue: 1, issueId: "I_1" } });
  // Pass 2: GitHub shows the issue closed as completed. The closure comment.
  const closed = { items: [closedCard()], states: { 1: closedAsCompleted(1) } };
  const closureId = closedClosureId(repository, 1);
  const body = closedClosureBody({ repository, issue: 1 });
  assert.deepEqual(flowStep(briefed([command, asked, done], closed)), { action: { type: "Closure", id: closureId, body } });
  // Pass 3: the closure comment exists. The card goes to Done, where the audit stage finds it.
  const closure = posted("IC_closure", "example-author[bot]", "2026-10-26T09:50:00Z", body);
  const third = briefed([command, asked, done, closure], closed);
  assert.deepEqual(flowStep(third), { waits: "Issue #1 is closed as completed.", column: "Done" });
  assert.deepEqual(flowCards(third, flowStep(third)), [{ issue: 1, column: "Done" }]);
});

test("the facts of example-org/widget-app#1644: closed as completed with an open question and no record give the closure comment, no admission record, then Done", async () => {
  const { flowStep, flowCards } = await flow();
  const { closedClosureId, closedClosureBody } = await questionsModule();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const id = questionId(roleKey(repository, "Worker", "IC_w"), "failed");
  const asked = asking("IC_question", "2026-10-26T09:35:00Z", id);
  const closure = { action: { type: "Closure", id: closedClosureId(repository, 1), body: closedClosureBody({ repository, issue: 1 }) } };
  for (const record of [false, undefined]) {
    const given = { route: workerOnly, record, items: [closedCard()] };
    // The step reads the issue's pull requests and its state first.
    assert.deepEqual(flowStep(facts([command, asked], given)), { reads: { pulls: [1], states: [1] } });
    const read = facts([command, asked], { ...given, pulls: { 1: [] }, states: { 1: closedAsCompleted(1) } });
    assert.deepEqual(flowStep(read), closure, String(record));
    assert.deepEqual(flowCards(read, flowStep(read)), []);
  }
  const written = posted("IC_closure", "example-author[bot]", "2026-10-26T13:00:00Z", closure.action.body);
  const after = facts([command, asked, written], { route: workerOnly, record: false, items: [closedCard()], pulls: { 1: [] }, states: { 1: closedAsCompleted(1) } });
  assert.deepEqual(flowStep(after), { waits: "Issue #1 is closed as completed.", column: "Done" });
});

test("the closed route: a merged pull request of its own, another state reason, a sub-issue of the flow, or a reopened issue keep the flow of today, and an open pull request does not stop it", async () => {
  const { flowStep } = await flow();
  const { hubSubtaskMarker } = await import("../src/split.ts");
  const { closedClosureId } = await questionsModule();
  const command = commanded("IC_w", "2026-10-26T09:05:00Z", "@worker", `worker@${issueTag}`);
  const closed = { items: [closedCard()], states: { 1: closedAsCompleted(1) } };
  // A merged pull request ST-1 of its own goes to the Book check.
  const merged = flowStep(briefed([command], { ...closed, pulls: { 1: [pull(10, 1, { state: "MERGED" })] } }, [opened(10, 1)]));
  assert.ok("action" in merged && merged.action.type === "Judge", JSON.stringify(merged));
  // Closed as not planned: the flow of today.
  const notPlanned = { items: [closedCard({ stateReason: "NOT_PLANNED" })], states: { 1: { ...closedAsCompleted(1), stateReason: "NOT_PLANNED" } } };
  assert.deepEqual(flowStep(briefed([command], notPlanned)), flowStep(briefed([command], { states: notPlanned.states })));
  // A parent with a sub-issue of the flow keeps its delivery.
  const sub = { id: "I_11", number: 11, state: "OPEN", stateReason: null, author: "example-author", firstLine: hubSubtaskMarker(1, "ST-1", 4002) };
  const parent = briefed([command], { ...closed, items: [closedCard({ subIssues: [sub] })] });
  assert.deepEqual(flowStep(parent), flowStep(briefed([command], { states: closed.states })));
  // A card that does not show its sub-issues keeps the flow of today.
  assert.deepEqual(flowStep(briefed([command], { ...closed, items: [closedCard({ subIssues: null })] })), flowStep(briefed([command], { states: closed.states })));
  // An issue that GitHub shows open again after the board read keeps the flow of today.
  assert.deepEqual(flowStep(briefed([command], { items: [closedCard()] })), flowStep(briefed([command])));
  // An open pull request stays open: the closure comment follows.
  const opening = flowStep(briefed([command], { ...closed, pulls: { 1: [pull(10, 1)] } }, [opened(10, 1)]));
  assert.ok("action" in opening && opening.action.type === "Closure");
  assert.equal(opening.action.id, closedClosureId(repository, 1));
});

// A pr-checks run that stays queued (#601): GitHub queued the check suite of the head and gave it no check run, so the Reviewer has no
// result to wait for. YADA finds it with checks: read alone and pushes one empty commit per head.
const checksMerge = { requiredChecks: ["pr-checks", "Paseo review"], trustedChecks: { "pr-checks": "github-actions", "Paseo review": "example-reviewer" } };
const queuedSuite = (at: string, changes: Record<string, unknown> = {}) => ({ app: "github-actions", status: "queued", runs: 0, at, ...changes });
const rerunHead = "b".repeat(40);
const queuedPull = (changes: Record<string, unknown> = {}) =>
  pull(10, 1, { checks: [], suites: [queuedSuite("2026-10-26T11:10:30Z")], branch: "yada/issue-1-st-1-part", message: "feat: part one", committedAt: "2026-10-26T11:09:00Z", ...changes } as Partial<Pull>);
const rerunAction = (sha = head) => ({
  action: { type: "Rerun", message: "ci: run pr-checks again", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head: sha, branch: "yada/issue-1-st-1-part" } },
});

test("queuedCheck finds a required check of a named app that has no run on the head while a suite of that app is queued without a check run", async () => {
  const { queuedCheck } = await flow();
  const at = "2026-10-26T11:10:30Z";
  const base = { checks: [], suites: [queuedSuite(at)], branch: "yada/issue-1-st-1-part" };
  assert.deepEqual(queuedCheck(base, checksMerge), { name: "pr-checks", since: at });
  // The oldest queued suite of the app gives the time.
  assert.deepEqual(queuedCheck({ ...base, suites: [queuedSuite("2026-10-26T11:20:00Z"), queuedSuite(at)] }, checksMerge), { name: "pr-checks", since: at });
  // A run of the check from its app, also one that has not started, ends the stall. A run from another app does not count.
  assert.equal(queuedCheck({ ...base, checks: [{ name: "pr-checks", app: "github-actions", result: "pending", at: null }] }, checksMerge), null);
  assert.deepEqual(queuedCheck({ ...base, checks: [{ name: "pr-checks", app: "other", result: "success", at }] }, checksMerge), { name: "pr-checks", since: at });
  // A suite with a check run, a suite that is not queued, or a suite of another app is no stall.
  for (const suite of [queuedSuite(at, { runs: 1 }), queuedSuite(at, { status: "in_progress" }), queuedSuite(at, { app: "blacksmith-sh" })]) {
    assert.equal(queuedCheck({ ...base, suites: [suite] }, checksMerge), null, JSON.stringify(suite));
  }
  // The reviewer app's Paseo review, a check without a named app, a pull request from another repository, and a read without suites
  // give none.
  assert.equal(queuedCheck({ ...base, suites: [queuedSuite(at, { app: "example-reviewer" })] }, checksMerge), null);
  assert.equal(queuedCheck(base, { requiredChecks: ["pr-checks"], trustedChecks: {} }), null);
  assert.equal(queuedCheck({ ...base, branch: null }, checksMerge), null);
  assert.equal(queuedCheck({ checks: [] }, checksMerge), null);
  assert.equal(queuedCheck(base, undefined), null);
});

// A Reviewer start waits for the result of each watched check (#606): a check run that exists but has not ended does not release it,
// and #601's run of PR #602 started the Reviewer on an in_progress run. Only the newest attempt of the head counts.
test("unfinishedCheck names a watched check whose newest run of its app has no result, and a success or a terminal failure is a result", async () => {
  const { unfinishedCheck } = await flow() as unknown as { unfinishedCheck: (checks: readonly unknown[], merge: unknown) => string | null };
  const run = (result: "success" | "failure" | "pending", at: string | null, changes: Record<string, unknown> = {}) =>
    ({ name: "pr-checks", app: "github-actions", result, at, ...changes });
  // Missing, queued, and in progress: no result.
  assert.equal(unfinishedCheck([], checksMerge), "pr-checks");
  assert.equal(unfinishedCheck([run("pending", null)], checksMerge), "pr-checks");
  assert.equal(unfinishedCheck([run("pending", "2026-10-26T11:58:00Z")], checksMerge), "pr-checks");
  // A run of another app, or a commit status of the same name, is no evidence.
  assert.equal(unfinishedCheck([run("success", "2026-10-26T11:58:00Z", { app: "other" }), run("success", "2026-10-26T11:58:00Z", { app: null })], checksMerge), "pr-checks");
  // A cancelled run has no result, also as the only run.
  assert.equal(unfinishedCheck([run("failure", "2026-10-26T11:58:00Z", { cancelled: true })], checksMerge), "pr-checks");
  // A replaced attempt: the old cancelled or failed run does not release the new unfinished attempt.
  for (const old of [run("failure", "2026-10-26T11:50:00Z", { cancelled: true }), run("failure", "2026-10-26T11:50:00Z"), run("success", "2026-10-26T11:50:00Z")]) {
    assert.equal(unfinishedCheck([old, run("pending", null)], checksMerge), "pr-checks", JSON.stringify(old));
    assert.equal(unfinishedCheck([old, run("pending", "2026-10-26T12:00:00Z")], checksMerge), "pr-checks", JSON.stringify(old));
  }
  // A completed newest attempt is a result: a success, and a terminal failure, which the merge gate still keeps apart from a success.
  assert.equal(unfinishedCheck([run("success", "2026-10-26T12:00:00Z")], checksMerge), null);
  assert.equal(unfinishedCheck([run("failure", "2026-10-26T12:00:00Z")], checksMerge), null);
  assert.equal(unfinishedCheck([run("failure", "2026-10-26T11:50:00Z", { cancelled: true }), run("success", "2026-10-26T12:00:00Z")], checksMerge), null);
  // Paseo review and a required check without a named app are not watched.
  assert.equal(unfinishedCheck([], { requiredChecks: ["pr-checks", "Paseo review"], trustedChecks: { "Paseo review": "example-reviewer" } }), null);
});

test("a held Reviewer whose pr-checks stays queued for more than 15 minutes gets one empty commit per head, and a queued empty commit asks the owner", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const step = (pr: Pull, comments: readonly Posted[] = [], at = now) => flowStep(delivered(plan, [command, ...comments],
    { pulls: { 1: [pr] }, merge: checksMerge, now: at, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "waiting" } }, [opened(10, 1)]));
  // Up to 15 minutes the Reviewer waits for the run. After them YADA pushes the empty commit on the head's branch.
  assert.deepEqual(step(queuedPull(), [], "2026-10-26T11:25:30Z"), { waits: `ST-1: pr-checks for head ${head} is queued since 2026-10-26T11:10:30Z.` });
  assert.deepEqual(step(queuedPull(), [], "2026-10-26T11:25:30.001Z"), rerunAction());
  assert.deepEqual(step(queuedPull()), rerunAction());
  // A run of pr-checks, or a pull request from another repository, leaves the Reviewer's wait as it was.
  assert.deepEqual(step(queuedPull({ checks: [{ name: "pr-checks", app: "github-actions", result: "pending", at: null }] })),
    { waits: `ST-1: The Reviewer run of ${prUrl(10)} has not started yet.` });
  assert.deepEqual(step(queuedPull({ branch: null })), { waits: `ST-1: The Reviewer run of ${prUrl(10)} has not started yet.` });

  // The empty commit's own run stays queued too: YADA does not push again, and asks the owner with the cause.
  const again = queuedPull({ head: rerunHead, message: "ci: run pr-checks again", committedAt: "2026-10-26T11:26:00Z", suites: [queuedSuite("2026-10-26T11:26:10Z")] });
  const operationId = `rerun@${repository}#10@${rerunHead}`;
  const id = questionId(operationId, "failed");
  const reason = `pr-checks for head ${rerunHead} is queued since 2026-10-26T11:26:10Z. YADA ran it again with an empty commit, and it did not start. `
    + `The Reviewer run of ${prUrl(10)} waits for its result.`;
  const retryEffect = `push one empty commit "ci: run pr-checks again" on the branch of PR ${prUrl(10)}, which runs pr-checks again. The Reviewer then reviews the new head.`;
  assert.deepEqual(step(again), {
    action: {
      type: "Question", id, kind: "failed", operationId,
      body: questionBody({ kind: "failed", operationId, owner: "alice", role: "Reviewer", resultUrl: null, reason, roleQuestions: [], retryEffect }),
    },
  });
  assert.match(questionBody({ kind: "failed", operationId, owner: "alice", role: "Reviewer", resultUrl: null, reason, roleQuestions: [], retryEffect }),
    new RegExp(`^- \`yada ${id} retry\`: push one empty commit "ci: run pr-checks again" on the branch of PR `, "m"));
  const asked = asking("IC_question", "2026-10-26T11:45:00Z", id);
  assert.deepEqual(step(again, [asked]), { waits: `ST-1: Question ${id} waits for an answer: ${url("IC_question")}`, column: "Stuck" });
  // The owner's retry pushes one more empty commit on that head.
  const retry = posted("IC_retry", "alice", "2026-10-26T11:50:00Z", `yada ${id} retry`);
  assert.deepEqual(step(again, [asked, retry]), rerunAction(rerunHead));
});

test("a Reviewer that ended without its review while pr-checks is queued asks a question that names the cause, and its retry pushes an empty commit and then posts @review", async () => {
  const { flowStep } = await flow();
  const plan = planOf(subtask(1, "None."));
  const command = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const step = (pr: Pull, comments: readonly Posted[] = []) => flowStep(delivered(plan, [command, ...comments],
    { pulls: { 1: [pr] }, merge: checksMerge, runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "ended", PR_10: "ended" } }, [opened(10, 1)]));
  const reviewerKey = roleKey(repository, "Reviewer", "PR_10");
  const id = questionId(reviewerKey, "failed");
  const reason = `pr-checks for head ${head} is queued since 2026-10-26T11:10:30Z. The Reviewer run of ${prUrl(10)} ended without its review. It left no reply.`;
  const retryEffect = `push one empty commit "ci: run pr-checks again" on the branch of PR ${prUrl(10)}, which runs pr-checks again, and then run Reviewer again. `
    + "Lines after the first line go to the new run.";
  assert.deepEqual(step(queuedPull()), {
    action: {
      type: "Question", id, kind: "failed", operationId: reviewerKey,
      body: questionBody({ kind: "failed", operationId: reviewerKey, owner: "alice", role: "Reviewer", resultUrl: null, reason, roleQuestions: [], retryEffect }),
    },
  });
  const asked = asking("IC_question", "2026-10-26T11:35:00Z", id);
  const retry = posted("IC_retry", "alice", "2026-10-26T11:40:00Z", `yada ${id} retry\nRun it again.`);
  // The retry pushes the empty commit first.
  assert.deepEqual(step(queuedPull(), [asked, retry]), rerunAction());
  // Once the empty commit after the answer is the head, the retry posts @review on the pull request, also while its run is queued.
  const pushed = { head: rerunHead, message: "ci: run pr-checks again", committedAt: "2026-10-26T11:41:00Z" };
  const review = {
    action: {
      type: "Command", role: "Reviewer", key: `review@${id}`, pullRequest: { number: 10, id: "PR_10" },
      body: [
        "@review", "🤖 **YADA**", "", `alice answered question ${id} with retry on 2026-10-26T11:40:00Z (${url("IC_retry")}):`, "",
        `> yada ${id} retry`, "> Run it again.", "", marker(`review@${id}`),
      ].join("\n"),
    },
  };
  assert.deepEqual(step(queuedPull({ ...pushed, suites: [queuedSuite("2026-10-26T11:41:10Z")] }), [asked, retry]), review);
  assert.deepEqual(step(queuedPull({ ...pushed, checks: [{ name: "pr-checks", app: "github-actions", result: "pending", at: "2026-10-26T11:42:00Z" }] }), [asked, retry]), review);
  // An empty commit from before the answer is not the retry's: the retry pushes one more.
  assert.deepEqual(step(queuedPull({ ...pushed, committedAt: "2026-10-26T11:39:00Z" }), [asked, retry]), rerunAction(rerunHead));
});

// An owner's comment that names a question but has no decision marker is no decision (#627): it reached no agent of
// example-org/widget-app#2578. YADA posts one note on the issue for each such comment on the issue or on a pull request of it that is not
// merged, with the marker line to post. The note does not move the card, and a later marked decision makes it unnecessary.
test("an owner's comment that names a question without the decision marker gets one note with the marker line, and the card stays", async () => {
  const { flowStep, flowCards } = await flow();
  const { decisionNoteId, decisionNoteBody } = await import("../src/questions.ts") as any;
  const q = "q-576d84fc42a5cc3c";
  const pr = (number: number, comments: readonly Posted[], merged = false): EventPullRequest => ({
    number, id: `PR_${number}`, url: `https://github.test/pull/${number}`, title: "ST-1", body: "🔨 **Worker**\n\nST-1 of #1\nPart of #1", author: "example-author[bot]",
    createdAt: "2026-10-26T09:02:00Z", labels: ["agent:subtask"], branch: `yada/issue-1-st-1-${number}`, closes: [], reviews: [],
    comments: comments.map(({ id, body, createdAt, author }) => ({ id, url: `https://github.test/pull/${number}#${id}`, body, createdAt, author })),
    ...merged ? { merged: { commit: "c".repeat(40), base: "main", at: "2026-10-26T09:03:00Z" } } : {},
  });
  const plain = flowStep(facts([]));
  const owner = posted("IC_owner", "alice", "2026-10-26T09:05:00Z", `This decision replaces the earlier decision (${q}).`);
  const note = (commentUrl: string, questions: readonly string[]) => ({
    action: { type: "Notice", id: decisionNoteId(repository, 1, commentUrl), body: decisionNoteBody({ repository, issue: 1, owner: "alice", comment: commentUrl, questions }), stays: true },
  });
  const step = flowStep(facts([owner]));
  assert.deepEqual(step, note(url("IC_owner"), [q]));
  const body = step.action.body as string;
  assert.equal(body.split("\n")[0], `<!-- yada-notice:v1 {"id":"${decisionNoteId(repository, 1, url("IC_owner"))}","comment":"${url("IC_owner")}"} -->`);
  assert.ok(body.includes(`@alice Your comment ${url("IC_owner")} names ${q}, but it has no decision marker. YADA does not give it to the agents as a decision.`));
  assert.ok(body.includes(`\`<!-- yada-decision:v1 {"replaces":["${q}"]} -->\``));
  // The note is no decision itself: no line of it is only the marker.
  assert.ok(body.split("\n").every((line) => !line.trim().startsWith("<!-- yada-decision:v1")));
  // The note does not move the card.
  assert.deepEqual(flowCards(facts([owner]), step), []);
  // Once the note exists, the flow goes on.
  const posted1 = posted("IC_note", "example-author[bot]", "2026-10-26T09:06:00Z", body);
  assert.deepEqual(flowStep(facts([owner, posted1])), plain);
  // The author app's comment, such as Coordinator's, also gets a note, and each ID that it names goes in replaces, once.
  const coordinator = posted("IC_coordinator", "example-author[bot]", "2026-10-26T09:05:00Z", `🤖 **Coordinator**\nThis replaces ${q} and q-0123456789abcdef, not ${q} again.`);
  assert.deepEqual(flowStep(facts([coordinator])), note(url("IC_coordinator"), [q, "q-0123456789abcdef"]));
  // A comment on a pull request of the issue that is not merged gets its note on the issue. A merged pull request's comment gets none.
  const onPull = posted("PRC_owner", "alice", "2026-10-26T09:05:00Z", `Use the answer of ${q} no more.`);
  assert.deepEqual(flowStep(facts([], {}, [pr(7, [onPull])])), note(`https://github.test/pull/7#PRC_owner`, [q]));
  assert.deepEqual(flowStep(facts([], {}, [pr(7, [onPull], true)])), flowStep(facts([], {}, [pr(7, [], true)])));
  // The oldest comment without a note comes first.
  const later = posted("IC_later", "alice", "2026-10-26T09:07:00Z", `Also ${q}.`);
  assert.deepEqual(flowStep(facts([later, owner])), note(url("IC_owner"), [q]));
  // No note: a comment with the marker, an answer, YADA's own comment, a role's signed comment, another author's comment, a comment
  // without a question ID, and a comment after which a marked decision exists, on the issue or on a pull request of it.
  const marked = posted("IC_marked", "alice", "2026-10-26T09:10:00Z", `Route C.\n<!-- yada-decision:v1 {"replaces":["${q}"]} -->`);
  assert.deepEqual(flowStep(facts([marked])), plain);
  assert.deepEqual(flowStep(facts([posted("IC_answer", "alice", "2026-10-26T09:05:00Z", `yada ${q} retry\nCoordinator's answer: route C.`)])), plain);
  const question = posted("IC_q", "example-author[bot]", "2026-10-26T09:05:00Z", `<!-- yada-question:v1 {"id":"${q}"} -->\nQuestion ${q}: answer it.`);
  assert.deepEqual(flowStep(facts([question])), plain);
  assert.deepEqual(flowStep(facts([posted("IC_yada", "example-author[bot]", "2026-10-26T09:05:00Z", `🤖 **YADA**\n\nThe owner answered question ${q}.`)])), plain);
  assert.deepEqual(flowStep(facts([posted("IC_worker", "example-author[bot]", "2026-10-26T09:05:00Z", `🔨 **Worker**\n[paseo-worker:blocked]\nThe answer of ${q} is unclear.`)])), plain);
  assert.deepEqual(flowStep(facts([posted("IC_bob", "bob", "2026-10-26T09:05:00Z", `I think ${q} is wrong.`)])), plain);
  assert.deepEqual(flowStep(facts([posted("IC_none", "alice", "2026-10-26T09:05:00Z", "This decision replaces the earlier one.")])), plain);
  assert.deepEqual(flowStep(facts([owner, marked])), flowStep(facts([marked])));
  assert.deepEqual(flowStep(facts([owner], {}, [pr(7, [{ ...marked, id: "PRC_marked" }])])), flowStep(facts([], {}, [pr(7, [{ ...marked, id: "PRC_marked" }])])));
});

// The stack of a sub-issue (#698 plan, ST-2): the parent posts the first @worker of a dependent sub-issue c on the head H of its
// blocker B's open pull request P, before B merges, once P is ready at H. c opens its pull request at once, its own flow restacks its
// branch on a new head of P and asks when P closes without a merge, and the stack merges together, P first.
const headB = "b".repeat(40);
const headB2 = "e".repeat(40);
const branch12 = "yada/issue-12-st-2-part-2";
const stackChecks = { requiredChecks: ["pr-checks", "Paseo review"], trustedChecks: { "pr-checks": "github-actions" } };
const prChecks = (result: "success" | "pending" | "failure" = "success") => ({ name: "pr-checks", app: "github-actions", result, at: "2026-10-26T11:20:00Z" });
// P, the pull request ST-1 of #11, at head H with pr-checks green.
const pullB = (changes: Partial<Pull> = {}): Pull => ({
  ...pull(30, 1, { head: headB, checks: [prChecks()], closes: ["example/one#11"] }), body: "🔨 **Worker**\nST-1 of #11\nCloses #11", ...changes,
});
const openedB = (number = 30) => opened(number, 1, { body: "🔨 **Worker**\nST-1 of #11\nCloses #11" });
const subEvent = (issue: number, role: string, id: string, createdAt: string, pr?: number) => ({
  role, id, issue, kind: "issue_comment_created", createdAt, author: "example-author[bot]",
  url: pr === undefined ? `https://github.test/issues/${issue}#${id}` : `${prUrl(pr)}#${id}`,
  item: pr === undefined ? { type: "issue", number: issue, url: `https://github.test/issues/${issue}`, title: "", body: "", author: null }
    : { type: "pull_request", number: pr, url: prUrl(pr), title: "", body: "", author: null },
});
// B, sub-issue #11, as the pass gives it in admitted: its Worker command, a Fixer run on P when fixer is given, the state of each run,
// and its role facts, with P when the Worker opened it.
const admittedB = (runs: Record<string, string> = {}, fixer = false, opens = true) => ({
  admittedAt: childAt, events: [subEvent(11, "Worker", "IC_c11", "2026-10-26T10:50:00Z"), ...fixer ? [subEvent(11, "Fixer", "PRC_fix", "2026-10-26T11:40:00Z", 30)] : []],
  runs: { IC_c11: "ended", ...fixer ? { PRC_fix: "ended" } : {}, ...runs },
  facts: { issue: { number: 11, url: "https://github.test/issues/11", title: "One / ST-1: Part 1", body: "", author: "example-author[bot]" }, comments: [], pullRequests: opens ? [openedB()] : [] },
});
const stackLine = (pr: number, at: string | null, stacked = false) =>
  `Stack: PR ${prUrl(pr)} of #11 ${at === null ? "merged" : `at ${at}`}.${stacked ? ` Your branch ${branch12} is on ${headB}.` : ""}`;
const subLine = "Brief: the description of sub-issue #12 by YADA.";

test("acceptance 1: ST-2's sub-issue gets its first @worker with the Stack line of ST-1's ready pull request, before ST-1 merges; a pending check, a running or silent Worker, or a running Fixer holds it", async () => {
  const { flowStep, flowCards } = await flow();
  const { splitCommentId } = await import("../src/split.ts");
  const plan = twoParts();
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const board = (blockedBy: unknown = [linked(11)], subIssues: readonly unknown[] = [subOf(11, 1), subOf(12, 2)]) => [
    boardItem(1, { status: "In work", subIssues }), boardItem(11, { parent: 1, status: "In work" }), boardItem(12, { parent: 1, blockedBy }),
  ];
  const step = ({ admitted, ...changes }: Record<string, unknown> = {}) => delivered(plan, [splitDone], {
    items: board(), pulls: { 1: [], 11: [pullB()], 12: [] }, merge: stackChecks, order: ["PVTI_1", "PVTI_11", "PVTI_12"],
    admitted: { 11: admittedB(), 12: { admittedAt: childAt, events: [], runs: {} }, ...admitted as object }, ...changes,
  });
  const key = `worker@admission-${childAt}`;
  const start = { action: { type: "Command", role: "Worker", key, body: commandOf("@worker", key, [], [subLine, stackLine(30, headB)]), issue: { number: 12, id: "I_12" } } };
  assert.deepEqual(flowStep(step()), start);
  assert.deepEqual(flowCards(step(), start as never), [{ issue: 1, column: "In work" }, { issue: 12, column: "In work" }]);
  // B's Worker idles with its pull request: its output exists. A run that ended and a project whose only required check is Paseo review
  // start it too: the review is no part of "ready".
  assert.deepEqual(flowStep(step({ admitted: { 11: admittedB({ IC_c11: "idle" }) } })), start);
  assert.deepEqual(flowStep(step({ merge: { requiredChecks: ["Paseo review"], trustedChecks: {} }, pulls: { 1: [], 11: [pullB({ checks: [] })], 12: [] } })), start);
  assert.deepEqual(flowStep(step({ admitted: { 11: admittedB({}, true) } })), start);
  // Each of these holds it with today's wait.
  const waits = { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11." };
  const held: Record<string, unknown>[] = [
    { pulls: { 1: [], 11: [pullB({ checks: [prChecks("pending")] })], 12: [] } },
    { pulls: { 1: [], 11: [pullB({ checks: [] })], 12: [] } },
    { pulls: { 1: [], 11: [pullB({ checks: [prChecks("failure")] })], 12: [] } },
    { pulls: { 1: [], 11: [pullB({ checks: [{ ...prChecks(), app: "mallory" }] })], 12: [] } },
    { pulls: { 1: [], 11: [], 12: [] } },
    { pulls: { 1: [], 11: [pullB({ state: "CLOSED" })], 12: [] } },
    // B has a merged pull request: it closes next, and c starts by today's rule.
    { pulls: { 1: [], 11: [pullB({ state: "MERGED" }), pullB({ number: 31, url: prUrl(31), id: "PR_31" })], 12: [] } },
    ...["waiting", "running", "unknown"].map((state) => ({ admitted: { 11: admittedB({ IC_c11: state }) } })),
    { admitted: { 11: admittedB({ IC_c11: "idle" }, false, false) } },
    ...["waiting", "running", "unknown"].map((state) => ({ admitted: { 11: admittedB({ PRC_fix: state }, true) } })),
    { admitted: { 11: admittedB({ PRC_fix: "idle" }, true) } },
    // Without the runs of B, it is not known to be ready.
    { admitted: { 11: { admittedAt: childAt, events: [subEvent(11, "Worker", "IC_c11", "2026-10-26T10:50:00Z")] } } },
  ];
  for (const changes of held) assert.deepEqual(flowStep(step(changes)), waits, JSON.stringify(changes));
  // Two blockers, a blocker that is no sub-issue of #1, a blocker of another parent, and a blocker in another repository: today's wait.
  assert.deepEqual(flowStep(step({ items: board([linked(11), linked(8)]) })), { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11." });
  assert.deepEqual(flowStep(step({ items: board([linked(11), linked(8, "CLOSED", "COMPLETED")]) })), waits);
  assert.deepEqual(flowStep(step({ items: board([linked(9)]), pulls: { 1: [], 9: [pullB()], 11: [pullB()], 12: [] } })),
    { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #9." });
  const other = { ...subOf(11, 1), firstLine: '<!-- yada-subtask:v2 {"parent":2,"plan":4002,"st":"ST-1"} -->' };
  assert.deepEqual(flowStep(step({ items: board([linked(11)], [other, subOf(12, 2)]) })).hasOwnProperty("action"), false);
  assert.deepEqual(flowStep(step({ items: board([{ ...linked(11), repository: "example-org/widget-app" }]) })),
    { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for example-org/widget-app#11." });
  // A held card, or a description of another plan, holds the stacked start as it holds today's.
  assert.match((flowStep(step({ items: [board()[0], board()[1], boardItem(12, { parent: 1, blockedBy: [linked(11)], status: "Backlog" })] })) as { waits: string }).waits,
    /ST-2: Its sub-issue #12 is held: its card is in Backlog\./);
});

test("stack readiness with human gates: a required human gate that failed or is pending counts as passed, and each other check of the head must succeed", async () => {
  const { flowStep } = await flow();
  const { splitCommentId } = await import("../src/split.ts");
  const plan = twoParts();
  const splitDone = posted("IC_split", "example-author[bot]", "2026-10-26T10:44:00Z",
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nYADA created the sub-issues.`);
  const items = [boardItem(1, { status: "In work", subIssues: [subOf(11, 1), subOf(12, 2)] }), boardItem(11, { parent: 1, status: "In work" }),
    boardItem(12, { parent: 1, blockedBy: [linked(11)] })];
  const gated = { requiredChecks: ["merge-check"], trustedChecks: { "merge-check": "github-actions" }, humanMerge: true as const,
    humanGates: ["owner-check", "merge-check"] };
  const check = (name: string, result: "success" | "pending" | "failure") => ({ name, app: "github-actions", result, at: "2026-10-26T11:20:00Z" });
  const step = (checks: readonly unknown[], merge: unknown = gated) => delivered(plan, [splitDone], {
    items, pulls: { 1: [], 11: [pullB({ checks: checks as never })], 12: [] }, merge, order: ["PVTI_1", "PVTI_11", "PVTI_12"],
    admitted: { 11: admittedB(), 12: { admittedAt: childAt, events: [], runs: {} } },
  });
  const key = `worker@admission-${childAt}`;
  const start = { action: { type: "Command", role: "Worker", key, body: commandOf("@worker", key, [], [subLine, stackLine(30, headB)]), issue: { number: 12, id: "I_12" } } };
  const waits = { waits: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11." };
  // Only the human gates fail: B is ready, and c starts on its head.
  assert.deepEqual(flowStep(step([check("pr-checks", "success"), check("merge-check", "failure"), check("owner-check", "failure")])), start);
  assert.deepEqual(flowStep(step([check("pr-checks", "success"), check("merge-check", "pending")])), start);
  // Another check fails or is pending, or the required gate has no result: B is not ready.
  assert.deepEqual(flowStep(step([check("pr-checks", "failure"), check("merge-check", "failure")])), waits);
  assert.deepEqual(flowStep(step([check("pr-checks", "pending"), check("merge-check", "failure")])), waits);
  assert.deepEqual(flowStep(step([check("pr-checks", "success")])), waits);
  // Without humanMerge the gates are ordinary required checks.
  assert.deepEqual(flowStep(step([check("pr-checks", "success"), check("merge-check", "failure")], { ...gated, humanMerge: undefined })), waits);
});

// Sub-issue #12 as its own flow sees it, with the Worker command `command` and its facts.
function stackedChild(comments: readonly Posted[], changes: Record<string, unknown> = {}, pullRequests: readonly EventPullRequest[] = []) {
  const description = `${subOf(12, 2).firstLine}\n### ST-2: Part 2\n- Depends on: ST-1.\n\nPlan: ${url("issuecomment-4002")}, revision 2 of #1.`;
  const roleFacts: RoleFacts = {
    issue: { number: 12, url: "https://github.test/issues/12", title: "One / ST-2: Part 2", body: description, author: "example-author[bot]" },
    comments: comments.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author })), pullRequests,
  };
  const events = roleEvents(roleFacts, logins, childAt);
  assert.ok(typeof events !== "string");
  return {
    repository, issue: 12, admittedAt: childAt, route: { product: false, architect: true }, owner: "alice", logins, agentLogin: "example-author", rule,
    facts: roleFacts, events, runs: Object.fromEntries(events.map((event) => [event.id, "ended"])),
    comments: [record(), ...comments.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author: author.replace(/\[bot\]$/, ""), editor: null, lastEditedAt: null }))],
    labels: [], issueLabels: [], now, merge: stackChecks, owned: { 12: { body: description } },
    pulls: { 12: [], 11: [pullB()] }, states: { 12: { id: "I_12", state: "OPEN", stateReason: null } }, admitted: { 11: admittedB() }, ...changes,
  } as Parameters<Awaited<ReturnType<typeof flow>>["flowStep"]>[0];
}
const atCommand = posted("IC_c12", "example-author[bot]", "2026-10-26T10:50:00Z", commandOf("@worker", `worker@admission-${childAt}`, [], [subLine, stackLine(30, headB)]));
const stackedOut = (base = headB, at = "2026-10-26T11:30:00Z", id = "IC_stacked") =>
  posted(id, "example-author[bot]", at, `🔨 **Worker**\n[paseo-worker:stacked]\nBranch: ${branch12}\nHead: ${"d".repeat(40)}\nBase: ${base}`);
const workerOn12 = (key: string, lines: readonly string[], relay: readonly string[] = []) =>
  ({ action: { type: "Command", role: "Worker", key, body: commandOf("@worker", key, relay, [subLine, ...lines]) } });

// c's pull request ST-2 of #12 (#stack-prs): the Worker of the at command opens it at once, with P's branch as its base, and its body
// names the stack. It then takes the normal review, and the stack merges together: no pull request of it merges until each one is
// ready, and then P first.
const head12 = "c".repeat(40);
const branchB = "yada/issue-11-st-1-part-1";
const body40 = "🔨 **Worker**\nST-2 of #12\nCloses #12\nStack: on #30";
const pull40 = (changes: Record<string, unknown> = {}) => ({
  ...pull(40, 2, { head: head12, closes: ["example/one#12"], checks: [paseoReview, prChecks()] }), body: body40, branch: branch12, base: branchB, ...changes,
}) as Pull;
const approved40 = (reviewed = head12) => ({ ...review("PRR_ok", "2026-10-26T11:50:00Z", "approved", reviewed), url: `${prUrl(40)}#PRR_ok` });
// The approval of an older head of c's pull request: the merge waits for an approval of its head.
const staleApproval40 = () => approved40("9".repeat(40));
const opened40 = (reviews: readonly unknown[] = [approved40()]) => opened(40, 2, { body: body40, branch: branch12, reviews: reviews as never });
const humanMergePolicy = { ...stackChecks, humanMerge: true as const, mergeWhenClean: "SQUASH" as const };
const reviewColumn = "Waiting for domain review";

test("acceptance 2: the at command's run opens c's pull request at once, and that pull request takes the normal review; a run that ends with only a stacked comment asks today's question", async () => {
  const { flowStep, flowCards } = await flow();
  // The reads: its own pull requests and state, and the pull requests of B.
  assert.deepEqual(flowStep(stackedChild([atCommand], { pulls: undefined, states: undefined })), { reads: { pulls: [12, 11], states: [12] } });
  assert.deepEqual(flowStep(stackedChild([atCommand], { pulls: { 12: [] } })), { reads: { pulls: [12, 11], states: [12] } });
  // Its run waits, runs, or has an unknown state: today's wait.
  for (const [state, text] of [["waiting", "has not started yet."], ["running", "runs."], ["unknown", "has an unknown state."]] as const) {
    assert.deepEqual(flowStep(stackedChild([atCommand], { runs: { IC_c12: state } })), { waits: `The Worker run of ${url("IC_c12")} ${text}` });
  }
  // The run opened c's pull request while P is open: the pull request path, as for any pull request.
  const own = (changes: Record<string, unknown> = {}, reviews: readonly unknown[] = [staleApproval40()]) =>
    stackedChild([atCommand], { pulls: { 12: [pull40()], 11: [pullB()] }, ...changes }, [opened40(reviews)]);
  assert.deepEqual(flowStep(own()), { waits: `PR ${prUrl(40)} has no approving review of its head ${head12}.` });
  const reviewing = flowStep(own({ runs: { IC_c12: "ended", PR_40: "running" } }));
  assert.ok("waits" in reviewing && /^The Reviewer run of \S+ runs\.$/.test(reviewing.waits), JSON.stringify(reviewing));
  // c's own pull request is open: its card is in AI review, as for any issue with an open pull request.
  assert.deepEqual(flowCards(own({ runs: { IC_c12: "ended", PR_40: "running" } }), reviewing), [{ issue: 12, column: "AI review" }]);
  // A Reviewer run that ended without its review: today's question, as for any pull request.
  const silent = flowStep(own({}, []));
  assert.ok("action" in silent && silent.action.type === "Question" && /The Reviewer run of \S+ ended without its review\./.test(silent.action.body));
  // The run ended, or idles, with only a stacked comment: it has no pull request, also after P's merge. No wait for P's merge.
  const asked = flowStep(stackedChild([atCommand, stackedOut()]));
  assert.ok("action" in asked && asked.action.type === "Question");
  assert.match(asked.action.body, /ended without an open or merged pull request for ST-2\./);
  assert.deepEqual(flowStep(stackedChild([atCommand, stackedOut()], { pulls: { 12: [], 11: [pullB({ state: "MERGED" })] } })), asked);
  assert.deepEqual(flowStep(stackedChild([atCommand, stackedOut()], { runs: { IC_c12: "idle" } })),
    { waits: `The Worker run of ${url("IC_c12")} is idle without a pull request for ST-2 and may resume.` });
  assert.deepEqual(flowCards(stackedChild([atCommand, stackedOut()]), asked), [{ issue: 12, column: "Stuck" }]);
  // A sub-issue without a Stack line in its newest command merges as today.
  const plainCommand = posted("IC_c12", "example-author[bot]", "2026-10-26T10:50:00Z", commandOf("@worker", `worker@admission-${childAt}`, [], [subLine]));
  const plain = stackedChild([plainCommand], { pulls: { 12: [pull40({ base: "main" })] }, runs: { IC_c12: "ended", PR_40: "ended" } }, [opened40()]);
  assert.deepEqual(flowStep(plain), { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: head12 } } });
  assert.deepEqual(flowStep(stackedChild([plainCommand], { pulls: undefined })), { reads: { pulls: [12], states: [12] } });
});

test("acceptance 3: after a Fixer push to a new head of P, c's open pull request gets the at command for that head one time, with its branch; the stacked comment ends that run, and a run without it asks", async () => {
  const { flowStep, flowCards } = await flow();
  const pushed = (checks = [prChecks()]) => ({ 12: [pull40()], 11: [pullB({ head: headB2, checks })] });
  const fixed = (state = "ended") => admittedB({ PRC_fix: state }, true);
  const restack = workerOn12(`worker@stack-${headB2}`, [`Stack: PR ${prUrl(30)} of #11 at ${headB2}. Your branch ${branch12} is on ${headB}.`]);
  const facts = (comments: readonly Posted[], changes: Record<string, unknown> = {}) =>
    stackedChild([atCommand, ...comments], { pulls: pushed(), admitted: { 11: fixed() }, ...changes }, [opened40([staleApproval40()])]);
  assert.deepEqual(flowStep(facts([])), restack);
  // The restack is a command on an issue whose pull request is open: AI review.
  assert.deepEqual(flowCards(facts([]), restack as never), [{ issue: 12, column: "AI review" }]);
  // While the Fixer of P runs, while the new head's check is pending, or while a run of c's pull request runs: no restack.
  const unapproved = { waits: `PR ${prUrl(40)} has no approving review of its head ${head12}.` };
  assert.deepEqual(flowStep(facts([], { admitted: { 11: fixed("running") } })), unapproved);
  assert.deepEqual(flowStep(facts([], { pulls: pushed([prChecks("pending")]) })), unapproved);
  const reviewing = flowStep(facts([], { runs: { IC_c12: "ended", PR_40: "running" } }));
  assert.ok("waits" in reviewing && /^The Reviewer run of \S+ runs\.$/.test(reviewing.waits), JSON.stringify(reviewing));
  // Once posted, its run decides. Its stacked comment on the new base ends it: no second command for the same head.
  const restacked = posted("IC_r12", "example-author[bot]", "2026-10-26T12:10:00Z", restack.action.body);
  const after = (comments: readonly Posted[], runs: Record<string, string>) =>
    flowStep(facts([restacked, ...comments], { runs: { IC_c12: "ended", IC_r12: "ended", PR_40: "ended", ...runs } }));
  assert.deepEqual(after([], { IC_r12: "running" }), { waits: `The Worker run of ${url("IC_r12")} runs.` });
  assert.deepEqual(after([], { IC_r12: "idle" }), { waits: `The Worker run of ${url("IC_r12")} is idle without its stacked comment for PR ${prUrl(40)} and may resume.` });
  const stacked2 = stackedOut(headB2, "2026-10-26T12:30:00Z", "IC_stacked2");
  assert.deepEqual(after([stacked2], {}), unapproved);
  assert.deepEqual(after([stacked2], { IC_r12: "idle" }), unapproved);
  // A run that ended without its stacked comment asks, and the retry restacks from the base that the branch still has.
  const key = roleKey(repository, "Worker", "IC_r12");
  const id = questionId(key, "failed");
  const reason = `The Worker run of ${url("IC_r12")} ended without its stacked comment for PR ${prUrl(40)}. It left no reply.`;
  assert.deepEqual(after([], {}), {
    action: { type: "Question", id, kind: "failed", operationId: key, body: questionBody({ kind: "failed", operationId: key, owner: "alice", role: "Worker", resultUrl: null, reason, roleQuestions: [] }) },
  });
  const asked = asking("IC_q", "2026-10-26T12:40:00Z", id);
  const retry = posted("IC_retry", "alice", "2026-10-26T12:45:00Z", `yada ${id} retry`);
  const relay = [`alice answered question ${id} with retry on 2026-10-26T12:45:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`];
  assert.deepEqual(after([asked, retry], {}),
    workerOn12(`worker@${id}`, [`Stack: PR ${prUrl(30)} of #11 at ${headB2}. Your branch ${branch12} is on ${headB}.`], relay));
  // A later head: the restack rebases from the base of the newest stacked comment.
  const third = "f".repeat(40);
  const later = flowStep(facts([restacked, stacked2], { pulls: { 12: [pull40()], 11: [pullB({ head: third })] } }));
  assert.deepEqual(later, workerOn12(`worker@stack-${third}`, [`Stack: PR ${prUrl(30)} of #11 at ${third}. Your branch ${branch12} is on ${headB2}.`]));
});

test("a closed stack asks one question on the sub-issue, also while its run runs, and its retry restacks on B's next ready pull request, moves to main after B's merge, or waits", async () => {
  const { flowStep, flowCards } = await flow();
  const operationId = "stack@example/one#30";
  const id = questionId(operationId, "failed");
  const reason = `PR ${prUrl(30)} of #11 closed without a merge at head ${headB}. The Worker of #12 builds on that head. `
    + "Your retry starts it again on the next ready pull request of #11, or on main after #11 merges.";
  const question = { action: { type: "Question", id, kind: "failed", operationId, body: questionBody({ kind: "failed", operationId, owner: "alice", role: "Worker", resultUrl: prUrl(30), reason, roleQuestions: [] }) } };
  const closed = { 12: [], 11: [pullB({ state: "CLOSED" })] };
  assert.deepEqual(flowStep(stackedChild([atCommand], { pulls: closed, runs: { IC_c12: "running" } })), question);
  assert.deepEqual(flowStep(stackedChild([atCommand, stackedOut()], { pulls: closed })), question);
  assert.deepEqual(flowCards(stackedChild([atCommand], { pulls: closed }), question as never), [{ issue: 12, column: "Stuck" }]);
  const asked = asking("IC_q", "2026-10-26T11:40:00Z", id);
  assert.deepEqual(flowStep(stackedChild([atCommand, stackedOut(), asked], { pulls: closed })), { waits: `Question ${id} waits for an answer: ${url("IC_q")}`, column: "Stuck" });
  // The retry: B's next ready pull request with c's newest stacked branch, main after B's merge, or a wait.
  const retry = posted("IC_retry", "alice", "2026-10-26T11:45:00Z", `yada ${id} retry`);
  const relay = [`alice answered question ${id} with retry on 2026-10-26T11:45:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`];
  const next = (pulls: readonly Pull[], comments: readonly Posted[] = [stackedOut()]) =>
    flowStep(stackedChild([atCommand, ...comments, asked, retry], { pulls: { 12: [], 11: pulls } }));
  const pr31 = pullB({ number: 31, url: prUrl(31), id: "PR_31", head: headB2 });
  assert.deepEqual(next([pullB({ state: "CLOSED" }), pr31]),
    workerOn12(`worker@${id}`, [`Stack: PR ${prUrl(31)} of #11 at ${headB2}. Your branch ${branch12} is on ${headB}.`], relay));
  assert.deepEqual(next([pullB({ state: "CLOSED" }), pr31], []), workerOn12(`worker@${id}`, [`Stack: PR ${prUrl(31)} of #11 at ${headB2}.`], relay));
  assert.deepEqual(next([pullB({ state: "CLOSED" }), { ...pr31, state: "MERGED" }]),
    workerOn12(`worker@${id}`, [`Stack: PR ${prUrl(31)} of #11 merged. Your branch ${branch12} is on ${headB}.`], relay));
  assert.deepEqual(next([pullB({ state: "CLOSED" }), { ...pr31, state: "MERGED" }], []), workerOn12(`worker@${id}`, [], relay));
  assert.deepEqual(next([pullB({ state: "CLOSED" })]), { waits: "Issue #12 waits for a ready pull request of #11." });
  assert.deepEqual(next([pullB({ state: "CLOSED" }), { ...pr31, checks: [prChecks("pending")] }]), { waits: "Issue #12 waits for a ready pull request of #11." });
});

test("a stacked run that did not start, reported blocked, or ended without its stacked comment asks today's failed question, and its retry carries the Stack line of B's state", async () => {
  const { flowStep } = await flow();
  const key = roleKey(repository, "Worker", "IC_c12");
  const id = questionId(key, "failed");
  const reason = `The Worker run of ${url("IC_c12")} ended without an open or merged pull request for ST-2. It left no reply.`;
  assert.deepEqual(flowStep(stackedChild([atCommand])), {
    action: { type: "Question", id, kind: "failed", operationId: key, body: questionBody({ kind: "failed", operationId: key, owner: "alice", role: "Worker", resultUrl: null, reason, roleQuestions: [], doneEffect } as QuestionFacts) },
  });
  const failed = flowStep(stackedChild([atCommand], { runs: { IC_c12: { failed: "Paseo creation failed: boom" } } }));
  assert.ok("action" in failed && failed.action.type === "Question" && failed.action.id === id);
  const blocked = posted("IC_blocked", "example-author[bot]", "2026-10-26T11:00:00Z", "🔨 **Worker**\n[paseo-worker:blocked]\nThe head is gone.");
  const stuck = flowStep(stackedChild([atCommand, blocked]));
  assert.ok("action" in stuck && stuck.action.type === "Question" && stuck.action.id === id);
  // An idle run without its stacked comment waits.
  assert.deepEqual(flowStep(stackedChild([atCommand], { runs: { IC_c12: "idle" } })),
    { waits: `The Worker run of ${url("IC_c12")} is idle without a pull request for ST-2 and may resume.` });
  // The retry: at B's ready head, without a stacked branch; after B's merge, without a Stack line; else a wait.
  const asked = asking("IC_q", "2026-10-26T11:40:00Z", id);
  const retry = posted("IC_retry", "alice", "2026-10-26T11:45:00Z", `yada ${id} retry`);
  const relay = [`alice answered question ${id} with retry on 2026-10-26T11:45:00Z (${url("IC_retry")}):`, "", `> yada ${id} retry`];
  const retried = (pulls: readonly Pull[]) => flowStep(stackedChild([atCommand, asked, retry], { pulls: { 12: [], 11: pulls } }));
  assert.deepEqual(retried([pullB()]), workerOn12(`worker@${id}`, [stackLine(30, headB)], relay));
  assert.deepEqual(retried([pullB({ state: "MERGED" })]), workerOn12(`worker@${id}`, [], relay));
  assert.deepEqual(retried([pullB({ checks: [] })]), { waits: "Issue #12 waits for a ready pull request of #11." });
});

// Sub-issue #11, B, as its own flow sees it: its Worker command, its pull request P at head headB with the approval of that head, and
// the sub-issue #12 of the same parent, admitted with the comments comments12 and the pull requests pulls12 of its role facts.
function blockerB(comments: readonly Posted[], comments12: readonly Posted[], changes: Record<string, unknown> = {}, pulls12: readonly EventPullRequest[] = [opened40()]) {
  const description = `${subOf(11, 1).firstLine}\n### ST-1: Part 1\n- Depends on: None.\n\nPlan: ${url("issuecomment-4002")}, revision 2 of #1.`;
  const command11 = posted("IC_c11", "example-author[bot]", "2026-10-26T10:50:00Z", commandOf("@worker", `worker@admission-${childAt}`, [], ["Brief: the description of sub-issue #11 by YADA."]));
  const all = [command11, ...comments];
  const approvedB = { ...review("PRR_b", "2026-10-26T11:45:00Z", "approved", headB), url: `${prUrl(30)}#PRR_b` };
  const roleFacts: RoleFacts = {
    issue: { number: 11, url: "https://github.test/issues/11", title: "One / ST-1: Part 1", body: description, author: "example-author[bot]" },
    comments: all.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author })),
    pullRequests: [{ ...openedB(), branch: branchB, reviews: [approvedB] }],
  };
  const facts12: RoleFacts = {
    issue: { number: 12, url: "https://github.test/issues/12", title: "One / ST-2: Part 2", body: "", author: "example-author[bot]" },
    comments: [atCommand, ...comments12].map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author })), pullRequests: pulls12,
  };
  const events = roleEvents(roleFacts, logins, childAt);
  const events12 = roleEvents(facts12, logins, childAt);
  assert.ok(typeof events !== "string" && typeof events12 !== "string");
  return {
    repository, issue: 11, admittedAt: childAt, route: { product: false, architect: true }, owner: "alice", logins, agentLogin: "example-author", rule,
    facts: roleFacts, events, runs: Object.fromEntries(events.map((event) => [event.id, "ended"])),
    comments: [record(), ...all.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author: author.replace(/\[bot\]$/, ""), editor: null, lastEditedAt: null }))],
    labels: [], issueLabels: [], now, merge: humanMergePolicy, baseBranch: "dev", owned: { 11: { body: description } },
    items: [boardItem(1, { status: "In work", subIssues: [subOf(11, 1), subOf(12, 2)] }), boardItem(11, { parent: 1, status: reviewColumn }),
      boardItem(12, { parent: 1, status: "In work", blockedBy: [linked(11)] })],
    pulls: { 11: [pullB({ checks: [paseoReview, prChecks()] })], 12: [pull40()] }, states: { 11: { id: "I_11", state: "OPEN", stateReason: null } },
    admitted: { 12: { admittedAt: childAt, events: events12, runs: Object.fromEntries(events12.map((event) => [event.id, "ended"])), facts: facts12 } },
    ...changes,
  } as Parameters<Awaited<ReturnType<typeof flow>>["flowStep"]>[0];
}
// YADA's notice of pull request pr of issue at head, with the marker that names them.
const noticeOf = (id: string, issue: number, pr: number, at: string, noticeId = `n-${issue}-${pr}`) =>
  posted(id, "example-author[bot]", "2026-10-26T11:55:00Z", `<!-- yada-notice:v1 ${JSON.stringify({ id: noticeId, pr: prUrl(pr), head: at })} -->\nReady.`);

test("stacked pull requests merge together: c's ready pull request gets the notice that names its stack, goes to Waiting for domain review, and waits there for the merge of P", async () => {
  const { flowStep, flowCards } = await flow();
  const { mergeReadyNoticeBody, mergeReadyNoticeId } = await import("../src/questions.ts");
  const stack = [{ issue: 11, pr: { number: 30, url: prUrl(30), merged: false } }];
  const id = mergeReadyNoticeId(repository, 12, 40, head12, [], stack);
  const body = mergeReadyNoticeBody({ repository, issue: 12, owner: "alice", pr: { number: 40, url: prUrl(40), head: head12 }, review: `${prUrl(40)}#PRR_ok`, merges: true, stack });
  assert.match(body, new RegExp(`\nIt is part of a stack: PR ${prUrl(30)} of #11\\. YADA merges no pull request of the stack until each one is ready\\.`));
  const ready = (comments: readonly Posted[] = [], pulls11: readonly Pull[] = [pullB()], changes: Record<string, unknown> = {}) =>
    stackedChild([atCommand, ...comments], { merge: humanMergePolicy, baseBranch: "dev", pulls: { 12: [pull40()], 11: pulls11 }, ...changes }, [opened40()]);
  const notice = { action: { type: "Notice", id, body, review: true } };
  assert.deepEqual(flowStep(ready()), notice);
  assert.deepEqual(flowCards(ready(), notice as never), [{ issue: 12, column: reviewColumn }]);
  // With the notice, also CLEAN: the merge waits for the merge of P, in Waiting for domain review.
  const shown = posted("IC_notice", "example-author[bot]", "2026-10-26T11:55:00Z", body);
  const held = { waits: `PR ${prUrl(40)} waits for the merge of PR ${prUrl(30)}.`, column: reviewColumn };
  assert.deepEqual(flowStep(ready([shown])), held);
  assert.deepEqual(flowStep(ready([shown], [pullB()], { pulls: { 12: [pull40({ mergeState: "BLOCKED" })], 11: [pullB()] } })), held);
  assert.deepEqual(flowCards(ready([shown]), held as never), [{ issue: 12, column: reviewColumn }]);
  // A merged P keeps the notice's identity: its stack names the same pull request.
  assert.equal(mergeReadyNoticeId(repository, 12, 40, head12, [], [{ issue: 11, pr: { number: 30, url: prUrl(30), merged: true } }]), id);
  // A notice without a stack keeps its identity of today.
  assert.equal(mergeReadyNoticeId(repository, 12, 40, head12, [], []), mergeReadyNoticeId(repository, 12, 40, head12));
  // P closed without a merge: today's closed-stack question, also with c's open pull request.
  const closed = flowStep(ready([shown], [pullB({ state: "CLOSED" })]));
  assert.ok("action" in closed && closed.action.type === "Question" && closed.action.operationId === "stack@example/one#30", JSON.stringify(closed));
});

// A hook of the project (Book chapter 22, "Hooks") runs before the stack hold: the hold can last long, and the hook is the announcement
// of the ready notice. With its run record, the hold comes, as without hooks.
test("a hook without its run record comes before the stack hold of a ready pull request, and with the record the hold comes", async () => {
  const { flowStep, flowCards } = await flow();
  const { mergeReadyNoticeBody, hookRunId, hookRecordBody } = await import("../src/questions.ts") as Record<string, any>;
  const stack = [{ issue: 11, pr: { number: 30, url: prUrl(30), merged: false } }];
  const body = mergeReadyNoticeBody({ repository, issue: 12, owner: "alice", pr: { number: 40, url: prUrl(40), head: head12 }, review: `${prUrl(40)}#PRR_ok`, merges: true, stack });
  const shown = posted("IC_notice", "example-author[bot]", "2026-10-26T11:55:00Z", body);
  const hook = { name: "announce", on: "review-ready", run: ["hooks/announce"], timeoutSeconds: 30 };
  const merge = { ...stackChecks, humanMerge: true as const, mergeWhenClean: "SQUASH" as const, hooks: { project: "one", list: [hook] } };
  const ready = (comments: readonly Posted[]) =>
    stackedChild([atCommand, ...comments], { merge, baseBranch: "dev", pulls: { 12: [pull40()], 11: [pullB()] } }, [opened40()]);
  const id = hookRunId("announce", "review-ready", repository, 12, 40, head12);
  const recordText = hookRecordBody({ name: "announce", event: "review-ready", repository, issue: 12, pr: { number: 40, url: prUrl(40), head: head12 } });
  const step = flowStep(ready([shown]));
  assert.ok("action" in step && step.action.type === "Hook", JSON.stringify(step));
  assert.deepEqual([step.action.id, step.action.hook, step.action.body], [id, "announce", recordText]);
  const input = JSON.parse(step.action.input);
  assert.deepEqual([input.issue.number, input.pullRequest.number, input.pullRequest.head, input.pullRequest.branch, input.pullRequest.base, input.notice],
    [12, 40, head12, branch12, branchB, url("IC_notice")]);
  assert.deepEqual(flowCards(ready([shown]), step), [{ issue: 12, column: reviewColumn }]);
  const ran = posted("IC_ran", "example-author[bot]", "2026-10-26T11:56:00Z", recordText);
  assert.deepEqual(flowStep(ready([shown, ran])), { waits: `PR ${prUrl(40)} waits for the merge of PR ${prUrl(30)}.`, column: reviewColumn });
});

test("stacked pull requests merge together: P waits in Waiting for domain review until each pull request of its stack has its notice at its head, and then merges first", async () => {
  const { flowStep, flowCards } = await flow();
  const { mergeReadyNoticeBody, mergeReadyNoticeId } = await import("../src/questions.ts");
  // B reads the pull requests of each issue of its stack.
  assert.deepEqual(flowStep(blockerB([], [], { pulls: undefined, states: undefined })), { reads: { pulls: [11, 12], states: [11] } });
  // B's notice names c's pull request.
  const stack = [{ issue: 12, pr: { number: 40, url: prUrl(40), merged: false } }];
  const id = mergeReadyNoticeId(repository, 11, 30, headB, [], stack);
  const body = mergeReadyNoticeBody({ repository, issue: 11, owner: "alice", pr: { number: 30, url: prUrl(30), head: headB }, review: `${prUrl(30)}#PRR_b`, merges: true, stack });
  assert.deepEqual(flowStep(blockerB([], [])), { action: { type: "Notice", id, body, review: true } });
  const shown = posted("IC_noticeB", "example-author[bot]", "2026-10-26T11:55:00Z", body);
  // c has no notice of its head, or a notice of an older head: B waits.
  const held = { waits: `PR ${prUrl(30)} at head ${headB} waits for its stack: PR ${prUrl(40)} of #12 is not ready at head ${head12}.`, column: reviewColumn };
  assert.deepEqual(flowStep(blockerB([shown], [])), held);
  assert.deepEqual(flowCards(blockerB([shown], []), held as never), [{ issue: 11, column: reviewColumn }]);
  assert.deepEqual(flowStep(blockerB([shown], [noticeOf("IC_n12", 12, 40, "9".repeat(40))])), held);
  // A notice by another account does not count.
  assert.deepEqual(flowStep(blockerB([shown], [{ ...noticeOf("IC_n12", 12, 40, head12), author: "mallory" }])), held);
  // c's notice of its head: B merges first, with the method of mergeWhenClean.
  const merge = { action: { type: "Merge", pullRequest: { id: "PR_30", number: 30, url: prUrl(30), head: headB, method: "SQUASH" } } };
  assert.deepEqual(flowStep(blockerB([shown], [noticeOf("IC_n12", 12, 40, head12)])), merge);
  // B's own merge still needs a clean head: the owners' approvals decide.
  assert.deepEqual(flowStep(blockerB([shown], [noticeOf("IC_n12", 12, 40, head12)], { pulls: { 11: [pullB({ checks: [paseoReview, prChecks()], mergeState: "BLOCKED" })], 12: [pull40()] } })),
    { waits: `PR ${prUrl(30)} at head ${headB} waits for a human review and merge: ${url("IC_noticeB")}`, column: reviewColumn });
  // c without a pull request yet: B's notice says so, and B waits.
  const bare = [{ issue: 12, pr: null }];
  const bareBody = mergeReadyNoticeBody({ repository, issue: 11, owner: "alice", pr: { number: 30, url: prUrl(30), head: headB }, review: `${prUrl(30)}#PRR_b`, merges: true, stack: bare });
  assert.match(bareBody, /It is part of a stack: #12 \(no pull request yet\)\./);
  const none = { pulls: { 11: [pullB({ checks: [paseoReview, prChecks()] })], 12: [] } };
  assert.deepEqual(flowStep(blockerB([], [], none, [])), { action: { type: "Notice", id: mergeReadyNoticeId(repository, 11, 30, headB, [], bare), body: bareBody, review: true } });
  assert.deepEqual(flowStep(blockerB([posted("IC_bare", "example-author[bot]", "2026-10-26T11:55:00Z", bareBody)], [], none, [])),
    { waits: `PR ${prUrl(30)} at head ${headB} waits for its stack: #12 has no open pull request.`, column: reviewColumn });
});

test("stacked pull requests merge together: after P's merge YADA retargets c's pull request to the base branch, unless GitHub did, and merges it when GitHub shows it clean", async () => {
  const { flowStep, flowCards } = await flow();
  const { mergeReadyNoticeBody } = await import("../src/questions.ts");
  const stack = [{ issue: 11, pr: { number: 30, url: prUrl(30), merged: false } }];
  const body = mergeReadyNoticeBody({ repository, issue: 12, owner: "alice", pr: { number: 40, url: prUrl(40), head: head12 }, review: `${prUrl(40)}#PRR_ok`, merges: true, stack });
  const shown = posted("IC_notice", "example-author[bot]", "2026-10-26T11:55:00Z", body);
  const after = (own: Pull, comments: readonly Posted[] = [shown]) =>
    stackedChild([atCommand, ...comments], { merge: humanMergePolicy, baseBranch: "dev", pulls: { 12: [own], 11: [pullB({ state: "MERGED" })] } }, [opened40()]);
  const retarget = { action: { type: "Retarget", pullRequest: { id: "PR_40", number: 40, url: prUrl(40) }, base: "dev" } };
  assert.deepEqual(flowStep(after(pull40())), retarget);
  // The retarget comes before the review: it does not wait for c's notice.
  assert.deepEqual(flowStep(after(pull40(), [])), retarget);
  assert.deepEqual(flowCards(after(pull40()), retarget as never), []);
  // GitHub retargeted it when it deleted P's branch, or YADA did: the merge, once GitHub shows it clean.
  assert.deepEqual(flowStep(after(pull40({ base: "dev" }))), { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: head12, method: "SQUASH" } } });
  assert.deepEqual(flowStep(after(pull40({ base: "dev", mergeState: "BLOCKED" }))),
    { waits: `PR ${prUrl(40)} at head ${head12} waits for a human review and merge: ${url("IC_notice")}`, column: reviewColumn });
  // A base that the read does not give: c waits, and nothing merges into the old base.
  assert.deepEqual(flowStep(after(pull40({ base: undefined }))), { waits: `The base branch of PR ${prUrl(40)} is unknown.` });
});

test("stacked pull requests merge together without humanMerge: each ready pull request of the stack gets the stack-ready notice, and YADA merges P once each one has it, and c after P", async () => {
  const { flowStep, flowCards } = await flow();
  const { stackReadyNoticeBody, stackReadyNoticeId } = await import("../src/questions.ts");
  const stackB = [{ issue: 12, pr: { number: 40, url: prUrl(40), merged: false } }];
  const idB = stackReadyNoticeId(repository, 11, 30, headB, stackB);
  const bodyB = stackReadyNoticeBody({ repository, issue: 11, pr: { number: 30, url: prUrl(30), head: headB }, review: `${prUrl(30)}#PRR_b`, stack: stackB });
  assert.match(bodyB, new RegExp(`^<!-- yada-notice:v1 \\{"id":"${idB}","pr":"${prUrl(30)}","head":"${headB}"\\} -->\n`));
  const plainMerge = { ...stackChecks, baseBranch: undefined };
  const b = (comments: readonly Posted[], comments12: readonly Posted[]) => blockerB(comments, comments12, { merge: plainMerge, baseBranch: "main" });
  const noticeB = { action: { type: "Notice", id: idB, body: bodyB, review: true } };
  assert.deepEqual(flowStep(b([], [])), noticeB);
  assert.deepEqual(flowCards(b([], []), noticeB as never), [{ issue: 11, column: reviewColumn }]);
  const shownB = posted("IC_noticeB", "example-author[bot]", "2026-10-26T11:55:00Z", bodyB);
  assert.deepEqual(flowStep(b([shownB], [])),
    { waits: `PR ${prUrl(30)} at head ${headB} waits for its stack: PR ${prUrl(40)} of #12 is not ready at head ${head12}.`, column: reviewColumn });
  assert.deepEqual(flowStep(b([shownB], [noticeOf("IC_n12", 12, 40, head12)])), { action: { type: "Merge", pullRequest: { id: "PR_30", number: 30, url: prUrl(30), head: headB } } });
  // c: its own stack-ready notice, then the wait for P's merge, then its merge after P's merge.
  const stack12 = [{ issue: 11, pr: { number: 30, url: prUrl(30), merged: false } }];
  const id12 = stackReadyNoticeId(repository, 12, 40, head12, stack12);
  const body12 = stackReadyNoticeBody({ repository, issue: 12, pr: { number: 40, url: prUrl(40), head: head12 }, review: `${prUrl(40)}#PRR_ok`, stack: stack12 });
  const c = (comments: readonly Posted[], pulls11: readonly Pull[], base = branchB) =>
    stackedChild([atCommand, ...comments], { pulls: { 12: [pull40({ base })], 11: pulls11 } }, [opened40()]);
  assert.deepEqual(flowStep(c([], [pullB()])), { action: { type: "Notice", id: id12, body: body12, review: true } });
  const shown12 = posted("IC_n12", "example-author[bot]", "2026-10-26T11:56:00Z", body12);
  assert.deepEqual(flowStep(c([shown12], [pullB()])), { waits: `PR ${prUrl(40)} waits for the merge of PR ${prUrl(30)}.`, column: reviewColumn });
  assert.deepEqual(flowStep(c([shown12], [pullB({ state: "MERGED" })], "main")), { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: head12 } } });
  // P merged before c was ready: c needs no notice, because no other pull request of its stack waits for it.
  assert.deepEqual(flowStep(c([], [pullB({ state: "MERGED" })], "main")), { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: head12 } } });
});

test("a stack's merge restarts at any point: each pass derives its one write from GitHub alone, and a written notice, merge, or retarget is not written again", async () => {
  const { flowStep } = await flow();
  const { mergeReadyNoticeBody } = await import("../src/questions.ts");
  const stackB = [{ issue: 12, pr: { number: 40, url: prUrl(40), merged: false } }];
  const stack12 = [{ issue: 11, pr: { number: 30, url: prUrl(30), merged: false } }];
  const bodyB = mergeReadyNoticeBody({ repository, issue: 11, owner: "alice", pr: { number: 30, url: prUrl(30), head: headB }, review: `${prUrl(30)}#PRR_b`, merges: true, stack: stackB });
  const body12 = mergeReadyNoticeBody({ repository, issue: 12, owner: "alice", pr: { number: 40, url: prUrl(40), head: head12 }, review: `${prUrl(40)}#PRR_ok`, merges: true, stack: stack12 });
  const shownB = posted("IC_noticeB", "example-author[bot]", "2026-10-26T11:55:00Z", bodyB);
  const shown12 = posted("IC_n12", "example-author[bot]", "2026-10-26T11:56:00Z", body12);
  const c = (comments: readonly Posted[], pulls11: readonly Pull[], own: Pull) =>
    stackedChild([atCommand, ...comments], { merge: humanMergePolicy, baseBranch: "dev", pulls: { 12: [own], 11: pulls11 } }, [opened40()]);
  // Each state of the sequence, as a pass after a stop at any point reads it, gives the same step on each read.
  const states = [
    blockerB([], []), blockerB([shownB], []), blockerB([shownB], [shown12]),
    c([], [pullB()], pull40()), c([shown12], [pullB()], pull40()), c([shown12], [pullB({ state: "MERGED" })], pull40()),
    c([shown12], [pullB({ state: "MERGED" })], pull40({ base: "dev" })),
    c([shown12], [pullB({ state: "MERGED" })], pull40({ base: "dev", state: "MERGED" })),
  ];
  const steps = states.map((facts) => flowStep(facts));
  assert.deepEqual(states.map((facts) => flowStep(facts)), steps);
  assert.deepEqual(steps.map((step) => "action" in step ? step.action.type : "waits" in step ? "waits" : "reads"),
    ["Notice", "waits", "Merge", "Notice", "waits", "Retarget", "Merge", "Close"]);
});

// The drift check (#697 plan C-3): before the first delivery write of an approved plan of a top-level issue with a blocker on its card,
// YADA compares the plan's base commit with origin/<baseBranch>. A changed file that the plan names gives @architect again, once per
// approval chain.
const driftBase = "b".repeat(40);
const driftHead = "e".repeat(40);
const driftPlan = (commit: string | null = driftBase, revision = 2, id = "issuecomment-4002", at = "2026-10-26T10:30:00Z") => {
  const body = planOf([...subtask(1, "None."), "- Files: `src/flow.ts`, src/git.ts, and (book/22-flow.md)."]).body.replace("revision=2", `revision=${revision}`);
  return posted(id, "example-reviewer[bot]", at, commit === null ? body : body.replace("blocked=false -->", `blocked=false commit=${commit} -->`));
};
const drifted = (plan: Posted, blockedBy: unknown, changes: Record<string, unknown> = {}, comments: readonly Posted[] = []) =>
  delivered(plan, comments, { items: [boardItem(1, { status: "In work", blockedBy })], baseBranch: "main", ...changes });
const compared = (files: readonly string[]) => ({ changes: { [driftBase]: { head: driftHead, files } } });
const driftCommand = (relay: readonly string[], revision = 2) => {
  const key = `architect@drift-r${revision}`;
  return { action: { type: "Command", role: "Architect", key, body: commandOf("@architect", key, relay, issueBrief) } };
};
const blockersMerged = "The blockers of #1 merged their code.";

test("the drift check reads the changes of origin/main since the plan's base, and a changed file that the plan names gives @architect before the first delivery write", async () => {
  const { flowStep } = await flow();
  const done = [linked(7, "CLOSED", "COMPLETED")];
  // Without a blocker on the card, the delivery is today's, without the read.
  const today = flowStep(drifted(driftPlan(), []));
  assert.ok("action" in today && today.action.type === "Command" && today.action.key === "worker-ST-1@plan-r2");
  // A blocker closed as completed, or an open blocker whose code merged: the changes read comes first.
  const read = { reads: { pulls: [], states: [], changes: [driftBase] } };
  assert.deepEqual(flowStep(drifted(driftPlan(), done)), read);
  assert.deepEqual(flowStep(drifted(driftPlan(), [linked(7)], { blockers: { 7: { plan: true, code: true } } })), read);
  // The delivery gate decides before it.
  assert.deepEqual(flowStep(drifted(driftPlan(), [linked(7)])), { waits: "It waits for the code merge of #7." });
  // No changed file, or no changed file that the plan names, gives today's delivery. A path inside a longer named path does not count.
  assert.deepEqual(flowStep(drifted(driftPlan(), done, compared([]))), today);
  assert.deepEqual(flowStep(drifted(driftPlan(), done, compared(["src/other.ts", "flow.ts", "src/git", "book/22-flow.md.orig", "22-flow.md"]))), today);
  // Each changed file that the plan names, in the order of the read.
  const relay = [
    `${blockersMerged} origin/main moved from ${driftBase}, the base of the approved plan revision 2 (${url("issuecomment-4002")}), to ${driftHead}. These files that the plan names changed:`,
    "- `src/flow.ts`", "- `book/22-flow.md`", "- `src/git.ts`",
  ];
  assert.deepEqual(flowStep(drifted(driftPlan(), done, compared(["src/flow.ts", "src/other.ts", "book/22-flow.md", "src/git.ts"]))), driftCommand(relay));
  // A split plan: before the split stage.
  const two = posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:30:00Z", twoParts().body.replace("blocked=false -->", `blocked=false commit=${driftBase} -->`)
    .replace("## Subtasks", "Files: `src/flow.ts`.\n\n## Subtasks"));
  assert.ok("action" in flowStep(drifted(two, done, compared([]))) && (flowStep(drifted(two, done, compared([]))) as { action: { type: string } }).action.type === "Split");
  assert.deepEqual(flowStep(drifted(two, done, compared(["src/flow.ts"]))), driftCommand([
    `${blockersMerged} origin/main moved from ${driftBase}, the base of the approved plan revision 2 (${url("issuecomment-4002")}), to ${driftHead}. These files that the plan names changed:`,
    "- `src/flow.ts`",
  ]));
  // After the delivery started, the check does not run: the Worker command's run decides.
  const worker = commanded("IC_w1", "2026-10-26T10:45:00Z", "@worker ST-1", "worker-ST-1@plan-r2");
  const running = { runs: { IC_pm: "ended", IC_arch: "ended", IC_w1: "running" } };
  assert.deepEqual(flowStep(drifted(driftPlan(), done, running, [worker])), flowStep(drifted(driftPlan(), [], running, [worker])));
});

test("a plan without a base commit, or a changes read with a reason, gives @architect with the reason", async () => {
  const { flowStep } = await flow();
  const done = [linked(7, "CLOSED", "COMPLETED")];
  assert.deepEqual(flowStep(drifted(driftPlan(null), done)),
    driftCommand([`${blockersMerged} YADA cannot compare the plan with origin/main: its end marker names no base commit.`]));
  const unknown = { changes: { [driftBase]: { reason: `the checkout has no commit ${driftBase}.` } } };
  assert.deepEqual(flowStep(drifted(driftPlan(), done, unknown)),
    driftCommand([`${blockersMerged} YADA cannot compare the plan with origin/main: the checkout has no commit ${driftBase}.`]));
});

test("a drift @architect first removes the stale agent:approved, and the plan of its run goes to the delivery without a second check", async () => {
  const { flowStep } = await flow();
  const done = [linked(7, "CLOSED", "COMPLETED")];
  const drift = commanded("IC_drift", "2026-10-26T11:00:00Z", "@architect", "architect@drift-r2");
  const removed = labeled("agent:approved", "2026-10-26T11:00:30Z", "example-author[bot]", false);
  // The label of the old plan is on the issue: the step removes it first, whatever the run's state.
  assert.deepEqual(flowStep(drifted(driftPlan(), done, { runs: { IC_drift: "running" } }, [drift])), { action: { type: "Unlabel", label: "agent:approved" } });
  assert.deepEqual(flowStep(drifted(driftPlan(), done, { runs: { IC_drift: "waiting" } }, [drift])), { action: { type: "Unlabel", label: "agent:approved" } });
  // Without the label, the run decides.
  assert.deepEqual(flowStep(drifted(driftPlan(), done, { labels: [ownerLabel, removed], runs: { IC_drift: "running" } }, [drift])),
    { waits: `The Architect run of ${url("IC_drift")} runs.` });
  // The new plan of the drift run, with its approval after it: the delivery starts without the changes read, and the label stays.
  const next = driftPlan(driftBase, 3, "issuecomment-4003", "2026-10-26T11:30:00Z");
  const approved = labeled("agent:approved", "2026-10-26T11:40:00Z", "alice");
  const step = flowStep(drifted(driftPlan(), done, { labels: [ownerLabel, removed, approved] }, [drift, next]));
  assert.ok("action" in step && step.action.type === "Command" && step.action.key === "worker-ST-1@plan-r3", JSON.stringify(step));
  // The new plan before its approval goes through the plan gate: its label does not count yet, and the step does not remove it.
  const gated = flowStep(drifted(driftPlan(), done, { labels: [ownerLabel, removed] }, [drift, next]));
  assert.ok(!("action" in gated) || gated.action.type !== "Unlabel");
});

// Stacks of top-level issues (demo-org/sample-app#5730): an early stacked start for a top-level issue N whose one blocker B is
// stack-ready (R-1), a stack that GitHub shows by the base of N's pull request (R-2), the restack after the squash merge of the base (R-3),
// the question for a base that no stack explains (R-4), and the adoption of a pull request opened before the admission (R-5).
const branchC = "yada/issue-1-st-1-part-1";
const workerLabels = ["skip-architect", "skip-pm"];
// N's card with its blockers, and B's top-level card.
const topBoard = (blockedBy: unknown = [linked(11)]) => [boardItem(1, { blockedBy }), boardItem(11, { status: "AI review" })];
// P, B's open pull request, red and pending everywhere: its checks do not decide stack-readiness.
const redChecks = [
  { name: "external check", app: "github-actions", result: "failure" as const, at: "2026-10-26T11:20:00Z" },
  { name: "owner-check", app: "github-actions", result: "pending" as const, at: "2026-10-26T11:20:00Z" },
  prChecks("failure"),
];
const approvalGates = { ...stackChecks, humanMerge: true as const, humanGates: ["owner-check"], mergeWhenClean: "SQUASH" as const };
const topP = (changes: Partial<Pull> = {}) => pullB({ checks: redChecks, branch: branchB, ...changes } as Partial<Pull>);
const topStacked = (changes: Record<string, unknown> = {}) => ({
  items: topBoard(), admitted: { 11: admittedB() }, pulls: { 1: [], 11: [topP()] }, merge: approvalGates, baseBranch: "dev", ...changes,
});
const stackedBrief = [...issueBrief, `Stack: PR ${prUrl(30)} of #11 at ${headB}.`];
const stackedStart = workerOf(`worker@${issueTag}`, [], stackedBrief);

test("acceptance 1 to 3: a top-level issue on the Worker route gets its admission record and then its first @worker on the head of its one stack-ready blocker's open pull request", async () => {
  const { flowStep } = await flow();
  // Before the admission record: the start gate reads B's pull requests, and passes on B's stack-ready pull request.
  const unrecorded = (changes: Record<string, unknown> = {}) => facts([], { record: false, issueLabels: workerLabels, ...topStacked(changes) });
  assert.deepEqual(flowStep(unrecorded({ pulls: undefined })), { reads: { pulls: [11], states: [] } });
  const recording = flowStep(unrecorded());
  assert.ok("action" in recording && recording.action.type === "Admission", JSON.stringify(recording));
  // After the record: the delivery gate passes, and the first @worker carries the Stack line.
  assert.deepEqual(flowStep(briefed([], topStacked())), stackedStart);
  assert.deepEqual(flowStep(briefed([], topStacked({ pulls: { 1: [] } }))), { reads: { pulls: [11], states: [] } });
  // B's Worker idles with its pull request, or a Fixer run of P runs: B stays stack-ready.
  assert.deepEqual(flowStep(briefed([], topStacked({ admitted: { 11: admittedB({ IC_c11: "idle" }) } }))), stackedStart);
  assert.deepEqual(flowStep(briefed([], topStacked({ admitted: { 11: admittedB({ PRC_fix: "running" }, true) } }))), stackedStart);
  // Acceptance 2: B's Worker run still runs, waits, has an unknown state, or idles without its output: N waits as today.
  for (const state of ["running", "waiting", "unknown"]) {
    assert.deepEqual(flowStep(unrecorded({ admitted: { 11: admittedB({ IC_c11: state }) } })), { waits: "It waits for #11." }, state);
    assert.deepEqual(flowStep(briefed([], topStacked({ admitted: { 11: admittedB({ IC_c11: state }) } }))), { waits: "It waits for the code merge of #11." }, state);
  }
  assert.deepEqual(flowStep(briefed([], topStacked({ admitted: { 11: admittedB({ IC_c11: "idle" }, false, false) } }))), { waits: "It waits for the code merge of #11." });
  // Acceptance 3: two open blockers, a blocker in another repository, a blocker that is not admitted, B without an open pull request,
  // or B with a merged one: N waits as today.
  const held: Record<string, unknown>[] = [
    { items: topBoard([linked(11), linked(12)]) },
    { items: topBoard([{ ...linked(11), repository: "example-org/widget-app" }]) },
    { admitted: {} },
    { pulls: { 1: [], 11: [] } },
    { pulls: { 1: [], 11: [topP({ state: "CLOSED" })] } },
  ];
  for (const changes of held) {
    const step = flowStep(briefed([], topStacked(changes)));
    assert.ok("waits" in step && /^It waits for the code merge of /.test(step.waits), JSON.stringify({ changes, step }));
  }
  // Without the Worker route at the record, the start gate holds the issue as today.
  assert.deepEqual(flowStep(facts([], { record: false, issueLabels: [], ...topStacked() })), { waits: "It waits for #11." });
});

test("a top-level issue with an approved plan of one subtask gets its first @worker ST-1 on the head of its one stack-ready blocker's open pull request", async () => {
  const { flowStep } = await flow();
  const step = flowStep(delivered(plan, [], { ...topStacked(), pulls: { 1: [], 11: [topP()] } }));
  const key = "worker-ST-1@plan-r2";
  assert.ok("action" in step && step.action.type === "Command" && step.action.key === key, JSON.stringify(step));
  assert.match((step as { action: { body: string } }).action.body, new RegExp(`\\nBrief: ST-1 of the approved plan revision 2, [^\\n]+\\nStack: PR ${prUrl(30)} of #11 at ${headB}\\.\\n`));
  // A plan with two subtasks splits only after B's code merged.
  assert.deepEqual(flowStep(delivered(twoParts(), [], { ...topStacked(), pulls: { 1: [], 11: [topP()] } })), { waits: "It waits for the code merge of #11." });
});

// N's open brief pull request C: ST-1 of #1, opened after the admission, with the approval of an older head.
const pullC = (changes: Record<string, unknown> = {}) => ({ ...pull(40, 1, { head: head12 }), branch: branchC, base: branchB, ...changes }) as Pull;
const openedC = (extra: Partial<EventPullRequest> = {}) => opened(40, 1, { branch: branchC, reviews: [staleApproval40()] as never, ...extra });
const derived = (pulls11: readonly Pull[], changes: Record<string, unknown> = {}, comments: readonly Posted[] = [], c: Pull = pullC()) =>
  briefed(comments, { ...topStacked(), pulls: { 1: [c], 11: pulls11 }, ...changes }, [openedC()]);

test("acceptance 4: an open pull request whose base is the head branch of another issue's pull request is on a derived stack, and its merge waits for that pull request", async () => {
  const { flowStep } = await flow();
  // The step reads the pull requests of N's blockers first.
  assert.deepEqual(flowStep(briefed([], { ...topStacked(), pulls: { 1: [pullC()] } }, [openedC()])), { reads: { pulls: [11], states: [] } });
  const stacked = { waits: `PR ${prUrl(40)} is stacked on PR ${prUrl(30)} of #11, which has not merged.` };
  assert.deepEqual(flowStep(derived([topP()])), stacked);
  // Also with an approval of its head: no merge before P's.
  assert.deepEqual(flowStep(briefed([], { ...topStacked(), pulls: { 1: [pullC()], 11: [topP()] } }, [openedC({ reviews: [approved40()] as never })])), stacked);
  // The stack of R-1, from YADA's own Stack line, waits the same way.
  const command = posted("IC_w1", "example-author[bot]", "2026-10-26T10:00:00Z", stackedStart.action.body);
  assert.deepEqual(flowStep(derived([topP()], { runs: { IC_w1: "ended", PR_40: "ended" } }, [command])), stacked);
  // An admitted issue that is no blocker of N, whose role facts show the pull request: also a derived stack.
  const other = { ...admittedB(), facts: { ...admittedB().facts, pullRequests: [{ ...openedB(), branch: branchB }] } };
  assert.deepEqual(flowStep(derived([topP()], { items: [boardItem(1, { blockedBy: [] })], admitted: { 11: other } })), stacked);
});

test("acceptance 5 and 8: after the squash merge of P, C gets the restack on the base branch with N's Worker and the retarget to the base branch", async () => {
  const { flowStep } = await flow();
  const merged = [topP({ state: "MERGED" })];
  const retarget = { action: { type: "Retarget", pullRequest: { id: "PR_40", number: 40, url: prUrl(40) }, base: "dev" } };
  const key = "worker@stack-merged-30";
  const restack = workerOf(key, [], [...issueBrief, `Stack: PR ${prUrl(30)} of #11 merged. Your branch ${branchC} is on ${headB}.`]);
  const onDev = pullC({ base: "dev" });
  // A derived stack: C's base is the only fact that shows it, so the restack comes first, and its merged line keeps the stack in YADA's
  // own Stack line. Then the retarget, also while the restack runs.
  assert.deepEqual(flowStep(derived(merged)), restack);
  const posted1 = posted("IC_restack", "example-author[bot]", "2026-10-26T11:30:00Z", restack.action.body);
  assert.deepEqual(flowStep(derived(merged, { runs: { IC_restack: "running", PR_40: "ended" } }, [posted1])), retarget);
  // Its run decides: it runs, or it ended with its stacked comment on the base branch and the pull request path goes on.
  assert.deepEqual(flowStep(derived(merged, { runs: { IC_restack: "running", PR_40: "ended" } }, [posted1], onDev)), { waits: `The Worker run of ${url("IC_restack")} runs.` });
  const done = posted("IC_done", "example-author[bot]", "2026-10-26T11:45:00Z", `🔨 **Worker**\n[paseo-worker:stacked]\nBranch: ${branchC}\nHead: ${"d".repeat(40)}\nBase: ${"f".repeat(40)}`);
  assert.deepEqual(flowStep(derived(merged, {}, [posted1, done], onDev)), { waits: `PR ${prUrl(40)} has no approving review of its head ${head12}.` });
  // Its run ended without its stacked comment: today's question, whose retry carries the merged line with the same branch.
  const asked = flowStep(derived(merged, {}, [posted1], onDev));
  assert.ok("action" in asked && asked.action.type === "Question" && asked.action.kind === "failed", JSON.stringify(asked));
  const answer = posted("IC_retry", "alice", "2026-10-26T11:50:00Z", `yada ${(asked as { action: { id: string } }).action.id} retry`);
  const question = posted("IC_q", "example-author[bot]", "2026-10-26T11:40:00Z", `<!-- yada-question:v1 {"id":"${(asked as { action: { id: string } }).action.id}"} -->\nAsked.`);
  const retried = flowStep(derived(merged, {}, [posted1, question, answer], onDev));
  assert.ok("action" in retried && retried.action.type === "Command"
    && retried.action.body.includes(`Stack: PR ${prUrl(30)} of #11 merged. Your branch ${branchC} is on ${headB}.`), JSON.stringify(retried));
  // A stack of YADA's own Stack line (R-1): the retarget first, then the restack.
  const start = posted("IC_w1", "example-author[bot]", "2026-10-26T10:00:00Z", stackedStart.action.body);
  assert.deepEqual(flowStep(derived(merged, {}, [start])), retarget);
  assert.deepEqual(flowStep(derived(merged, {}, [start], onDev)), restack);
  // Acceptance 8, the pre-admission replay: B's pull request merged and B closed; C, opened before N's admission with its signed
  // @review, waits for no approval: YADA restacks it and retargets it.
  const replayBranch = "yada/issue-11-st-1-EX-42-refine-widget";
  const signed = { id: "PRC_early", url: `${prUrl(40)}#PRC_early`, body: "@review\n🔨 **Worker**", createdAt: "2026-10-26T08:30:00Z", author: "example-author[bot]" };
  const replay = (comments: readonly Posted[] = [], runs: Record<string, string> = {}) => briefed(comments, {
    items: [boardItem(1, { blockedBy: [linked(11, "CLOSED", "COMPLETED")] })], admitted: {}, merge: approvalGates, baseBranch: "dev",
    pulls: { 1: [pullC({ base: replayBranch })], 11: [topP({ state: "MERGED", branch: replayBranch })] }, runs,
  }, [openedC({ createdAt: "2026-10-26T08:00:00Z", reviews: [], comments: [signed] as never })]);
  assert.deepEqual(flowStep(replay()), restack);
  assert.deepEqual(flowStep(replay([posted1], { IC_restack: "running" })), retarget);
});

test("acceptance 6: P closed without a merge gives the closed-stack question for a derived stack", async () => {
  const { flowStep } = await flow();
  const step = flowStep(derived([topP({ state: "CLOSED" })]));
  assert.ok("action" in step && step.action.type === "Question" && step.action.operationId === "stack@example/one#30", JSON.stringify(step));
});

test("acceptance 7: an open pull request whose base is not the base branch and is on no stack that YADA knows asks the owner, and does not wait for an approval", async () => {
  const { flowStep } = await flow();
  const step = flowStep(derived([topP()], {}, [], pullC({ base: "feature-x" })));
  assert.ok("action" in step && step.action.type === "Question" && step.action.kind === "failed", JSON.stringify(step));
  assert.ok(step.action.body.includes(`PR ${prUrl(40)} targets feature-x, not dev, and is not on a stack that YADA knows.`), step.action.body);
  // The base branch, or a base that the read does not give: the pull request path as today.
  assert.deepEqual(flowStep(derived([topP()], {}, [], pullC({ base: "dev" }))), { waits: `PR ${prUrl(40)} has no approving review of its head ${head12}.` });
  assert.deepEqual(flowStep(derived([topP()], {}, [], pullC({ base: undefined }))), { waits: `PR ${prUrl(40)} has no approving review of its head ${head12}.` });
});

test("acceptance 10 and 11: an open brief pull request opened before the admission, without a Reviewer event since it and without a review of its head, gets YADA's @review", async () => {
  const { flowStep } = await flow();
  const early = { id: "PRC_early", url: `${prUrl(10)}#PRC_early`, body: "@review\n🔨 **Worker**", createdAt: "2026-10-26T08:30:00Z", author: "example-author[bot]" };
  const before = (extra: Partial<EventPullRequest> = {}, changes: Record<string, unknown> = {}) =>
    briefed([], { pulls: { 1: [pull(10, 1)] }, ...changes }, [opened(10, 1, { createdAt: "2026-10-26T08:00:00Z", comments: [early] as never, ...extra })]);
  const key = `review@adopt-${head.slice(0, 8)}`;
  const adopt = { action: { type: "Command", role: "Reviewer", key, body: `@review\n🤖 **YADA**\n\n${marker(key)}`, pullRequest: { number: 10, id: "PR_10" } } };
  assert.deepEqual(flowStep(before()), adopt);
  // A review of an older head does not count; a review of the head does.
  assert.deepEqual(flowStep(before({ reviews: [review("PRR_old", "2026-10-26T08:40:00Z", "approved", "9".repeat(40))] as never })), adopt);
  const reviewed = flowStep(before({ reviews: [review("PRR_new", "2026-10-26T08:40:00Z", "changes-requested")] as never }));
  assert.ok(!("action" in reviewed && reviewed.action.type === "Command" && reviewed.action.key === key), JSON.stringify(reviewed));
  // Acceptance 11: a Reviewer event of the pull request since the admission: the pull request path as today.
  const since = { ...early, id: "PRC_since", url: `${prUrl(10)}#PRC_since`, body: `@review\n🤖 **YADA**\n\n${marker(key)}`, createdAt: "2026-10-26T09:30:00Z" };
  assert.deepEqual(flowStep(before({ comments: [early, since] as never }, { runs: { PRC_since: "running" } })), { waits: `The Reviewer run of ${prUrl(10)}#PRC_since runs.` });
  // A pull request opened after the admission keeps today's path.
  assert.deepEqual(flowStep(briefed([], { pulls: { 1: [pull(10, 1)] } }, [opened(10, 1, { reviews: [review("PRR_old", "2026-10-26T11:40:00Z", "approved", "9".repeat(40))] as never })])),
    { waits: `PR ${prUrl(10)} has no approving review of its head ${head}.` });
});

// The review of a rebuilt head: a restack pushes a new head to an open stacked pull request, and its Worker posts the stacked comment on
// the issue, not @review on the pull request. YADA then posts one @review for that head. The fixtures are anonymous: a sub-issue #12 on
// its blocker #11, and a top-level issue #1 on its blocker #11.
const rebuilt = "d".repeat(40);
const rebuiltAgain = "7".repeat(40);
const restackKey = (at: string) => `review@restack-${at}`;
const restackBody = (at: string, comment: string, pr = 40) =>
  `@review\n🤖 **YADA**\n\nRESTACK: the Worker rebuilt PR ${prUrl(pr)} at head ${at} in ${comment}. Review this head: a review of an earlier head does not count.\n\n${marker(restackKey(at))}`;
const restackRequest = (at: string, comment: string, pr = 40) =>
  ({ action: { type: "Command", role: "Reviewer", key: restackKey(at), body: restackBody(at, comment, pr), pullRequest: { number: pr, id: `PR_${pr}` } } });
const stackedAt = (id: string, at: string, branch: string, pushed: string, base: string) =>
  posted(id, "example-author[bot]", at, `🔨 **Worker**\n[paseo-worker:stacked]\nBranch: ${branch}\nHead: ${pushed}\nBase: ${base}`);
// YADA's @review on pull request 40, and a review of the Reviewer of a head of it.
const reviewOn40 = (id: string, at: string, key: string) =>
  ({ id, url: `${prUrl(40)}#${id}`, body: `@review\n🤖 **YADA**\n\n${marker(key)}`, createdAt: at, author: "example-author[bot]" });
const verdict40 = (id: string, at: string, verdict: string, reviewed: string) => ({ ...review(id, at, verdict, reviewed), url: `${prUrl(40)}#${id}` });
const withRuns = <T extends { runs: Record<string, unknown> }>(facts: T, runs: Record<string, string>): T => ({ ...facts, runs: { ...facts.runs, ...runs } });
const requested = (step: unknown) => typeof step === "object" && step !== null && "action" in step
  && (step as { action: { type: string; key?: string } }).action.type === "Command" && /^review@restack-/.test((step as { action: { key: string } }).action.key);

test("a sub-issue's restack to a new head gets one @review of that head: an approval or CI of the old head does not count", async () => {
  const { flowStep } = await flow();
  const restack = workerOn12(`worker@stack-${headB2}`, [`Stack: PR ${prUrl(30)} of #11 at ${headB2}. Your branch ${branch12} is on ${headB}.`]);
  const restacked = posted("IC_r12", "example-author[bot]", "2026-10-26T12:10:00Z", restack.action.body);
  const out = stackedAt("IC_stacked2", "2026-10-26T12:30:00Z", branch12, rebuilt, headB2);
  const c = (comments: readonly Posted[], prs: { reviews?: readonly unknown[]; comments?: readonly unknown[] } = {}, own: Partial<Pull> = {}, changes: Record<string, unknown> = {}) =>
    stackedChild([atCommand, restacked, ...comments], { pulls: { 12: [pull40({ head: rebuilt, ...own })], 11: [pullB({ head: headB2 })] }, admitted: { 11: admittedB({ PRC_fix: "ended" }, true) }, ...changes },
      [opened(40, 2, { body: body40, branch: branch12, reviews: (prs.reviews ?? [approved40()]) as never, comments: (prs.comments ?? []) as never })]);
  const request = restackRequest(rebuilt, url("IC_stacked2"));
  // The old head's approval and the new head: one request, and the same facts give the same request after a restart.
  assert.deepEqual(flowStep(c([out])), request);
  assert.deepEqual(flowStep(c([out])), request);
  assert.deepEqual(flowStep(c([out], { reviews: [] })), request);
  // A push alone is no request: without the restack's stacked comment, its run decides.
  const unconfirmed = flowStep(c([]));
  assert.ok(!requested(unconfirmed) && "action" in unconfirmed && unconfirmed.action.type === "Question", JSON.stringify(unconfirmed));
  // The read still shows an older head, or a head that the stacked comment does not name, or another branch: no request for a head
  // that the Worker did not push.
  assert.deepEqual(flowStep(c([out], { reviews: [staleApproval40()] }, { head: head12 })), { waits: `PR ${prUrl(40)} has no approving review of its head ${head12}.` });
  assert.deepEqual(flowStep(c([stackedAt("IC_stacked2", "2026-10-26T12:30:00Z", "yada/issue-12-other", rebuilt, headB2)])),
    { waits: `PR ${prUrl(40)} has no approving review of its head ${rebuilt}.` });
  // The request is posted, and its acknowledgement was lost: the next pass reads it as a Reviewer event of the pull request. It waits,
  // runs, or ended: no second request.
  const key = restackKey(rebuilt);
  const asked = reviewOn40("PRC_rv", "2026-10-26T12:35:00Z", key);
  assert.deepEqual(flowStep(withRuns(c([out], { comments: [asked] }), { PRC_rv: "waiting" })), { waits: `The Reviewer run of ${prUrl(40)}#PRC_rv has not started yet.` });
  assert.deepEqual(flowStep(withRuns(c([out], { comments: [asked] }), { PRC_rv: "running" })), { waits: `The Reviewer run of ${prUrl(40)}#PRC_rv runs.` });
  const silent = flowStep(c([out], { comments: [asked] }));
  assert.ok(!requested(silent) && "action" in silent && silent.action.type === "Question", JSON.stringify(silent));
  // A Reviewer event that another author started after the stacked comment is the same round: no request.
  const owners = { ...asked, id: "PRC_own", url: `${prUrl(40)}#PRC_own`, body: "@review", author: "alice" };
  assert.deepEqual(flowStep(withRuns(c([out], { comments: [owners] }), { PRC_own: "running" })), { waits: `The Reviewer run of ${prUrl(40)}#PRC_own runs.` });
  // The Reviewer approved the new head: the merge rule reads the checks of that head only. A check that has a result only on the old
  // head has no result here.
  const approved = verdict40("PRR_new", "2026-10-26T12:50:00Z", "approved", rebuilt);
  assert.deepEqual(flowStep(c([out], { comments: [asked], reviews: [approved40(), approved] }, { checks: [paseoReview] })),
    { waits: `Check pr-checks has no result on ${rebuilt}.` });
  assert.ok(!requested(flowStep(c([out], { comments: [asked], reviews: [approved40(), approved] }))));
  // A review of the new head that an earlier Reviewer round gave, before the stacked comment: the head has its review, so no request.
  assert.ok(!requested(flowStep(c([out], { reviews: [verdict40("PRR_early", "2026-10-26T12:20:00Z", "changes-requested", rebuilt)] }))));
});

test("each rebuilt head gets its own one @review, and a base change at the same head gets none", async () => {
  const { flowStep } = await flow();
  const restack = (id: string, at: string, to: string, from: string) =>
    posted(id, "example-author[bot]", at, workerOn12(`worker@stack-${to}`, [`Stack: PR ${prUrl(30)} of #11 at ${to}. Your branch ${branch12} is on ${from}.`]).action.body);
  const first = [restack("IC_r12", "2026-10-26T12:10:00Z", headB2, headB), stackedAt("IC_stacked2", "2026-10-26T12:30:00Z", branch12, rebuilt, headB2)];
  const askedFirst = reviewOn40("PRC_rv", "2026-10-26T12:35:00Z", restackKey(rebuilt));
  const approvedFirst = verdict40("PRR_new", "2026-10-26T12:50:00Z", "approved", rebuilt);
  const third = "f".repeat(40);
  const second = [restack("IC_r13", "2026-10-26T13:10:00Z", third, headB2), stackedAt("IC_stacked3", "2026-10-26T13:30:00Z", branch12, rebuiltAgain, third)];
  const c = (comments: readonly Posted[], at: string, pulls11: readonly Pull[], own: Partial<Pull> = {}, reviews: readonly unknown[] = [approved40(), approvedFirst], prComments: readonly unknown[] = [askedFirst]) =>
    stackedChild([atCommand, ...comments], { pulls: { 12: [pull40({ head: at, ...own })], 11: pulls11 }, admitted: { 11: admittedB({ PRC_fix: "ended" }, true) } },
      [opened(40, 2, { body: body40, branch: branch12, reviews: reviews as never, comments: prComments as never })]);
  // The head changes again: the second restack's head gets its own request, also after the first head's request and approval.
  assert.deepEqual(flowStep(c([...first, ...second], rebuiltAgain, [pullB({ head: third })])), restackRequest(rebuiltAgain, url("IC_stacked3")));
  const askedSecond = reviewOn40("PRC_rv2", "2026-10-26T13:35:00Z", restackKey(rebuiltAgain));
  assert.deepEqual(flowStep(withRuns(c([...first, ...second], rebuiltAgain, [pullB({ head: third })], {}, undefined, [askedFirst, askedSecond]), { PRC_rv2: "running" })),
    { waits: `The Reviewer run of ${prUrl(40)}#PRC_rv2 runs.` });
  // P merged: the retarget changes only the base. The head keeps its request and its approval, and gets no second request.
  const merged = [pullB({ head: headB2, state: "MERGED" })];
  assert.deepEqual(flowStep(c(first, rebuilt, merged)), { action: { type: "Retarget", pullRequest: { id: "PR_40", number: 40, url: prUrl(40) }, base: "main" } });
  const onMain = flowStep(c(first, rebuilt, merged, { base: "main" }));
  assert.ok(!requested(onMain), JSON.stringify(onMain));
  assert.deepEqual(onMain, { action: { type: "Merge", pullRequest: { id: "PR_40", number: 40, url: prUrl(40), head: rebuilt } } });
  // The retarget came before the request: the head gets its one request on the new base.
  assert.deepEqual(flowStep(c(first, rebuilt, merged, { base: "main" }, [approved40()], [])), restackRequest(rebuilt, url("IC_stacked2")));
});

test("a top-level issue's restack gets one ordinary @review of each rebuilt head, also while P is open, and its merge still waits for P; a retarget without a push gets none", async () => {
  const { flowStep } = await flow();
  const merged = [topP({ state: "MERGED" })];
  const restack = workerOf("worker@stack-merged-30", [], [...issueBrief, `Stack: PR ${prUrl(30)} of #11 merged. Your branch ${branchC} is on ${headB}.`]);
  const posted1 = posted("IC_restack", "example-author[bot]", "2026-10-26T11:30:00Z", restack.action.body);
  const done = stackedAt("IC_done", "2026-10-26T11:45:00Z", branchC, rebuilt, "f".repeat(40));
  // Retarget and push: the base is the base branch, and the head is the one of the stacked comment.
  const pushed = pullC({ base: "dev", head: rebuilt });
  assert.deepEqual(flowStep(derived(merged, {}, [posted1, done], pushed)), restackRequest(rebuilt, url("IC_done")));
  // Retarget without the push yet: the same head as before, so no request; the restack command decides.
  const start = posted("IC_w1", "example-author[bot]", "2026-10-26T10:00:00Z", stackedStart.action.body);
  assert.deepEqual(flowStep(derived(merged, {}, [start], pullC({ base: "dev" }))), restack);
  // Push without the retarget yet, on YADA's own Stack line: the retarget comes first, and the request after it.
  assert.deepEqual(flowStep(derived(merged, {}, [start, posted1, done], pullC({ head: rebuilt }))),
    { action: { type: "Retarget", pullRequest: { id: "PR_40", number: 40, url: prUrl(40) }, base: "dev" } });
  // A restack on a new head of P while P is open: one ordinary @review of the rebuilt head. Its approval does not merge: the merge waits
  // for P, and no other gate changes.
  const openRestack = posted("IC_open", "example-author[bot]", "2026-10-26T11:30:00Z",
    workerOf(`worker@stack-${headB2}`, [], [...issueBrief, `Stack: PR ${prUrl(30)} of #11 at ${headB2}. Your branch ${branchC} is on ${headB}.`]).action.body);
  const openDone = stackedAt("IC_done", "2026-10-26T11:45:00Z", branchC, rebuilt, headB2);
  const openFacts = (extra: Partial<EventPullRequest> = {}, c: Pull = pullC({ head: rebuilt })) =>
    briefed([start, openRestack, openDone], { ...topStacked(), pulls: { 1: [c], 11: [topP({ head: headB2 })] } }, [openedC(extra)]);
  assert.deepEqual(flowStep(openFacts()), restackRequest(rebuilt, url("IC_done")));
  const asked = reviewOn40("PRC_rv", "2026-10-26T11:50:00Z", restackKey(rebuilt));
  assert.deepEqual(flowStep(withRuns(openFacts({ comments: [asked] as never }), { PRC_rv: "running" })), { waits: `The Reviewer run of ${prUrl(40)}#PRC_rv runs.` });
  const approved = verdict40("PRR_new", "2026-10-26T12:00:00Z", "approved", rebuilt);
  assert.deepEqual(flowStep(openFacts({ comments: [asked] as never, reviews: [staleApproval40(), approved] as never })),
    { waits: `PR ${prUrl(40)} is stacked on PR ${prUrl(30)} of #11, which has not merged.` });
  // P merges, and the restack after it gives another head: that head gets its own request.
  const mergedRestack = posted("IC_restack", "example-author[bot]", "2026-10-26T12:30:00Z",
    workerOf("worker@stack-merged-30", [], [...issueBrief, `Stack: PR ${prUrl(30)} of #11 merged. Your branch ${branchC} is on ${headB2}.`]).action.body);
  const mergedDone = stackedAt("IC_done2", "2026-10-26T12:45:00Z", branchC, rebuiltAgain, "f".repeat(40));
  const later = briefed([start, openRestack, openDone, mergedRestack, mergedDone],
    { ...topStacked(), pulls: { 1: [pullC({ head: rebuiltAgain, base: "dev" })], 11: [topP({ head: headB2, state: "MERGED" })] } },
    [openedC({ comments: [asked] as never, reviews: [staleApproval40(), approved] as never })]);
  assert.deepEqual(flowStep(later), restackRequest(rebuiltAgain, url("IC_done2")));
});

test("the request of a rebuilt head is scoped to that head: its key holds the full head, and a later request or verdict of another head is no review of it", async () => {
  const { flowStep } = await flow();
  const a = "01234567" + "1".repeat(32), b = "01234567" + "2".repeat(32);
  const restack = posted("IC_r12", "example-author[bot]", "2026-10-26T12:10:00Z",
    workerOn12(`worker@stack-${headB2}`, [`Stack: PR ${prUrl(30)} of #11 at ${headB2}. Your branch ${branch12} is on ${headB}.`]).action.body);
  const c = (at: string, comments: readonly unknown[] = [], reviews: readonly unknown[] = [approved40()]) =>
    stackedChild([atCommand, restack, stackedAt("IC_ready", "2026-10-26T12:30:00Z", branch12, at, headB2)],
      { pulls: { 12: [pull40({ head: at })], 11: [pullB({ head: headB2 })] }, admitted: { 11: admittedB({ PRC_fix: "ended" }, true) } },
      [opened(40, 2, { body: body40, branch: branch12, reviews: reviews as never, comments: comments as never })]);
  // Two heads with the same first 8 characters get two keys, so the comment posts do not take B's request for A's.
  assert.deepEqual(flowStep(c(a)), restackRequest(a, url("IC_ready")));
  assert.deepEqual(flowStep(c(b)), restackRequest(b, url("IC_ready")));
  assert.notEqual(restackKey(a), restackKey(b));
  // A's request arrives after B's stacked comment. While it runs, it waits. Once its round ended with a verdict on A, B gets its request.
  const late = reviewOn40("PRC_old", "2026-10-26T12:31:00Z", restackKey(a));
  const onA = verdict40("PRR_late", "2026-10-26T12:33:00Z", "approved", a);
  assert.deepEqual(flowStep(withRuns(c(b, [late]), { PRC_old: "running" })), { waits: `The Reviewer run of ${prUrl(40)}#PRC_old runs.` });
  assert.deepEqual(flowStep(c(b, [late], [approved40(), onA])), restackRequest(b, url("IC_ready")));
  // A's request ended without a verdict: it names A, so B still gets its request.
  assert.deepEqual(flowStep(c(b, [late])), restackRequest(b, url("IC_ready")));
  // A mergeStep @review keyed by A's first 8 characters is ambiguous with B: the pull request path decides, and no request.
  const short = reviewOn40("PRC_short", "2026-10-26T12:31:00Z", `review@${a.slice(0, 8)}`);
  assert.ok(!requested(flowStep(c(b, [short]))));
  // An owner's unkeyed @review whose round ended with a verdict only on A: B gets its request. Without a verdict, today's question.
  const owners = { ...late, id: "PRC_own", url: `${prUrl(40)}#PRC_own`, body: "@review", author: "alice" };
  assert.deepEqual(flowStep(c(b, [owners], [approved40(), onA])), restackRequest(b, url("IC_ready")));
  const silent = flowStep(c(b, [owners]));
  assert.ok(!requested(silent) && "action" in silent && silent.action.type === "Question", JSON.stringify(silent));
  // A round that ended with a verdict on B, a manual or blocked outcome of B, and B's own request whose acknowledgement was lost: the pull
  // request path, no second request.
  const onB = verdict40("PRR_b", "2026-10-26T12:33:00Z", "manual", b);
  const manual = flowStep(c(b, [owners], [approved40(), onB]));
  assert.ok(!requested(manual) && "action" in manual && manual.action.type === "Question", JSON.stringify(manual));
  const own = reviewOn40("PRC_b", "2026-10-26T12:35:00Z", restackKey(b));
  assert.deepEqual(flowStep(withRuns(c(b, [late, own], [approved40(), onA]), { PRC_b: "waiting" })), { waits: `The Reviewer run of ${prUrl(40)}#PRC_b has not started yet.` });
  const ended = flowStep(c(b, [late, own], [approved40(), onA]));
  assert.ok(!requested(ended) && "action" in ended && ended.action.type === "Question", JSON.stringify(ended));
});

test("the head of an event after a rebuilt head's stacked comment follows a precedence: a full key, a short key of another head, its authenticated review, else unknown", async () => {
  const { flowStep } = await flow();
  const a = "01234567" + "1".repeat(32), b = "01234567" + "2".repeat(32);
  const restack = posted("IC_r12", "example-author[bot]", "2026-10-26T12:10:00Z",
    workerOn12(`worker@stack-${headB2}`, [`Stack: PR ${prUrl(30)} of #11 at ${headB2}. Your branch ${branch12} is on ${headB}.`]).action.body);
  const c = (comments: readonly unknown[] = [], reviews: readonly unknown[] = [approved40()]) =>
    stackedChild([atCommand, restack, stackedAt("IC_ready", "2026-10-26T12:30:00Z", branch12, b, headB2)],
      { pulls: { 12: [pull40({ head: b })], 11: [pullB({ head: headB2 })] }, admitted: { 11: admittedB({ PRC_fix: "ended" }, true) } },
      [opened(40, 2, { body: body40, branch: branch12, reviews: reviews as never, comments: comments as never })]);
  const request = restackRequest(b, url("IC_ready"));
  const late = reviewOn40("PRC_old", "2026-10-26T12:31:00Z", restackKey(a));
  // A late verdict that requests changes on A is also a Fixer event. Its own review names A: once the Fixer run ended, B gets its
  // request. While that run is active, it waits.
  const changeOnA = verdict40("PRR_change", "2026-10-26T12:33:00Z", "changes-requested", a);
  assert.deepEqual(flowStep(c([late], [approved40(), changeOnA])), request);
  assert.deepEqual(flowStep(withRuns(c([late], [approved40(), changeOnA]), { PRR_change: "running" })), { waits: `The Fixer run of ${prUrl(40)}#PRR_change runs.` });
  // The same verdict on B is a review of B: the pull request path, as for any changes request.
  assert.ok(!requested(flowStep(c([late], [approved40(), verdict40("PRR_change", "2026-10-26T12:33:00Z", "changes-requested", b)]))));
  // An @fix comment names no head: unknown, so the pull request path decides.
  const fix = { id: "PRC_fix40", url: `${prUrl(40)}#PRC_fix40`, body: "@fix", createdAt: "2026-10-26T12:31:00Z", author: "alice" };
  assert.ok(!requested(flowStep(c([fix]))));
  // A short key that A and B share is no identity. Its round's full verdict on A, without one on B, is: B gets its request. Without a
  // verdict it stays unknown, and a verdict on B is a review of B.
  const short = reviewOn40("PRC_short", "2026-10-26T12:31:00Z", `review@${a.slice(0, 8)}`);
  assert.deepEqual(flowStep(c([short], [approved40(), verdict40("PRR_A", "2026-10-26T12:33:00Z", "approved", a)])), request);
  assert.ok(!requested(flowStep(c([short]))));
  assert.ok(!requested(flowStep(c([short], [approved40(), verdict40("PRR_B", "2026-10-26T12:33:00Z", "manual", b)]))));
  // A full key of B wins over a later verdict on A: its own run decides.
  const own = reviewOn40("PRC_b", "2026-10-26T12:31:00Z", restackKey(b));
  assert.ok(!requested(flowStep(c([own], [approved40(), verdict40("PRR_A", "2026-10-26T12:33:00Z", "approved", a)]))));
});
