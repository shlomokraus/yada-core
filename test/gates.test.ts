import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EventPullRequest, RoleFacts } from "../src/events.ts";
import type { IssueComment } from "../src/github.ts";
import { admissionComments } from "../src/admission.ts";

// The gate contract (Book chapter 22, "Gates"): a gate gets the facts of an approved head whose checks passed, and gives a
// result: the reads that it needs, a wait, a proposed @fix or workflow dispatch, a question for the owner, or its pass. The core keeps
// the Reviewer's approval of the current head and the checks, turns each proposal into a validated action, and fails closed when a gate
// throws or gives an unknown result. The modules load inside the tests, as they did while the tests were marked todo.
const events = () => import("../src/events.ts") as Promise<Record<string, any>>;
const flow = () => import("../src/flow.ts") as Promise<Record<string, any>>;
const questions = () => import("../src/questions.ts") as Promise<Record<string, any>>;
const gateRunner = () => import("../src/gate-runner.ts" as string) as Promise<Record<string, any>>;

const login = "one-login";
const one = { owner: login, author: login, reviewer: login };
const repository = "example/one";
const issueUrl = "https://github.test/issues/1";
const url = (id: string) => `${issueUrl}#${id}`;
const admittedAt = "2026-11-23T09:00:00Z";
const now = "2026-11-23T12:30:00Z";
const head = "a".repeat(40);
const prUrl = (number: number) => `https://github.test/pull/${number}`;
const marker = (key: string) => `<!-- yada-command:v1 {"key":"${key}"} -->`;
const yadaCommand = (first: string, key: string) => [first, "🤖 **YADA**", "", marker(key)].join("\n");
const sha = (parts: readonly unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

type Comment = Readonly<{ id: string; url: string; body: string | null; createdAt: string; author: string | null }>;
const comment = (id: string, createdAt: string, body: string): Comment => ({ id, url: url(id), body, createdAt, author: login });
const issue = { number: 1, url: issueUrl, title: "One", body: "Body of one", author: login };
const verdictBody = (verdict: string) => ["🔍 **Reviewer**", `[paseo-review:${verdict}]`, "", `<!-- paseo-review:v1 round=1 head=${head} verdict=${verdict} -->`].join("\n");
const approved = { id: "PRR_ok", url: `${prUrl(10)}#PRR_ok`, body: verdictBody("approved"), submittedAt: "2026-11-23T11:30:00Z", author: login };
const opened = (extra: Partial<EventPullRequest> = {}): EventPullRequest => ({
  id: "PR_10", number: 10, url: prUrl(10), title: "One", body: "🔨 **Worker**\nST-1 of #1\nPart of #1", author: login,
  createdAt: "2026-11-23T11:10:00Z", labels: ["agent:subtask"], branch: "yada/issue-1-st-1-part", closes: [], comments: [], reviews: [approved], ...extra,
});
const record = (): IssueComment => ({
  id: "IC_record", url: url("IC_record"), body: admissionComments({ at: admittedAt, labels: [], title: "One", text: "Body of one" }).at(-1)!.body,
  createdAt: admittedAt, author: login, editor: null, lastEditedAt: null,
});
const rule = { words: "YADA may approve a spec or a plan for me when the Decisions API approves every answer.", at: "2026-11-20T09:00:00Z" };
const worker = comment("IC_w", "2026-11-23T10:00:00Z", yadaCommand("@worker", `worker@admission-${admittedAt}`));
const gatekeeper = { name: "merge-check", app: "github-actions", result: "failure", at: "2026-11-23T11:20:00Z" };
const domainReview = { name: "owner-check", app: null, result: "failure", at: "2026-11-23T11:15:00Z" };
const lint = { name: "lint", app: "github-actions", result: "success", at: "2026-11-23T11:10:00Z" };
// A human merge with two human gates, and a project where YADA merges a CLEAN head itself.
const human = { requiredChecks: ["merge-check"], trustedChecks: { "merge-check": "github-actions" }, humanMerge: true, humanGates: ["owner-check", "merge-check"] };
const auto = { requiredChecks: [], trustedChecks: {} };
const pull = (changes: Record<string, unknown> = {}) => ({
  id: "PR_10", number: 10, url: prUrl(10), title: "One", body: "🔨 **Worker**\nST-1 of #1\nPart of #1", st: 1, state: "OPEN", head,
  mergeState: "BLOCKED", closes: [], checks: [gatekeeper, domainReview, lint], branch: "yada/issue-1-st-1-part", ...changes,
});

// The facts of issue 1 in login mode, with pull request 10, which the Reviewer approved at head.
async function facts(given: Record<string, unknown> = {}, pr = opened(), comments: readonly Comment[] = []) {
  const { roleEvents } = await events();
  const roleFacts: RoleFacts = { issue, comments: [worker, ...comments], pullRequests: [pr] };
  const found = roleEvents(roleFacts, one, admittedAt);
  assert.ok(typeof found !== "string", String(found));
  const { merge = human, pull: pullChanges = {}, ...rest } = given as { merge?: unknown; pull?: Record<string, unknown> };
  return {
    repository, issue: 1, admittedAt, route: { product: false, architect: false }, owner: login, logins: one, agentLogin: login, answerLogin: login, rule,
    facts: roleFacts, events: found, runs: Object.fromEntries((found as { id: string }[]).map((event) => [event.id, "ended"])),
    comments: [record(), ...[worker, ...comments].map((item) => ({ ...item, body: item.body!, editor: null, lastEditedAt: null }))], labels: [], issueLabels: [],
    now, merge, pulls: { 1: [pull(pullChanges)] }, states: { 1: { id: "I_1", state: "OPEN", stateReason: null } }, items: [], baseBranch: "dev", ...rest,
  };
}
// The merge settings of declared and loaded gates that agree.
const declare = (gates: readonly { name: string }[]) => ({ gateNames: gates.map((each) => each.name), gates });
const gate = (name: string, decide: (input: any) => unknown, settings?: unknown) => ({ name, decide, ...settings === undefined ? {} : { settings } });
const passing = gate("pass", () => ({ passes: {} }));
const merged = { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } };

test("without a gate, and with an empty gate list, the merge rule gives the same notice and the same merge as before", async () => {
  const { flowStep } = await flow();
  const { mergeReadyNoticeId } = await questions();
  const plain = flowStep(await facts());
  assert.equal(plain.action?.type, "Notice");
  assert.equal(plain.action?.id, mergeReadyNoticeId(repository, 1, 10, head));
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([]) } })), plain);
  // A gate that passes without an approval, a paragraph, or an ID part leaves the notice as it is.
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([passing]) } })), plain);
  assert.deepEqual(flowStep(await facts({ merge: auto, pull: { mergeState: "CLEAN" } })), merged);
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...declare([passing]) }, pull: { mergeState: "CLEAN" } })), merged);
});

test("the notice ID keeps its parts: a gate's ID parts follow the head and come before the stack, so a notice of the AI review stays found after a restart", async () => {
  const { mergeReadyNoticeId } = await questions();
  const base = ["yada.notice.v1.merge-ready", repository, 1, 10, head];
  assert.equal(mergeReadyNoticeId(repository, 1, 10, head), `n-${sha(base)}`);
  assert.equal(mergeReadyNoticeId(repository, 1, 10, head, ["external-review"]), `n-${sha([...base, "external-review"])}`);
  assert.equal(mergeReadyNoticeId(repository, 1, 10, head, ["external-review", "external-threads-2"]), `n-${sha([...base, "external-review", "external-threads-2"])}`);
  const stack = [{ issue: 2, pr: { number: 11, url: prUrl(11), merged: false } }];
  assert.equal(mergeReadyNoticeId(repository, 1, 10, head, ["external-review"], stack), `n-${sha([...base, "external-review", "stack:2#11"])}`);
});

test("a gate gets the facts of the approved head, and its wait holds the notice of a human merge and YADA's own merge", async () => {
  const { flowStep, flowCards } = await flow();
  const seen: any[] = [];
  const waiting = gate("example", (input) => {
    seen.push(input);
    return { waits: "The example gate waits.", column: "In work" };
  }, { level: 2 });
  const due = await facts({ merge: { ...human, ...declare([waiting]) } });
  const step = flowStep(due);
  assert.deepEqual(step, { waits: "The example gate waits.", column: "In work" });
  assert.deepEqual(flowCards(due, step), [{ issue: 1, column: "AI review" }]);
  const input = seen[0];
  assert.deepEqual(
    { repository: input.repository, issue: input.issue, baseBranch: input.baseBranch, pr: input.pr, review: input.review, commands: input.commands, settings: input.settings },
    { repository, issue: 1, baseBranch: "dev", pr: { number: 10, url: prUrl(10), head }, review: approved.url, commands: [], settings: { level: 2 } },
  );
  assert.equal(input.read.number, 10);
  // Without a human merge the wait holds YADA's merge of a CLEAN head.
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...declare([waiting]) }, pull: { mergeState: "CLEAN" } })), { waits: "The example gate waits.", column: "In work" });
});

