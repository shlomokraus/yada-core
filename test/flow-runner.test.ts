import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { WriteMode } from "../src/dispatch-runner.ts";
import { belongsTo, roleEvents } from "../src/events.ts";
import type { RoleFacts } from "../src/events.ts";
import { admissionComments } from "../src/admission.ts";
import { planGateQuestions, specQuestions } from "../src/hub-judgments.ts";
import { hubRuleset, judgmentBody, judgmentId } from "../src/judgment.ts";
import type { CreationReceipt } from "../src/paseo.ts";
import { questionId } from "../src/questions.ts";
import { derivedAgentId } from "../src/request.ts";
import { roleKey } from "../src/role-start.ts";
import { clonedRepository } from "./git-repository.ts";
import type { DispatchConfiguration, ProjectConfiguration, ReadyState } from "../src/startup.ts";

import { runner, dryRun, repository, author, reviewer, role, rule, logins, admittedAt, configuration, admitted, statusField, ready, readyOn, world, decisions, specBody, planBody, twoSubtasks, marker, issueBrief, delivering } from "./flow-fixture.ts";

test("pass by pass, one write each, the flow takes an issue from admission to @worker ST-1, and a pass whose newest command has not started writes nothing", async (t) => {
  const { hubFlow, reportFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const pass = async (waiting: string[] = [], mode: WriteMode = "send") => {
    const { hub, reads } = github.hubReads([1], waiting);
    return hubFlow({
      configuration: settings, ready: readyOn(github.cards, 1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode,
    });
  };
  const report = async (waiting: string[] = []) => (await pass(waiting)).issues[0].report;
  const posted = () => github.comments[1].at(-1)!;

  // The route: @pm.
  const route = "pm@admission-2026-10-26T09:00:00Z";
  assert.deepEqual(await report(), { write: "command", id: route, result: "posted", url: posted().url });
  assert.equal(posted().body, `@pm\n🤖 **YADA**\n\n${issueBrief()}\n\n${marker(route)}`);
  // The command is posted, and the hub has not started its agent yet: nothing to write.
  const pm = posted().id;
  assert.deepEqual(await report([pm]), { write: null, reason: `The Product run of ${posted().url} has not started yet.` });
  assert.equal(github.comments[1].length, 1);

  // The PM's spec, and its run ended: the spec is judged once and the judgment recorded.
  github.add(1, "IC_spec", "example-reviewer", true, specBody);
  const productKey = roleKey(repository, "Product", pm);
  const judgment = await report();
  assert.equal(api.requests.length, 1);
  assert.deepEqual(api.requests[0].questions.map((question: { name: string }) => question.name), specQuestions.map((question) => question.name));
  assert.deepEqual(judgment, { write: "judgment", id: judgmentId(productKey, hubRuleset), result: "posted", url: posted().url });
  assert.match(posted().body, /^<!-- yada-judgment:v1 /);
  // Judged but not acted on: the next pass adds the label, and calls nothing.
  assert.deepEqual(await report(), { write: "label", id: "agent:spec-approved", result: "added" });
  assert.equal(api.requests.length, 1);
  assert.deepEqual(github.labels[1].map(({ label, login }) => [label, login]), [["agent:spec-approved", "example-author"]]);
  // The label without its command: the next pass posts @architect with the relay of the owner's rule.
  const judgmentUrl = judgment.url;
  assert.deepEqual(await report(), { write: "command", id: "architect@spec-r1", result: "posted", url: posted().url });
  assert.equal(posted().body, [
    "@architect", "🤖 **YADA**", "",
    `YADA added the label agent:spec-approved for spec revision 1 (https://github.test/issues/1#IC_spec): the Decisions API approved it in ${judgmentUrl}, under alice's standing decision of 2026-10-20T09:00:00Z:`,
    "", "> YADA may approve a spec or a plan for me when the Decisions API approves every answer.", "", "Brief: the approved spec revision 1, https://github.test/issues/1#IC_spec.", "",
    marker("architect@spec-r1"),
  ].join("\n"));
  const architect = posted().id;
  assert.deepEqual(await report([architect]), { write: null, reason: `The Architect run of ${posted().url} has not started yet.` });

  // The plan, judged, labeled, and then @worker ST-1 for its one subtask.
  github.add(1, "issuecomment-4002", "example-reviewer", true, planBody);
  const architectKey = roleKey(repository, "Architect", architect);
  assert.deepEqual(await report(), { write: "judgment", id: judgmentId(architectKey, "yada.judgment.v4"), result: "posted", url: posted().url });
  assert.deepEqual(api.requests[1].questions.map((question: { name: string }) => question.name), planGateQuestions.map((question) => question.name));
  const planJudgment = posted().url;
  assert.deepEqual(await report(), { write: "label", id: "agent:approved", result: "added" });
  assert.deepEqual(await report(), { write: "command", id: "worker-ST-1@plan-r1", result: "posted", url: posted().url });
  assert.ok(posted().body.startsWith(`@worker ST-1\n🤖 **YADA**\n\nYADA added the label agent:approved for plan revision 1 (https://github.test/issues/1#issuecomment-4002): the Decisions API approved it in ${planJudgment}, `));
  const worker = posted().id;
  const end = await report([worker]);
  assert.deepEqual(end, { write: null, reason: `ST-1: The Worker run of ${posted().url} has not started yet.` });
  // Each pass made one write: three commands, two judgments, and two labels. The API was called twice.
  assert.equal(github.operations.filter((name) => name === "AddComment").length, 5);
  assert.equal(github.operations.filter((name) => name === "AddLabel").length, 2);
  assert.equal(api.requests.length, 2);
  // The card went to In work with the first command, and stays there while a command waits or a run runs.
  assert.deepEqual(github.operations.filter((name) => name === "MoveCard").length, 1);
  assert.equal(github.cards[1], "In work");

  // The printed state of the pass gets each issue's flow field.
  const last = await pass([worker]);
  assert.deepEqual(reportFlow({ phase: "Ready", projectName: "one", issues: [{ issue: 1, checkpoint: "Hub", events: [] }] }, last),
    { phase: "Ready", projectName: "one", issues: [{ issue: 1, checkpoint: "Hub", events: [], flow: end }] });
});

test("the flow takes the issue's comments from the hub pass's read and its label events from the board read, and reads them itself only when they are unknown", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const pass = async (mode: WriteMode = "send", known: { comments?: boolean; labels?: boolean; current?: string[] | null } = {}) => {
    const { hub, reads } = github.hubReads([1]);
    const items = github.items().map((item) => known.labels === false ? { ...item, labelChanges: null } : item)
      .map((item) => known.current === undefined ? item : { ...item, labels: known.current });
    const given = known.comments === false ? { ...reads, comments: { 1: null } } : reads;
    const before = github.operations.length;
    const flow = await hubFlow({
      configuration: settings, ready: readyOn(github.cards, 1), hub: hub as never, reads: given as never, github: connection, decisions: api.connection, mode, items,
    });
    const made = github.operations.slice(before);
    return { report: flow.issues[0].report, comments: made.filter((name) => name === "Comments").length, labels: made.filter((name) => name === "LabelEvents").length };
  };
  // The route, the judgment of the spec, and its label: each post reads the comments once, fresh, and nothing else reads them.
  assert.deepEqual((await pass()).report.write, "command");
  github.add(1, "IC_spec", "example-reviewer", true, specBody);
  assert.deepEqual(await pass(), { report: { write: "judgment", id: judgmentId(roleKey(repository, "Product", github.comments[1][0].id), hubRuleset), result: "posted", url: github.comments[1].at(-1)!.url }, comments: 1, labels: 0 });
  assert.deepEqual(await pass(), { report: { write: "label", id: "agent:spec-approved", result: "added" }, comments: 0, labels: 0 });
  // The board read shows the label: the next command follows without a read of the label events.
  const known = await pass("plan");
  assert.deepEqual([known.report.write, known.report.id, known.labels], ["command", "architect@spec-r1", 0]);
  // Unknown comments and label events give the same write after a read of each.
  const unknown = await pass("plan", { comments: false, labels: false });
  assert.deepEqual(unknown, { ...known, comments: known.comments + 1, labels: 1 });
  // The board read shows the label's event, but not the label: the flow takes the board's current labels, and adds the label again.
  const removed = await pass("plan", { current: [] });
  assert.deepEqual([removed.report.write, removed.report.id, removed.labels], ["label", "agent:spec-approved", 0]);
  // Current labels that the board read does not know come from one read with the label events.
  const read = await pass("plan", { current: null });
  assert.deepEqual([read.report.write, read.report.id, read.labels], ["command", "architect@spec-r1", 1]);
});

test("a gate label that the board read shows without the event that added it comes from one read of the issue's label events (#488)", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  // old: the board read gives the label events without the newest ones, as GitHub can for a large read, but the current labels.
  const pass = async (old = 0, waiting: string[] = []) => {
    const { hub, reads } = github.hubReads([1], waiting);
    const items = github.items().map((item) => ({ ...item, labelChanges: item.labelChanges.slice(0, item.labelChanges.length - old) }));
    const before = github.operations.length;
    const flow = await hubFlow({
      configuration: settings, ready: readyOn(github.cards, 1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "send", items,
    });
    return { report: flow.issues[0].report!, labels: github.operations.slice(before).filter((name) => name === "LabelEvents").length };
  };
  assert.equal((await pass()).report.write, "command");
  github.add(1, "IC_spec", "example-reviewer", true, specBody);
  assert.equal((await pass()).report.write, "judgment");
  assert.deepEqual((await pass()).report, { write: "label", id: "agent:spec-approved", result: "added" });
  // The board read does not show the event of agent:spec-approved: one read of the label events gives it, and the Architect starts.
  const architect = await pass(1);
  assert.deepEqual([architect.report.write, architect.report.id, architect.labels], ["command", "architect@spec-r1", 1]);
  github.add(1, "issuecomment-4002", "example-reviewer", true, planBody);
  assert.equal((await pass()).report.write, "judgment");
  assert.deepEqual((await pass()).report, { write: "label", id: "agent:approved", result: "added" });
  // The board read shows neither newest event, as for example-org/widget-app#2113: one read of the label events, and the Worker starts.
  const worker = await pass(2);
  assert.deepEqual([worker.report.write, worker.report.id, worker.labels], ["command", "worker-ST-1@plan-r1", 1]);
  // The board read shows the events: the flow makes no extra read.
  const next = await pass(0, [github.comments[1].at(-1)!.id]);
  assert.deepEqual([next.report.write, next.labels], [null, 0]);
});

test("the flow takes a brief's issue text from the admission record and reads no issue text: an edit after the admission keeps the admitted body", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const pass = async (fetch: typeof globalThis.fetch = github.fetch, waiting: string[] = []) => {
    const { hub, reads } = github.hubReads([1], waiting);
    const connection = { url: "https://api.github.test/graphql", token: "token", fetch };
    return (await hubFlow({ configuration: settings, ready: ready(1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "send" })).issues[0].report;
  };
  const reads = () => github.operations.filter((name) => name === "Issue").length;
  // The body was edited after the admission, and its edit history would fail: the brief names the record's text.
  github.current[1] = { title: "Edited", body: "Edited body" };
  const broken = (async (url: string | URL | Request, init?: RequestInit) => /query Issue\(/.test(String(init?.body ?? ""))
    ? Response.json({ errors: [{ message: "Issue is unavailable." }] }) : github.fetch(url, init)) as typeof globalThis.fetch;
  const route = "pm@admission-2026-10-26T09:00:00Z";
  assert.deepEqual((await pass(broken)).write, "command");
  assert.equal(github.comments[1][0].body, `@pm\n🤖 **YADA**\n\n${issueBrief()}\n\n${marker(route)}`);
  assert.equal(reads(), 0);
  // The next pass waits for the run, and reads no issue text either.
  assert.deepEqual(await pass(github.fetch, [github.comments[1][0].id]), { write: null, reason: `The Product run of ${github.comments[1][0].url} has not started yet.` });
  assert.equal(reads(), 0);
});

test("the pass makes one Decisions API call: a second result waits, queued, and a call that fails permanently asks the owner at once", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  for (const issue of [1, 2]) {
    github.add(issue, `IC_pm_${issue}`, "alice", false, "@pm");
    github.add(issue, `IC_spec_${issue}`, "example-reviewer", true, specBody);
  }
  const refused = decisions(() => new Response("{}", { status: 422 }));
  const { hub, reads } = github.hubReads([1, 2]);
  const state = await hubFlow({ configuration: settings, ready: ready(1, 2), hub: hub as never, reads: reads as never, github: connection, decisions: refused.connection, mode: "send" });
  assert.equal(refused.requests.length, 1);
  const key = (issue: number) => roleKey(repository, "Product", `IC_pm_${issue}`);
  assert.deepEqual(state.issues.map((issue) => issue.report), [
    { write: "question", id: questionId(key(1), "review"), kind: "review", result: "posted", url: github.comments[1].at(-1)!.url },
    { write: "judgment", id: judgmentId(key(2), hubRuleset), result: "queued", reason: "The Decisions API judges one result per pass. This result waits for a later pass." },
  ]);
  assert.match(github.comments[1].at(-1)!.body, /^Judgment: unavailable\. The Decisions API /m);
  // A failure that a later pass can retry writes nothing, and fails the issue's flow.
  const unreachable = decisions(() => { throw new TypeError("fetch failed"); });
  const again = github.hubReads([2]);
  const retried = await hubFlow({
    configuration: settings, ready: ready(2), hub: again.hub as never, reads: again.reads as never, github: connection, decisions: unreachable.connection, mode: "send",
  });
  assert.deepEqual(retried.issues[0].report, { write: "judgment", id: judgmentId(key(2), hubRuleset), result: "failed", reason: "The Decisions API could not be reached." });
  assert.equal(unreachable.requests.length, 2);
  assert.equal(github.comments[2].length, 2);
});

test("a token of another login writes no label and calls nothing, and a failed comment read fails the issue's flow", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world("mallory");
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.add(1, "IC_pm", "alice", false, "@pm");
  github.add(1, "IC_spec", "example-reviewer", true, specBody);
  const api = decisions();
  const { hub, reads } = github.hubReads([1]);
  const state = await hubFlow({ configuration: settings, ready: ready(1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "send" });
  assert.deepEqual(state.issues[0].report, {
    write: "judgment", id: judgmentId(roleKey(repository, "Product", "IC_pm"), hubRuleset), result: "failed", reason: "GH_TOKEN acts as mallory, not dispatch.agentLogin example-author.",
  });
  assert.equal(api.requests.length, 0);

  const broken = { ...connection, fetch: (async () => Response.json({ errors: [{ message: "Comments are unavailable." }] })) as typeof fetch };
  const failed = await hubFlow({ configuration: settings, ready: ready(1), hub: hub as never, reads: reads as never, github: broken, decisions: api.connection, mode: "send" });
  assert.deepEqual(failed.issues[0].report, { write: null, result: "failed", reason: "Comments are unavailable." });
});

test("a dry run plans the label, the call, and the command without a write, and its report lists them as effects", async (t) => {
  const { hubFlow } = await runner();
  const { reportDryRun } = await dryRun();
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const api = decisions();
  // Issue 1 needs @pm, issue 2 its judgment, and issue 3 its label after an approving judgment.
  github.add(2, "IC_pm_2", "alice", false, "@pm");
  github.add(2, "IC_spec_2", "example-reviewer", true, specBody);
  github.add(3, "IC_pm_3", "alice", false, "@pm");
  github.add(3, "IC_spec_3", "example-reviewer", true, specBody);
  const key = (issue: number) => roleKey(repository, "Product", `IC_pm_${issue}`);
  const subject = { operationId: key(3), point: "Product" as const, resultUrl: "https://github.test/issues/3#IC_spec_3", digest: "", questions: specQuestions, ruleset: hubRuleset };
  const { createHash } = await import("node:crypto");
  const recorded = { ...subject, digest: `sha256:${createHash("sha256").update(specBody).digest("hex")}` };
  github.add(3, "IC_judgment_3", "example-author", true, judgmentBody({
    ...recorded, answers: Object.fromEntries(specQuestions.map(({ name }) => [name, { type: "predicate" as const, probability: name === "spec_has_mockups" ? 0.02 : 0.98 }])),
  }));
  const { hub, reads } = github.hubReads([1, 2, 3]);
  const state = await hubFlow({ configuration: settings, ready: ready(1, 2, 3), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "plan" });
  const route = "pm@admission-2026-10-26T09:00:00Z";
  assert.deepEqual(state.issues.map((issue) => issue.report), [
    { write: "command", id: route, result: "planned", url: null },
    { write: "judgment", id: judgmentId(key(2), hubRuleset), result: "planned" },
    { write: "label", id: "agent:spec-approved", result: "planned" },
  ]);
  assert.equal(api.requests.length, 0);
  assert.deepEqual(github.operations.filter((name) => name === "AddComment" || name === "AddLabel" || name === "LabelId"), []);
  const report = reportDryRun({
    state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: { ...hub, creation: null } as never, flow: state, archiving: null }, blocked: null,
  });
  assert.deepEqual(report.effects, [
    { kind: "decisions", issue: 2, role: "Product", operationId: key(2), judgmentId: judgmentId(key(2), hubRuleset), resultUrl: "https://github.test/issues/2#IC_spec_2", step: "judgment" },
    { kind: "label", issue: 3, label: "agent:spec-approved" },
    { kind: "command", issue: 1, role: "Product", key: route },
    // Issue 1's command moves its card to In work. The others have no run that waits or runs.
    { kind: "move", issue: 1, itemId: "PVTI_1", from: "Planned", to: "In work" },
  ]);
  assert.deepEqual(github.operations.filter((name) => name === "MoveCard"), []);
});

