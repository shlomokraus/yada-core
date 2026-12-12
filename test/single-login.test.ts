import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { EventPullRequest, RoleFacts } from "../src/events.ts";
import type { IssueComment } from "../src/github.ts";
import { admissionComments } from "../src/admission.ts";
import { questionId } from "../src/questions.ts";
import { roleKey } from "../src/role-start.ts";

// Login mode (Book chapters 19, 20, and 22): one ordinary GitHub login acts as the owner, as YADA, and as every role, so the logins
// cannot tell them apart. Text signed by a role or by YADA is an agent's, text with YADA's command marker is YADA's command, and
// unsigned text is the owner's. A project with dispatch.humanMerge gets a notice for a human merge instead of YADA's merge. The modules
// load inside the tests, as they did while the tests were marked todo.
const events = () => import("../src/events.ts") as Promise<Record<string, any>>;
const results = () => import("../src/role-result.ts") as Promise<Record<string, any>>;
const flow = () => import("../src/flow.ts") as Promise<Record<string, any>>;
const questions = () => import("../src/questions.ts") as Promise<Record<string, any>>;

const login = "demo-maintainer";
const one = { owner: login, author: login, reviewer: login };
const apps = { owner: "alice", author: "example-author[bot]", reviewer: "example-reviewer[bot]" };
const repository = "demo-org/sample-app";
const issueUrl = "https://github.test/issues/1";
const url = (id: string) => `${issueUrl}#${id}`;
const admittedAt = "2026-11-23T09:00:00Z";
const now = "2026-11-23T12:00:00Z";
const head = "a".repeat(40);
const prUrl = (number: number) => `https://github.test/pull/${number}`;
const marker = (key: string) => `<!-- yada-command:v1 {"key":"${key}"} -->`;
// YADA's command as the flow posts it, and the same command line as the owner writes it by hand or an agent quotes it.
const yadaCommand = (first: string, key: string) => `${first}\n🤖 **YADA**\n\n${marker(key)}`;

type Comment = Readonly<{ id: string; url: string; body: string | null; createdAt: string; author: string | null }>;
const comment = (id: string, createdAt: string, body: string, author = login): Comment => ({ id, url: url(id), body, createdAt, author });
const issue = { number: 1, url: issueUrl, title: "One", body: "Body of one", author: login };
const factsOf = (comments: readonly Comment[], pullRequests: readonly EventPullRequest[] = []): RoleFacts => ({ issue, comments, pullRequests });
const opened = (number: number, extra: Partial<EventPullRequest> = {}): EventPullRequest => ({
  id: `PR_${number}`, number, url: prUrl(number), title: "ST-1", body: "🔨 **Worker**\nST-1 of #1\nPart of #1", author: login,
  createdAt: "2026-11-23T11:10:00Z", labels: ["agent:subtask"], branch: "yada/issue-1-st-1-part", closes: [], comments: [], reviews: [], ...extra,
});
const prComment = (id: string, createdAt: string, body: string, author = login) => ({ id, url: `${prUrl(10)}#${id}`, body, createdAt, author });
const reviewOf = (id: string, submittedAt: string, body: string, author = login) => ({ id, url: `${prUrl(10)}#${id}`, body, submittedAt, author });
const verdictBody = (verdict: string, reviewed = head, signed = true) => [
  ...signed ? ["🔍 **Reviewer**"] : [], `[paseo-review:${verdict}]`, "", `<!-- paseo-review:v1 round=1 head=${reviewed} verdict=${verdict} -->`,
].join("\n");

test("login mode is the project whose owner, author, and reviewer are one login; app logins are not", async () => {
  const { singleLogin } = await events();
  assert.equal(singleLogin(one), true);
  assert.equal(singleLogin(apps), false);
  assert.equal(singleLogin({ owner: login, author: login, reviewer: "example-reviewer[bot]" }), false);
});

test("agent text is text whose first three lines hold a role's signature, YADA's or another agent's signature, or a yada marker", async () => {
  const { agentSigned } = await events();
  for (const body of [
    "📋 **Product Manager**\n[paseo-pm:spec]", "@review\n🔨 **Worker**\nFixed.", "@pm\n\n🏛️ **Architect**", "@worker\n🤖 **YADA**\n\nBrief.",
    "🤖 **Coordinator** · Tracker\nText.", "🧑‍💻 **Paseo agent** · task\nText.", '<!-- yada-notice:v1 {"id":"n-1"} -->\nText.', "@fix\n🔍 **Reviewer**",
    "🛠️ **Fixer**\n[paseo-fix:blocked]", "📚 **Documenter**\nReport.",
  ]) assert.equal(agentSigned(body), true, body);
  // The owner writes unsigned text. A signature after the third line, or inside a line, does not make it agent text.
  for (const body of ["@worker ST-1\nPlease do it.", "@pm", "yada q-0123456789abcdef approve", 'Use it.\n\n<!-- yada-decision:v1 {"replaces":[]} -->', "@review\nAgain.\n\nI quote 🔨 **Worker** here.", "a\nb\nc\n🔨 **Worker**"]) {
    assert.equal(agentSigned(body), false, body);
  }
});