test("the core keeps the Reviewer's approval of the current head and the checks before any gate: a gate that passes cannot approve a head", async () => {
  const { flowStep } = await flow();
  let called = 0;
  const counting = gate("count", () => {
    called += 1;
    return { passes: { approval: "the example approved it" } };
  });
  // An approval of an older head: the gate is not asked.
  const older = { ...approved, body: approved.body.replaceAll(head, "b".repeat(40)) };
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...declare([counting]) }, pull: { mergeState: "CLEAN" } }, opened({ reviews: [older] }))),
    { waits: `PR ${prUrl(10)} has no approving review of its head ${head}.` });
  // A required check without a result: the gate is not asked.
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, requiredChecks: ["test"], ...declare([counting]) }, pull: { mergeState: "CLEAN" } })),
    { waits: `Check test has no result on ${head}.` });
  assert.equal(called, 0);
});

test("the gates run in their order, each one after the one before it passed, and the passes of all of them go into the notice", async () => {
  const { flowStep } = await flow();
  const { mergeReadyNoticeId } = await questions();
  const order: string[] = [];
  const first = gate("first", () => {
    order.push("first");
    return { passes: { approval: "the first gate approved it in https://github.test/first", paragraphs: [["First paragraph:", "- one"]], id: ["first"] } };
  });
  const second = gate("second", () => {
    order.push("second");
    return { passes: { paragraphs: [["Second paragraph."]], id: ["second-1"] } };
  });
  const step = flowStep(await facts({ merge: { ...human, ...declare([first, second]) } }));
  assert.deepEqual(order, ["first", "second"]);
  const id = mergeReadyNoticeId(repository, 1, 10, head, ["first", "second-1"]);
  assert.equal(step.action.id, id);
  assert.equal(step.action.body, [
    `<!-- yada-notice:v1 {"id":"${id}","pr":"${prUrl(10)}","head":"${head}"} -->`,
    `@${login} PR ${prUrl(10)} at head ${head} is ready for a human review and merge: the Reviewer approved this head in ${approved.url}, the first gate approved it in https://github.test/first, and each check passed except the human gates owner-check, merge-check. YADA does not merge it. A new push starts a new review, and its approval gets a new notice.`,
    "", "First paragraph:", "- one", "", "Second paragraph.",
  ].join("\n"));
  // A gate that waits stops the gates after it.
  order.length = 0;
  const holding = gate("hold", () => {
    order.push("hold");
    return { waits: "Held." };
  });
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([holding, second]) } })), { waits: "Held." });
  assert.deepEqual(order, ["hold"]);
});

test("a gate that throws, or that gives an unknown or invalid result, fails closed: no notice and no merge", async () => {
  const { flowStep } = await flow();
  const throwing = gate("broken", () => {
    throw new Error("settings.level is missing");
  });
  const closed = (detail: string) => ({ waits: `The gate broken failed on head ${head} of PR ${prUrl(10)}: ${detail} YADA posts no notice and merges nothing.` });
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([throwing]) } })), closed("settings.level is missing."));
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...declare([throwing]) }, pull: { mergeState: "CLEAN" } })), closed("settings.level is missing."));
  for (const [result, detail] of [
    [undefined, "it gave an unknown result."], [{ approve: true }, "it gave an unknown result."], [{ waits: "" }, "it gave an unknown result."],
    [{ waits: "x", column: "Done" }, "it gave an unknown result."], [{ passes: { id: ["has space"] } }, "it gave an unknown result."],
    [{ passes: { paragraphs: "text" } }, "it gave an unknown result."], [{ reads: [] }, "it gave an unknown result."], [{ reads: [{ files: true }] }, "it gave an unknown result."],
    [{ propose: { merge: true } }, "it gave an unknown result."], [{ propose: { fix: { key: "fix ai", lines: [] } } }, "it gave an unknown result."],
    [{ propose: { dispatch: { workflow: "../evil.yml", inputs: {} } } }, "it gave an unknown result."],
    [{ propose: { dispatch: { workflow: "ci.yml", inputs: { pr: 10 } } } }, "it gave an unknown result."],
  ] as const) {
    const odd = gate("broken", () => result);
    assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([odd]) } })), closed(detail), JSON.stringify(result));
  }
});