test("an admitted issue without its admission record gets the record, one comment for each pass, then its first command; a dry run plans the record without a write", async (t) => {
  const { hubFlow } = await runner();
  const { reportDryRun } = await dryRun();
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.unrecorded.add(1);
  // The issue's current text is 130,000 characters long: two parts, then the head, at the pass time of the hub pass.
  const body = "z".repeat(130_000);
  github.current[1] = { title: "One", body };
  const at = "2026-10-26T09:30:00Z";
  const pass = async (mode: WriteMode = "send") => {
    const { hub, reads } = github.hubReads([1]);
    return hubFlow({ configuration: settings, ready: ready(1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode });
  };
  const shown = admissionComments({ at, labels: [], title: "One", text: body });
  assert.equal(shown.length, 3);
  // A dry run plans the first part, with the pass time, and writes nothing.
  const planned = await pass("plan");
  assert.deepEqual(planned.issues[0].report, { write: "admission", id: shown[0].id, result: "planned", url: null });
  assert.deepEqual(reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: { ...github.hubReads([1]).hub, creation: null } as never, flow: planned, archiving: null }, blocked: null }).effects,
    [{ kind: "admission", issue: 1, id: shown[0].id, at }]);
  assert.deepEqual(github.operations.filter((name) => name === "AddComment" || name === "MoveCard"), []);
  // Each pass posts one comment of the record, and no command, judgment, or card move.
  for (const comment of shown) {
    const flow = await pass();
    assert.deepEqual(flow.issues[0].report, { write: "admission", id: comment.id, result: "posted", url: github.comments[1].at(-1)!.url });
    assert.equal(github.comments[1].at(-1)!.body, comment.body);
  }
  assert.equal(github.comments[1].length, 3);
  assert.deepEqual(github.operations.filter((name) => name === "MoveCard"), []);
  // With the record, the next pass posts the first command, keyed by the record's time, and none of the record again.
  const route = `pm@admission-${at}`;
  assert.deepEqual((await pass()).issues[0].report, { write: "command", id: route, result: "posted", url: github.comments[1].at(-1)!.url });
  assert.equal(github.comments[1].length, 4);
  assert.equal(api.requests.length, 0);
});

test("the comment stage never posts a command twice: a comment of the agent login with its marker on the last line exists", async () => {
  const { askingComment } = await import("../src/questions.ts");
  const { projectComments, stepComments } = await import("../src/comments.ts");
  const key = "architect@spec-r3";
  const comment = (body: string, author = "example-author") => ({
    id: "IC_1", url: "https://github.test/IC_1", body, author, editor: null, createdAt: "2026-10-26T10:00:00Z", lastEditedAt: null,
  });
  const body = `@architect\n🤖 **YADA**\n\n${marker(key)}`;
  assert.equal(askingComment([comment(`${body}\n\n`)], "example-author", "command", key)?.id, "IC_1");
  assert.equal(askingComment([comment(body, "alice")], "example-author", "command", key), null);
  assert.equal(askingComment([comment(`${marker(key)}\n@architect`)], "example-author", "command", key), null);
  assert.equal(askingComment([comment(body)], "example-author", "command", "architect@spec-r4"), null);
  const started = projectComments({ login: "example-author", posts: [{ issue: 1, subjectId: "I_1", field: "command", id: key, body, url: null }] });
  assert.deepEqual(stepComments(started.state, { type: "IssueCommentsRead", issue: 1, comments: [comment(body)] }).state.results,
    [{ issue: 1, field: "command", result: { id: key, url: "https://github.test/IC_1", result: "exists" } }]);
});

test("a later pass reports a failed creation as exists with its reason and exits with 0, and the flow's failed question carries the reason", async (t) => {
  const { hubFlow, reportFlow } = await runner();
  const { hubPass } = await import("../src/hub.ts");
  const { reportHub } = await import("../src/hub-runner.ts");
  const { exitStatus } = await import("../src/exit-status.ts");
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.add(1, "IC_pm", "alice", false, "@pm");
  const facts = { 1: github.hubReads([1]).reads.facts[1] };
  const events = roleEvents(facts[1], logins, admittedAt) as Exclude<ReturnType<typeof roleEvents>, string>;
  const key = roleKey(repository, "Product", "IC_pm");
  // The pass before created the agent, and Paseo refused it: that pass was StartFailed. This pass finds the failed receipt.
  const lookups = { [key]: { idempotencyKey: key, phase: "failed" as const, agentId: null, error: "Thinking option 'off' is not available", outcomeUnknown: false } };
  const now = "2026-10-26T09:30:00Z";
  const hub = { ...hubPass({ projectName: "one", repository, now, capacity: 1, issues: [{ issue: 1, events }], lookups, agents: [] }), now, creation: null };
  const reason = "Paseo creation failed: Thinking option 'off' is not available";
  const event = { role: "Product", eventId: "IC_pm", url: "https://github.test/issues/1#IC_pm", operationId: key, agentId: derivedAgentId(key), start: "exists", reason };
  assert.deepEqual(hub.issues, [{ issue: 1, checkpoint: "Hub", events: [event] }]);
  const flow = await hubFlow({
    configuration: settings, ready: ready(1), hub, reads: { facts, comments: {}, lookups, agents: [] }, github: connection, decisions: decisions().connection, mode: "send",
  });
  const question = github.comments[1].at(-1)!;
  assert.match(question.body, new RegExp(`^Question q-[0-9a-f]{16}: The Product run of https://github\\.test/issues/1#IC_pm did not start\\. ${reason}$`, "m"));
  const printed = reportFlow(reportHub(ready(1), hub), flow);
  // The question moves the card to Stuck.
  assert.deepEqual(printed.issues, [{
    issue: 1, checkpoint: "Hub", events: [event],
    flow: { write: "question", id: questionId(key, "failed"), kind: "failed", result: "posted", url: question.url },
    board: { from: "Planned", to: "Stuck", result: "moved" },
  }]);
  assert.equal(exitStatus(printed), 0);
});

test("an event whose brief's text is unknown asks one failed question with that reason, and a restart asks none again", async (t) => {
  const { hubFlow } = await runner();
  const { hubPass } = await import("../src/hub.ts");
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.add(1, "IC_pm", "alice", false, "@pm\n\nBrief: the approved spec revision 1, https://github.test/issues/1#IC_gone.");
  const facts = { 1: github.hubReads([1]).reads.facts[1] };
  const events = roleEvents(facts[1], logins, admittedAt) as Exclude<ReturnType<typeof roleEvents>, string>;
  const key = roleKey(repository, "Product", "IC_pm");
  const reason = "The brief's comment https://github.test/issues/1#IC_gone is not on issue #1, or its first version is unknown.";
  const lookups = { [key]: null };
  const now = "2026-10-26T09:30:00Z";
  // The hub pass found the brief's text unknown: the event waits with that reason.
  const hub = { ...hubPass({ projectName: "one", repository, now, capacity: 1, issues: [{ issue: 1, events }], lookups, agents: [], blocked: { [key]: reason } }), now, creation: null };
  const flow = () => hubFlow({ configuration: settings, ready: ready(1), hub, reads: { facts, comments: {}, lookups, agents: [] }, github: connection, decisions: decisions().connection, mode: "send" });
  const first = await flow();
  const question = github.comments[1].at(-1)!;
  assert.match(question.body, new RegExp(`^Question q-[0-9a-f]{16}: The Product run of https://github\\.test/issues/1#IC_pm did not start\\. ${reason.replace(/[.#]/g, "\\$&")}$`, "m"));
  assert.deepEqual(first.issues[0].report, { write: "question", id: questionId(key, "failed"), kind: "failed", result: "posted", url: question.url });
  // A restart reads the question and waits for its answer: no second question.
  const count = github.comments[1].length;
  const again = await flow();
  assert.equal(github.comments[1].length, count);
  assert.deepEqual(again.issues[0].report, { write: null, reason: `Question ${questionId(key, "failed")} waits for an answer: ${question.url}` });
});

test("pass by pass, a plan with one subtask goes from @worker ST-1 to its merged pull request, the Book check, the closure comment, the close as completed, and Done", async (t) => {
  const { github, pass, report, approve, reportFlow } = await delivering(t);
  const { splitClosureId } = await import("../src/questions.ts");
  const posted = () => github.comments[1].at(-1)!;
  // The delivery reads the issue's subtask pull requests, takes its state from the board read, and posts @worker ST-1. The card goes to In work.
  assert.deepEqual(await report(), { write: "command", id: "worker-ST-1@plan-r1", result: "posted", url: posted().url });
  assert.equal(posted().body, `@worker ST-1\n🤖 **YADA**\n\nBrief: ST-1 of the approved plan revision 1, https://github.test/issues/1#issuecomment-4002.\n\n${marker("worker-ST-1@plan-r1")}`);
  // The board read gives the issue's state.
  assert.deepEqual(github.operations.filter((name) => ["SubtaskPullRequests", "IssueState"].includes(name)), ["SubtaskPullRequests"]);
  assert.equal(github.cards[1], "In work");
  // A stop after the command, before its agent starts: the next pass waits and posts nothing.
  const worker = posted();
  assert.deepEqual(await report({ waiting: [worker.id] }), { write: null, reason: `ST-1: The Worker run of ${worker.url} has not started yet.` });
  // The Worker opened its pull request, and the Hub's rules started the Reviewer.
  github.open(10, 1);
  assert.deepEqual(await report({ running: ["PR_10"] }), { write: null, reason: "ST-1: The Reviewer run of https://github.test/pull/10 runs." });
  // The Reviewer approved the head, and every check succeeded: YADA merges the exact head, without a merge question.
  approve(10);
  assert.deepEqual(await report(), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.equal(github.pullOf(10).state, "MERGED");
  const merge = github.operations.indexOf("MergePullRequest");
  assert.deepEqual(github.variables[merge], { id: "PR_10", head: "a".repeat(40) });
  // Every subtask merged: the Book check, which finds no change to the Book's map, then the closure comment, the close as completed,
  // and the card in Done.
  const book = await report();
  assert.deepEqual([book.write, book.result], ["judgment", "posted"]);
  assert.match(posted().body, /\nYADA judged the merged pull requests of the approved plan https:\/\/github\.test\/issues\/1#issuecomment-4002 for the Book check: passed\.\n/);
  const id = splitClosureId(repository, 1, 4002);
  assert.deepEqual(await report(), { write: "closure", id, result: "posted", url: posted().url });
  assert.equal(posted().body, [
    `<!-- yada-closure:v1 {"id":"${id}","plan":"https://github.test/issues/1#issuecomment-4002"} -->`,
    "YADA closes this issue: every subtask of the approved plan https://github.test/issues/1#issuecomment-4002 has a merged pull request.",
    "", `- ST-1: PR https://github.test/pull/10 merged at head ${"a".repeat(40)}.`,
  ].join("\n"));
  assert.deepEqual(await report(), { write: "close", id: "#1", result: "closed" });
  assert.deepEqual(github.states[1], { state: "CLOSED", stateReason: "COMPLETED" });
  const done = await pass();
  assert.deepEqual(done.issues[0].report, { write: null, reason: "Issue #1 is closed as completed." });
  assert.equal(github.cards[1], "Done");
  assert.deepEqual(reportFlow({ phase: "Ready", projectName: "one", issues: [{ issue: 1, checkpoint: "Hub", events: [] }] }, done).issues[0].board,
    { from: "In work", to: "Done", result: "moved" });
  // One write per pass: one command, one merge, one judgment, one closure comment, and one close.
  assert.deepEqual(github.operations.filter((name) => ["AddComment", "MergePullRequest", "CloseIssueCompleted"].includes(name)),
    ["AddComment", "MergePullRequest", "AddComment", "AddComment", "CloseIssueCompleted"]);
});

// dispatch.humanMerge (Book chapter 22, "The human merge"): a person merges, and YADA posts one notice per head instead of its merge.
test("with dispatch.humanMerge a pass posts the notice for a human merge, moves the card to Stuck on a board without Waiting for domain review, merges nothing, and after a person's merge goes on to the closure", async (t) => {
  const { github, pass, report, approve } = await delivering(t, planBody, undefined, undefined, { humanMerge: true });
  const { reportDryRun } = await dryRun();
  const { mergeReadyNoticeId } = await import("../src/questions.ts");
  const posted = () => github.comments[1].at(-1)!;
  await pass();
  github.open(10, 1);
  approve(10);
  const id = mergeReadyNoticeId(repository, 1, 10, "a".repeat(40));
  // A dry run plans the notice and the card move, and writes nothing.
  const planned = await pass({ mode: "plan" });
  assert.deepEqual(planned.issues[0].report, { write: "notice", id, result: "planned", url: null });
  const effects = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: planned, archiving: null }, blocked: null }).effects;
  assert.deepEqual(effects.map((effect: { kind: string }) => effect.kind), ["notice", "move"]);
  assert.deepEqual(await report(), { write: "notice", id, result: "posted", url: posted().url });
  assert.match(posted().body, /is ready for a human review and merge: the Reviewer approved this head in https:\/\/github\.test\/pull\/10#review-1/);
  assert.equal(github.cards[1], "Stuck");
  // The next pass finds the notice and waits for the person.
  assert.deepEqual(await report(), { write: null, reason: `ST-1: PR https://github.test/pull/10 at head ${"a".repeat(40)} waits for a human review and merge: ${posted().url}` });
  assert.equal(github.operations.filter((name) => name === "MergePullRequest").length, 0);
  // A person merges the pull request: the flow goes on to the Book check, as after YADA's merge.
  github.pullOf(10).state = "MERGED";
  const book = await report();
  assert.deepEqual([book.write, book.result], ["judgment", "posted"]);
  assert.equal(github.operations.filter((name) => name === "MergePullRequest").length, 0);
});

// The column of a pull request that waits for the domain owners (#stack-prs): with the board's option "Waiting for domain review", the
// notice moves the card there and not to Stuck. A board without the option keeps Stuck, as the test above shows.
test("with dispatch.humanMerge and a board with Waiting for domain review, the notice moves the card there", async (t) => {
  statusField.options.splice(2, 0, { id: "o-Waiting for domain review", name: "Waiting for domain review" });
  t.after(() => { statusField.options.splice(2, 1); });
  const { github, pass, report, approve } = await delivering(t, planBody, undefined, undefined, { humanMerge: true });
  await pass();
  github.open(10, 1);
  approve(10);
  assert.equal((await report()).write, "notice");
  assert.equal(github.cards[1], "Waiting for domain review");
  // The next pass waits there.
  await report();
  assert.equal(github.cards[1], "Waiting for domain review");
});