test("in login mode an issue command counts when it is YADA's command with its marker or the owner's unsigned command; an agent's signed command starts nothing", async () => {
  const { roleEvents } = await events();
  const roles = (comments: readonly Comment[], logins = one) => (roleEvents(factsOf(comments), logins, admittedAt) as { role: string; id: string }[]).map(({ role, id }) => [role, id]);
  const yada = comment("IC_yada", "2026-11-23T09:01:00Z", yadaCommand("@pm", `pm@admission-${admittedAt}`));
  const hand = comment("IC_hand", "2026-11-23T09:02:00Z", "@worker ST-1\nStart the first subtask.");
  const agent = comment("IC_agent", "2026-11-23T09:03:00Z", "@architect\n📋 **Product Manager**\nThe Architect can start now.");
  const unmarked = comment("IC_unmarked", "2026-11-23T09:04:00Z", "@documenter\n🤖 **YADA**\n\nA YADA-signed comment without its command marker.");
  const output = comment("IC_output", "2026-11-23T09:05:00Z", "📋 **Product Manager**\n[paseo-pm:spec]\n@architect is next.");
  assert.deepEqual(roles([yada, hand, agent, unmarked, output]), [["Product", "IC_yada"], ["Worker", "IC_hand"]]);
  // App mode keeps its rule: every comment of the owner or the author app with a command counts, signed or not.
  const app = [yada, hand, agent, unmarked].map((item) => ({ ...item, author: apps.author }));
  assert.deepEqual(roles(app, apps), [["Product", "IC_yada"], ["Worker", "IC_hand"], ["Architect", "IC_agent"], ["Documenter", "IC_unmarked"]]);
});

test("in login mode @fix counts only as YADA's command or the owner's unsigned command; an opened pull request and every @review still count", async () => {
  const { roleEvents } = await events();
  const yadaFix = prComment("PRC_yada", "2026-11-23T11:20:00Z", yadaCommand("@fix", "fix@q-0123456789abcdef"));
  const handFix = prComment("PRC_hand", "2026-11-23T11:21:00Z", "@fix\nFix the test name.");
  const agentFix = prComment("PRC_agent", "2026-11-23T11:22:00Z", "@fix\n🔍 **Reviewer**\nThe Fixer can start.");
  const workerReview = prComment("PRC_worker", "2026-11-23T11:23:00Z", "@review\n🔨 **Worker**\nOpened the pull request.");
  const found = roleEvents(factsOf([], [opened(10, { comments: [yadaFix, handFix, agentFix, workerReview] })]), one, admittedAt) as { role: string; id: string }[];
  assert.deepEqual(found.map(({ role, id }) => [role, id]), [["Reviewer", "PR_10"], ["Fixer", "PRC_yada"], ["Fixer", "PRC_hand"], ["Reviewer", "PRC_worker"]]);
});

test("in login mode an agent's signed @review joins the round of its pull request, and the owner's unsigned @review and YADA's @review start their own", async () => {
  const { roleEvents } = await events();
  const keyIds = (pr: EventPullRequest) =>
    (roleEvents(factsOf([], [pr]), one, admittedAt) as { id: string; keyId?: string }[]).map(({ id, keyId }) => [id, keyId ?? null]);
  const worker = prComment("PRC_worker", "2026-11-23T11:11:00Z", "@review\n🔨 **Worker**\nOpened.");
  assert.deepEqual(keyIds(opened(10, { comments: [worker] })), [["PR_10", null], ["PRC_worker", "PR_10"]]);
  const hand = prComment("PRC_hand", "2026-11-23T11:11:00Z", "@review\nLook again at the cache.");
  assert.deepEqual(keyIds(opened(10, { comments: [hand] })), [["PR_10", null], ["PRC_hand", null]]);
  const yada = prComment("PRC_yada", "2026-11-23T11:11:00Z", yadaCommand("@review", `review@${head.slice(0, 8)}`));
  assert.deepEqual(keyIds(opened(10, { comments: [yada] })), [["PR_10", null], ["PRC_yada", null]]);
  // Only the Reviewer's signed review ends a round: the owner's unsigned review in the interval does not.
  const ownerNote = reviewOf("PRR_owner", "2026-11-23T11:10:30Z", "Looks fine to me.");
  assert.deepEqual(keyIds(opened(10, { comments: [worker], reviews: [ownerNote] })), [["PR_10", null], ["PRC_worker", "PR_10"]]);
  const verdict = reviewOf("PRR_verdict", "2026-11-23T11:10:30Z", verdictBody("approved"));
  assert.deepEqual(keyIds(opened(10, { comments: [worker], reviews: [verdict] })), [["PR_10", null], ["PRC_worker", null]]);
});

test("in login mode only the Reviewer's signed review that requests changes starts the Fixer", async () => {
  const { roleEvents } = await events();
  const signed = reviewOf("PRR_signed", "2026-11-23T11:30:00Z", verdictBody("changes-requested"));
  const unsigned = reviewOf("PRR_unsigned", "2026-11-23T11:31:00Z", verdictBody("changes-requested", head, false));
  const found = roleEvents(factsOf([], [opened(10, { reviews: [signed, unsigned] })]), one, admittedAt) as { role: string; id: string }[];
  assert.deepEqual(found.map(({ role, id }) => [role, id]), [["Reviewer", "PR_10"], ["Fixer", "PRR_signed"]]);
});