test("a gate declares its reads: the flow asks for each one that it does not have, and gives the gate the result or the reason", async () => {
  const { flowStep } = await flow();
  const seen: any[] = [];
  const reading = gate("reading", (input) => {
    seen.push(input);
    if (input.runs?.["ci.yml"] === undefined || input.threads === undefined) return { reads: [{ runs: "ci.yml" }, { threads: true }] };
    return { waits: `runs ${JSON.stringify(input.runs["ci.yml"])}, threads ${JSON.stringify(input.threads)}` };
  });
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([reading]) } })), { reads: { pulls: [], states: [], workflowRuns: ["ci.yml"], threads: [10] } });
  const run = { id: 1, url: "https://github.test/actions/runs/1", title: "CI", status: "completed", conclusion: "success", createdAt: "2026-11-23T11:40:00Z" };
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([reading]) }, workflowRuns: { "ci.yml": [run] }, threads: { 10: { reason: "HTTP 502" } } })),
    { waits: `runs ${JSON.stringify([run])}, threads {"reason":"HTTP 502"}` });
  // A gate that asks again for a read that the flow gave fails closed, so that the runner does not read twice.
  const again = gate("again", () => ({ reads: [{ runs: "ci.yml" }] }));
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...declare([again]) }, workflowRuns: { "ci.yml": [] } })),
    { waits: `The gate again failed on head ${head} of PR ${prUrl(10)}: it asked again for a read that it has. YADA posts no notice and merges nothing.` });
});

test("a gate proposes a @fix or a workflow dispatch, and the core makes the validated action: a Fixer command on the pull request, or a dispatch on the base branch for the head", async () => {
  const { flowStep } = await flow();
  const fixing = gate("fixing", () => ({ propose: { fix: { key: "fix@example-1", lines: ["EXAMPLE: fix it."] } } }));
  const step = flowStep(await facts({ merge: { ...human, ...declare([fixing]) } }));
  assert.equal(step.action.type, "Command");
  assert.equal(step.action.role, "Fixer");
  assert.equal(step.action.key, "fix@example-1");
  assert.deepEqual(step.action.pullRequest, { number: 10, id: "PR_10" });
  assert.ok(step.action.body.startsWith("@fix\n🤖 **YADA**\n\nEXAMPLE: fix it."), step.action.body);
  const { dispatchRecordId } = await questions();
  const dispatching = { ...gate("dispatching", () => ({ propose: { dispatch: { inputs: { pr: "10" } } } })), workflow: { file: "check.yml", labelInput: "tracking" } };
  const dispatched = flowStep(await facts({ merge: { ...human, ...declare([dispatching]) }, workflowRuns: { "check.yml": [] } }));
  assert.deepEqual({ ...dispatched.action, record: dispatched.action.record.id }, {
    type: "Dispatch", workflow: "check.yml", ref: "dev", inputs: { pr: "10", tracking: `${dispatchRecordId(attemptOf("dispatching", 1))} yada@${head}` }, pullRequest: { number: 10, url: prUrl(10), head },
    record: dispatchRecordId(attemptOf("dispatching", 1)),
  });
});

test("a gate's question asks the owner once, and the retry answer takes the gate's proposed effect", async () => {
  const { flowStep } = await flow();
  const { questionId } = await questions();
  const asking = gate("asking", () => ({
    ask: { kind: "failed", operationId: `example@${repository}#10@${head}`, role: "Reviewer", resultUrl: approved.url, reason: "The example failed.", retryEffect: "run the example again." },
    retry: { dispatch: { inputs: { pr: "10" } } },
  }));
  const step = flowStep(await facts({ merge: { ...human, ...declare([asking]) } }));
  const id = questionId(`example@${repository}#10@${head}`, "failed");
  assert.equal(step.action.type, "Question");
  assert.equal(step.action.id, id);
  const asked = comment("IC_q", "2026-11-23T12:00:00Z", step.action.body);
  const waiting = flowStep(await facts({ merge: { ...human, ...declare([asking]) } }, opened(), [asked]));
  assert.deepEqual(waiting, { waits: `Question ${id} waits for an answer: ${asked.url}`, column: "Stuck" });
});