// A card in Waiting for domain review stays admitted (#stack-prs): when the owners approve and GitHub shows the head clean, YADA merges it
// with mergeWhenClean, and the card goes on to Done.
test("a card in Waiting for domain review with an approved head that GitHub shows clean is merged with mergeWhenClean and goes to Done", async (t) => {
  statusField.options.splice(2, 0, { id: "o-Waiting for domain review", name: "Waiting for domain review" });
  t.after(() => { statusField.options.splice(2, 1); });
  const delivery = { requiredChecks: ["pr-checks"], reviewRounds: 3, trustedRequiredChecks: { "pr-checks": "github-actions" }, mergeWhenClean: "squash" };
  const { github, report } = await delivering(t, planBody, undefined, undefined, { humanMerge: true, delivery } as never);
  await report();
  github.open(10, 1);
  approve10();
  function approve10() {
    const pr = github.pullOf(10);
    pr.reviews.push({ id: "PRR_1", url: "https://github.test/pull/10#review-1", submittedAt: github.tick(), login: "example-reviewer",
      body: `🔍 **Reviewer**\n[paseo-review:approved]\n\n<!-- paseo-review:v1 round=1 head=${pr.head} verdict=approved -->` });
    pr.checks = [{ name: "Paseo review", app: "example-reviewer", result: "success", at: "2026-10-26T09:20:00Z" }, { name: "pr-checks", app: "github-actions", result: "success", at: "2026-10-26T09:10:00Z" }];
  }
  // The domain owners have not approved yet: GitHub shows BLOCKED. The notice moves the card to Waiting for domain review, and it waits there.
  github.pullOf(10).mergeState = "BLOCKED";
  assert.equal((await report()).write, "notice");
  assert.equal(github.cards[1], "Waiting for domain review");
  assert.equal((await report()).write, null);
  assert.equal(github.cards[1], "Waiting for domain review");
  // The owners approve, and GitHub shows the head clean: the card in Waiting for domain review is still admitted, and YADA merges it.
  github.pullOf(10).mergeState = "CLEAN";
  assert.deepEqual(await report(), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.deepEqual(github.variables[github.operations.indexOf("MergePullRequest")], { id: "PR_10", head: "a".repeat(40) });
  // The Book check, the closure comment, the close as completed, and Done.
  assert.equal((await report()).write, "judgment");
  assert.equal((await report()).write, "closure");
  assert.deepEqual((await report()).write, "close");
  await report();
  assert.equal(github.cards[1], "Done");
});

// The two review columns meet (the owner, 2026-11-24): on a board in the order Planned, In work, AI review, Stuck, Waiting for domain
// review, Done, a card goes In work while the Worker builds, to AI review while its pull request is open and the agents review it, to
// Waiting for domain review after the ready notice, back to AI review for a new head, and to Done after the merge and the close.
test("a card goes In work, AI review with its open pull request, Waiting for domain review after the notice, back to AI review for a new head, and Done after the merge", async (t) => {
  const saved = [...statusField.options];
  statusField.options.splice(0, statusField.options.length,
    ...["Planned", "In work", "AI review", "Stuck", "Waiting for domain review", "Done"].map((name) => ({ id: `o-${name}`, name })));
  t.after(() => { statusField.options.splice(0, statusField.options.length, ...saved); });
  const delivery = { requiredChecks: ["pr-checks"], reviewRounds: 3, trustedRequiredChecks: { "pr-checks": "github-actions" }, mergeWhenClean: "squash" };
  const { github, report, approve } = await delivering(t, planBody, undefined, undefined, { humanMerge: true, delivery } as never);
  // The Worker command: In work.
  assert.equal((await report()).write, "command");
  assert.equal(github.cards[1], "In work");
  // The Worker opened its pull request, and the Reviewer runs on it: AI review.
  github.open(10, 1, { mergeState: "BLOCKED" });
  assert.equal((await report({ running: ["PR_10"] })).write, null);
  assert.equal(github.cards[1], "AI review");
  // The Reviewer approved the head, and each check passed: the notice, and Waiting for domain review while the owners have not approved.
  approve(10);
  assert.equal((await report()).write, "notice");
  assert.equal(github.cards[1], "Waiting for domain review");
  assert.equal((await report()).write, null);
  assert.equal(github.cards[1], "Waiting for domain review");
  // A new head: its Reviewer runs, and the card goes back to AI review. The approval of the new head gets its own notice.
  github.pullOf(10).head = "b".repeat(40);
  assert.equal((await report({ running: ["PR_10"] })).write, null);
  assert.equal(github.cards[1], "AI review");
  approve(10);
  assert.equal((await report()).write, "notice");
  assert.equal(github.cards[1], "Waiting for domain review");
  // The owners approve, and GitHub shows the head clean: YADA merges it, and the card goes to Done after the closure and the close.
  github.pullOf(10).mergeState = "CLEAN";
  assert.deepEqual(await report(), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.equal((await report()).write, "judgment");
  assert.equal((await report()).write, "closure");
  assert.equal((await report()).write, "close");
  await report();
  assert.equal(github.cards[1], "Done");
});

// example-org/widget-app#1727: the Worker opened PR #1837 at 19:55:46Z, GitHub added its cross-reference at 20:09:04Z, and YADA asked "ended
// without an open or merged pull request" at 20:07:21Z. The hub pass's branch list gives the flow the pull request of the branch.
test("a subtask pull request without a cross-reference counts by its yada/issue-N- branch in the branch list, and the flow asks no question", async (t) => {
  const { github, pass } = await delivering(t);
  await pass();
  github.open(10, 1, { branch: "yada/issue-1-st-1-credits-90s", unreferenced: true });
  const reads = (branches: unknown) => { const read = github.hubReads([1], [], ["PR_10"]); return { ...read, reads: { ...read.reads, branches } }; };
  const list = [{ number: 10, branch: "yada/issue-1-st-1-credits-90s" }, { number: 11, branch: "yada/issue-10-st-1-x" }];
  assert.deepEqual((await pass({ reads: reads(list) })).issues[0].report, { write: null, reason: "ST-1: The Reviewer run of https://github.test/pull/10 runs." });
  assert.deepEqual(github.variables[github.operations.indexOf("SubtaskPullRequest")], { owner: "example", name: "one", number: 10 });
  assert.equal(github.comments[1].filter((comment) => /ended without an open or merged pull request/.test(comment.body)).length, 0);
  // A branch list that cannot be read fails the issue's flow, and asks no question either.
  const failed = await pass({ reads: reads("Cannot read the pull requests of example/one.") });
  assert.deepEqual(failed.issues[0].report, { write: null, result: "failed", reason: "Cannot read the pull requests of example/one." });
  assert.equal(github.comments[1].filter((comment) => /ended without an open or merged pull request/.test(comment.body)).length, 0);
});

// Live on example-org/automation PR #44: GitHub's GraphQL API gave the author app's token the reviewer app's check run without its app, and the flow
// waited for a Paseo review check that had succeeded. The REST read of the head's check runs gives the app.
test("a Paseo review check of the reviewer app counts although GraphQL hides its app from the author app's token, and the pull request merges", async (t) => {
  const { github, pass, report, approve } = await delivering(t);
  github.apps.hidden = true;
  await pass();
  github.open(10, 1);
  approve(10);
  assert.deepEqual(await report(), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.deepEqual(github.variables[github.operations.indexOf("CheckRuns")], { head: "a".repeat(40), page: "1" });
});

test("a conflict gets one @review on the pull request after a fresh read of its comments, and a pass that read the facts before the post finds it", async (t) => {
  const { github, pass, report, approve } = await delivering(t);
  await pass();
  github.open(10, 1);
  approve(10);
  github.pullOf(10).mergeState = "DIRTY";
  const before = github.hubReads([1]);
  const key = `review@${"a".repeat(8)}`;
  assert.deepEqual(await report(), { write: "command", id: key, result: "posted", url: "https://github.test/pull/10#PRC_yada_1" });
  assert.equal(github.pullOf(10).comments[0].body, `@review\n🤖 **YADA**\n\nPR https://github.test/pull/10 conflicts with its base at head ${"a".repeat(40)}.\n\n${marker(key)}`);
  assert.deepEqual(github.operations.slice(-3), ["PullRequestComments", "Viewer", "AddComment"]);
  // A pass that read the facts before the post derives the same @review, and the fresh read of the pull request's comments finds it.
  assert.deepEqual(await report({ reads: before }), { write: "command", id: key, result: "exists", url: "https://github.test/pull/10#PRC_yada_1" });
  assert.equal(github.pullOf(10).comments.length, 1);
  // The comment is a role event: the Hub's rules start the Reviewer, and the flow waits for it.
  assert.deepEqual(await report({ running: ["PRC_yada_1"] }), { write: null, reason: "ST-1: The Reviewer run of https://github.test/pull/10#PRC_yada_1 runs." });
});

test("a refused merge fails the issue's flow and is tried again by a later pass; a token of another login merges nothing; a dry run plans the merge", async (t) => {
  const { github, pass, report, approve } = await delivering(t);
  const { reportDryRun } = await dryRun();
  await pass();
  github.open(10, 1);
  approve(10);
  const planned = await pass({ mode: "plan" });
  assert.deepEqual(planned.issues[0].report, { write: "merge", id: "https://github.test/pull/10", result: "planned" });
  const report0 = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: planned, archiving: null }, blocked: null });
  assert.deepEqual(report0.effects, [{ kind: "merge", issue: 1, pullRequestId: "PR_10", head: "a".repeat(40) }]);
  github.merges.refuse = "Base branch was modified.\nReview and try the merge again.";
  assert.deepEqual(await report(), {
    write: "merge", id: "https://github.test/pull/10", result: "failed",
    reason: `GitHub refused to merge PR https://github.test/pull/10 at head ${"a".repeat(40)}: Base branch was modified. Review and try the merge again.`,
  });
  delete github.merges.refuse;
  assert.deepEqual(await report(), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.equal(github.operations.filter((name) => name === "MergePullRequest").length, 2);

  const other = await delivering(t, planBody, "mallory");
  await other.pass();
  other.github.open(10, 1);
  other.approve(10);
  assert.deepEqual(await other.report(), { write: "merge", id: "https://github.test/pull/10", result: "failed", reason: "GH_TOKEN acts as mallory, not dispatch.agentLogin example-author." });
  assert.equal(other.github.operations.filter((name) => name === "MergePullRequest").length, 0);
});

// Live on example-org/automation PR #250 and example-org/widget-app PRs #1796, #1911, and #1950: GitHub answered the merge with "Merge already in
// progress", the pass failed, and GitHub then completed the merge.
test("the answer Merge already in progress is a pending merge in a healthy pass, and the next pass with the merged pull request continues to the closure", async (t) => {
  const { github, pass, report, approve } = await delivering(t);
  const { reportFlow } = await runner();
  const { exitStatus } = await import("../src/exit-status.ts");
  const { splitClosureId } = await import("../src/questions.ts");
  await pass();
  github.open(10, 1);
  approve(10);
  github.merges.refuse = "Merge already in progress";
  const pending = await pass();
  assert.deepEqual(pending.issues[0].report, { write: "merge", id: "https://github.test/pull/10", result: "pending", reason: "merge in progress" });
  assert.equal(exitStatus(reportFlow({ phase: "Ready", projectName: "one", issues: [{ issue: 1, checkpoint: "Hub", events: [] }] }, pending)), 0);
  // GitHub completes the merge. The next pass reads the pull request merged, sends no merge, and goes on to the Book check and the closure.
  delete github.merges.refuse;
  github.pullOf(10).state = "MERGED";
  const book = await report();
  assert.deepEqual([book.write, book.result], ["judgment", "posted"]);
  assert.deepEqual(await report(), { write: "closure", id: splitClosureId(repository, 1, 4002), result: "posted", url: github.comments[1].at(-1)!.url });
  assert.equal(github.operations.filter((name) => name === "MergePullRequest").length, 1);
});

test("a plan with two subtasks gets its sub-issues through the split stage, one creation per pass, with the split comment, and then the first @worker on ST-1's sub-issue", async (t) => {
  const { github, report } = await delivering(t, twoSubtasks);
  const { splitCommentId } = await import("../src/split.ts");
  const splitId = splitCommentId(repository, 1, 4002);
  const first = await report();
  assert.deepEqual(first, {
    write: "children", id: splitId, result: "done",
    writes: [
      { write: "child", task: "ST-1", child: 11, result: "done" }, { write: "link", task: "ST-1", child: 11, result: "done" },
      { write: "item", task: "ST-1", child: 11, result: "done" }, { write: "status", task: "ST-1", child: 11, itemId: "PVTI_11", result: "done" },
    ],
  });
  assert.deepEqual(github.created.map(({ title, body, parent }) => [title, body.split("\n", 1)[0], parent]), [
    ["One / ST-1: Show the cover", '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-1"} -->', 1],
  ]);
  // The second child is created with its relation, and once every child exists with its links, the split stage posts the split comment.
  const second = await report();
  assert.deepEqual(second.writes?.map(({ write, task, result }) => [write, task, result]), [
    ["child", "ST-2", "done"], ["link", "ST-2", "done"], ["item", "ST-2", "done"], ["status", "ST-2", "done"], ["dependency", "ST-2", "done"], ["comment", undefined, "done"],
  ]);
  assert.deepEqual(github.created[1].blockedBy, [11]);
  assert.match(github.comments[1].at(-1)!.body, new RegExp(`^<!-- yada-split:v1 \\{"id":"${splitId}","plan":4002\\} -->`));
  // ST-1's sub-issue gets its first @worker, posted on it after a fresh read of its comments, with its description as the brief. The
  // issue gets no @worker, and the cards of the issue and of #11 go to In work.
  const key = `worker@admission-${admittedAt}`;
  // The step reads #11's history first, for YADA's description of it.
  const issueReads = github.operations.flatMap((name, index) => name === "Issue" ? [github.variables[index].number] : []);
  assert.deepEqual(await report(), { write: "command", id: key, result: "posted", url: github.comments[11].at(-1)!.url });
  assert.deepEqual(github.operations.flatMap((name, index) => name === "Issue" ? [github.variables[index].number] : []), [...issueReads, 11]);
  assert.equal(github.comments[11].at(-1)!.body,
    `@worker\n🤖 **YADA**\n\nBrief: the description of sub-issue #11 by YADA.\n\n<!-- yada-command:v1 {"key":"${key}"} -->`);
  assert.equal(github.comments[1].some((comment) => comment.body.startsWith("@worker")), false);
  assert.deepEqual([github.cards[1], github.cards[11], github.cards[12]], ["In work", "In work", "Planned"]);
  assert.equal(github.variables[github.operations.lastIndexOf("Comments")].number, 11);
  // A restart: the next pass finds the command among #11's role events, posts nothing, and ST-2 waits for #11.
  const posted = github.comments[11].length;
  assert.deepEqual(await report({ waiting: [github.comments[11].at(-1)!.id] }), { write: null, reason: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11." });
  assert.equal(github.comments[11].length, posted);
  assert.equal(github.operations.filter((name) => name === "CreateIssue").length, 2);
});

// The early start of a stacked sub-issue (#698 plan R-2): the pass gives the parent the runs and the role facts of each admitted issue,
// so the parent sees that the Worker of ST-1's sub-issue stopped with its pull request, whose head has pr-checks green.
test("the parent posts ST-2's first @worker with a Stack line once the Worker of ST-1's sub-issue stopped with its ready pull request, by the runs of #11", async (t) => {
  const { github, report } = await delivering(t, twoSubtasks);
  await report();
  await report();
  assert.equal((await report()).write, "command");
  const command11 = github.comments[11].at(-1)!.id;
  github.open(30, 1, { body: "🔨 **Worker**\nST-1 of #11\nCloses #11", checks: [{ name: "pr-checks", app: "github-actions", result: "success", at: "2026-10-26T09:20:00Z" }] });
  // While #11's Worker runs, ST-2 waits for #11.
  assert.deepEqual(await report({ running: [command11] }), { write: null, reason: "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11." });
  // Its run ended: #12 gets its first @worker on the head of PR 30.
  const key = `worker@admission-${admittedAt}`;
  assert.deepEqual(await report(), { write: "command", id: key, result: "posted", url: github.comments[12].at(-1)!.url });
  assert.equal(github.comments[12].at(-1)!.body, [
    "@worker", "🤖 **YADA**", "", "Brief: the description of sub-issue #12 by YADA.", `Stack: PR https://github.test/pull/30 of #11 at ${"a".repeat(40)}.`, "",
    `<!-- yada-command:v1 {"key":"${key}"} -->`,
  ].join("\n"));
});

// The retarget of a stacked sub-issue's pull request after the merge of the pull request under it (Book chapter 22, "The stack of a
// sub-issue"): one REST update of its base to the configured base branch, whatever its name.
async function stackedOnMerged(t: TestContext, baseBranch: string) {
  const delivery = await delivering(t, twoSubtasks, undefined, undefined, { baseBranch });
  const { github, report } = delivery;
  await report();
  await report();
  assert.equal((await report()).write, "command");
  github.open(30, 1, {
    body: "🔨 **Worker**\nST-1 of #11\nCloses #11", branch: "yada/issue-11-st-1-cover", base: baseBranch,
    checks: [{ name: "pr-checks", app: "github-actions", result: "success", at: "2026-10-26T09:20:00Z" }],
  });
  assert.equal((await report()).write, "command");
  github.open(31, 2, { body: "🔨 **Worker**\nST-2 of #12\nCloses #12\nStack: on #30", branch: "yada/issue-12-st-2-next", base: "yada/issue-11-st-1-cover" });
  github.pullOf(30).state = "MERGED";
  const of12 = async (options: Parameters<typeof delivery.pass>[0] = {}) => (await delivery.pass(options)).issues.find((issue) => issue.issue === 12)!;
  const patches = () => github.operations.filter((name) => name === "UpdatePullRequestBase").length;
  return { ...delivery, of12, patches };
}

for (const baseBranch of ["trunk", "release/next"]) {
  test(`after the merge under it, a stacked pull request gets one REST update of its base to ${baseBranch}, and a later pass reads that base and writes none`, async (t) => {
    const { github, of12, patches } = await stackedOnMerged(t, baseBranch);
    const retarget = await of12();
    assert.deepEqual(retarget.step, { action: { type: "Retarget", pullRequest: { id: "PR_31", number: 31, url: "https://github.test/pull/31" }, base: baseBranch } });
    assert.deepEqual(retarget.report, { write: "retarget", id: "https://github.test/pull/31", result: "done" });
    assert.deepEqual(github.variables[github.operations.indexOf("UpdatePullRequestBase")], { number: 31, base: baseBranch });
    assert.equal(github.pullOf(31).base, baseBranch);
    const next = await of12();
    assert.notEqual(next.step?.action?.type, "Retarget");
    assert.equal(patches(), 1);
  });
}

test("a retarget that GitHub applied without its confirmation fails, and the next pass reads the new base and writes no second update", async (t) => {
  const { github, of12, patches } = await stackedOnMerged(t, "trunk");
  github.retargets.lost = 502;
  assert.deepEqual((await of12()).report, {
    write: "retarget", id: "https://github.test/pull/31", result: "failed", reason: "GitHub returned HTTP 502 for the base trunk of pull request example/one#31.",
  });
  assert.equal(github.pullOf(31).base, "trunk");
  delete github.retargets.lost;
  const next = await of12();
  assert.notEqual(next.step?.action?.type, "Retarget");
  assert.notEqual(next.report.write, "retarget");
  assert.equal(patches(), 1);
});

test("a dry run plans the retarget and a denied identity fails it, both without a PATCH", async (t) => {
  const planned = await stackedOnMerged(t, "trunk");
  assert.deepEqual((await planned.of12({ mode: "plan" })).report, { write: "retarget", id: "https://github.test/pull/31", result: "planned" });
  assert.equal(planned.patches(), 0);
  const denied = await stackedOnMerged(t, "trunk");
  denied.github.identity.viewer = "someone-else[bot]";
  const report = (await denied.of12()).report;
  assert.deepEqual([report.write, report.result], ["retarget", "failed"]);
  assert.equal(denied.patches(), 0);
  assert.equal(denied.github.pullOf(31).base, "yada/issue-11-st-1-cover");
});

// The review of a rebuilt head (Book chapter 22, "The stack of a sub-issue"): after a restack of #12's pull request to a new head, the
// pass posts one @review keyed by that head on the pull request, after a fresh read of its comments. A pass that read its facts before
// the post finds the marker, and a restart waits for the run of the request.
test("a restacked head gets one @review on its pull request, a pass that read before the post finds its marker, and a restart waits for its run", async (t) => {
  const { github, pass, report } = await delivering(t, twoSubtasks);
  await report();
  await report();
  assert.equal((await report()).write, "command");
  const a = "a".repeat(40), b = "b".repeat(40);
  github.open(30, 1, {
    body: "🔨 **Worker**\nST-1 of #11\nCloses #11", branch: "yada/issue-11-st-1-cover",
    checks: [{ name: "pr-checks", app: "github-actions", result: "success", at: "2026-10-26T09:20:00Z" }],
  });
  assert.equal((await report()).write, "command");
  github.open(31, 2, { body: "🔨 **Worker**\nST-2 of #12\nCloses #12\nStack: on #30", branch: "yada/issue-12-st-2-next", base: "yada/issue-11-st-1-cover" });
  github.add(12, "IC_restack", "example-author", true, [
    "@worker", "🤖 **YADA**", "", "Brief: the description of sub-issue #12 by YADA.",
    `Stack: PR https://github.test/pull/30 of #11 at ${a}. Your branch yada/issue-12-st-2-next is on ${a}.`, "", '<!-- yada-command:v1 {"key":"worker@stack-test"} -->',
  ].join("\n"));
  github.pullOf(31).head = b;
  github.add(12, "IC_stacked", "example-author", true, `🔨 **Worker**\n[paseo-worker:stacked]\nBranch: yada/issue-12-st-2-next\nHead: ${b}\nBase: ${a}`);
  const issues = () => [1, ...github.created.filter((issue) => issue.parent === 1 && issue.card !== null).map((issue) => issue.number)];
  const of12 = async (options: Parameters<typeof pass>[0] = {}) => (await pass(options)).issues.find((issue) => issue.issue === 12)!.report;
  const key = `review@restack-${b}`;
  const requests = () => github.pullOf(31).comments.filter((comment: { body: string }) => comment.body.endsWith(marker(key)));
  const before = github.hubReads(issues());
  const posted = await of12();
  assert.deepEqual([posted.write, posted.id, posted.result], ["command", key, "posted"]);
  assert.equal(requests().length, 1);
  assert.match(requests()[0].body, new RegExp(`^@review\n🤖 \\*\\*YADA\\*\\*\n\nRESTACK: the Worker rebuilt PR https://github\\.test/pull/31 at head ${b} in `));
  // The acknowledgement was lost: a pass with the facts from before the post derives the same request, and the fresh read finds it.
  const found = await of12({ reads: before });
  assert.deepEqual([found.write, found.id, found.result], ["command", key, "exists"]);
  assert.equal(requests().length, 1);
  // A restart reads the request as a Reviewer event, and waits for its run: no second request.
  const waits = await of12({ running: [requests()[0].id] });
  assert.equal(waits.write, null);
  assert.match(String(waits.reason), /The Reviewer run of https:\/\/github\.test\/pull\/31#\S+ runs\./);
  assert.equal(requests().length, 1);
});

// The stop of a closed stack (#698 C-3, ST-3): once the closed-stack question of #12 exists or this pass posts it, the pass names the agent
// of #12's newest Worker run that still runs, for its archive.
test("the pass names the running Worker agent of a stacked sub-issue for the archive once its closed-stack question exists, and no agent before", async (t) => {
  const { github, pass, report } = await delivering(t, twoSubtasks);
  await report();
  await report();
  assert.equal((await report()).write, "command");
  github.open(30, 1, { body: "🔨 **Worker**\nST-1 of #11\nCloses #11", checks: [{ name: "pr-checks", app: "github-actions", result: "success", at: "2026-10-26T09:20:00Z" }] });
  assert.equal((await report()).write, "command");
  const command12 = github.comments[12].at(-1)!.id;
  const agentId = derivedAgentId(roleKey(repository, "Worker", command12));
  const stopped = (state: Awaited<ReturnType<typeof pass>>) => (state as Record<string, any>).stopped;
  // While PR 30 is open, #12's Worker runs, and the pass names no agent.
  assert.deepEqual(stopped(await pass({ running: [command12] })), []);
  // PR 30 closed without a merge: #12 gets its closed-stack question, and the pass names the agent of its Worker run.
  github.pullOf(30).state = "CLOSED";
  const asked = await pass({ running: [command12] });
  const question = github.comments[12].at(-1)!;
  assert.match(question.body, /PR https:\/\/github\.test\/pull\/30 of #11 closed without a merge at head a{40}\./);
  assert.equal(question.body.includes(questionId(`stack@${repository}#30`, "failed")), true);
  assert.deepEqual(stopped(asked), [agentId]);
  // A later pass finds the question, and still names the agent until the archive stage archived it. An ended run names none.
  assert.deepEqual(stopped(await pass({ running: [command12] })), [agentId]);
  assert.deepEqual(stopped(await pass()), []);
});

test("a new plan revision reuses the sub-issue of a kept subtask, creates one for a new subtask, retires a dropped one with a comment and a close as not planned, and retitles and describes the kept one", async (t) => {
  const { github, report } = await delivering(t, twoSubtasks);
  const { splitCommentId } = await import("../src/split.ts");
  const { retiredNoticeId } = await import("../src/questions.ts");
  // Revision 1's sub-issues, #11 under the earlier marker that names its plan comment, and its split comment.
  github.created.push(
    { id: "I_11", number: 11, title: "One / ST-1: Show the cover", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-1"} -->\nST-1.', parent: 1, card: "PVTI_11", blockedBy: [] },
    { id: "I_12", number: 12, title: "One / ST-2: Play the widget", body: '<!-- yada-subtask:v2 {"parent":1,"st":"ST-2"} -->\nST-2.', parent: 1, card: "PVTI_12", blockedBy: [11] },
  );
  github.cards[11] = "Planned";
  github.cards[12] = "Planned";
  github.add(1, "IC_split", "example-author", true, `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nDone.`);
  // The owner runs the Architect again and approves revision 2: ST-1 under a new heading, ST-2 dropped, and ST-3 after ST-1.
  github.add(1, "IC_arch2", "alice", false, "@architect");
  github.add(1, "issuecomment-5003", "example-reviewer", true, [
    "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", "### ST-1: Show the new cover", "- Depends on: None.", "",
    "### ST-3: Rewind the widget", "- Depends on: ST-1.", "", "<!-- paseo-architect:v1 revision=2 blocked=false -->",
  ].join("\n"));
  github.labels[1].push({ label: "agent:approved", added: true, login: "alice", bot: false, createdAt: github.tick() });

  // The split stage finds #11 for ST-1 and creates #13 for ST-3 with its relation, then posts revision 2's split comment.
  const split = await report();
  assert.deepEqual([split.write, split.id, split.result], ["children", splitCommentId(repository, 1, 5003), "done"]);
  assert.deepEqual(split.writes?.map(({ write, task, child }) => [write, task, child]), [
    ["child", "ST-3", 13], ["link", "ST-3", 13], ["item", "ST-3", 13], ["status", "ST-3", 13], ["dependency", "ST-3", 13], ["comment", undefined, undefined],
  ]);
  assert.deepEqual(github.created.map(({ number }) => number), [11, 12, 13]);
  // #12 is retired: its comment, after a fresh read of its comments, and its close as not planned after a fresh read of its state.
  assert.deepEqual(await report(), { write: "close", id: "#12", result: "closed" });
  assert.match(github.comments[12][0].body, new RegExp(`^<!-- yada-notice:v1 \\{"id":"${retiredNoticeId(repository, 1, 12)}",.*\\n.* has no ST-2\\.$`));
  assert.deepEqual(github.states[12], { state: "CLOSED", stateReason: "NOT_PLANNED" });
  const reads = github.operations.lastIndexOf("Comments");
  assert.equal(github.variables[reads].number, 12);
  // #11 gets ST-1's new heading and revision 2's description, and then ST-1's sub-issue starts with it.
  assert.deepEqual(await report(), { write: "retitle", id: "#11", result: "done" });
  assert.equal(github.created[0].title, "One / ST-1: Show the new cover");
  assert.deepEqual(await report(), { write: "describe", id: "#11", result: "done" });
  assert.equal(github.created[0].body.split("\n", 1)[0], '<!-- yada-subtask:v2 {"parent":1,"plan":5003,"st":"ST-1"} -->');
  assert.deepEqual(await report(), { write: "command", id: `worker@admission-${admittedAt}`, result: "posted", url: github.comments[11].at(-1)!.url });
  // The command names the description that the describe write gave #11 before it: the agent gets that text in its first message.
  assert.match(github.comments[11].at(-1)!.body, /^Brief: the description of sub-issue #11 by YADA\.$/m);
  assert.equal(github.comments[12].length, 1);
});

test("a Product event delivered as a message to the living agent runs and then ends, and the pass names the roles whose approval counts", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.add(1, "IC_pm", "alice", false, "@pm");
  github.add(1, "IC_spec", "example-reviewer", true, specBody);
  github.add(1, "IC_again", "alice", false, "@pm with more");
  const living = derivedAgentId(roleKey(repository, "Product", "IC_pm"));
  // The hub pass found the message of IC_again in the living agent's timeline. Paseo took it at 09:03:30.
  const pass = async (changes: Record<string, unknown>, now?: string) => {
    const { hub, reads } = github.hubReads([1], ["IC_again"]);
    const issues = hub.issues.map((issue) => ({
      ...issue, events: issue.events.map((event) => event.eventId === "IC_again" ? { ...event, agentId: living, messageId: "m-1", start: "delivered" } : event),
    }));
    const agent = {
      id: living, labels: {}, status: "running", activeTurnId: "turn-2", pendingPermissions: 0, lastError: null, updatedAt: "2026-10-26T09:29:00Z",
      createdAt: "2026-10-26T09:01:30Z", lastUserMessageAt: "2026-10-26T09:03:30Z", archivedAt: null, workspaceId: null, ...changes,
    };
    return hubFlow({
      configuration: settings, ready: ready(1), hub: { ...hub, now: now ?? hub.now, issues } as never, reads: { ...reads, agents: [agent] } as never,
      github: connection, decisions: decisions().connection, mode: "send",
    });
  };
  const url = "https://github.test/issues/1#IC_again";
  assert.deepEqual((await pass({})).issues[0].report, { write: null, reason: `The Product run of ${url} runs.` });
  // Idle, but nothing changed since the message: it has not run yet.
  const idle = { status: "idle", activeTurnId: null };
  assert.deepEqual((await pass({ ...idle, updatedAt: "2026-10-26T09:03:30Z" })).issues[0].report, { write: null, reason: `The Product run of ${url} has not started yet.` });
  // Idle after a change, 20 minutes before the pass: it may still resume.
  assert.deepEqual((await pass({ ...idle, updatedAt: "2026-10-26T09:10:00Z" })).issues[0].report,
    { write: null, reason: `The Product run of ${url} is idle without its spec and may resume.` });
  // Idle past its grace of 45 minutes after a change: the run ended without a spec, and the flow asks its failed question.
  const ended = await pass({ ...idle, updatedAt: "2026-10-26T09:10:00Z" }, "2026-10-26T09:55:00Z");
  assert.deepEqual(ended.issues[0].report, {
    write: "question", id: questionId(roleKey(repository, "Product", "IC_again"), "failed"), kind: "failed", result: "posted", url: github.comments[1].at(-1)!.url,
  });
  assert.deepEqual((ended as Record<string, any>).approved, []);

  // Another issue's spec with its approval label: the pass names its Product as approved, for the archive stage.
  github.add(2, "IC_pm_2", "alice", false, "@pm");
  github.add(2, "IC_spec_2", "example-reviewer", true, specBody);
  github.labels[2] = [{ label: "agent:spec-approved", added: true, login: "example-author", bot: true, createdAt: github.tick() }];
  const { hub, reads } = github.hubReads([2]);
  const approved = await hubFlow({ configuration: settings, ready: ready(2), hub: hub as never, reads: reads as never, github: connection, decisions: decisions().connection, mode: "send" });
  assert.deepEqual((approved as Record<string, any>).approved, [{ issue: 2, role: "Product" }]);
});

// The P2 triage (Book chapter 22): the Decisions API files the first advisory as a bug and skips the second.
const triageAnswers = (body: any) => Response.json({
  answers: body.questions.map(({ name, type }: { name: string; type: string }) => type === "predicate" ? { name, type, probability: 0.98 } : {
    name, type, probabilities: [{ value: name.endsWith("_kind") ? "bug" : name === "p2_2" ? "skip" : "issue", probability: 0.95 }],
  }),
});

test("pass by pass, the P2 advisories of an approved pull request get one judgment on the pull request, one backlog issue per pass, and the triage comment before the merge", async (t) => {
  const { github, pass, report, approve, api } = await delivering(t, planBody, undefined, triageAnswers);
  const { reportDryRun } = await dryRun();
  const { createHash } = await import("node:crypto");
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const head = "a".repeat(40);
  await pass();
  github.open(10, 1);
  const [readme, rename] = ["The README still names the old flag.", "Rename the helper for clarity."];
  approve(10, [readme, rename]);
  // The judgment, posted on the pull request.
  const operationId = `p2@${repository}#10:${sha256(JSON.stringify([readme, rename])).slice(0, 16)}`;
  assert.deepEqual(await report(), { write: "judgment", id: judgmentId(operationId), result: "posted", url: "https://github.test/pull/10#PRC_yada_1" });
  assert.match(github.pullOf(10).comments[0].body, /\nYADA judged the P2 advisories of PR https:\/\/github\.test\/pull\/10: passed\.\n/);
  assert.equal(api.requests.length, 1);
  assert.deepEqual(api.requests[0].questions.map(({ name }: { name: string }) => name), ["p2_1", "p2_1_kind", "p2_2", "p2_2_kind"]);
  // A dry run plans the backlog issue without a write.
  const id = `#10/p2-${sha256(readme).slice(0, 16)}`;
  const planned = await pass({ mode: "plan" });
  assert.deepEqual(planned.issues[0].report, { write: "issue", id, result: "planned" });
  const dry = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: planned, archiving: null }, blocked: null });
  assert.deepEqual(dry.effects, [{ kind: "issue", issue: 1, id }]);
  assert.equal(github.created.length, 0);
  // The backlog issue of the advisory that the judgment files, with its labels and its marker.
  assert.deepEqual(await report(), { write: "issue", id, result: "created", url: "https://github.test/issues/11" });
  assert.deepEqual(github.created.map(({ title, labels }) => [title, labels]), [[`[agent-review] ${readme}`, ["agent:backlog", "bug"]]]);
  assert.match(github.created[0].body, new RegExp(`\\n<!-- yada-p2:v1 \\{"pr":10,"advisory":"${sha256(readme).slice(0, 16)}"\\} -->$`));
  // A stop after the issue, before the triage comment: the next pass finds the issue by its marker and posts the triage comment.
  assert.deepEqual(await report(), { write: "triage", id: head, result: "posted", url: "https://github.test/pull/10#PRC_yada_2" });
  assert.equal(github.pullOf(10).comments[1].body, [
    `<!-- yada-p2-triage:v1 {"head":"${head}"} -->`, `YADA triaged the P2 advisories of PR https://github.test/pull/10 at head ${head}: https://github.test/pull/10#PRC_yada_1.`, "",
    `- #11: ${readme}`, `- skipped: ${rename}`,
  ].join("\n"));
  // Then the merge, with no second issue and no second call.
  assert.deepEqual(await report(), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.equal(github.created.length, 1);
  assert.equal(api.requests.length, 1);
  assert.equal(github.operations.filter((name) => name === "CreateLabeledIssue").length, 1);
});

test("pass by pass, after the last merge the Book check finds a change, @documenter starts the Documenter, its docs pull request is reviewed and merged, and then the issue closes", async (t) => {
  const change = (body: any) => Response.json({ answers: body.questions.map(({ name }: { name: string }) => ({ name, type: "predicate", probability: name === "no_book_change" ? 0.03 : 0.98 })) });
  const { github, pass, report, approve } = await delivering(t, planBody, undefined, change);
  const posted = () => github.comments[1].at(-1)!;
  await pass();
  github.open(10, 1);
  approve(10);
  assert.deepEqual(await report(), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  // The Book check finds a change, and the next pass posts @documenter with the merged pull requests and the judgment.
  const book = await report();
  assert.deepEqual([book.write, book.result], ["judgment", "posted"]);
  assert.deepEqual(await report(), { write: "command", id: "documenter@plan-r1", result: "posted", url: posted().url });
  assert.equal(posted().body, [
    "@documenter", "🤖 **YADA**", "",
    "Every subtask of the approved plan https://github.test/issues/1#issuecomment-4002 has a merged pull request: PR https://github.test/pull/10.",
    `YADA's Book check found a change to the Book's map: ${book.url}.`, "", marker("documenter@plan-r1"),
  ].join("\n"));
  // A stop after @documenter, before its agent starts: the flow waits and posts nothing.
  const documenter = posted();
  assert.deepEqual(await report({ waiting: [documenter.id] }), { write: null, reason: `Docs: The Documenter run of ${documenter.url} has not started yet.` });
  // The Documenter opens its docs pull request. The Reviewer approves it, and YADA merges it while the Documenter still runs.
  github.open(20, 0, { body: "📚 **Documenter**\nDocs for #1", labels: ["agent:docs"], head: "d".repeat(40) });
  approve(20);
  assert.deepEqual(await report({ running: [documenter.id] }), { write: "merge", id: "https://github.test/pull/20", result: "merged" });
  assert.deepEqual(await report({ running: [documenter.id] }), { write: null, reason: `Docs: The Documenter run of ${documenter.url} runs.` });
  // The run ended: the closure comment, and the close.
  const closure = await report();
  assert.deepEqual([closure.write, closure.result], ["closure", "posted"]);
  assert.deepEqual(await report(), { write: "close", id: "#1", result: "closed" });
});

// The route of the labels at the admission (Book chapter 22, "Delivery without a plan"): an issue that skips Product and the Architect
// gets @worker with the admitted issue text, once, and an issue that skips only the Architect starts with @pm.
test("the runner routes an admitted issue by its first step: the Worker gets @worker with the issue text once, and skipping only the Architect starts @pm", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  // The admission record's labels give the first step: bug, the Worker.
  github.recordLabels[1] = ["bug"];
  const pass = async (waiting: string[] = []) => {
    const { hub, reads } = github.hubReads([1], waiting);
    return (await hubFlow({ configuration: settings, ready: readyOn(github.cards, 1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "send" })).issues[0].report;
  };
  const key = "worker@admission-2026-10-26T09:00:00Z";
  assert.deepEqual(await pass(), { write: "command", id: key, result: "posted", url: github.comments[1][0].url });
  assert.equal(github.comments[1][0].body, `@worker\n🤖 **YADA**\n\n${issueBrief()}\n\n${marker(key)}`);
  // The next pass finds the command: it waits, and posts no second @worker.
  assert.deepEqual(await pass([github.comments[1][0].id]), { write: null, reason: `The Worker run of ${github.comments[1][0].url} has not started yet.` });
  assert.equal(github.comments[1].length, 1);

  // skip-architect alone starts Product.
  const other = world();
  other.recordLabels[1] = ["skip-architect"];
  const { hub, reads } = other.hubReads([1]);
  const ready = readyOn(other.cards, 1);
  const state = await hubFlow({
    configuration: settings, ready, hub: hub as never, reads: reads as never, github: { ...connection, fetch: other.fetch }, decisions: api.connection, mode: "send",
  });
  assert.deepEqual(state.issues[0].report, { write: "command", id: "pm@admission-2026-10-26T09:00:00Z", result: "posted", url: other.comments[1][0].url });
});

// The quickfix label of #107: its first step at the admission gives @worker with the admitted issue text, and no @pm or @architect.
test("an issue with only quickfix at its admission gets @worker with the issue text as its brief, and no @pm or @architect", async (t) => {
  const { hubFlow } = await runner();
  const { firstStep } = await import("../src/startup.ts");
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const first = firstStep({ repository, issue: 1, parent: null, labels: ["quickfix"] }, true, "one");
  assert.deepEqual(first, { step: "Worker" });
  github.recordLabels[1] = ["quickfix"];
  const { hub, reads } = github.hubReads([1]);
  const ready = readyOn(github.cards, 1);
  const state = await hubFlow({ configuration: settings, ready, hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "send" });
  const key = "worker@admission-2026-10-26T09:00:00Z";
  assert.deepEqual(state.issues[0].report, { write: "command", id: key, result: "posted", url: github.comments[1][0].url });
  assert.deepEqual(github.comments[1].map((comment) => comment.body), [`@worker\n🤖 **YADA**\n\n${issueBrief()}\n\n${marker(key)}`]);
});

// example-org/widget-app#2232 (#522): a Worker of an earlier admission opened a pull request. The pass posts a notice on it and then closes
// it, and the next pass starts the Worker of the current admission.
test("an open pull request of a run on an earlier scope gets a notice and its close, after a restart too, and then the current Worker starts", async (t) => {
  const { hubFlow } = await runner();
  const { earlierScopeNoticeId } = await import("../src/questions.ts") as any;
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.recordLabels[1] = ["quickfix"];
  const earlier = "Brief: the text of issue #1 at its admission of 2026-10-26T08:00:00Z.";
  github.open(12, 1, { body: `🔨 **Worker**\nST-1 of #1\nCloses #1\n\n${earlier}`, branch: "yada/issue-1-st-1-old", closes: ["example/one#1"] });
  github.open(13, 1, { body: `🔨 **Worker**\nST-1 of #1\nCloses #1\n\n${earlier}`, branch: "yada/issue-1-st-1-older", closes: ["example/one#1"] });
  const id = (pr: number) => earlierScopeNoticeId(repository, 1, pr);
  // A restart: an earlier pass posted the notice on #13 and did not close it.
  github.pullOf(13).comments.push({
    id: "PRC_old", url: "https://github.test/pull/13#PRC_old", body: `<!-- yada-notice:v1 {"id":"${id(13)}","admitted_at":"${admittedAt}"} -->\nClosed.`,
    createdAt: github.tick(), login: "example-author", bot: true,
  });
  const pass = async () => {
    const { hub, reads } = github.hubReads([1]);
    return (await hubFlow({ configuration: settings, ready: readyOn(github.cards, 1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "send" })).issues[0].report;
  };
  // The read of the pull requests comes first. Then each open one gets its notice and its close, the one with the lowest number first.
  assert.deepEqual(await pass(), { write: "close", id: "https://github.test/pull/12", result: "closed" });
  assert.equal(github.pullOf(12).state, "CLOSED");
  assert.deepEqual(github.pullOf(12).comments.map((comment) => comment.body), [[
    `<!-- yada-notice:v1 {"id":"${id(12)}","admitted_at":"${admittedAt}"} -->`,
    `YADA closes this PR: a run on the earlier scope of #1 opened it. The current scope is the text of issue #1 at its admission of ${admittedAt}.`,
  ].join("\n")]);
  assert.deepEqual(await pass(), { write: "close", id: "https://github.test/pull/13", result: "closed" });
  assert.equal(github.pullOf(13).comments.length, 1);
  assert.equal(github.pullOf(13).state, "CLOSED");
  // Neither counts for the current scope: the Worker of the current admission starts.
  const key = `worker@admission-${admittedAt}`;
  assert.deepEqual(await pass(), { write: "command", id: key, result: "posted", url: github.comments[1][0].url });
  assert.deepEqual(github.operations.filter((name) => name === "ClosePullRequest").length, 2);
});

test("a relation between a plan's open sub-issues that it does not name goes, then the sub-issues under an older marker get its description, one per pass, then ST-1's sub-issue starts", async (t) => {
  const { github, pass, report } = await delivering(t, twoSubtasks);
  const { reportDryRun } = await dryRun();
  const { splitCommentId } = await import("../src/split.ts");
  // The sub-issues of the plan under the marker without a plan, and a relation by hand: #11 blocked by #12.
  github.created.push(
    { id: "I_11", number: 11, title: "One / ST-1: Show the cover", body: '<!-- yada-subtask:v2 {"parent":1,"st":"ST-1"} -->\nST-1.', parent: 1, card: "PVTI_11", blockedBy: [12] },
    { id: "I_12", number: 12, title: "One / ST-2: Play the widget", body: '<!-- yada-subtask:v2 {"parent":1,"st":"ST-2"} -->\nST-2.', parent: 1, card: "PVTI_12", blockedBy: [11] },
  );
  github.cards[11] = "Planned";
  github.cards[12] = "Planned";
  github.add(1, "IC_split", "example-author", true, `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nDone.`);
  const description = (st: number, heading: string, depends: string) => [
    `<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-${st}"} -->`, `### ST-${st}: ${heading}`, `- Depends on: ${depends}`, "- Acceptance criteria: AC-1.", "",
    "Plan: https://github.test/issues/1#issuecomment-4002, revision 1 of #1.", "", twoSubtasks,
  ].join("\n");

  // The plan does not name ST-2 for ST-1, so #12 no longer blocks #11. #11 still blocks #12. A dry run plans the removal and writes
  // nothing.
  const unblock = await pass({ mode: "plan" });
  assert.deepEqual(unblock.issues[0].report, { write: "unblock", id: "#11", result: "planned" });
  const effects = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: unblock, archiving: null }, blocked: null }).effects;
  // The issue's card goes to In work while it has sub-issues.
  assert.deepEqual(effects, [{ kind: "unblock", issue: 11, issueId: "I_11", blockerId: "I_12" }, { kind: "move", issue: 1, itemId: "PVTI_1", from: "Planned", to: "In work" }]);
  assert.equal(github.operations.includes("RemoveBlockedBy"), false);
  assert.deepEqual(await report(), { write: "unblock", id: "#11", result: "done" });
  assert.deepEqual(github.created.map(({ blockedBy }) => blockedBy), [[], [11]]);

  // Then #11 gets the plan's description, and starts. #12 gets its description after that.
  const planned = await pass({ mode: "plan" });
  assert.deepEqual(planned.issues[0].report, { write: "describe", id: "#11", result: "planned" });
  assert.deepEqual(reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: planned, archiving: null }, blocked: null }).effects,
    [{ kind: "describe", issue: 11, issueId: "I_11" }]);
  assert.equal(github.operations.includes("UpdateIssueBody"), false);
  assert.deepEqual(await report(), { write: "describe", id: "#11", result: "done" });
  assert.equal(github.created[0].body, description(1, "Show the cover", "None."));
  assert.deepEqual(await report(), { write: "command", id: `worker@admission-${admittedAt}`, result: "posted", url: github.comments[11].at(-1)!.url });
  assert.deepEqual(await report(), { write: "describe", id: "#12", result: "done" });
  assert.equal(github.created[1].body, description(2, "Play the widget", "ST-1."));
  assert.equal(github.operations.filter((name) => name === "UpdateIssueBody").length, 2);
  assert.equal(github.operations.filter((name) => name === "RemoveBlockedBy").length, 1);
});