test("in login mode each role's output also needs its role's signature, so one role's text, YADA's text, and the owner's text satisfy no other role", async () => {
  const { roleResult } = await results();
  const eventOn = (role: string, item: "issue" | "pull_request" = "issue") => ({
    role, id: "IC_event", issue: item === "issue" ? 1 : 10, kind: item === "issue" ? "issue_comment_created" : "pull_request_created",
    createdAt: "2026-11-23T09:01:00Z", author: login, url: url("IC_event"),
    item: item === "issue" ? { type: "issue", ...issue } : { type: "pull_request", number: 10, url: prUrl(10), title: "ST-1", body: "", author: login },
  });
  const at = "2026-11-23T10:00:00Z";
  const spec = "[paseo-pm:spec]\nSpec.\n<!-- paseo-pm:v1 revision=1 blocked=false -->";
  const result = (role: string, comments: readonly Comment[], pullRequests: readonly EventPullRequest[] = [], item: "issue" | "pull_request" = "issue") =>
    roleResult(role, eventOn(role, item), factsOf(comments, pullRequests), one);
  // Product: a spec signed by the Product Manager counts; the same text signed by the Architect, unsigned, or by YADA does not.
  assert.deepEqual(result("Product", [comment("IC_s", at, `📋 **Product Manager**\n${spec}`)]), { result: "spec", revision: 1, blocked: false, comment: url("IC_s") });
  for (const body of [`🏛️ **Architect**\n${spec}`, spec, `🤖 **YADA**\n${spec}`]) {
    assert.deepEqual(result("Product", [comment("IC_s", at, body)]), { result: "none", reply: null }, body);
  }
  // Worker: a blocked comment counts only with the Worker's signature; YADA's relay that quotes the marker does not.
  assert.deepEqual(result("Worker", [comment("IC_b", at, "🔨 **Worker**\n[paseo-worker:blocked]\nNo access.")]), { result: "blocked", comment: url("IC_b") });
  assert.deepEqual(result("Worker", [comment("IC_b", at, "@worker\n🤖 **YADA**\n\n> [paseo-worker:blocked]\n\n<!-- yada-command:v1 {\"key\":\"k\"} -->")]),
    { result: "none", reply: null });
  // Worker: its pull request counts only with the Worker's signature; the owner's own pull request of the subtask does not.
  assert.deepEqual(result("Worker", [], [opened(10, { createdAt: at })]), { result: "pr", number: 10, st: 1 });
  assert.deepEqual(result("Worker", [], [opened(10, { createdAt: at, body: "ST-1 of #1\nPart of #1" })]), { result: "none", reply: null });
  // Reviewer: the verdict needs the Reviewer's signature; the owner's unsigned review with the marker is none.
  const reviewed = (body: string) => result("Reviewer", [], [opened(10, { createdAt: "2026-11-23T09:00:00Z", reviews: [reviewOf("PRR_v", at, body)] })], "pull_request");
  assert.deepEqual(reviewed(verdictBody("approved")), { result: "verdict", kind: "approved", head, round: 1, review: `${prUrl(10)}#PRR_v` });
  assert.deepEqual(reviewed(verdictBody("approved", head, false)), { result: "none", reply: null });
  // Fixer: the ready comment needs the Fixer's signature; the Worker's @review with the marker is no Fixer output.
  const fixed = (body: string) => result("Fixer", [], [opened(10, { createdAt: "2026-11-23T09:00:00Z", comments: [prComment("PRC_f", at, body)] })], "pull_request");
  assert.deepEqual(fixed("@review\n🛠️ **Fixer**\n[paseo-fix:ready]"), { result: "ready", comment: `${prUrl(10)}#PRC_f` });
  assert.deepEqual(fixed("@review\n🔨 **Worker**\n[paseo-fix:ready]"), { result: "none", reply: null });
  // Documenter: its docs pull request needs the Documenter's signature.
  const docs = (body: string) => opened(11, { createdAt: at, body, labels: ["agent:docs"], branch: "yada/docs-1" });
  assert.deepEqual(result("Documenter", [], [docs("📚 **Documenter**\nDocs for #1")]), { result: "docs-pr", number: 11 });
  assert.deepEqual(result("Documenter", [], [docs("Docs for #1")]), { result: "none", reply: null });
  // App mode keeps its rule: the author alone decides, also for an unsigned spec.
  assert.deepEqual(roleResult("Product", { ...eventOn("Product"), author: apps.author }, factsOf([comment("IC_s", at, spec, apps.reviewer)]), apps),
    { result: "spec", revision: 1, blocked: false, comment: url("IC_s") });
});

test("in login mode a decision is the owner's unsigned comment with the decision marker; an agent's signed text with the marker is none", async () => {
  const { ownerText } = await events();
  const decision = '<!-- yada-decision:v1 {"replaces":[]} -->';
  assert.equal(ownerText({ author: login, body: `Use the new cache.\n\n${decision}` }, one), true);
  assert.equal(ownerText({ author: login, body: `🏛️ **Architect**\nQuote:\n${decision}` }, one), false);
  assert.equal(ownerText({ author: "someone", body: `Use it.\n${decision}` }, one), false);
  // App mode: the owner's and the author app's comments, signed or not.
  assert.equal(ownerText({ author: apps.author, body: `🤖 **Coordinator**\n${decision}` }, apps), true);
  assert.equal(ownerText({ author: apps.reviewer, body: decision }, apps), false);
});