test("a hook is a notification, not a gate: its run record or its failure never approves, blocks, or delays a gate or a merge", async () => {
  const { flowStep } = await flow();
  const { mergeReadyNoticeId, mergeReadyNoticeBody, hookRecordBody } = await questions();
  const hook = { name: "announce", on: "review-ready", run: ["node", "announce.ts"], timeoutSeconds: 30 };
  const hooks = { project: "one", list: [hook] };
  const record = comment("IC_hook", "2026-11-23T12:05:00Z",
    hookRecordBody({ name: "announce", event: "review-ready", repository, issue: 1, pr: { number: 10, url: prUrl(10), head } }));
  // A gate that waits still waits with the hook's record.
  const waiting = gate("example", () => ({ waits: "The example gate waits." }));
  assert.deepEqual(flowStep(await facts({ merge: { ...human, hooks, ...declare([waiting]) } }, opened(), [record])), { waits: "The example gate waits." });
  // A gate that passes: after the notice, the merge of a clean head comes before the hook, whose record is missing after a failed run.
  const id = mergeReadyNoticeId(repository, 1, 10, head);
  const body = mergeReadyNoticeBody({ repository, issue: 1, owner: login, pr: { number: 10, url: prUrl(10), head }, review: approved.url, gates: [], merges: true });
  assert.ok(body.includes(id));
  const notice = comment("IC_notice", "2026-11-23T12:00:00Z", body);
  const clean = { ...human, humanGates: ["owner-check"], mergeWhenClean: "SQUASH", hooks, ...declare([passing]) };
  const passed = { ...domainReview, result: "success" };
  const merging = flowStep(await facts({ merge: clean, pull: { mergeState: "CLEAN", checks: [{ ...gatekeeper, result: "success" }, passed, lint] } }, opened(), [notice]));
  assert.deepEqual(merging, { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head, method: "SQUASH" } } });
});

test("an example gate in a pack loads without a core edit: the shell imports its module from the pack, and a module that does not load fails closed", async () => {
  const { loadGates } = await gateRunner();
  const { flowStep } = await flow();
  const projects = await mkdtemp(join(tmpdir(), "yada-gates-"));
  await cp(join(import.meta.dirname, "fixtures", "packs", "example"), join(projects, "example"), { recursive: true });
  const [labelGate, missing] = await loadGates(projects, "example", [
    { name: "label", module: "gates/approval-label.ts", settings: { label: "domain-approved" } },
    { name: "missing", module: "gates/missing.ts" },
  ]);
  assert.equal(labelGate.name, "label");
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...declare([labelGate]) }, pull: { mergeState: "CLEAN" } })),
    { waits: `PR ${prUrl(10)} at head ${head} has no label domain-approved.` });
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...declare([labelGate]) }, pull: { mergeState: "CLEAN" } }, opened({ labels: ["agent:subtask", "domain-approved"] }))), merged);
  const failed = flowStep(await facts({ merge: { ...auto, ...declare([missing]) }, pull: { mergeState: "CLEAN" } }));
  assert.ok(failed.waits?.startsWith(`The gate missing failed on head ${head} of PR ${prUrl(10)}: its module gates/missing.ts did not load:`), failed.waits);
  // A module without a decide function fails closed too.
  await mkdir(join(projects, "example", "gates"), { recursive: true });
  await writeFile(join(projects, "example", "gates", "empty.ts"), "export const name = 1;\n");
  const [empty] = await loadGates(projects, "example", [{ name: "empty", module: "gates/empty.ts" }]);
  assert.ok(flowStep(await facts({ merge: { ...auto, ...declare([empty]) }, pull: { mergeState: "CLEAN" } })).waits?.includes("its module gates/empty.ts has no decide function"));
});

// The corrections of the coordinator's review of YF-07: the declared gates and the resolved gates agree, the generic notice asserts no
// policy of a pack, the gate input holds YADA's commands and the open human gates, and a dispatch has a declared workflow and a record.
const named = (names: readonly string[], gates: readonly unknown[]) => ({ gateNames: names, gates });
const closedAll = (declared: string, loaded: string) =>
  ({ waits: `The gates of the project are not all loaded on head ${head} of PR ${prUrl(10)}: it declares ${declared}, and the pass loaded ${loaded}. YADA posts no notice and merges nothing.` });

test("the declared gates and the loaded gates agree by name, order, and count, or the step fails closed in each merge mode", async () => {
  const { flowStep } = await flow();
  const label = gate("label", () => ({ passes: {} }));
  const other = gate("other", () => ({ passes: {} }));
  for (const [merge, pull] of [[human, {}], [auto, { mergeState: "CLEAN" }]] as const) {
    // A declared gate without a loaded gate, a partial list, a list in another order, and a loaded gate that the project does not declare.
    assert.deepEqual(flowStep(await facts({ merge: { ...merge, ...named(["label"], []) }, pull })), closedAll("label", "none"));
    assert.deepEqual(flowStep(await facts({ merge: { ...merge, ...named(["label", "other"], [label]) }, pull })), closedAll("label, other", "label"));
    assert.deepEqual(flowStep(await facts({ merge: { ...merge, ...named(["label", "other"], [other, label]) }, pull })), closedAll("label, other", "other, label"));
    assert.deepEqual(flowStep(await facts({ merge: { ...merge, gates: [label] }, pull })), closedAll("none", "label"));
  }
  // No declared gate and no loaded gate: the step as before.
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...named([], []) }, pull: { mergeState: "CLEAN" } })), merged);
  assert.deepEqual(flowStep(await facts({ merge: { ...auto, ...named(["label"], [label]) }, pull: { mergeState: "CLEAN" } })), merged);
});