test("ready sub-issues start in their card order, which the board read gives, and the pass sends no query for it", async (t) => {
  const parallel = planBody.replace("\n\n<!--", "\n\n### ST-2: Play the widget\n- Depends on: None.\n- Acceptance criteria: AC-1.\n\n<!--");
  const { github, pass, report } = await delivering(t, parallel);
  const { reportDryRun } = await dryRun();
  const { splitCommentId } = await import("../src/split.ts");
  // The sub-issues of the plan, both ready, and the owner's order on the board: #12 above #11.
  github.created.push(
    { id: "I_11", number: 11, title: "One / ST-1: Show the cover", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-1"} -->\nST-1.', parent: 1, card: "PVTI_11", blockedBy: [] },
    { id: "I_12", number: 12, title: "One / ST-2: Play the widget", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-2"} -->\nST-2.', parent: 1, card: "PVTI_12", blockedBy: [] },
  );
  github.cards[11] = "Planned";
  github.cards[12] = "Planned";
  github.add(1, "IC_split", "example-author", true, `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nDone.`);
  const commands = () => [11, 12].filter((issue) => (github.comments[issue] ?? []).some((comment) => comment.body.startsWith("@worker"))).length;
  const key = `worker@admission-${admittedAt}`;

  // An order without the cards of the due starts starts none.
  github.order.ids = ["PVTI_1"];
  assert.deepEqual(await report(), {
    write: null, reason: "ST-1: Its sub-issue #11 has no card in the board's card order. ST-2: Its sub-issue #12 has no card in the board's card order.",
  });
  assert.equal(commands(), 0);
  github.order.ids = ["PVTI_1", "PVTI_12", "PVTI_11"];
  // A dry run plans #12's first @worker. The pass that waited moved #1's card already.
  const planned = await pass({ mode: "plan" });
  assert.deepEqual(planned.issues[0].report, { write: "command", id: key, result: "planned", url: null });
  assert.deepEqual(reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: planned, archiving: null }, blocked: null })
    .effects.map((effect: any) => [effect.kind, effect.issue]), [["command", 1], ["move", 12]]);
  // The pass posts #12's first @worker on #12.
  assert.deepEqual(await report(), { write: "command", id: key, result: "posted", url: github.comments[12].at(-1)!.url });
  assert.equal(commands(), 1);
  // #12's command waits for its agent. ST-1 alone is due: #11 starts.
  assert.deepEqual(await report({ waiting: [github.comments[12].at(-1)!.id] }), { write: "command", id: key, result: "posted", url: github.comments[11].at(-1)!.url });
  assert.equal(commands(), 2);
  assert.equal(github.operations.filter((name) => name === "CardOrder").length, 0);
});