// The flow in login mode: YADA's comments and the role outputs come from the one login.
const record = (): IssueComment => ({
  id: "IC_record", url: url("IC_record"), body: admissionComments({ at: admittedAt, labels: [], title: "One", text: "Body of one" }).at(-1)!.body,
  createdAt: admittedAt, author: login, editor: null, lastEditedAt: null,
});
const rule = { words: "YADA may approve a spec or a plan for me when the Decisions API approves every answer.", at: "2026-11-20T09:00:00Z" };
type Label = Readonly<{ label: string; added: boolean; actor: string | null; createdAt: string }>;
async function flowFacts(comments: readonly Comment[], given: Record<string, unknown> = {}, pullRequests: readonly EventPullRequest[] = []) {
  const { roleEvents } = await events();
  const roleFacts = factsOf(comments, pullRequests);
  const found = roleEvents(roleFacts, one, admittedAt);
  assert.ok(typeof found !== "string");
  const labels = (given.labels ?? []) as Label[];
  return {
    repository, issue: 1, admittedAt, route: { product: true, architect: true }, owner: login, logins: one, agentLogin: login, answerLogin: login, rule,
    facts: roleFacts, events: found, runs: Object.fromEntries((found as { id: string }[]).map((event) => [event.id, "ended"])),
    comments: [record(), ...comments.map((item) => ({ ...item, body: item.body!, editor: null, lastEditedAt: null }))], labels,
    issueLabels: [...new Set(labels.filter((event) => event.added).map((event) => event.label))], now, ...given,
  };
}
const pm = comment("IC_pm", "2026-11-23T09:01:00Z", yadaCommand("@pm", `pm@admission-${admittedAt}`));
const specBody = "📋 **Product Manager**\n[paseo-pm:spec]\n\n## Acceptance criteria\n- AC-1: The cover shows.\n\n<!-- paseo-pm:v1 revision=3 blocked=false -->";
const spec = comment("IC_spec", "2026-11-23T09:30:00Z", specBody);
const productKey = roleKey(repository, "Product", "IC_pm");

test("in login mode YADA's own approval label carries its relay after a passed judgment or an approve answer, because YADA cannot tell its label from the owner's", async () => {
  const { flowStep } = await flow();
  const { judgmentBody } = await import("../src/judgment.ts");
  const { hubRuleset } = await import("../src/judgment.ts");
  const { specQuestions } = await import("../src/hub-judgments.ts");
  const { createHash } = await import("node:crypto");
  const subject = {
    operationId: productKey, point: "Product", resultUrl: url("IC_spec"), digest: `sha256:${createHash("sha256").update(specBody).digest("hex")}`,
    questions: specQuestions, ruleset: hubRuleset,
  };
  const answers = Object.fromEntries(specQuestions.map(({ name }: { name: string }) => [name, { type: "predicate", probability: name === "spec_has_mockups" ? 0.02 : 0.98 }]));
  const judged = comment("IC_judged", "2026-11-23T09:40:00Z", judgmentBody({ ...subject, answers }));
  const label = { label: "agent:spec-approved", added: true, actor: login, createdAt: "2026-11-23T09:41:00Z" };
  const step = flowStep(await flowFacts([pm, spec, judged], { labels: [label] }));
  assert.equal(step.action?.type, "Command");
  assert.equal(step.action.key, "architect@spec-r3");
  assert.ok(step.action.body.includes(`YADA added the label agent:spec-approved for spec revision 3 (${url("IC_spec")}): the Decisions API approved it in ${url("IC_judged")}, under ${login}'s standing decision of ${rule.at}:`), step.action.body);
  // Without a judgment or an answer the label is the owner's own: no relay.
  const own = flowStep(await flowFacts([pm, spec], { labels: [label] }));
  assert.equal(own.action.key, "architect@spec-r3");
  assert.equal(own.action.body.includes("YADA added the label"), false);
});

test("in login mode an answer is the owner's unsigned comment; an agent's signed comment with an answer line is none", async () => {
  const { flowStep } = await flow();
  const id = questionId(productKey, "review");
  const asked = comment("IC_asked", "2026-11-23T09:40:00Z", `<!-- yada-question:v1 {"id":"${id}"} -->\nReview the spec.`);
  const signed = comment("IC_signed", "2026-11-23T09:50:00Z", `yada ${id} approve\n🏛️ **Architect**\nI approve it.`);
  assert.deepEqual(flowStep(await flowFacts([pm, spec, asked, signed])), { waits: `Question ${id} waits for an answer: ${url("IC_asked")}`, column: "Stuck" });
  const hand = comment("IC_hand", "2026-11-23T09:51:00Z", `yada ${id} approve`);
  assert.deepEqual(flowStep(await flowFacts([pm, spec, asked, signed, hand])), { action: { type: "Label", label: "agent:spec-approved" } });
});

// A delivery in login mode on a route without Product and the Architect: YADA's @worker, the Worker's pull request, and its reviews.
const worker = comment("IC_w", "2026-11-23T10:00:00Z", yadaCommand("@worker", `worker@admission-${admittedAt}`));
const gatekeeper = (result: "success" | "pending" | "failure" = "success") => ({ name: "merge-check", app: "github-actions", result, at: "2026-11-23T11:20:00Z" });
const merge = { requiredChecks: ["merge-check"], trustedChecks: { "merge-check": "github-actions" } };
const pull = (changes: Record<string, unknown> = {}) => ({
  id: "PR_10", number: 10, url: prUrl(10), title: "ST-1", body: "🔨 **Worker**\nST-1 of #1\nPart of #1", st: 1, state: "OPEN", head, mergeState: "CLEAN",
  closes: [], checks: [gatekeeper()], ...changes,
});
const approved = reviewOf("PRR_ok", "2026-11-23T11:30:00Z", verdictBody("approved"));
async function delivery(changes: Record<string, unknown> = {}, pr = opened(10, { reviews: [approved] }), comments: readonly Comment[] = []) {
  const { merge: mergeSettings = merge, pull: pullChanges = {}, ...rest } = changes as { merge?: unknown; pull?: Record<string, unknown> };
  return flowFacts([worker, ...comments], {
    route: { product: false, architect: false }, merge: mergeSettings, pulls: { 1: [pull(pullChanges)] }, states: { 1: { id: "I_1", state: "OPEN", stateReason: null } },
    items: [], ...rest,
  }, [pr]);
}

