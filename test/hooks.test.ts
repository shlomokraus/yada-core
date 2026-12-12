import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { admissionComments } from "../src/admission.ts";
import { roleEvents } from "../src/events.ts";
import type { EventPullRequest, RoleFacts } from "../src/events.ts";
import type { IssueComment } from "../src/github.ts";

// Project hooks (Book chapter 22, "Hooks"): a command of the project that YADA runs once per pull request, head, and hook when the ready
// notice of the human merge for that head exists. The decision is flowStep's: its Hook action carries the command, its input, and the
// body of the run record. The modules load inside the tests, as they did while the tests were marked todo.
const flow = () => import("../src/flow.ts") as Promise<Record<string, any>>;
const questions = () => import("../src/questions.ts") as Promise<Record<string, any>>;

const login = "dev-one";
const one = { owner: login, author: login, reviewer: login };
const repository = "example/one";
const issueUrl = "https://github.test/issues/1";
const url = (id: string) => `${issueUrl}#${id}`;
const admittedAt = "2026-11-23T09:00:00Z";
const now = "2026-11-23T12:00:00Z";
const head = "a".repeat(40);
const next = "b".repeat(40);
const prUrl = (number: number) => `https://github.test/pull/${number}`;
const marker = (key: string) => `<!-- yada-command:v1 {"key":"${key}"} -->`;
const yadaCommand = (first: string, key: string) => `${first}\n🤖 **YADA**\n\n${marker(key)}`;
type Comment = Readonly<{ id: string; url: string; body: string; createdAt: string; author: string }>;
const comment = (id: string, createdAt: string, body: string, author = login): Comment => ({ id, url: url(id), body, createdAt, author });
const issue = { number: 1, url: issueUrl, title: "One", body: "Body of one", author: login };
const opened = (extra: Partial<EventPullRequest> = {}): EventPullRequest => ({
  id: "PR_10", number: 10, url: prUrl(10), title: "Show the cover", body: "🔨 **Worker**\nST-1 of #1\nPart of #1", author: login,
  createdAt: "2026-11-23T11:10:00Z", labels: ["agent:subtask"], branch: "yada/issue-1-st-1-cover", closes: [], comments: [], reviews: [], ...extra,
});
const reviewOf = (id: string, submittedAt: string, reviewed: string) => ({
  id, url: `${prUrl(10)}#${id}`, submittedAt, author: login,
  body: ["🔍 **Reviewer**", "[paseo-review:approved]", "", `<!-- paseo-review:v1 round=1 head=${reviewed} verdict=approved -->`].join("\n"),
});
const approved = reviewOf("PRR_ok", "2026-11-23T11:30:00Z", head);
const approvedNext = reviewOf("PRR_next", "2026-11-23T12:30:00Z", next);
const record = (): IssueComment => ({
  id: "IC_record", url: url("IC_record"), body: admissionComments({ at: admittedAt, labels: [], title: "One", text: "Body of one" }).at(-1)!.body,
  createdAt: admittedAt, author: login, editor: null, lastEditedAt: null,
});
const rule = { words: "YADA may approve a spec or a plan for me when the Decisions API approves every answer.", at: "2026-11-20T09:00:00Z" };
const worker = comment("IC_w", "2026-11-23T10:00:00Z", yadaCommand("@worker", `worker@admission-${admittedAt}`));
const gatekeeper = (result: "success" | "failure") => ({ name: "merge-check", app: "github-actions", result, at: "2026-11-23T11:20:00Z" });
const ownerGate = (result: "success" | "failure") => ({ name: "owner-review", app: null, result, at: "2026-11-23T11:15:00Z" });
const gated = { requiredChecks: ["merge-check"], trustedChecks: { "merge-check": "github-actions" }, humanMerge: true, humanGates: ["owner-review", "merge-check"] };
const announce = { name: "announce", on: "review-ready", run: ["node", "hooks/announce.ts", "--flag"], timeoutSeconds: 30 };
const archive = { name: "archive", on: "review-ready", run: ["hooks/archive"], timeoutSeconds: 5 };
const hooked = (...list: readonly object[]) => ({ ...gated, hooks: { project: "one", list } });
const pull = (changes: Record<string, unknown> = {}) => ({
  id: "PR_10", number: 10, url: prUrl(10), title: "Show the cover", body: "🔨 **Worker**\nST-1 of #1\nPart of #1", st: 1, state: "OPEN", head,
  mergeState: "BLOCKED", closes: [], checks: [gatekeeper("failure"), ownerGate("failure")], branch: "yada/issue-1-st-1-cover", base: "main", ...changes,
});