test("a successor of #M ST-k starts when M is a split issue in Done that is not an audit candidate: one Card read of M shows its sub-issue of ST-k closed as completed (#391)", async (t) => {
  const plan = planBody.replace("- Depends on: None.", "- Depends on: #7 ST-2.")
    .replace("\n\n<!--", "\n\n### ST-2: Play the widget\n- Depends on: ST-1.\n- Acceptance criteria: AC-1.\n\n<!--");
  const { github, report } = await delivering(t, plan);
  const { hubSubtaskMarker, splitCommentId } = await import("../src/split.ts");
  github.created.push(
    { id: "I_11", number: 11, title: "One / ST-1: Show the cover", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-1"} -->\nST-1.', parent: 1, card: "PVTI_11", blockedBy: [] },
    { id: "I_12", number: 12, title: "One / ST-2: Play the widget", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-2"} -->\nST-2.', parent: 1, card: "PVTI_12", blockedBy: [11] },
  );
  github.cards[11] = "Planned";
  github.cards[12] = "Planned";
  github.add(1, "IC_split", "example-author", true, `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nDone.`);
  // #7 is Done, closed as completed, and not an audit candidate, so the board read gives it from its cheap list without its
  // sub-issues. Its ST-2 ran on its sub-issue #72, which closed as completed: #7 has no pull request ST-2 of its own.
  github.states[7] = { state: "CLOSED", stateReason: "COMPLETED" };
  github.cards[7] = "Done";
  github.cardSubIssues[7] = [{ id: "I_72", number: 72, state: "CLOSED", stateReason: "COMPLETED", title: "Seven / ST-2", body: `${hubSubtaskMarker(7, "ST-2")}\nST-2.`, author: { login: "example-author" } }];
  const items = github.items;
  github.items = () => [...items(), {
    issue: 7, issueId: "I_7", itemId: "PVTI_7", state: "CLOSED", stateReason: "COMPLETED", closedAt: null, status: "Done",
    labels: null, labelChanges: null, parent: null, subIssues: null, blockedBy: null,
  }] as never;
  const key = `worker@admission-${admittedAt}`;
  assert.deepEqual(await report(), { write: "command", id: key, result: "posted", url: github.comments[11].at(-1)!.url });
  // One Card read of #7. The other Card reads are the fresh checks of the card moves.
  assert.deepEqual(github.operations.flatMap((name, index) => name === "Card" && github.variables[index].number === 7 ? [7] : []), [7]);
});

test("a sub-issue's own flow asks its question on the sub-issue, and its retry posts @worker there with YADA's newest description, read once from its history", async (t) => {
  const { github, pass } = await delivering(t, twoSubtasks);
  const { splitCommentId } = await import("../src/split.ts");
  const description = '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-1"} -->\n### ST-1: Show the cover';
  // mallory edited #11 below its marker line.
  const edited = '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-1"} -->\nMallory\'s edit';
  github.created.push(
    { id: "I_11", number: 11, title: "One / ST-1: Show the cover", body: edited, parent: 1, card: "PVTI_11", blockedBy: [] },
    { id: "I_12", number: 12, title: "One / ST-2: Play the widget", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-2"} -->\nST-2.', parent: 1, card: "PVTI_12", blockedBy: [11] },
  );
  github.cards[11] = "In work";
  github.cards[12] = "Planned";
  github.add(1, "IC_split", "example-author", true, `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nDone.`);
  // #11's description by YADA, which mallory edited since: its history keeps both versions.
  github.texts[11] = {
    title: "One / ST-1: Show the cover", body: edited,
    edits: [{ editedAt: "2026-10-26T09:20:00Z", diff: edited, editor: { login: "mallory" } }, { editedAt: "2026-10-26T09:10:00Z", diff: description, editor: { login: "example-author" } }],
  };
  github.add(11, "IC_c11", "example-author", true, `@worker\n🤖 **YADA**\n\n<!-- yada-command:v1 {"key":"worker@admission-${admittedAt}"} -->`);
  const state = (await pass()).issues;
  // The Worker on #11 ended without a pull request: its question goes on #11, and only #11's card goes to Stuck.
  const child = state.find((issue) => issue.issue === 11)!;
  assert.deepEqual([child.report.write, child.report.result, child.report.kind], ["question", "posted", "failed"]);
  assert.match(github.comments[11].at(-1)!.body, /ended without an open or merged pull request for ST-1/);
  assert.deepEqual([github.cards[1], github.cards[11], github.cards[12]], ["In work", "Stuck", "Planned"]);
  assert.equal(state.find((issue) => issue.issue === 1)!.report.reason, "ST-1: Sub-issue #11 delivers it. ST-2: It waits for #11.");
  // The owner's retry on #11: the pass reads #11's history once, and posts @worker on #11 with YADA's description, not mallory's.
  const id = /"id":"(q-[0-9a-f]+)"/.exec(github.comments[11].at(-1)!.body)![1];
  github.add(11, "IC_retry", "alice", false, `yada ${id} retry\nUse the old API.`);
  const issueReads = github.operations.filter((name) => name === "Issue").length;
  const retried = (await pass()).issues.find((issue) => issue.issue === 11)!;
  assert.deepEqual([retried.report.write, retried.report.id, retried.report.result], ["command", `worker@${id}`, "posted"]);
  assert.equal(github.operations.filter((name) => name === "Issue").length - issueReads, 1);
  const posted = github.comments[11].at(-1)!.body;
  assert.match(posted, /^@worker\n🤖 \*\*YADA\*\*\n\nalice answered question /);
  assert.match(posted, /\nBrief: the description of sub-issue #11 by YADA\.\n\n<!-- yada-command:v1 /);
  assert.doesNotMatch(posted, /Mallory|Show the cover/);
  assert.equal(github.cards[11], "In work");
});

// The start gate and the held issue (Book chapter 22, "The start gate", and chapter 21, "The pass"): a held issue costs no read after
// the board read, and a blocker closed with another reason gets one notice and the card in Stuck.
test("a held issue gets no read and no card move, a blocker closed as not planned gets one notice and Stuck, and after the release the pass posts the first command", async (t) => {
  const { hubFlow } = await runner();
  const { reportDryRun } = await dryRun();
  const { blockerNoticeId } = await import("../src/questions.ts") as any;
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const blocked = (blockedBy: unknown) => github.items().map((item) => item.issue === 1 ? { ...item, blockedBy } : item);

  // Held: the hub pass read nothing for it, and gives its reason.
  const held = { issues: [{ issue: 1, checkpoint: "Held", reason: "It waits for #7." }], actions: [], now: "2026-10-26T09:30:00Z", creation: null };
  const quiet = await hubFlow({
    configuration: settings, ready: ready(1), hub: held as never, reads: { facts: {}, comments: {}, lookups: {}, agents: [] }, github: connection, decisions: api.connection, mode: "send",
    items: blocked([{ number: 7, state: "OPEN", stateReason: null }]) as never,
  });
  assert.deepEqual(quiet.issues.map((issue) => issue.report), [{ write: null, reason: "It waits for #7." }]);
  assert.deepEqual(github.operations, []);
  assert.deepEqual(quiet.moves, []);

  // A blocker closed as not planned: the issue is not held. The flow posts one notice, after a fresh comment read, and moves the card to Stuck.
  const notPlanned = blocked([{ number: 9, state: "CLOSED", stateReason: "NOT_PLANNED" }]);
  const pass = async (items: unknown, mode: WriteMode = "send") => {
    const { hub, reads } = github.hubReads([1]);
    return hubFlow({
      configuration: settings, ready: readyOn(github.cards, 1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode, items: items as never,
    });
  };
  const id = blockerNoticeId(repository, 1, 9);
  const dry = await pass(notPlanned, "plan");
  assert.deepEqual(dry.issues[0].report, { write: "notice", id, result: "planned", url: null });
  const report = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: dry, archiving: null }, blocked: null });
  assert.deepEqual(report.effects, [{ kind: "notice", issue: 1, noticeId: id }, { kind: "move", issue: 1, itemId: "PVTI_1", from: "Planned", to: "Stuck" }]);
  assert.equal(github.comments[1], undefined);

  const first = await pass(notPlanned);
  const notice = github.comments[1].at(-1)!;
  assert.deepEqual(first.issues[0].report, { write: "notice", id, result: "posted", url: notice.url });
  assert.ok(notice.body.startsWith(`<!-- yada-notice:v1 {"id":"${id}","blocker":9} -->\n@alice Issue #9 blocks this issue, `));
  assert.equal(github.cards[1], "Stuck");
  // The next pass finds the notice: no second post, and the card stays in Stuck.
  const second = await pass(notPlanned);
  assert.deepEqual(second.issues[0].report, { write: null, reason: `It waits for #9. #9 was closed with state reason NOT_PLANNED: ${notice.url}.` });
  assert.equal(github.comments[1].length, 1);
  assert.equal(github.operations.filter((name) => name === "MoveCard").length, 1);

  // The release: the owner removed the relation. The pass posts the first command, and the card goes to In work.
  const released = await pass(blocked([]));
  assert.deepEqual(released.issues[0].report, { write: "command", id: "pm@admission-2026-10-26T09:00:00Z", result: "posted", url: github.comments[1].at(-1)!.url });
  assert.equal(github.cards[1], "In work");
});

// The delivery reads of a pass (Book chapter 22, "The reads"): each issue's subtask pull requests at most once in the pass, or from its
// pulls file, and each state from the board read when the board read lists the issue.
const parallelPlan = planBody.replace("\n\n<!--", "\n\n### ST-2: Play the widget\n- Depends on: None.\n- Acceptance criteria: AC-1.\n\n<!--");
const deliveryReads = (github: ReturnType<typeof world>, from = 0) => github.operations.flatMap((name, index) =>
  index >= from && (name === "SubtaskPullRequests" || name === "IssueState") ? [`${name} ${github.variables[index].number}`] : []);

test("a parent and its sub-issue read the sub-issue's pull requests one time, and a board issue gets its state without IssueState", async (t) => {
  const { github, report } = await delivering(t, parallelPlan);
  const { splitCommentId } = await import("../src/split.ts");
  github.created.push(
    { id: "I_11", number: 11, title: "One / ST-1: Show the cover", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-1"} -->\nST-1.', parent: 1, card: "PVTI_11", blockedBy: [] },
    { id: "I_12", number: 12, title: "One / ST-2: Play the widget", body: '<!-- yada-subtask:v2 {"parent":1,"plan":4002,"st":"ST-2"} -->\nST-2.', parent: 1, card: "PVTI_12", blockedBy: [] },
  );
  github.cards[11] = "Planned";
  github.cards[12] = "Planned";
  github.add(1, "IC_split", "example-author", true, `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, 1, 4002), plan: 4002 })} -->\nDone.`);
  await report();
  assert.deepEqual(deliveryReads(github), ["SubtaskPullRequests 1", "SubtaskPullRequests 11", "SubtaskPullRequests 12"]);
});

// The settle order (#697 plan C-5): the pass settles the progress of each open, followed blocker before the step of each issue that it
// blocks, whatever their order on the board, and reads each issue's pull requests one time.
test("the pass settles a followed blocker's progress before the step of the issue that it blocks, also when the blocked issue comes first", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const api = decisions();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  // Issues 1 and 2 take the Worker route. Issue 2 comes first on the board, and #1 natively blocks it.
  github.parents.push(2);
  github.recordLabels[1] = ["quickfix"];
  github.recordLabels[2] = ["quickfix"];
  const items = () => github.items().map((item) => item.issue === 2 ? { ...item, blockedBy: [{ number: 1, state: "OPEN", stateReason: null }] } : item);
  const pass = async () => {
    const { hub, reads } = github.hubReads([2, 1]);
    return hubFlow({
      configuration: settings, ready: readyOn(github.cards, 2, 1), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection, mode: "send",
      items: items() as never,
    });
  };
  // #1 has no merged pull request: #2 waits for its code merge, and #1 gets its @worker. The reports keep the board's order.
  const first = await pass();
  assert.deepEqual(first.issues.map(({ issue }) => issue), [2, 1]);
  assert.deepEqual(first.issues[0].report, { write: null, reason: "It waits for the code merge of #1." });
  assert.equal(first.issues[1].report.write, "command");
  assert.deepEqual(deliveryReads(github), ["SubtaskPullRequests 1", "SubtaskPullRequests 2"]);
  // #1's pull request merged, and #1 is still open for its Book check: #2 gets its first @worker in the same pass.
  github.open(10, 1, { state: "MERGED" });
  const from = github.operations.length;
  const second = await pass();
  assert.deepEqual(second.issues[0].report, { write: "command", id: "worker@admission-2026-10-26T09:00:00Z", result: "posted", url: github.comments[2].at(-1)!.url });
  assert.deepEqual(deliveryReads(github, from), ["SubtaskPullRequests 1", "SubtaskPullRequests 2"]);
});

test("an issue that the board read does not list gets its state from one IssueState read", async (t) => {
  const { github, report } = await delivering(t);
  github.parents.splice(0);
  await report();
  assert.deepEqual(deliveryReads(github), ["SubtaskPullRequests 1", "IssueState 1"]);
});

test("a second pass over 3 parents and 4 sub-issues makes no delivery query when the keys are equal and no pull request is open", async (t) => {
  const { hubFlow } = await runner();
  const { splitCommentId } = await import("../src/split.ts");
  const settings = await configuration(t, { delivery: { requiredChecks: [], reviewRounds: 3 } as never });
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const cache = await mkdtemp(join(tmpdir(), "yada-flow-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  // Parents 1 and 2 with a plan of two subtasks and their sub-issues, and parent 3 with a plan of one subtask. A merged pull request of
  // ST-1 of #1 and a closed one of ST-2 of #2 are no open pull requests.
  github.parents.push(2, 3);
  let child = 11;
  for (const parent of [1, 2, 3]) {
    const planId = 4000 + parent;
    github.add(parent, "IC_arch", "alice", false, "@architect");
    github.add(parent, `issuecomment-${planId}`, "example-reviewer", true, parent === 3 ? planBody : parallelPlan);
    github.labels[parent] = [{ label: "agent:approved", added: true, login: "alice", bot: false, createdAt: github.tick() }];
    if (parent === 3) continue;
    for (const st of [1, 2]) {
      const number = child++;
      github.created.push({
        id: `I_${number}`, number, title: `One / ST-${st}`, body: `<!-- yada-subtask:v2 {"parent":${parent},"plan":${planId},"st":"ST-${st}"} -->\nST-${st}.`,
        parent, card: `PVTI_${number}`, blockedBy: [],
      });
      github.cards[number] = "Planned";
    }
    github.add(parent, "IC_split", "example-author", true, `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(repository, parent, planId), plan: planId })} -->\nDone.`);
  }
  github.open(20, 1, { state: "MERGED" });
  github.open(21, 2, { state: "CLOSED", body: "🔨 **Worker**\nST-2 of #2\nPart of #2" });
  const issues = [1, 2, 3, 11, 12, 13, 14];
  const key = { updatedAt: "2026-10-26T09:00:00Z", pullRequests: [] };
  const pass = () => {
    const { hub, reads } = github.hubReads(issues);
    return hubFlow({
      configuration: settings, ready: readyOn(github.cards, ...issues), hub: hub as never, reads: { ...reads, keys: Object.fromEntries(issues.map((issue) => [issue, key])) } as never,
      github: connection, decisions: decisions().connection, mode: "send", items: github.items() as never, cache,
    } as never);
  };
  await pass();
  const first = deliveryReads(github);
  assert.deepEqual(first.filter((read) => read.startsWith("IssueState")), []);
  assert.deepEqual(new Set(first.map((read) => Number(read.split(" ")[1]))), new Set(issues));
  const from = github.operations.length;
  await pass();
  assert.deepEqual(deliveryReads(github, from), []);
});

test("a running agent whose tool call hung ends its run: the flow asks its failed question with the command, and names the agent for the archive once the question exists", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.add(1, "IC_pm", "alice", false, "@pm");
  const key = roleKey(repository, "Product", "IC_pm");
  const agentId = derivedAgentId(key);
  const agent = {
    id: agentId, labels: {}, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null, updatedAt: "2026-10-26T09:05:00Z",
    createdAt: "2026-10-26T09:01:30Z", archivedAt: null, workspaceId: null,
  };
  const call = { command: "node scripts/capture.mjs", startedAt: "2026-10-26T09:05:00Z" };
  const pass = (hung: Record<string, unknown>) => {
    const { hub, reads } = github.hubReads([1]);
    const lookups = { [key]: { idempotencyKey: key, phase: "completed", agentId, error: null, outcomeUnknown: false } };
    return hubFlow({
      configuration: settings, ready: ready(1), hub: hub as never, reads: { ...reads, lookups, agents: [agent], hung } as never, github: connection,
      decisions: decisions().connection, mode: "send",
    });
  };
  // Without a hung call the run runs, and the pass names no agent.
  const running = await pass({});
  assert.deepEqual(running.issues[0].report, { write: null, reason: "The Product run of https://github.test/issues/1#IC_pm runs." });
  assert.deepEqual((running as Record<string, any>).hung, []);
  const asked = await pass({ [agentId]: call });
  assert.deepEqual(asked.issues[0].report, {
    write: "question", id: questionId(key, "failed"), kind: "failed", result: "posted", url: github.comments[1].at(-1)!.url,
  });
  assert.match(github.comments[1].at(-1)!.body, /: Tool call hung: the command `node scripts\/capture\.mjs` gave no result for \d+ minutes, so YADA ended the run\. The Product run of /);
  assert.deepEqual((asked as Record<string, any>).hung, [agentId]);
  // A later pass finds the question, which waits, and still names the agent until the archive stage archived it.
  const waiting = await pass({ [agentId]: call });
  assert.equal(waiting.issues[0].report.write, null);
  assert.deepEqual((waiting as Record<string, any>).hung, [agentId]);
});

test("a running agent whose permission request waited ends its run: the flow asks its failed question with the tool and the command, and names the agent for the archive", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  github.add(1, "IC_pm", "alice", false, "@pm");
  const key = roleKey(repository, "Product", "IC_pm");
  const agentId = derivedAgentId(key);
  const agent = {
    id: agentId, labels: {}, status: "running", activeTurnId: "turn-1", pendingPermissions: 1, permission: { tool: "Bash", command: "rm -f $out/*" }, lastError: null,
    updatedAt: "2026-10-26T09:05:00Z", createdAt: "2026-10-26T09:01:30Z", archivedAt: null, workspaceId: null,
  };
  const wait = { permission: "Bash", command: "rm -f $out/*", startedAt: "2026-10-26T09:05:00Z" };
  const pass = (hung: Record<string, unknown>) => {
    const { hub, reads } = github.hubReads([1]);
    const lookups = { [key]: { idempotencyKey: key, phase: "completed", agentId, error: null, outcomeUnknown: false } };
    return hubFlow({
      configuration: settings, ready: ready(1), hub: hub as never, reads: { ...reads, lookups, agents: [agent], hung } as never, github: connection,
      decisions: decisions().connection, mode: "send",
    });
  };
  const asked = await pass({ [agentId]: wait });
  assert.deepEqual(asked.issues[0].report, {
    write: "question", id: questionId(key, "failed"), kind: "failed", result: "posted", url: github.comments[1].at(-1)!.url,
  });
  assert.match(github.comments[1].at(-1)!.body, /: Permission request pending: Bash `rm -f \$out\/\*` waited \d+ minutes with no answer, so YADA ended the run\. The Product run of /);
  assert.deepEqual((asked as Record<string, any>).hung, [agentId]);
});

// example-org/widget-app#2039: the opening and an agent's @review on one head started two Reviewers. The @review joins the opening's round
// (Book chapter 19, "The key"): the hub pass looks up only the round's key and reports only its first event.
test("a joined @review has the run of its round: the flow waits while that run runs, and after its review asks no failed question for the trigger", async (t) => {
  const { github, report, approve } = await delivering(t);
  await report();
  github.open(10, 1);
  const pr = github.pullOf(10);
  pr.comments.push({ id: "PRC_again", url: "https://github.test/pull/10#PRC_again", body: "@review\n🔨 **Worker**", createdAt: github.tick(), login: "example-reviewer", bot: true });
  const round = (waiting: string[] = [], running: string[] = []) => {
    const read = github.hubReads([1], waiting, running);
    delete read.reads.lookups[roleKey(repository, "Reviewer", "PRC_again")];
    read.hub.issues[0].events = read.hub.issues[0].events.filter((event) => event.eventId !== "PRC_again");
    return read;
  };
  assert.deepEqual(await report({ reads: round(["PR_10"]) }), { write: null, reason: "ST-1: The Reviewer run of https://github.test/pull/10 has not started yet." });
  assert.deepEqual(await report({ reads: round([], ["PR_10"]) }), { write: null, reason: "ST-1: The Reviewer run of https://github.test/pull/10 runs." });
  approve(10);
  assert.deepEqual(await report({ reads: round() }), { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.equal(github.comments[1].filter((comment) => /ended without its review/.test(comment.body)).length, 0);
});

test("a held Reviewer whose pr-checks suite stays queued gets one empty commit on its branch, and a dry run plans it without a write", async (t) => {
  const { github, report, pass } = await delivering(t);
  const { reportDryRun } = await dryRun();
  await report();
  // The Worker's pull request: GitHub queued the pr-checks suite of its head and gave it no check run. The Reviewer waits to start.
  github.open(10, 1, { branch: "yada/issue-1-st-1-part", suites: [{ app: "github-actions", status: "queued", runs: 0, at: "2026-10-26T09:05:00Z" }] });
  const reads = () => github.hubReads([1], ["PR_10"], []);
  // A dry run reads the suites, plans the empty commit, and writes nothing.
  const planned = await pass({ mode: "plan", reads: reads() });
  assert.deepEqual(planned.issues[0].report, { write: "rerun", id: "https://github.test/pull/10", result: "planned" });
  const effects = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: reads().hub as never, flow: planned, archiving: null }, blocked: null }).effects;
  assert.deepEqual(effects.filter((effect) => effect.kind === "rerun"), [{ kind: "rerun", issue: 1, pullRequestId: "PR_10", head: "a".repeat(40), branch: "yada/issue-1-st-1-part" }]);
  assert.equal(github.pullOf(10).head, "a".repeat(40));
  assert.ok(!github.operations.includes("CreateCommit"));
  // The send pass pushes one empty commit with the head's tree on top of the head, and moves the branch to it as a fast-forward.
  assert.deepEqual((await pass({ reads: reads() })).issues[0].report, { write: "rerun", id: "https://github.test/pull/10", result: "done" });
  const created = github.operations.indexOf("CreateCommit");
  assert.deepEqual(github.variables[created], { message: "ci: run pr-checks again", tree: "e".repeat(40), parents: ["a".repeat(40)] });
  assert.deepEqual(github.variables[github.operations.indexOf("UpdateRef")], { sha: "b".repeat(40), force: false });
  assert.equal(github.pullOf(10).head, "b".repeat(40));
  // The new head's suite stays queued too: YADA pushes no second commit, and asks the owner instead.
  github.pullOf(10).suites = [{ app: "github-actions", status: "queued", runs: 0, at: "2026-10-26T09:06:00Z" }];
  const asked = await pass({ reads: reads() });
  assert.deepEqual([asked.issues[0].report.write, asked.issues[0].report.kind], ["question", "failed"]);
  assert.match(github.comments[1].at(-1)!.body, new RegExp(`pr-checks for head ${"b".repeat(40)} is queued since 2026-10-26T09:06:00Z\\.`));
  assert.equal(github.operations.filter((name) => name === "CreateCommit").length, 1);
});

test("the drift check fetches origin/main one time, posts @architect for a changed file that the plan names, and the next pass removes the stale agent:approved", async (t) => {
  const { hubFlow } = await runner();
  const { checkout, first, seed } = await clonedRepository(t);
  const settings = await configuration(t, { checkout });
  const github = world();
  github.add(1, "IC_arch", "alice", false, "@architect");
  const plan = planBody.replace("- Acceptance criteria: AC-1.", "- Acceptance criteria: AC-1.\n- Files: `src/a.ts`.").replace("blocked=false -->", `blocked=false commit=${first} -->`);
  github.add(1, "issuecomment-4002", "example-reviewer", true, plan);
  github.labels[1] = [{ label: "agent:approved", added: true, login: "alice", bot: false, createdAt: github.tick() }];
  // A blocker of issue 1, closed as completed, merged a change of src/a.ts after the plan's base. The checkout has not fetched it yet.
  const root = seed(["rev-parse", "--show-toplevel"]);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "a.ts"), "export {};\n");
  seed(["add", "src/a.ts"]);
  seed(["commit", "-q", "-m", "feat: a"]);
  seed(["push", "-q", "origin", "HEAD:main"]);
  const head = seed(["rev-parse", "HEAD"]);
  const items = () => github.items().map((item) => item.issue === 1 ? { ...item, blockedBy: [{ number: 5, state: "CLOSED", stateReason: "COMPLETED" }] } : item);
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const run = async (given: ProjectConfiguration = settings, mode: WriteMode = "send", waiting: string[] = []) => {
    const { hub, reads } = github.hubReads([1], waiting);
    const state = await hubFlow({
      configuration: given, ready: readyOn(github.cards, 1), hub: hub as never, reads: reads as never, github: connection, decisions: decisions().connection, mode,
      items: items() as never,
    });
    return { hub, state };
  };
  const pass = async (given: ProjectConfiguration = settings, mode: WriteMode = "send", waiting: string[] = []) => (await run(given, mode, waiting)).state.issues[0].report;
  // A checkout that cannot fetch fails the issue's reads.
  const failed = await pass(await configuration(t, { checkout: join(checkout, "missing") }));
  assert.equal(failed.result, "failed");
  assert.match(failed.reason!, new RegExp(`^Cannot fetch origin/main in ${checkout}/missing: `));
  // The pass fetches origin/main and finds the change.
  const drift = await pass();
  const posted = github.comments[1].at(-1)!;
  assert.deepEqual(drift, { write: "command", id: "architect@drift-r1", result: "posted", url: posted.url });
  assert.equal(posted.body, [
    "@architect", "🤖 **YADA**", "",
    `The blockers of #1 merged their code. origin/main moved from ${first}, the base of the approved plan revision 1 (https://github.test/issues/1#issuecomment-4002), to ${head}. These files that the plan names changed:`,
    "- `src/a.ts`", "", issueBrief(), "", marker("architect@drift-r1"),
  ].join("\n"));
  // The next pass removes the label of the old plan: a dry run plans it, and a send pass removes it.
  const planned = await run(settings, "plan", [posted.id]);
  assert.deepEqual(planned.state.issues[0].report, { write: "label", id: "agent:approved", result: "planned" });
  const { reportDryRun } = await dryRun();
  const effects = reportDryRun({
    state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: { ...planned.hub, creation: null } as never, flow: planned.state, archiving: null }, blocked: null,
  }).effects;
  assert.deepEqual(effects.filter((effect) => effect.kind === "unlabel"), [{ kind: "unlabel", issue: 1, label: "agent:approved" }]);
  assert.deepEqual(await pass(settings, "send", [posted.id]), { write: "label", id: "agent:approved", result: "removed" });
  assert.deepEqual(github.labels[1].at(-1), { label: "agent:approved", added: false, login: "example-author", bot: true, createdAt: github.labels[1].at(-1)!.createdAt });
  assert.deepEqual(await pass(settings, "send", [posted.id]), { write: null, reason: `The Architect run of ${posted.url} has not started yet.` });
});