test("in login mode the merge rule reads the Reviewer's signed review of the head and the required checks, without an implicit Paseo review check", async () => {
  const { flowStep } = await flow();
  const merged = { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head } } };
  assert.deepEqual(flowStep(await delivery()), merged);
  // The owner's own later review without a verdict does not hide the Reviewer's approval.
  const note = reviewOf("PRR_note", "2026-11-23T11:45:00Z", "I read it too.");
  assert.deepEqual(flowStep(await delivery({}, opened(10, { reviews: [approved, note] }))), merged);
  // The owner's unsigned review with an approving marker is no approval.
  const forged = reviewOf("PRR_forged", "2026-11-23T11:30:00Z", verdictBody("approved", head, false));
  // The Reviewer's run then ended without its review, so the owner gets its question; nothing merges.
  const asked = flowStep(await delivery({}, opened(10, { reviews: [forged] })));
  assert.equal(asked.action?.type, "Question");
  assert.ok(asked.action.body.includes(`The Reviewer run of ${prUrl(10)} ended without its review.`));
  // With the run's question answered by an approval of another head, the head has no approving review.
  const older = reviewOf("PRR_old", "2026-11-23T11:20:00Z", verdictBody("approved", "b".repeat(40)));
  assert.deepEqual(flowStep(await delivery({}, opened(10, { reviews: [older, forged] }))), { waits: `PR ${prUrl(10)} has no approving review of its head ${head}.` });
  // A required check decides as before: pending waits.
  assert.deepEqual(flowStep(await delivery({ pull: { checks: [gatekeeper("pending")] } })), { waits: `Check merge-check is pending on ${head}.` });
});

test("with dispatch.humanMerge the merge rule posts one notice per head for a human review and merge, waits in Waiting for domain review, and never merges", async () => {
  const { flowStep, flowCards } = await flow();
  const { mergeReadyNoticeId, mergeReadyNoticeBody } = await questions();
  const human = { ...merge, humanMerge: true };
  const id = mergeReadyNoticeId(repository, 1, 10, head);
  assert.match(id, /^n-[0-9a-f]{16}$/);
  const body = mergeReadyNoticeBody({ repository, issue: 1, owner: login, pr: { number: 10, url: prUrl(10), head }, review: approved.url });
  assert.equal(body, [
    `<!-- yada-notice:v1 {"id":"${id}","pr":"${prUrl(10)}","head":"${head}"} -->`,
    `@${login} PR ${prUrl(10)} at head ${head} is ready for a human review and merge: the Reviewer approved this head in ${approved.url}, and each required check passed. YADA does not merge it. A new push starts a new review, and its approval gets a new notice.`,
  ].join("\n"));
  const facts = await delivery({ merge: human });
  const step = flowStep(facts);
  assert.deepEqual(step, { action: { type: "Notice", id, body, review: true } });
  assert.deepEqual(flowCards(facts, step), [{ issue: 1, column: "Waiting for domain review" }]);
  // GitHub shows BLOCKED while the branch rules wait for a human's approval: the notice still comes. UNKNOWN waits.
  assert.deepEqual(flowStep(await delivery({ merge: human, pull: { mergeState: "BLOCKED" } })), step);
  assert.deepEqual(flowStep(await delivery({ merge: human, pull: { mergeState: "UNKNOWN" } })),
    { waits: `GitHub shows PR ${prUrl(10)} as UNKNOWN, which a human cannot merge yet.` });
  // After the notice: the issue waits in Waiting for domain review, also after a restart.
  const notice = comment("IC_notice", "2026-11-23T11:50:00Z", body);
  assert.deepEqual(flowStep(await delivery({ merge: human }, opened(10, { reviews: [approved] }), [notice])),
    { waits: `PR ${prUrl(10)} at head ${head} waits for a human review and merge: ${url("IC_notice")}`, column: "Waiting for domain review" });
  // A new head needs a new approving review, and then gets its own notice.
  const next = "b".repeat(40);
  assert.deepEqual(flowStep(await delivery({ merge: human, pull: { head: next } }, opened(10, { reviews: [approved] }), [notice])),
    { waits: `PR ${prUrl(10)} has no approving review of its head ${next}.` });
  const again = reviewOf("PRR_again", "2026-11-23T12:00:00Z", verdictBody("approved", next));
  const nextStep = flowStep(await delivery({ merge: human, pull: { head: next } }, opened(10, { reviews: [approved, again] }), [notice]));
  assert.equal(nextStep.action.type, "Notice");
  assert.equal(nextStep.action.id, mergeReadyNoticeId(repository, 1, 10, next));
});

// dispatch.delivery.humanGateChecks (Book chapter 22, "The human merge"): the checks that pass only after a person acts, such as
// demo's owner-check and merge-check, do not hold the notice while they fail or are pending. Every other check of the head,
// each check run and each commit status, must pass, as merge-check requires: a skipped or neutral run passes.
const gated = { ...merge, humanMerge: true, humanGates: ["owner-check", "merge-check", "nudge-recheck"] };
const ciRun = (name: string, result: "success" | "pending" | "failure", extra: Record<string, unknown> = {}) => ({ name, app: "github-actions", result, at: "2026-11-23T11:10:00Z", ...extra });
const domainReview = (result: "success" | "pending" | "failure") => ({ name: "owner-check", app: null, result, at: "2026-11-23T11:15:00Z" });
const policyGate = { name: "ticket-check", app: null, result: "success", at: "2026-11-23T11:05:00Z" };
const gatedChecks = (...extra: readonly unknown[]) => [
  gatekeeper("failure"), domainReview("failure"), ciRun("Ruff", "success"), ciRun("Pyright (ti-engine)", "failure", { skipped: true }),
  ciRun("Proof", "failure", { app: "blacksmith-sh", skipped: true }), policyGate, ...extra,
];