async function delivery(merge: object, comments: readonly Comment[] = [], pullChanges: Record<string, unknown> = {}, reviews = [approved]) {
  const roleFacts: RoleFacts = { issue, comments: [worker, ...comments], pullRequests: [opened({ reviews })] };
  const found = roleEvents(roleFacts, one, admittedAt);
  assert.ok(typeof found !== "string");
  return {
    repository, issue: 1, admittedAt, route: { product: false, architect: false }, owner: login, logins: one, agentLogin: login, answerLogin: login, rule,
    facts: roleFacts, events: found, runs: Object.fromEntries(found.map((event) => [event.id, "ended"])),
    comments: [record(), ...[worker, ...comments].map((item) => ({ ...item, editor: null, lastEditedAt: null }))], labels: [], issueLabels: [], now,
    merge, pulls: { 1: [pull(pullChanges)] }, states: { 1: { id: "I_1", state: "OPEN", stateReason: null } }, items: [],
  };
}

// The ID of a run record, computed here from its parts, so that a change of the digest shows.
const runId = (name: string, pr: number, at: string) =>
  `h-${createHash("sha256").update(JSON.stringify(["yada.hook.v1", name, "review-ready", repository, 1, pr, at])).digest("hex").slice(0, 16)}`;
const recordBody = (name: string, at: string) => [
  `<!-- yada-hook:v1 {"id":"${runId(name, 10, at)}","hook":"${name}","on":"review-ready","pr":"${prUrl(10)}","head":"${at}"} -->`,
  `The hook ${name} ran for PR ${prUrl(10)} at head ${at} (review-ready).`,
].join("\n");
const ranAt = (id: string, createdAt: string, name: string, at: string) => comment(id, createdAt, recordBody(name, at));
const inputOf = (name: string, at: string, notice: string, gates: readonly string[], earlier: readonly string[] = []) => JSON.stringify({
  version: 1, id: runId(name, 10, at), hook: name, event: "review-ready", project: "one", repository, issue: { number: 1, url: issueUrl },
  pullRequest: { number: 10, url: prUrl(10), title: "Show the cover", head: at, branch: "yada/issue-1-st-1-cover", base: "main" },
  notice, gates, earlier,
});
const hookStep = (hook: typeof announce, at: string, notice: string, gates: readonly string[], earlier: readonly string[] = []) => ({
  action: {
    type: "Hook", id: runId(hook.name, 10, at), hook: hook.name, run: hook.run, timeoutSeconds: hook.timeoutSeconds,
    input: inputOf(hook.name, at, notice, gates, earlier), body: recordBody(hook.name, at),
  },
});

async function noticeOf(at: string, gates: readonly string[], merges = false, id = "IC_notice", createdAt = "2026-11-23T11:50:00Z", review = approved.url) {
  const { mergeReadyNoticeBody } = await questions();
  return comment(id, createdAt, mergeReadyNoticeBody({
    repository, issue: 1, owner: login, pr: { number: 10, url: prUrl(10), head: at }, review, ...gates.length > 0 ? { gates } : {}, ...merges ? { merges: true } : {},
  }));
}
const waits = (at = head, id = "IC_notice") => ({ waits: `PR ${prUrl(10)} at head ${at} waits for a human review and merge: ${url(id)}`, column: "Waiting for domain review" });
const gates = ["owner-review", "merge-check"];

test("the record ID and body of a hook run name the hook, its event, the pull request, and the head", async () => {
  const { hookRunId, hookRecordBody } = await questions();
  assert.equal(hookRunId("announce", "review-ready", repository, 1, 10, head), runId("announce", 10, head));
  assert.match(runId("announce", 10, head), /^h-[0-9a-f]{16}$/);
  assert.equal(hookRecordBody({ name: "announce", event: "review-ready", repository, issue: 1, pr: { number: 10, url: prUrl(10), head } }), recordBody("announce", head));
});

test("with hooks configured and no ready notice, the notice comes first, as today", async () => {
  const { flowStep } = await flow();
  const { mergeReadyNoticeId } = await questions();
  const step = flowStep(await delivery(hooked(announce)));
  assert.equal(step.action?.type, "Notice");
  assert.equal(step.action.id, mergeReadyNoticeId(repository, 1, 10, head));
  // The same step without hooks.
  assert.deepEqual(step, flowStep(await delivery(gated)));
});