// The acceptance chain of #697 (plan T-10): A (#1) blocks B (#2), and B comes first on the board. B has no admission record while A
// has no approved plan. B gets its Architect run while A's Worker runs. The first pass after A's last code merge posts B's @worker
// ST-1, and the next hub pass starts it. A change of a file that B's plan names gives @architect again before any @worker.
async function chain(t: TestContext, changed: boolean) {
  const { hubFlow } = await runner();
  const { checkout, first, seed } = await clonedRepository(t);
  const settings = await configuration(t, { checkout });
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  // The writes of the chain come after B's admission record, at the hub pass time 09:30.
  for (let minute = 0; minute < 40; minute += 1) github.tick();
  github.parents.push(2);
  github.recordLabels[1] = ["skip-pm"];
  github.unrecorded.add(2);
  github.labels[2] = [{ label: "skip-pm", added: true, login: "alice", bot: false, createdAt: github.tick() }];
  const items = () => github.items().map((item) => item.issue === 2 ? { ...item, blockedBy: [{ number: 1, state: "OPEN", stateReason: null }] } : item);
  const pass = async (running: string[] = []) => {
    const { hub, reads } = github.hubReads([2, 1], [], running);
    const state = await hubFlow({
      configuration: settings, ready: readyOn(github.cards, 2, 1), hub: hub as never, reads: reads as never, github: connection, decisions: decisions().connection,
      mode: "send", items: items() as never,
    });
    return { b: state.issues[0].report, a: state.issues[1].report };
  };
  const approve = (issue: number) => (github.labels[issue] ??= []).push({ label: "agent:approved", added: true, login: "alice", bot: false, createdAt: github.tick() });
  // A has no plan yet: A gets @architect, and B waits with no admission record.
  const planless = await pass();
  assert.equal(planless.a.id, "architect@admission-2026-10-26T09:00:00Z");
  assert.deepEqual(planless.b, { write: null, reason: "It waits for #1." });
  assert.deepEqual(github.comments[2] ?? [], []);
  // A's plan is approved: A gets @worker ST-1, and B gets its admission record in the same pass.
  github.add(1, "issuecomment-4001", "example-reviewer", true, planBody);
  approve(1);
  const planned = await pass();
  assert.equal(planned.a.id, "worker-ST-1@plan-r1");
  assert.equal(planned.b.write, "admission");
  // While A's Worker runs, B gets its @architect.
  const worker = github.comments[1].at(-1)!.id;
  const architect = await pass([worker]);
  assert.deepEqual(architect.a, { write: null, reason: `ST-1: The Worker run of ${github.comments[1].at(-1)!.url} runs.` });
  assert.deepEqual(architect.b, { write: "command", id: "architect@admission-2026-10-26T09:30:00Z", result: "posted", url: github.comments[2].at(-1)!.url });
  // B's plan names src/b.ts and its base. After its approval, B waits for A's code merge.
  const plan = planBody.replace("- Acceptance criteria: AC-1.", "- Acceptance criteria: AC-1.\n- Files: `src/b.ts`.").replace("blocked=false -->", `blocked=false commit=${first} -->`);
  github.add(2, "issuecomment-4002", "example-reviewer", true, plan);
  approve(2);
  assert.deepEqual((await pass([worker])).b, { write: null, reason: "It waits for the code merge of #1." });
  // A's pull request merges. With changed, it changed src/b.ts. A stays open for its Book pass.
  if (changed) {
    const root = seed(["rev-parse", "--show-toplevel"]);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "b.ts"), "export {};\n");
    seed(["add", "src/b.ts"]);
    seed(["commit", "-q", "-m", "feat: b"]);
    seed(["push", "-q", "origin", "HEAD:main"]);
  }
  github.open(10, 1, { state: "MERGED" });
  const merged = await pass();
  return { github, merged, head: seed(["rev-parse", "HEAD"]), first };
}