test("with dispatch.delivery.humanGateChecks the notice comes when every check of the head passed but the human gates, which it names", async () => {
  const { flowStep, flowCards } = await flow();
  const { mergeReadyNoticeId, mergeReadyNoticeBody } = await questions();
  const id = mergeReadyNoticeId(repository, 1, 10, head);
  const body = mergeReadyNoticeBody({ repository, issue: 1, owner: login, pr: { number: 10, url: prUrl(10), head }, review: approved.url, gates: ["owner-check", "merge-check"] });
  assert.equal(body, [
    `<!-- yada-notice:v1 {"id":"${id}","pr":"${prUrl(10)}","head":"${head}"} -->`,
    `@${login} PR ${prUrl(10)} at head ${head} is ready for a human review and merge: the Reviewer approved this head in ${approved.url}, and each check passed except the human gates owner-check, merge-check. YADA does not merge it. A new push starts a new review, and its approval gets a new notice.`,
  ].join("\n"));
  const facts = await delivery({ merge: gated, pull: { checks: gatedChecks(), mergeState: "BLOCKED" } });
  const step = flowStep(facts);
  assert.deepEqual(step, { action: { type: "Notice", id, body, review: true } });
  assert.deepEqual(flowCards(facts, step), [{ issue: 1, column: "Waiting for domain review" }]);
  // A pending human gate also counts as passed, and so does a cancelled nudge-recheck. The notice names each gate that did not pass.
  const pending = flowStep(await delivery({ merge: gated, pull: { checks: [gatekeeper("pending"), domainReview("pending"), ciRun("Ruff", "success"), ciRun("nudge-recheck", "failure", { cancelled: true })] } }));
  assert.equal(pending.action?.type, "Notice");
  assert.ok(pending.action.body.includes("each check passed except the human gates owner-check, merge-check, nudge-recheck."));
  // Once every gate passed, the notice is the plain one.
  const passed = flowStep(await delivery({ merge: gated, pull: { checks: [gatekeeper("success"), domainReview("success"), ciRun("Ruff", "success")] } }));
  assert.deepEqual(passed, { action: { type: "Notice", id, body: mergeReadyNoticeBody({ repository, issue: 1, owner: login, pr: { number: 10, url: prUrl(10), head }, review: approved.url }), review: true } });
  // Without humanGateChecks the failed merge-check goes to the Reviewer, as before.
  const before = flowStep(await delivery({ merge: { ...merge, humanMerge: true }, pull: { checks: gatedChecks() } }));
  assert.equal(before.action?.type, "Command");
  assert.ok(before.action.body.includes(`Check merge-check failed on ${head}.`));
});

test("with dispatch.delivery.humanGateChecks another failed check goes to the Reviewer, another pending check waits, and a required check without a result waits", async () => {
  const { flowStep } = await flow();
  const key = `review@${head.slice(0, 8)}`;
  const failed = flowStep(await delivery({ merge: gated, pull: { checks: gatedChecks(ciRun("Diff Coverage Check", "failure"), ciRun("Test argus", "failure", { cancelled: true })) } }));
  assert.equal(failed.action?.type, "Command");
  assert.equal(failed.action.key, key);
  assert.ok(failed.action.body.includes(`Check Diff Coverage Check failed on ${head}.\nCheck Test argus failed on ${head}.`), failed.action.body);
  assert.equal(failed.action.body.includes("merge-check"), false);
  // A failed commit status that is not a gate fails too.
  const status = flowStep(await delivery({ merge: gated, pull: { checks: gatedChecks({ ...policyGate, name: "governance", result: "failure" }) } }));
  assert.ok(status.action.body.includes(`Check governance failed on ${head}.`));
  assert.deepEqual(flowStep(await delivery({ merge: gated, pull: { checks: gatedChecks(ciRun("Diff Coverage Check", "pending")) } })),
    { waits: `Check Diff Coverage Check is pending on ${head}.` });
  assert.deepEqual(flowStep(await delivery({ merge: gated, pull: { checks: [domainReview("failure"), ciRun("Ruff", "success")] } })),
    { waits: `Check merge-check has no result on ${head}.` });
});

test("after a human merge, squash or merge commit, the flow goes on as after YADA's merge: the Book check of the merged pull request", async () => {
  const { flowStep } = await flow();
  const human = { ...merge, humanMerge: true };
  const mergedPr = opened(10, { reviews: [approved], merged: { commit: "c".repeat(40), base: "dev", at: "2026-11-23T12:30:00Z" } });
  const step = flowStep(await delivery({ merge: human, pull: { state: "MERGED", checks: [] } }, mergedPr));
  assert.equal(step.action?.type, "Judge");
  assert.equal(step.action.subject.operationId, `book@${repository}#1:admission-${admittedAt}`);
  // A pull request that a human closed without a merge is no pull request of the brief: the Worker's run decides, as before.
  const closed = flowStep(await delivery({ merge: human, pull: { state: "CLOSED", checks: [] } }));
  assert.equal(closed.action?.type, "Question");
});