test("with the ready notice and a hook without its run record, the step is the Hook action with its exact input and record, in Waiting for domain review", async () => {
  const { flowStep, flowCards } = await flow();
  const notice = await noticeOf(head, gates);
  const facts = await delivery(hooked(announce), [notice]);
  const step = flowStep(facts);
  assert.deepEqual(step, hookStep(announce, head, url("IC_notice"), gates));
  assert.equal(step.action.input, `{"version":1,"id":"${runId("announce", 10, head)}","hook":"announce","event":"review-ready","project":"one","repository":"example/one",`
    + `"issue":{"number":1,"url":"${issueUrl}"},"pullRequest":{"number":10,"url":"${prUrl(10)}","title":"Show the cover","head":"${head}",`
    + `"branch":"yada/issue-1-st-1-cover","base":"main"},"notice":"${url("IC_notice")}","gates":["owner-review","merge-check"],"earlier":[]}`);
  assert.deepEqual(flowCards(facts, step), [{ issue: 1, column: "Waiting for domain review" }]);
  // A pull request without a known branch or base gives null for each.
  const bare = flowStep(await delivery(hooked(announce), [notice], { branch: undefined, base: undefined }));
  assert.deepEqual(JSON.parse(bare.action.input).pullRequest, { number: 10, url: prUrl(10), title: "Show the cover", head, branch: null, base: null });
  // Without hooks: the wait, as today.
  assert.deepEqual(flowStep(await delivery(gated, [notice])), waits());
});

test("with the run record of the hook, the issue waits in Waiting for domain review, as today", async () => {
  const { flowStep } = await flow();
  const notice = await noticeOf(head, gates);
  const ran = ranAt("IC_ran", "2026-11-23T11:55:00Z", "announce", head);
  assert.deepEqual(flowStep(await delivery(hooked(announce), [notice, ran])), waits());
  // A record by another account, or edited by another account, does not count.
  const forged = { ...ran, author: "mallory" };
  assert.equal(flowStep(await delivery(hooked(announce), [notice, forged])).action?.type, "Hook");
});

test("two hooks run in list order: the first without a run record comes first, and with its record the second comes", async () => {
  const { flowStep } = await flow();
  const notice = await noticeOf(head, gates);
  assert.deepEqual(flowStep(await delivery(hooked(announce, archive), [notice])), hookStep(announce, head, url("IC_notice"), gates));
  const ran = ranAt("IC_ran", "2026-11-23T11:55:00Z", "announce", head);
  assert.deepEqual(flowStep(await delivery(hooked(announce, archive), [notice, ran])), hookStep(archive as typeof announce, head, url("IC_notice"), gates));
  const both = [notice, ran, ranAt("IC_ran2", "2026-11-23T11:56:00Z", "archive", head)];
  assert.deepEqual(flowStep(await delivery(hooked(announce, archive), both)), waits());
  // The second hook's record alone: the first still comes.
  assert.deepEqual(flowStep(await delivery(hooked(announce, archive), [notice, both[2]])), hookStep(announce, head, url("IC_notice"), gates));
});

test("a clean merge that is due comes before a hook without its run record: a hook never delays a merge", async () => {
  const { flowStep } = await flow();
  const clean = { ...hooked(announce), mergeWhenClean: "SQUASH" };
  const notice = await noticeOf(head, gates, true);
  const passed = { checks: [gatekeeper("success"), ownerGate("success")], mergeState: "CLEAN" };
  assert.deepEqual(flowStep(await delivery(clean, [notice], passed)),
    { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head, method: "SQUASH" } } });
  // While the merge is not due, the hook runs.
  assert.deepEqual(flowStep(await delivery(clean, [notice])), hookStep(announce, head, url("IC_notice"), gates));
  // A merged pull request gets no hook run.
  assert.notEqual(flowStep(await delivery(clean, [notice], { ...passed, state: "MERGED" })).action?.type, "Hook");
});

test("a new head with its own notice gets the hook again, with each earlier head of the hook's records in earlier", async () => {
  const { flowStep } = await flow();
  const old = await noticeOf(head, gates);
  const ran = ranAt("IC_ran", "2026-11-23T11:55:00Z", "announce", head);
  const fresh = await noticeOf(next, gates, false, "IC_notice2", "2026-11-23T12:40:00Z", approvedNext.url);
  const facts = await delivery(hooked(announce), [old, ran, fresh], { head: next }, [approved, approvedNext]);
  assert.deepEqual(flowStep(facts), hookStep(announce, next, url("IC_notice2"), gates, [head]));
  // Another hook's record, a record of another pull request, and a second record of the same head add nothing to earlier.
  const other = comment("IC_other", "2026-11-23T11:56:00Z", recordBody("archive", head));
  const elsewhere = comment("IC_else", "2026-11-23T11:57:00Z", recordBody("announce", "c".repeat(40)).replace(prUrl(10), prUrl(11)).replace(prUrl(10), prUrl(11)));
  const twice = ranAt("IC_twice", "2026-11-23T11:58:00Z", "announce", head);
  const more = await delivery(hooked(announce), [old, ran, other, elsewhere, twice, fresh], { head: next }, [approved, approvedNext]);
  assert.deepEqual(JSON.parse(flowStep(more).action.input).earlier, [head]);
});