test("a chain A then B: B plans while A's Worker runs, and its @worker ST-1 comes in the first pass after A's last code merge", async (t) => {
  const { github, merged } = await chain(t, false);
  const posted = github.comments[2].at(-1)!;
  assert.deepEqual(merged.b, { write: "command", id: "worker-ST-1@plan-r1", result: "posted", url: posted.url });
  assert.equal(posted.body, `@worker ST-1\n🤖 **YADA**\n\nBrief: ST-1 of the approved plan revision 1, https://github.test/issues/2#issuecomment-4002.\n\n${marker("worker-ST-1@plan-r1")}`);
  // The next hub pass finds B's Worker command as an event to start.
  const { hub } = github.hubReads([2], [posted.id]);
  assert.deepEqual(hub.issues[0].events.at(-1), {
    role: "Worker", eventId: posted.id, url: posted.url, operationId: roleKey(repository, "Worker", posted.id), agentId: derivedAgentId(roleKey(repository, "Worker", posted.id)),
    start: "pending",
  });
});

test("a chain A then B: A's merge that changes a file of B's plan gives B's @architect again before any @worker", async (t) => {
  const { github, merged, head, first } = await chain(t, true);
  const posted = github.comments[2].at(-1)!;
  assert.deepEqual(merged.b, { write: "command", id: "architect@drift-r1", result: "posted", url: posted.url });
  assert.match(posted.body, new RegExp(`origin/main moved from ${first}, the base of the approved plan revision 1 \\(https://github\\.test/issues/2#issuecomment-4002\\), to ${head}\\. These files that the plan names changed:\n- \`src/b\\.ts\``));
  assert.equal(github.comments[2].some((comment) => comment.body.startsWith("@worker")), false);
});