// The Reviewer prompt of a project in login mode: the generic prompt's check-run steps and its approve call are default blocks, which
// the login variant replaces. Widget's and YADA's prompts render as before (their snapshots in test/role-prompt.test.ts).
test("a project with the login variant of the Reviewer prompt gets no check run and no approve call, and posts its verdict as a COMMENT review", async () => {
  const { readRolePrompt } = await import("../src/role-prompt.ts");
  const directory = mkdtempSync(join(tmpdir(), "yada-login-prompts-"));
  cpSync(new URL("../prompts/", import.meta.url), join(directory, "prompts"), { recursive: true });
  const values = JSON.parse(readFileSync(new URL("../projects/example/prompts/values.json", import.meta.url), "utf8"));
  cpSync(new URL("../projects/example/prompts/", import.meta.url), join(directory, "projects/login/prompts"), { recursive: true });
  writeFileSync(join(directory, "projects/login/prompts/values.json"), JSON.stringify({ ...values, author_login: login, reviewer_login: login, owner_login: login }));
  const variant = (name: string) => readFileSync(new URL(`../prompts/variants/single-login/${name}.md`, import.meta.url), "utf8");
  writeFileSync(join(directory, "projects/login/prompts/reviewer.md"), variant("reviewer"));
  writeFileSync(join(directory, "projects/login/prompts/base.md"), variant("base"));
  const prompt = await readRolePrompt("login", "Reviewer", "1h", pathToFileURL(`${join(directory, "prompts")}/`));
  assert.ok(typeof prompt === "string", String(prompt));
  for (const absent of ["check-runs", "check run", "APPROVE", "REQUEST_CHANGES", "`Paseo review` check"]) assert.equal(prompt.includes(absent), false, absent);
  for (const present of ["gh pr review NUMBER --comment", "[paseo-review:approved]", "<!-- paseo-review:v1 round=N head=HEAD_SHA verdict=approved -->", "A human merges"]) {
    assert.ok(prompt.includes(present), present);
  }
  const original = await readRolePrompt("example", "Reviewer", "1h");
  assert.ok(typeof original === "string" && original.includes("Paseo review"));
});

// dispatch.delivery.mergeWhenClean (Book chapter 22, "The merge of a clean pull request"): after the notice, YADA merges the head once
// GitHub shows it CLEAN and each human gate passed. demo asked for it on 2026-11-24: PR #5584 waited 43 minutes with each approval.
const cleanChecks = [gatekeeper("success"), domainReview("success"), ciRun("Ruff", "success"), ciRun("Pyright (ti-engine)", "failure", { skipped: true })];

test("with mergeWhenClean the notice says that YADA merges, and after it YADA merges the CLEAN head with the method once each human gate passed", async () => {
  const { flowStep, flowCards } = await flow();
  const { mergeReadyNoticeId, mergeReadyNoticeBody } = await questions();
  const clean = { ...gated, mergeWhenClean: "SQUASH" };
  const id = mergeReadyNoticeId(repository, 1, 10, head);
  const body = mergeReadyNoticeBody({ repository, issue: 1, owner: login, pr: { number: 10, url: prUrl(10), head }, review: approved.url, gates: ["owner-check", "merge-check"], merges: true });
  assert.equal(body.split("\n")[1],
    `@${login} PR ${prUrl(10)} at head ${head} is ready for a human review: the Reviewer approved this head in ${approved.url}, and each check passed except the human gates owner-check, merge-check. YADA merges it when GitHub shows it clean: each check passed, and each approval that the branch needs is given. A new push starts a new review, and its approval gets a new notice.`);
  // Before the notice: the notice, also for a head that is already CLEAN. One write per pass, and the notice is the record.
  assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks: gatedChecks(), mergeState: "BLOCKED" } })), { action: { type: "Notice", id, body, review: true } });
  const first = flowStep(await delivery({ merge: clean, pull: { checks: cleanChecks, mergeState: "CLEAN" } }));
  assert.equal(first.action?.type, "Notice");
  // After the notice, while a person's approval is missing: the wait in Waiting for domain review, as without the setting.
  const notice = comment("IC_notice", "2026-11-23T11:50:00Z", body);
  const waits = { waits: `PR ${prUrl(10)} at head ${head} waits for a human review and merge: ${url("IC_notice")}`, column: "Waiting for domain review" };
  const pr = opened(10, { reviews: [approved] });
  assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks: gatedChecks(), mergeState: "BLOCKED" } }, pr, [notice])), waits);
  // CLEAN with a human gate that failed or is pending, or each gate passed and not CLEAN: the wait.
  assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks: [gatekeeper("success"), domainReview("pending"), ciRun("Ruff", "success")], mergeState: "CLEAN" } }, pr, [notice])), waits);
  for (const mergeState of ["BLOCKED", "BEHIND", "UNSTABLE", "HAS_HOOKS"]) {
    assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks: cleanChecks, mergeState } }, pr, [notice])), waits, mergeState);
  }
  // CLEAN, and each gate passed: the merge of the exact head, with the method.
  const facts = await delivery({ merge: clean, pull: { checks: cleanChecks, mergeState: "CLEAN" } }, pr, [notice]);
  const step = flowStep(facts);
  assert.deepEqual(step, { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head, method: "SQUASH" } } });
  // The merge moves no card: the next pass reads the pull request MERGED and goes on to the close.
  assert.deepEqual(flowCards(facts, step), []);
  // Without the setting YADA never merges, as before.
  assert.deepEqual(flowStep(await delivery({ merge: gated, pull: { checks: cleanChecks, mergeState: "CLEAN" } }, pr, [notice])), waits);
});