test("a declared read that failed leaves the issue waiting in each merge mode: no notice and no merge", async () => {
  const { flowStep } = await flow();
  const reading = gate("reading", (input) => {
    if (input.threads === undefined) return { reads: [{ threads: true }] };
    if ("reason" in input.threads) return { waits: `The threads are unknown: ${input.threads.reason}` };
    return { passes: {} };
  });
  for (const [merge, pull] of [[human, {}], [auto, { mergeState: "CLEAN" }]] as const) {
    assert.deepEqual(flowStep(await facts({ merge: { ...merge, ...named(["reading"], [reading]) }, pull, threads: { 10: { reason: "HTTP 502" } } })),
      { waits: "The threads are unknown: HTTP 502" });
  }
});

test("the generic notice names the open human gates and asserts no policy of a pack; a pack adds its own sentence at its place", async () => {
  const { flowStep } = await flow();
  const gates = ["privacy-signoff", "release-approval"];
  const pending = (name: string) => ({ name, app: "human", result: "pending", at: "2026-11-23T11:40:00Z" });
  const checks = [{ ...gatekeeper, result: "success" }, lint, ...gates.map(pending)];
  const seen: any[] = [];
  const format = gate("package-format", (input) => {
    seen.push(input);
    return { passes: { approval: "package format passed" } };
  });
  const merge = { ...human, humanGates: gates, ...named(["package-format"], [format]) };
  const step = flowStep(await facts({ merge, pull: { checks } }));
  assert.equal(seen[0].open.join(), gates.join());
  assert.equal(step.action.body.split("\n")[1],
    `@${login} PR ${prUrl(10)} at head ${head} is ready for a human review and merge: the Reviewer approved this head in ${approved.url}, package format passed, and each check passed except the human gates privacy-signoff, release-approval. YADA does not merge it. A new push starts a new review, and its approval gets a new notice.`);
  // A pack's sentence follows the first sentence.
  const said = gate("said", () => ({ passes: { approval: "the pack approved it", sentence: "Only the release manager's approval remains." } }));
  const withSentence = flowStep(await facts({ merge: { ...merge, ...named(["said"], [said]) }, pull: { checks } }));
  assert.equal(withSentence.action.body.split("\n")[1],
    `@${login} PR ${prUrl(10)} at head ${head} is ready for a human review and merge: the Reviewer approved this head in ${approved.url}, the pack approved it, and each check passed except the human gates privacy-signoff, release-approval. Only the release manager's approval remains. YADA does not merge it. A new push starts a new review, and its approval gets a new notice.`);
});

test("the gate input holds YADA's commands on the pull request and the open human gates, and no login", async () => {
  const { flowStep } = await flow();
  const seen: any[] = [];
  const looking = gate("looking", (input) => {
    seen.push(input);
    return { waits: "Looked." };
  });
  const fix = { id: "PRC_fix", url: `${prUrl(10)}#PRC_fix`, body: yadaCommand("@review", "review@example-1"), createdAt: "2026-11-23T11:20:00Z", author: login };
  const person = { id: "PRC_p", url: `${prUrl(10)}#PRC_p`, body: yadaCommand("@fix", "fix@forged"), createdAt: "2026-11-23T11:21:00Z", author: "someone" };
  const shown = flowStep(await facts({ merge: { ...human, ...named(["looking"], [looking]) } }, opened({ comments: [fix, person] })));
  assert.deepEqual(shown, { waits: "Looked." });
  assert.deepEqual(seen[0].commands, [{ key: "review@example-1", url: fix.url, createdAt: fix.createdAt }]);
  assert.deepEqual(seen[0].open, ["owner-check", "merge-check"]);
  assert.equal("author" in seen[0], false);
  // Without a human merge no human gate is open.
  flowStep(await facts({ merge: { ...auto, ...named(["looking"], [looking]) }, pull: { mergeState: "CLEAN" } }));
  assert.deepEqual(seen[1].open, []);
});