// Project hooks (Book chapter 22, "Hooks"): after the ready notice of the human merge, the pass runs each hook's command once per pull
// request and head, without a shell, in YADA's root directory, with the hook input on its standard input, and posts the run record when
// it exits with 0. The command here is a small script of the test fixtures, named by a path relative to YADA's root.
async function hooking(t: TestContext, mode: "ok" | "fail" | "sleep", timeoutSeconds = 30, run?: readonly string[]) {
  const folder = await mkdtemp(join(tmpdir(), "yada-hook-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const hook = { name: "announce", on: "review-ready", run: run ?? [process.execPath, "test/fixtures/hook-command.mjs", folder, mode], timeoutSeconds };
  const flow = await delivering(t, planBody, undefined, undefined, { humanMerge: true, hooks: [hook] } as never);
  await flow.pass();
  flow.github.open(10, 1);
  flow.approve(10);
  assert.equal((await flow.report()).write, "notice");
  const notice = flow.github.comments[1].at(-1)!;
  const { hookRunId } = await import("../src/questions.ts") as Record<string, any>;
  const id: string = hookRunId("announce", "review-ready", repository, 1, 10, "a".repeat(40));
  const starts = async () => (await readFile(join(folder, "started"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { ...flow, folder, notice, id, starts };
}
const printedOf = (state: Awaited<ReturnType<Awaited<ReturnType<typeof runner>>["hubFlow"]>>, reportFlow: Awaited<ReturnType<typeof runner>>["reportFlow"]) =>
  reportFlow({ phase: "Ready", projectName: "one", issues: [{ issue: 1, checkpoint: "Hub", events: [] }] }, state);

test("a hook that exits with 0 gets the exact hook input on its standard input, and the pass posts its run record; the next pass runs it no more", async (t) => {
  const { github, report, folder, notice, id, starts } = await hooking(t, "ok");
  const head = "a".repeat(40);
  const shown = await report();
  const posted = github.comments[1].at(-1)!;
  assert.deepEqual(shown, { write: "hook", id, result: "posted", url: posted.url });
  assert.equal(posted.body, [
    `<!-- yada-hook:v1 {"id":"${id}","hook":"announce","on":"review-ready","pr":"https://github.test/pull/10","head":"${head}"} -->`,
    `The hook announce ran for PR https://github.test/pull/10 at head ${head} (review-ready).`,
  ].join("\n"));
  assert.equal(await readFile(join(folder, "input.json"), "utf8"), JSON.stringify({
    version: 1, id, hook: "announce", event: "review-ready", project: "one", repository, issue: { number: 1, url: "https://github.test/issues/1" },
    pullRequest: { number: 10, url: "https://github.test/pull/10", title: "PR 10", head, branch: "codex/pr-10", base: null }, notice: notice.url, gates: [], earlier: [],
  }));
  assert.equal(await starts(), 1);
  // The record is the memory of the run: the next pass waits for the person, and the command does not start again.
  assert.deepEqual(await report(), { write: null, reason: `ST-1: PR https://github.test/pull/10 at head ${head} waits for a human review and merge: ${notice.url}` });
  assert.equal(await starts(), 1);
});

test("a hook that exits with 3 leaves no record and fails the pass with its status and the last line of its standard error; the next pass runs it again", async (t) => {
  const { github, pass, reportFlow, id, notice, starts } = await hooking(t, "fail");
  const { exitStatus } = await import("../src/exit-status.ts");
  const state = await pass();
  assert.deepEqual(state.issues[0].report, { write: "hook", id, result: "failed", reason: "The hook announce exited with status 3: the last line" });
  assert.equal(github.comments[1].at(-1)!.id, notice.id);
  assert.equal(exitStatus(printedOf(state, reportFlow)), 1);
  assert.equal((await pass()).issues[0].report.result, "failed");
  assert.equal(await starts(), 2);
});

test("a hook that runs past its timeout is ended, SIGTERM then SIGKILL, and fails the pass with the timeout; no process is left", async (t) => {
  const { github, pass, id, notice, folder } = await hooking(t, "sleep", 1);
  const started = Date.now();
  const state = await pass();
  assert.deepEqual(state.issues[0].report, { write: "hook", id, result: "failed", reason: "The hook announce did not end within 1 seconds" });
  // The command ignores SIGTERM: the SIGKILL 2 seconds later ends it.
  assert.ok(Date.now() - started >= 2_900, `${Date.now() - started} ms`);
  const pid = Number(await readFile(join(folder, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(github.comments[1].at(-1)!.id, notice.id);
});

test("a hook command that does not exist fails the pass with the reason, and the pass does not throw", async (t) => {
  const { pass, id } = await hooking(t, "ok", 30, ["/nonexistent/yada-hook-command"]);
  const { report } = (await pass()).issues[0];
  assert.deepEqual([report.write, report.id, report.result], ["hook", id, "failed"]);
  assert.match(report.reason!, /^The hook announce could not start: .*ENOENT/);
});

test("a dry run plans the hook and does not start its command", async (t) => {
  const { github, pass, id, notice, starts } = await hooking(t, "ok");
  const { reportDryRun } = await dryRun();
  const planned = await pass({ mode: "plan" });
  assert.deepEqual(planned.issues[0].report, { write: "hook", id, result: "planned" });
  assert.equal(await starts(), 0);
  assert.equal(github.comments[1].at(-1)!.id, notice.id);
  const effects = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: github.hubReads([1]).hub as never, flow: planned, archiving: null }, blocked: null }).effects;
  assert.deepEqual(effects, [{ kind: "hook", issue: 1, id, hook: "announce" }]);
});

test("a run record whose post fails after the exit with 0 fails the pass, and the next pass starts the command again", async (t) => {
  const { github, report, id, starts } = await hooking(t, "ok");
  github.posts.refuse = "Something went wrong.";
  const failed = await report();
  assert.deepEqual([failed.write, failed.id, failed.result], ["hook", id, "failed"]);
  assert.equal(await starts(), 1);
  delete github.posts.refuse;
  assert.deepEqual([(await report()).write, (await report()).write], ["hook", null]);
  assert.equal(await starts(), 2);
});

// YF-06 (Book chapter 22, "Read, decide, execute"): the same facts, clock, and pack give the same action order and the same report in a
// dry run and in a send pass. The dry run writes nothing. A write takes its facts from the pass's own read, never from an earlier plan,
// and the read cache changes no decision.
const writeOperations: Readonly<Record<string, string>> = {
  AddLabel: "label", RemoveLabel: "unlabel", MergePullRequest: "merge", AddComment: "comment", MoveCard: "move", CloseIssueCompleted: "close",
  CloseIssueNotPlanned: "close", ClosePullRequest: "close", CreateIssue: "child", CreateLabeledIssue: "issue", AddSubIssue: "child-link",
  AddProjectItem: "child-item", AddBlockedBy: "child-dependency", RemoveBlockedBy: "unblock", UpdateIssueTitle: "retitle", UpdateIssueBody: "describe",
  DispatchWorkflow: "dispatch", UpdateRef: "rerun", CreateCommit: "rerun", UpdatePullRequestBase: "retarget", Decisions: "decisions",
};
const commentEffects = new Set(["admission", "command", "question", "closure", "notice", "triage"]);
const writesOf = (operations: readonly string[]) => operations.filter((name) => name in writeOperations).map((name) => writeOperations[name]);

// Issue 1 with an approved head whose checks succeeded, which merges, and issue 2 with a passed spec judgment, which gets its label.
async function mergeAndLabel(t: TestContext) {
  const delivery = await delivering(t);
  const { github, pass, approve } = delivery;
  await pass();
  github.open(10, 1);
  approve(10);
  github.parents.push(2);
  github.add(2, "IC_pm_2", "alice", false, "@pm");
  github.add(2, "IC_spec_2", "example-reviewer", true, specBody);
  const { createHash } = await import("node:crypto");
  github.add(2, "IC_judgment_2", "example-author", true, judgmentBody({
    operationId: roleKey(repository, "Product", "IC_pm_2"), point: "Product", resultUrl: "https://github.test/issues/2#IC_spec_2", questions: specQuestions,
    ruleset: hubRuleset, digest: `sha256:${createHash("sha256").update(specBody).digest("hex")}`,
    answers: Object.fromEntries(specQuestions.map(({ name }) => [name, { type: "predicate" as const, probability: name === "spec_has_mockups" ? 0.02 : 0.98 }])),
  }));
  return delivery;
}

// The writes of one pass over issue 1 (its merge) and issue 2 (its label) in the board order given, in plan or send mode. The Decisions
// API call counts as a write in the order of the GitHub writes.
async function orderedPass(t: TestContext, order: readonly number[], prepare?: (github: ReturnType<typeof world>) => void) {
  const { hubFlow } = await runner();
  const { reportDryRun } = await dryRun();
  const run = async (mode: WriteMode) => {
    const { github, settings, connection, api } = await mergeAndLabel(t);
    prepare?.(github);
    const logged = { ...api.connection, fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      github.operations.push("Decisions");
      return api.connection.fetch(url, init);
    }) as typeof fetch };
    const { hub, reads } = github.hubReads([...order]);
    const from = github.operations.length;
    const state = await hubFlow({
      configuration: settings, ready: readyOn(github.cards, ...order), hub: hub as never, reads: reads as never, github: connection, decisions: logged,
      mode, items: github.items() as never, order: github.cardOrder(),
    });
    const effects = reportDryRun({
      state: { phase: "Ready", projectName: "one", issues: [] }, stages: { hub: { ...hub, creation: null } as never, flow: state, archiving: null }, blocked: null,
    }).effects.map((effect) => commentEffects.has(effect.kind) ? "comment" : effect.kind);
    return { state, writes: writesOf(github.operations.slice(from)), effects };
  };
  return { planned: await run("plan"), sent: await run("send") };
}
const shownReports = (state: Awaited<ReturnType<typeof orderedPass>>["sent"]["state"]) =>
  state.issues.map(({ issue, step, report }) => ({ issue, action: step && "action" in step ? step.action.type : null, write: report.write, id: report.id }));

// The released send pass makes the immediate writes (labels, the call, titles, backlog issues, hooks, merges, empty commits, retargets,
// and dispatches) in board order. The dry run lists them in that order too.
for (const [order, expected] of [[[1, 2], ["merge", "label"]], [[2, 1], ["label", "merge"]]] as const) {
  test(`YF-06: in board order ${order.join(", ")} the send pass and the dry run make the immediate writes ${expected.join(", ")}, and the dry run writes nothing`, async (t) => {
    const { planned, sent } = await orderedPass(t, order);
    assert.deepEqual(planned.writes, []);
    assert.deepEqual(planned.effects, expected);
    assert.deepEqual(sent.writes, expected);
    assert.deepEqual(shownReports(sent.state), shownReports(planned.state));
  });
}

// The deferred writes come after every immediate write, also of a later issue: the comment posts in board order, with a judgment comment
// that only a send pass knows, because it depends on the answer of the Decisions API, and then the card moves.
test("YF-06: a command of an earlier issue posts after the immediate writes of later issues, and only the send pass posts the judgment comment of the call", async (t) => {
  const { planned, sent } = await orderedPass(t, [3, 1, 2, 4], (github) => {
    github.parents.push(3, 4);
    github.add(4, "IC_pm_4", "alice", false, "@pm");
    github.add(4, "IC_spec_4", "example-reviewer", true, specBody);
  });
  assert.deepEqual(planned.writes, []);
  // The dry run lists what it knows: the call, but not the comment of its answer.
  assert.deepEqual(planned.effects, ["merge", "label", "decisions", "comment", "move"]);
  assert.deepEqual(sent.writes, ["merge", "label", "decisions", "comment", "comment", "move"]);
  assert.deepEqual(sent.state.posting?.results.map(({ issue, field }) => [issue, field]), [[3, "command"], [4, "judgment"]]);
  assert.deepEqual(shownReports(sent.state).map(({ issue, action }) => [issue, action]), [[3, "Command"], [1, "Merge"], [2, "Label"], [4, "Judge"]]);
});

test("YF-06: a stop before a write repeats the same write, and a stop after a write whose answer was lost does not repeat it", async (t) => {
  const { hubFlow } = await runner();
  const { github, settings, connection, api } = await mergeAndLabel(t);
  // The answer of the first AddLabel is lost after GitHub applied it: the pass stops after the effect.
  let lost = false;
  const lossy = (async (url: string | URL | Request, init?: RequestInit) => {
    const answer = await github.fetch(url, init);
    if (!lost && /mutation AddLabel\b/.test(String(init?.body ?? ""))) {
      lost = true;
      throw new Error("socket hang up");
    }
    return answer;
  }) as typeof fetch;
  const run = (fetch: typeof globalThis.fetch) => {
    const { hub, reads } = github.hubReads([1, 2]);
    return hubFlow({
      configuration: settings, ready: readyOn(github.cards, 1, 2), hub: hub as never, reads: reads as never, github: { ...connection, fetch }, decisions: api.connection,
      mode: "send", items: github.items() as never, order: github.cardOrder(),
    });
  };
  // GitHub refuses the merge: the pass stops before the effect, and the next pass makes the same merge at the same head.
  github.merges.refuse = "Base branch was modified.";
  const first = await run(lossy);
  assert.deepEqual(first.issues.map(({ report }) => [report.write, report.result]), [["merge", "failed"], ["label", "failed"]]);
  delete github.merges.refuse;
  const second = await run(github.fetch);
  assert.deepEqual(second.issues[0].report, { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  // The label that GitHub applied counts: the next pass adds it no more.
  assert.notEqual(second.issues[1].report.write, "label");
  assert.equal(github.operations.filter((name) => name === "AddLabel").length, 1);
  assert.equal(github.operations.filter((name) => name === "MergePullRequest").length, 2);
});

test("YF-06: an absent, corrupt, stale, or other-key pulls file gives a fresh read and the same step as a valid file, and a dry run uses no file", async (t) => {
  const { hubFlow } = await runner();
  const { pullsText } = await import("../src/read-cache.ts");
  const { readFile: read, writeFile: write } = await import("node:fs/promises");
  const key = { updatedAt: "2026-10-26T09:00:00Z", pullRequests: [{ number: 10, updatedAt: "2026-10-26T09:20:00Z", reviews: 1 }] };
  // Issue 1 with its merged pull request: its next step needs the subtask pull requests, and none is open.
  const merged = async (file: ((valid: string) => string) | null, mode: WriteMode = "send") => {
    const { github, pass, approve, settings, connection, api } = await delivering(t);
    await pass();
    github.open(10, 1);
    approve(10);
    await pass();
    assert.equal(github.pullOf(10).state, "MERGED");
    const cache = await mkdtemp(join(tmpdir(), "yada-flow-cache-"));
    t.after(() => rm(cache, { recursive: true, force: true }));
    const { hub, reads } = github.hubReads([1]);
    const valid = pullsText(1, key, "2026-10-26T09:10:00Z", []);
    if (file !== null) await write(join(cache, "1.pulls.json"), file(valid));
    const from = github.operations.length;
    const state = await hubFlow({
      configuration: settings, ready: readyOn(github.cards, 1), hub: hub as never, reads: { ...reads, keys: { 1: key } } as never, github: connection,
      decisions: api.connection, mode, items: github.items() as never, order: github.cardOrder(), cache,
    } as never);
    const after = await read(join(cache, "1.pulls.json"), "utf8").catch(() => null);
    return { step: state.issues[0].step, reads: github.operations.slice(from).filter((name) => name === "SubtaskPullRequests").length, after };
  };
  const fresh = await merged(null);
  assert.equal(fresh.reads, 1);
  assert.ok(fresh.after !== null);
  // The file that the fresh read wrote is a hit: the same step without a read.
  const hit = await merged(() => fresh.after!);
  assert.deepEqual([hit.step, hit.reads], [fresh.step, 0]);
  for (const [name, file] of [
    ["corrupt", () => "{"],
    ["stale", (valid: string) => valid.replace("2026-10-26T09:10:00Z", "2026-10-26T08:00:00Z")],
    ["other key", () => fresh.after!.replace('"updatedAt":"2026-10-26T09:00:00Z"', '"updatedAt":"2026-10-26T09:05:00Z"')],
  ] as const) {
    const miss = await merged(file);
    assert.deepEqual([miss.step, miss.reads], [fresh.step, 1], name);
    assert.equal(miss.after, fresh.after, name);
  }
  // A dry run reads again and writes no file.
  const dry = await merged(null, "plan");
  assert.deepEqual([dry.step, dry.reads, dry.after], [fresh.step, 1, null]);
});

test("YF-06: an open pull request is read again in each pass: the same head with new checks or a new approval merges, and a changed head merges at the head of the pass's read", async (t) => {
  const { github, pass, approve } = await delivering(t);
  await pass();
  github.open(10, 1);
  approve(10);
  // The same head with a running check waits. The check's success under the same head merges in the next pass.
  github.pullOf(10).checks[1].result = "pending";
  const waiting = await pass();
  assert.equal(waiting.issues[0].report.write, null);
  // A dry run plans the merge at the head of its read. Then a new head comes, and its approval.
  github.pullOf(10).checks[1].result = "success";
  const planned = await pass({ mode: "plan" });
  assert.deepEqual(planned.issues[0].report, { write: "merge", id: "https://github.test/pull/10", result: "planned" });
  github.pullOf(10).head = "b".repeat(40);
  const unapproved = await pass({ mode: "plan" });
  assert.notEqual(unapproved.issues[0].report.write, "merge");
  approve(10);
  const sent = await pass();
  assert.deepEqual(sent.issues[0].report, { write: "merge", id: "https://github.test/pull/10", result: "merged" });
  assert.deepEqual(github.variables[github.operations.indexOf("MergePullRequest")], { id: "PR_10", head: "b".repeat(40) });
});

test("YF-06: a command that a stale read does not show is not posted twice, and the dry run and the send pass report it as existing", async (t) => {
  const { hubFlow } = await runner();
  const settings = await configuration(t);
  const github = world();
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const api = decisions();
  const stale = github.hubReads([1]);
  const run = (mode: WriteMode) => hubFlow({
    configuration: settings, ready: ready(1), hub: stale.hub as never, reads: stale.reads as never, github: connection, decisions: api.connection, mode,
  });
  const first = await run("send");
  assert.equal(first.issues[0].report.result, "posted");
  const planned = await run("plan");
  const sent = await run("send");
  assert.deepEqual(planned.issues[0].report, { ...first.issues[0].report, result: "exists" });
  assert.deepEqual(sent.issues[0].report, planned.issues[0].report);
  assert.equal(github.operations.filter((name) => name === "AddComment").length, 1);
});

// A dry run's planned merge gives no permission to a later pass: each send pass decides from its own read of the pull request.
for (const [change, apply] of [
  ["a newer changes-requested review of the same head revokes the approval", (github: ReturnType<typeof world>) => {
    const pr = github.pullOf(10);
    pr.reviews.push({
      id: `PRR_${pr.reviews.length + 1}`, url: `https://github.test/pull/10#review-${pr.reviews.length + 1}`, submittedAt: github.tick(), login: "example-reviewer",
      body: `🔍 **Reviewer**\n[paseo-review:changes-requested]\n\n<!-- paseo-review:v1 round=2 head=${pr.head} verdict=changes-requested -->`,
    });
  }],
  ["the base changes under the same head", (github: ReturnType<typeof world>) => { github.pullOf(10).base = "feature-x"; }],
  ["a check of the same head fails", (github: ReturnType<typeof world>) => { github.pullOf(10).checks[1].result = "failure"; }],
] as const) {
  test(`YF-06: after a dry run planned the merge, ${change}: the send pass merges nothing`, async (t) => {
    const { github, pass, approve } = await delivering(t);
    await pass();
    github.open(10, 1, { base: "main" });
    approve(10);
    const planned = await pass({ mode: "plan" });
    assert.deepEqual(planned.issues[0].report, { write: "merge", id: "https://github.test/pull/10", result: "planned" });
    apply(github);
    const sent = await pass();
    assert.notEqual(sent.issues[0].report.write, "merge");
    assert.equal(github.operations.filter((name) => name === "MergePullRequest").length, 0);
    assert.equal(github.pullOf(10).state, "OPEN");
  });
}