// A cancelled run of a human gate does not hold the merge of a clean pull request (Book chapter 22, "The merge of a clean pull request").
// demo PR #5626 waited 15 hours on 2026-11-24: its newest nudge-recheck run was cancelled by its own workflow's concurrency, so GitHub
// showed UNSTABLE, and the run counted as an open human gate.
test("with mergeWhenClean a human gate whose newest run is cancelled holds no merge, also at UNSTABLE, and a real gate failure still holds it", async () => {
  const { flowStep } = await flow();
  const { mergeReadyNoticeId, mergeReadyNoticeBody } = await questions();
  const clean = { ...gated, mergeWhenClean: "SQUASH" };
  const id = mergeReadyNoticeId(repository, 1, 10, head);
  const body = mergeReadyNoticeBody({ repository, issue: 1, owner: login, pr: { number: 10, url: prUrl(10), head }, review: approved.url, gates: ["owner-check", "merge-check"], merges: true });
  const notice = comment("IC_notice", "2026-11-23T11:50:00Z", body);
  const pr = opened(10, { reviews: [approved] });
  const waits = { waits: `PR ${prUrl(10)} at head ${head} waits for a human review and merge: ${url("IC_notice")}`, column: "Waiting for domain review" };
  const merged = { action: { type: "Merge", pullRequest: { id: "PR_10", number: 10, url: prUrl(10), head, method: "SQUASH" } } };
  // An older nudge-recheck run passed, and the newest one was cancelled.
  const nudge = [ciRun("nudge-recheck", "success"), ciRun("nudge-recheck", "failure", { cancelled: true, at: "2026-11-23T11:30:00Z" })];
  const cancelled = [...cleanChecks, ...nudge];
  // UNSTABLE or CLEAN, each other gate passed, and the only context that did not pass is the cancelled gate run: the merge.
  for (const mergeState of ["UNSTABLE", "CLEAN"]) {
    assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks: cancelled, mergeState } }, pr, [notice])), merged, mergeState);
  }
  // A human gate that failed or is pending for a real reason still holds the merge, also with the cancelled run.
  for (const gate of [domainReview("failure"), domainReview("pending"), gatekeeper("failure")]) {
    const checks = [...cleanChecks.filter((check) => check.name !== gate.name), gate, ...nudge];
    assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks, mergeState: "UNSTABLE" } }, pr, [notice])), waits, `${gate.name} ${gate.result}`);
  }
  // A gate whose newest run failed without a cancel holds the merge, also when an older run of it was cancelled.
  const failedNudge = [ciRun("nudge-recheck", "failure", { cancelled: true }), ciRun("nudge-recheck", "failure", { at: "2026-11-23T11:30:00Z" })];
  for (const mergeState of ["UNSTABLE", "CLEAN"]) {
    assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks: [...cleanChecks, ...failedNudge], mergeState } }, pr, [notice])), waits, mergeState);
  }
  // UNSTABLE without a cancelled gate run: the wait, as before.
  assert.deepEqual(flowStep(await delivery({ merge: clean, pull: { checks: cleanChecks, mergeState: "UNSTABLE" } }, pr, [notice])), waits);
  // GitHub's other states never merge, also with only the cancelled gate run.
  for (const mergeState of ["BLOCKED", "DIRTY", "BEHIND", "UNKNOWN", "HAS_HOOKS"]) {
    const step = flowStep(await delivery({ merge: clean, pull: { checks: cancelled, mergeState } }, pr, [notice]));
    assert.notEqual(step.action?.type, "Merge", mergeState);
  }
  // Without mergeWhenClean YADA never merges.
  assert.deepEqual(flowStep(await delivery({ merge: gated, pull: { checks: cancelled, mergeState: "UNSTABLE" } }, pr, [notice])), waits);
});

// The owner, 2026-11-24: the card of an issue whose pull request is open is in AI review. The implementation is done, and the checks,
// the Reviewer, the Fixer, and the external check work on the pull request.
test("the card of an issue with an open pull request goes to AI review while the flow would hold it In work, and is admitted there", async () => {
  const { flowStep, flowCards, followedColumns } = await flow() as Awaited<ReturnType<typeof flow>> & { followedColumns: readonly string[] };
  const { unfinished } = await import("../src/startup.ts");
  assert.ok(followedColumns.includes("AI review"));
  assert.ok(unfinished.has("AI review"));
  // A check of the open pull request is pending: the wait has no column of its own, and a run of the issue's events is idle.
  const pending = await delivery({ pull: { checks: [gatekeeper("pending")] }, runs: { any: "idle" } });
  assert.deepEqual(flowCards(pending, flowStep(pending)), [{ issue: 1, column: "AI review" }]);
  // A command on the open pull request, such as @fix or @review, keeps it there.
  const conflict = await delivery({ pull: { mergeState: "DIRTY" } });
  const command = flowStep(conflict);
  assert.equal(command.action?.type, "Command");
  assert.deepEqual(flowCards(conflict, command), [{ issue: 1, column: "AI review" }]);
  // The ready notice goes to Waiting for domain review, and a question to Stuck.
  const human = await delivery({ merge: { ...merge, humanMerge: true } });
  assert.deepEqual(flowCards(human, flowStep(human)), [{ issue: 1, column: "Waiting for domain review" }]);
  // Without an open pull request the card is In work: a merged or closed one does not count.
  const merged = await delivery({ pull: { state: "MERGED", checks: [] }, runs: { any: "running" } });
  const own = flowCards(merged, { waits: "A run runs." }).filter((move) => move.issue === 1);
  assert.deepEqual(own, [{ issue: 1, column: "In work" }]);
});