// A gate that dispatches its declared workflow: check.yml, whose input tracking takes YADA's label yada@<head>.
const attemptOf = (gate: string, attempt: number) => ({ project: repository, repository, issue: 1, gate, workflow: "check.yml", pr: { number: 10, url: prUrl(10), head }, attempt });
const dispatchingGate = (inputs: Record<string, string> = { pr: "10" }) => ({
  ...gate("checker", (input) => input.runs?.["check.yml"] === undefined ? { reads: [{ runs: "check.yml" }] } : { propose: { dispatch: { inputs } } }),
  workflow: { file: "check.yml", labelInput: "tracking" },
});
const checkRun = (id: number, label: string, status = "completed") =>
  ({ id, url: `https://github.test/actions/runs/${id}`, title: `Check #10 ${label}`, status, conclusion: status === "completed" ? "success" : null, createdAt: "2026-11-23T12:01:00Z" });


test("a workflow run already present before the dispatch cannot acknowledge that dispatch", async () => {
  const { flowStep } = await flow();
  const merge = { ...human, ...named(["checker"], [dispatchingGate()]) };
  const inputs = { merge, workflowRuns: { "check.yml": [checkRun(71, `yada@${head}`)] } };
  const first = flowStep(await facts(inputs));
  assert.equal(first.action?.type, "Dispatch");
  const pending = comment("IC_d", now, first.action.record.body);
  const next = flowStep(await facts(inputs, opened(), [pending]));
  assert.equal(next.column, "In work", JSON.stringify(next));
  assert.ok(next.waits.includes(pending.url));
});

test("a missing time cannot prove that the dispatch grace period expired", async () => {
  const { flowStep } = await flow();
  const inputs = { merge: { ...human, ...named(["checker"], [dispatchingGate()]) }, workflowRuns: { "check.yml": [] } };
  const first = flowStep(await facts(inputs));
  for (const [sent, current] of [["unavailable", now], [now, "unavailable"], [now, "2026-11-23T11:00:00Z"]]) {
    const pending = comment("IC_d", sent, first.action.record.body);
    const next = flowStep(await facts({ ...inputs, now: current }, opened(), [pending]));
    assert.equal(next.column, "In work", JSON.stringify(next));
    assert.ok(next.waits.includes(pending.url));
  }
});

test("different gates and workflows cannot spend the same answer to an unknown dispatch", async () => {
  const { flowStep } = await flow();
  async function retryId(name: string, file: string, project = "one") {
    const declared = { ...gate(name, () => ({ propose: { dispatch: { inputs: { pr: "10" } } } })), workflow: { file, labelInput: "tracking" } };
    const inputs = { project, merge: { ...human, ...named([name], [declared]) }, workflowRuns: { [file]: [] } };
    const first = flowStep(await facts(inputs));
    const pending = comment("IC_d", "2026-11-23T12:00:00Z", first.action.record.body);
    const next = flowStep(await facts(inputs, opened(), [pending]));
    assert.equal(next.action?.type, "Question");
    return next.action.id;
  }
  const ids = await Promise.all([retryId("build", "check.yml"), retryId("format", "check.yml"), retryId("build", "updated.yml"), retryId("build", "check.yml", "two")]);
  assert.equal(new Set(ids).size, ids.length, JSON.stringify(ids));
});

test("a dispatch needs the gate's declared workflow, and its label input stays YADA's", async () => {
  const { flowStep } = await flow();
  const undeclared = gate("loose", () => ({ propose: { dispatch: { inputs: { pr: "10" } } } }));
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...named(["loose"], [undeclared]) } })),
    { waits: `The gate loose failed on head ${head} of PR ${prUrl(10)}: it proposed a dispatch without a declared workflow. YADA posts no notice and merges nothing.` });
  const forging = dispatchingGate({ pr: "10", tracking: "yada@other" });
  assert.deepEqual(flowStep(await facts({ merge: { ...human, ...named(["checker"], [forging]) }, workflowRuns: { "check.yml": [] } })),
    { waits: `The gate checker failed on head ${head} of PR ${prUrl(10)}: it proposed the label input tracking, which YADA sets. YADA posts no notice and merges nothing.` });
});

test("a dispatch posts its record first, waits for its run, and asks the owner instead of a second dispatch when the run never shows", async () => {
  const { flowStep, flowCards } = await flow();
  const { dispatchRecordId, dispatchRecordBody, questionId } = await questions();
  const checker = dispatchingGate();
  const merge = { ...human, ...named(["checker"], [checker]) };
  // The gate needs the runs first.
  assert.deepEqual(flowStep(await facts({ merge })), { reads: { pulls: [], states: [], workflowRuns: ["check.yml"] } });
  // Attempt 1: the action carries the record that the runner posts before the dispatch.
  const id1 = dispatchRecordId(attemptOf("checker", 1));
  const body1 = dispatchRecordBody(attemptOf("checker", 1));
  assert.ok(body1.startsWith(`<!-- yada-dispatch:v1 {"id":"${id1}"`), body1);
  const first = flowStep(await facts({ merge, workflowRuns: { "check.yml": [] } }));
  assert.deepEqual(first, { action: {
    type: "Dispatch", workflow: "check.yml", ref: "dev", inputs: { pr: "10", tracking: `${id1} yada@${head}` }, pullRequest: { number: 10, url: prUrl(10), head },
    record: { id: id1, body: body1 },
  } });
  // A restart after the record, before or after GitHub's acknowledgement: no run of the head yet. Within 10 minutes the issue waits.
  const record1 = comment("IC_d1", "2026-11-23T12:25:00Z", body1);
  const waiting = await facts({ merge, workflowRuns: { "check.yml": [] } }, opened(), [record1]);
  const step = flowStep(waiting);
  assert.deepEqual(step, { waits: `The dispatch of workflow check.yml for head ${head} of PR ${prUrl(10)} (attempt 1) has no run yet: ${record1.url}`, column: "In work" });
  assert.deepEqual(flowCards(waiting, step), [{ issue: 1, column: "AI review" }]);
  // A run of another head does not settle it.
  assert.deepEqual(flowStep(await facts({ merge, workflowRuns: { "check.yml": [checkRun(1, `yada@${"b".repeat(40)}`)] } }, opened(), [record1])), step);
  // After 10 minutes the outcome is unknown: one failed question, and no second dispatch.
  const late = { merge, workflowRuns: { "check.yml": [] }, now: "2026-11-23T12:36:00Z" };
  const asked = flowStep(await facts(late, opened(), [record1]));
  const qid = questionId(`dispatch@${id1}`, "failed");
  assert.equal(asked.action.type, "Question");
  assert.equal(asked.action.id, qid);
  assert.ok(asked.action.body.includes(`The dispatch of workflow check.yml for head ${head} of PR ${prUrl(10)} (attempt 1) shows no run after 10 minutes: ${record1.url}.`), asked.action.body);
  const question = comment("IC_q", "2026-11-23T12:37:00Z", asked.action.body);
  assert.deepEqual(flowStep(await facts(late, opened(), [record1, question])), { waits: `Question ${qid} waits for an answer: ${question.url}`, column: "Stuck" });
  // The retry answer allows attempt 2.
  const answer = { ...comment("IC_a", "2026-11-23T12:38:00Z", `yada ${qid} retry`) };
  const retried = flowStep(await facts(late, opened(), [record1, question, answer]));
  assert.equal(retried.action.type, "Dispatch");
  assert.equal(retried.action.record.id, dispatchRecordId(attemptOf("checker", 2)));
  // The run of the head settles attempt 1: the gate decides again, and its next proposal is attempt 2.
  const run1 = { ...checkRun(1, first.action.inputs.tracking), createdAt: "2026-11-23T12:26:00Z" };
  const settled = flowStep(await facts({ merge, workflowRuns: { "check.yml": [run1] } }, opened(), [record1]));
  assert.equal(settled.action.record.id, dispatchRecordId(attemptOf("checker", 2)));
  const record2 = comment("IC_d2", "2026-11-23T12:39:00Z", retried.action.record.body);
  const replay = [record1, question, answer, record2];
  const current = { ...late, now: "2026-11-23T12:42:00Z" };
  // A late acknowledgement for attempt 1 cannot pay for attempt 2, nor can the same retry answer.
  for (const stale of [run1, { ...run1, createdAt: current.now }, { ...run1, title: retried.action.inputs.tracking },
    { ...run1, title: retried.action.inputs.tracking, createdAt: "unavailable" },
    { ...run1, title: retried.action.inputs.tracking, createdAt: "2026-11-24T00:00:00Z" },
    { ...run1, title: retried.action.inputs.tracking + "-other", createdAt: current.now }]) {
    const step = flowStep(await facts({ ...current, workflowRuns: { "check.yml": [stale] } }, opened(), replay));
    assert.equal(step.column, "In work");
    assert.ok(step.waits.includes(record2.url));
  }
  const run2 = { ...checkRun(2, retried.action.inputs.tracking), createdAt: current.now };
  const third = flowStep(await facts({ ...current, workflowRuns: { "check.yml": [run2, run1] } }, opened(), replay));
  assert.equal(third.action.record.id, dispatchRecordId(attemptOf("checker", 3)));
});
