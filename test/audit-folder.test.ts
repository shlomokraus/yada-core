import assert from "node:assert/strict";
import test from "node:test";
import type { AuditAgent, AuditFacts } from "../src/audit-folder.ts";
import type { EventComment, EventPullRequest } from "../src/events.ts";
import type { AgentState, TimelineEntry } from "../src/paseo.ts";
import { derivedAgentId, derivedMessageId } from "../src/request.ts";
import { roleKey } from "../src/role-start.ts";

// Each test loads the module, so the tests load before the module exists.
const load = () => import("../src/audit-folder.ts");
const repository = "example/one";
const logins = { owner: "alex", author: "yada-bot[bot]", reviewer: "yada-review[bot]" };
const head = "a".repeat(40);
const token = `ghs_${"T".repeat(36)}`;
const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecret\n-----END RSA PRIVATE KEY-----";

const comment = (id: string, createdAt: string, body: string, author = logins.author): EventComment =>
  ({ id, url: `https://github.com/${repository}/issues/0#${id}`, body, createdAt, author });
const architect = comment("IC_1", "2026-10-29T10:00:00Z", "@architect\n🤖 **YADA**\n\nBrief: the text of issue #110.");
const question = comment("IC_2", "2026-10-29T10:10:00Z", '<!-- yada-question:v1 {"id":"q-1"} -->\nQuestion q-1: Approve the plan?');
const answer = comment("IC_3", "2026-10-29T10:15:00Z", "yada q-1 retry\nAdd a test.", "alex");
const retry = comment("IC_4", "2026-10-29T10:20:00Z", "@architect\n🤖 **YADA**\n\nsol answered question q-1 with retry.");
const worker = comment("IC_5", "2026-10-29T11:00:00Z", "@worker\n🤖 **YADA**\n\nBrief: the description of sub-issue #120 by YADA.");
const pullRequest: EventPullRequest = {
  id: "PR_130", number: 130, url: `https://github.com/${repository}/pull/130`, title: "feat: the audit folder", body: "🔨 **Worker**\n\nST-2 of #120\nCloses #120",
  author: logins.author, createdAt: "2026-10-29T12:00:00Z", labels: ["agent:subtask"],
  comments: [comment("IC_6", "2026-10-29T12:30:00Z", "@review\nFixed.")],
  reviews: [{ id: "PRR_1", url: `https://github.com/${repository}/pull/130#PRR_1`, body: "Approved.", submittedAt: "2026-10-29T12:20:00Z", author: "yada-review[bot]" }],
  merged: { commit: "c".repeat(40), base: "main", at: "2026-10-29T13:00:00Z" },
};

const idOf = (role: "Architect" | "Worker" | "Reviewer", event: string) => derivedAgentId(roleKey(repository, role, event));
const architectId = idOf("Architect", "IC_1");
const workerId = idOf("Worker", "IC_5");
const reviewerId = idOf("Reviewer", "PR_130");
// The Reviewer of @review in IC_6 started no agent of the audit.
const reviewId = idOf("Reviewer", "IC_6");

const state = (id: string, role: string, issue: number, changes: Partial<AgentState> = {}): AgentState => ({
  id, labels: { "yada.project": repository, "yada.issue": String(issue), "yada.role": role }, status: "closed", activeTurnId: null, pendingPermissions: 0,
  lastError: null, updatedAt: "2026-10-29T14:00:00Z", createdAt: null, archivedAt: null, workspaceId: "workspace-1", ...changes,
});
const entry = (timestamp: string, item: Record<string, unknown>): TimelineEntry => ({ timestamp, item });
const architectEntries = [
  entry("2026-10-29T10:01:00Z", { type: "user_message", text: "First task", messageId: derivedMessageId(roleKey(repository, "Architect", "IC_1")) }),
  entry("2026-10-29T10:05:00Z", { type: "assistant_message", text: "Plan posted." }),
  // A later event that hub mode gave the living agent: Paseo lost the IDs, and the event context names the event.
  entry("2026-10-29T10:20:05Z", { type: "user_message", text: 'A new GitHub event for you.\n\nGitHub event context:\n{"github":{"delivery_id":"IC_4"}}' }),
  entry("2026-10-29T10:25:00Z", { type: "assistant_message", text: "Plan revised." }),
];
const workerEntries = [
  entry("2026-10-29T11:00:20Z", { type: "user_message", text: "Build ST-2.", clientMessageId: "client-1" }),
  entry("2026-10-29T11:05:00Z", { type: "tool_call", callId: "call-1", name: "Bash", status: "completed", detail: { type: "shell", command: "env", output: `GH_TOKEN=${token}\nKEY=${key}` }, error: null }),
  entry("2026-10-29T11:50:00Z", { type: "assistant_message", text: "Pull request opened." }),
];
const reviewerEntries = [entry("2026-10-29T12:00:40Z", { type: "user_message", text: "Review PR 130." })];
const usage = { inputTokens: 1200, outputTokens: 300 };
const agents: AuditAgent[] = [
  { state: state(architectId, "Architect", 110, { createdAt: "2026-10-29T10:00:30Z", archivedAt: "2026-10-29T10:40:00Z", model: "opus", thinkingOptionId: "max" }), systemPrompt: "Architect prompt", entries: architectEntries },
  { state: state(workerId, "Worker", 120, { createdAt: "2026-10-29T11:00:10Z", model: "gpt-6-astra", thinkingOptionId: "high", lastUsage: usage }), systemPrompt: "Worker prompt", entries: workerEntries },
  { state: state(reviewerId, "Reviewer", 120), systemPrompt: null, entries: reviewerEntries },
];

const facts: AuditFacts = {
  repository, head, admittedAt: "2026-10-29T09:55:00Z", logins,
  issues: [
    {
      state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-29T13:05:00Z",
      facts: { issue: { number: 110, url: `https://github.com/${repository}/issues/110`, title: "Add an Auditor", body: "The goal.", author: "alex" }, comments: [architect, question, answer, retry], pullRequests: [] },
    },
    {
      state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-29T13:01:00Z",
      facts: { issue: { number: 120, url: `https://github.com/${repository}/issues/120`, title: "Add an Auditor / ST-2", body: "### ST-2", author: logins.author }, comments: [worker], pullRequests: [pullRequest] },
    },
  ],
  agents,
  diffs: { 130: `diff --git a/src/one.ts b/src/one.ts\n+const token = "${token}";\n` },
  // The issues that YADA's login created in the audited repository, then in YADA's repository (#197 C-8).
  created: [
    {
      repository,
      issues: [
        { id: "I_140", number: 140, state: "OPEN", body: 'Fix.\n<!-- yada-audit-fix:v1 {"issue":100,"fix":"0123456789abcdef"} -->', author: logins.author, parent: null },
        { id: "I_141", number: 141, state: "CLOSED", body: 'Done.\n<!-- yada-audit-fix:v1 {"issue":100,"fix":"fedcba9876543210"} -->', author: logins.author, parent: null },
        { id: "I_142", number: 142, state: "OPEN", body: "Another issue.", author: logins.author, parent: null },
        { id: "I_143", number: 143, state: "OPEN", body: 'Later fix.\n<!-- yada-audit-fix:v1 {"issue":101,"fix":"00112233445566ff"} -->', author: logins.author, parent: null },
      ],
    },
    {
      repository: "example/yada",
      issues: [
        { id: "I_9", number: 9, state: "OPEN", body: 'Lesson.\n<!-- yada-audit-fix:v1 {"repository":"example/two","issue":3,"fix":"aaaaaaaaaaaaaaaa"} -->', author: logins.author, parent: null },
        { id: "I_8", number: 8, state: "OPEN", body: "A lesson without a marker.", author: logins.author, parent: null },
        { id: "I_7", number: 7, state: "CLOSED", body: 'Old.\n<!-- yada-audit-fix:v1 {"issue":2,"fix":"bbbbbbbbbbbbbbbb"} -->', author: logins.author, parent: null },
        { id: "I_6", number: 6, state: "OPEN", body: 'Own.\n<!-- yada-audit-fix:v1 {"issue":2,"fix":"cccccccccccccccc"} -->', author: logins.author, parent: null },
      ],
    },
  ],
  prompts: [{ path: "roles/worker.md", text: "You are the worker.\n" }, { path: "README.md", text: "# Prompts\n" }],
  project: "one",
  log: [],
};

const filesOf = async (given: AuditFacts) => new Map((await load()).auditFolder(given).map((file) => [file.path, file.text]));
const files = () => filesOf(facts);
const parsed = async (path: string) => JSON.parse((await files()).get(path)!);

test("the audit folder of an issue with a sub-issue, three agents, a question, an answer, and a merge holds exactly the C-2 files, sorted by path", async () => {
  assert.deepEqual((await load()).auditFolder(facts).map((file) => file.path), [
    `agents/${architectId}/agent.json`, `agents/${architectId}/messages.json`, `agents/${architectId}/system-prompt.md`, `agents/${architectId}/timeline.json`,
    `agents/${reviewerId}/agent.json`, `agents/${reviewerId}/messages.json`, `agents/${reviewerId}/system-prompt.md`, `agents/${reviewerId}/timeline.json`,
    `agents/${workerId}/agent.json`, `agents/${workerId}/messages.json`, `agents/${workerId}/system-prompt.md`, `agents/${workerId}/timeline.json`,
    "audit.json", "github/backlog.json", "github/issues/110.json", "github/issues/120.json", "github/pull-requests/130.diff", "github/pull-requests/130.json",
    "passes.txt", "prompts/README.md", "prompts/roles/worker.md", "timeline.json",
  ].sort());
});

test("audit.json names the issue with its admission, its sub-issues, and YADA's HEAD, as indented JSON with a final newline", async () => {
  const audit = {
    repository,
    issue: { number: 110, url: `https://github.com/${repository}/issues/110`, title: "Add an Auditor", author: "alex", state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-29T13:05:00Z", admittedAt: "2026-10-29T09:55:00Z" },
    subIssues: [{ number: 120, url: `https://github.com/${repository}/issues/120`, title: "Add an Auditor / ST-2", author: logins.author, state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-29T13:01:00Z" }],
    yada: { head },
  };
  assert.equal((await files()).get("audit.json"), `${JSON.stringify(audit, null, 2)}\n`);
});

test("timeline.json holds the timed events oldest first and one step per command with the delay to its agent's first entry", async () => {
  const url = (id: string) => `https://github.com/${repository}/issues/0#${id}`;
  assert.deepEqual(await parsed("timeline.json"), {
    events: [
      { at: "2026-10-29T09:55:00Z", kind: "admission", issue: 110 },
      { at: "2026-10-29T10:00:00Z", kind: "command", issue: 110, role: "Architect", url: url("IC_1"), agentId: architectId },
      { at: "2026-10-29T10:00:30Z", kind: "agent created", agentId: architectId, role: "Architect", issue: 110 },
      { at: "2026-10-29T10:01:00Z", kind: "agent first entry", agentId: architectId, role: "Architect", issue: 110 },
      { at: "2026-10-29T10:10:00Z", kind: "question", issue: 110, id: "q-1", url: url("IC_2") },
      { at: "2026-10-29T10:15:00Z", kind: "answer", issue: 110, id: "q-1", answer: "retry", author: "alex", url: url("IC_3") },
      { at: "2026-10-29T10:20:00Z", kind: "command", issue: 110, role: "Architect", url: url("IC_4"), agentId: architectId },
      { at: "2026-10-29T10:25:00Z", kind: "agent last entry", agentId: architectId, role: "Architect", issue: 110 },
      { at: "2026-10-29T10:40:00Z", kind: "agent archived", agentId: architectId, role: "Architect", issue: 110 },
      { at: "2026-10-29T11:00:00Z", kind: "command", issue: 120, role: "Worker", url: url("IC_5"), agentId: workerId },
      { at: "2026-10-29T11:00:10Z", kind: "agent created", agentId: workerId, role: "Worker", issue: 120 },
      { at: "2026-10-29T11:00:20Z", kind: "agent first entry", agentId: workerId, role: "Worker", issue: 120 },
      { at: "2026-10-29T11:50:00Z", kind: "agent last entry", agentId: workerId, role: "Worker", issue: 120 },
      { at: "2026-10-29T12:00:00Z", kind: "command", issue: 130, role: "Reviewer", url: pullRequest.url, agentId: reviewerId },
      { at: "2026-10-29T12:00:40Z", kind: "agent first entry", agentId: reviewerId, role: "Reviewer", issue: 120 },
      { at: "2026-10-29T12:00:40Z", kind: "agent last entry", agentId: reviewerId, role: "Reviewer", issue: 120 },
      { at: "2026-10-29T12:30:00Z", kind: "command", issue: 130, role: "Reviewer", url: url("IC_6"), agentId: null },
      { at: "2026-10-29T13:00:00Z", kind: "merge", pullRequest: 130, url: pullRequest.url, commit: "c".repeat(40) },
      { at: "2026-10-29T13:01:00Z", kind: "close", issue: 120, stateReason: "COMPLETED" },
      { at: "2026-10-29T13:05:00Z", kind: "close", issue: 110, stateReason: "COMPLETED" },
    ],
    steps: [
      { issue: 110, role: "Architect", command: url("IC_1"), at: "2026-10-29T10:00:00Z", agentId: architectId, startedAt: "2026-10-29T10:01:00Z", delayMs: 60_000 },
      { issue: 110, role: "Architect", command: url("IC_4"), at: "2026-10-29T10:20:00Z", agentId: architectId, startedAt: "2026-10-29T10:20:05Z", delayMs: 5_000 },
      { issue: 120, role: "Worker", command: url("IC_5"), at: "2026-10-29T11:00:00Z", agentId: workerId, startedAt: "2026-10-29T11:00:20Z", delayMs: 20_000 },
      { issue: 130, role: "Reviewer", command: pullRequest.url, at: "2026-10-29T12:00:00Z", agentId: reviewerId, startedAt: "2026-10-29T12:00:40Z", delayMs: 40_000 },
      { issue: 130, role: "Reviewer", command: url("IC_6"), at: "2026-10-29T12:30:00Z", agentId: null, startedAt: null, delayMs: null },
    ],
    unknown: [],
  });
  assert.notEqual(reviewId, reviewerId);
});

test("each agent's folder holds its role, model, effort, and last token use, its stored system prompt, its user messages, and every timed entry", async () => {
  assert.deepEqual(await parsed(`agents/${workerId}/agent.json`), {
    agentId: workerId, role: "Worker", issue: 120, labels: { "yada.project": repository, "yada.issue": "120", "yada.role": "Worker" },
    model: "gpt-6-astra", effort: "high", lastUsage: usage, createdAt: "2026-10-29T11:00:10Z", archivedAt: null,
  });
  assert.deepEqual(await parsed(`agents/${reviewerId}/agent.json`), {
    agentId: reviewerId, role: "Reviewer", issue: 120, labels: { "yada.project": repository, "yada.issue": "120", "yada.role": "Reviewer" },
    model: null, effort: null, lastUsage: null, createdAt: null, archivedAt: null,
  });
  assert.equal((await files()).get(`agents/${architectId}/system-prompt.md`), "Architect prompt");
  assert.equal((await files()).get(`agents/${reviewerId}/system-prompt.md`), `Unknown: Paseo keeps no system prompt for agent ${reviewerId}.\n`);
  assert.deepEqual(await parsed(`agents/${architectId}/messages.json`), [
    { at: "2026-10-29T10:01:00Z", text: "First task", messageId: derivedMessageId(roleKey(repository, "Architect", "IC_1")), clientMessageId: null },
    { at: "2026-10-29T10:20:05Z", text: architectEntries[2].item.text, messageId: null, clientMessageId: null },
  ]);
  assert.deepEqual(await parsed(`agents/${architectId}/timeline.json`), architectEntries);
  assert.deepEqual(await parsed(`agents/${reviewerId}/timeline.json`), reviewerEntries);
});

test("a GitHub token and a private key in a tool output, a diff, or any other text become [redacted]", async () => {
  const output = (await parsed(`agents/${workerId}/timeline.json`))[1].item.detail.output;
  assert.equal(output, "GH_TOKEN=[redacted]\nKEY=[redacted]");
  assert.equal((await files()).get("github/pull-requests/130.diff"), 'diff --git a/src/one.ts b/src/one.ts\n+const token = "[redacted]";\n');
  for (const text of (await files()).values()) {
    assert.equal(text.includes(token), false);
    assert.equal(text.includes("MIIEsecret"), false);
  }
  assert.equal((await load()).redact(`a github_pat_${"x".repeat(30)} b ghp_${"y".repeat(36)} c gho_short`), "a [redacted] b [redacted] c gho_short");
});

test("github/ holds each issue with its comments, each pull request with its comments, reviews, merge, and diff, and the open audit fixes of both repositories", async () => {
  assert.deepEqual(await parsed("github/issues/110.json"), {
    number: 110, url: `https://github.com/${repository}/issues/110`, title: "Add an Auditor", author: "alex", state: "CLOSED", stateReason: "COMPLETED",
    closedAt: "2026-10-29T13:05:00Z", body: "The goal.", comments: [architect, question, answer, retry],
  });
  assert.deepEqual((await parsed("github/issues/120.json")).comments, [worker]);
  assert.deepEqual(await parsed("github/pull-requests/130.json"), pullRequest);
  // The open issues with a fix marker, with their repository: the audited repository first, then YADA's, each in the order of its read.
  assert.deepEqual(await parsed("github/backlog.json"), [
    { repository, number: 140, body: 'Fix.\n<!-- yada-audit-fix:v1 {"issue":100,"fix":"0123456789abcdef"} -->' },
    { repository, number: 143, body: 'Later fix.\n<!-- yada-audit-fix:v1 {"issue":101,"fix":"00112233445566ff"} -->' },
    { repository: "example/yada", number: 9, body: 'Lesson.\n<!-- yada-audit-fix:v1 {"repository":"example/two","issue":3,"fix":"aaaaaaaaaaaaaaaa"} -->' },
    { repository: "example/yada", number: 6, body: 'Own.\n<!-- yada-audit-fix:v1 {"issue":2,"fix":"cccccccccccccccc"} -->' },
  ]);
  assert.equal((await files()).get("prompts/roles/worker.md"), "You are the worker.\n");
  const missing = await filesOf({ ...facts, diffs: {} });
  assert.equal(missing.get("github/pull-requests/130.diff"), "Unknown: YADA read no diff of pull request #130.\n");
});

test("a comment that could start a role without a known body as created makes the commands of its issue unknown in timeline.json", async () => {
  const edited = { ...facts, issues: [facts.issues[0], { ...facts.issues[1], facts: { ...facts.issues[1].facts, comments: [{ ...worker, body: null }] } }] };
  const timeline = JSON.parse((await filesOf(edited)).get("timeline.json")!);
  assert.equal(timeline.unknown.length, 1);
  assert.match(timeline.unknown[0], /IC_5/);
  assert.deepEqual(timeline.steps.map((step: { command: string }) => step.command), [architect.url, retry.url]);
});

test("the audits root is YADA_AUDITS, or else .local/state/yada/audits in the home directory, and the audit folder is .yada-audit in the issue's worktree", async () => {
  const folder = await load();
  assert.equal(folder.auditsRoot({ YADA_AUDITS: "/srv/audits" }, "/home/one"), "/srv/audits");
  assert.equal(folder.auditsRoot({}, "/home/one"), "/home/one/.local/state/yada/audits");
  assert.equal(folder.auditFolderPath("/paseo/worktrees/h1/yada-workspace-110"), "/paseo/worktrees/h1/yada-workspace-110/.yada-audit");
});

// The pass history (#201): the timer log's pass blocks of the project, as src/timer.ts's passBlock writes them.
const pass = (project: string, at: string, output: unknown, classification = "healthy", reason = "") => [
  `yada-timer-pass ${project} ${at}`,
  ...JSON.stringify(output, null, 2).split("\n").map((line) => `| ${line}`),
  "| yada-github: GraphQL cost 7 in 2 queries and 0 writes, 0 REST requests. Remaining 4235 of 5000 until 2026-10-29T11:00:00Z.",
  `yada-timer-record:v1 ${JSON.stringify({ project, startedAt: at, durationMs: 4000, commit: head, exitStatus: classification === "healthy" ? 0 : 1, classification,
    checkpoint: "Ready", reason, streak: classification === "healthy" ? 0 : 1, firstFailureAt: null, busySince: null, recovery: null })}`,
];
const ready = (issues: unknown[]) => ({ phase: "Ready", projectName: "one", issues });
const held = { issue: 120, parent: 110, blockedBy: [115], step: "Worker", checkpoint: "Blocked", reason: "Waits for #115." };
const flowing = (reason: string, write: string | null) => ({ issue: 110, checkpoint: "Hub", events: [], flow: { write, reason } });

test("passes.txt holds one line for each change of an issue's checkpoint, reason, or write, and each failed pass of the project, from two log parts", async () => {
  // The first part is the log of the admission's day, the second the log of the close's day.
  const first = [
    "yada-timer-loop: 2026-10-28T23:58:00.000Z Round 1 started.",
    ...pass("one", "2026-10-28T23:58:01.000Z", ready([flowing("The Architect works.", null), held])),
    ...pass("other", "2026-10-28T23:58:01.000Z", ready([{ ...flowing("Another project.", "command"), issue: 110 }]), "failed", "Another project failed."),
    ...pass("one", "2026-10-28T23:59:01.000Z", ready([flowing("The Architect works.", null), held])),
  ];
  const second = [
    ...pass("one", "2026-10-29T00:00:01.000Z", { phase: "BoardReadFailed", projectName: "one", reason: "GitHub returned HTTP 504." }, "failed", "Cannot read the board: GitHub returned HTTP 504."),
    ...pass("one", "2026-10-29T00:01:01.000Z", ready([flowing("The Architect works.", null), { ...held, blockedBy: [], checkpoint: "Running", reason: undefined }])),
    ...pass("one", "2026-10-29T00:02:01.000Z", ready([flowing("The Worker gets its command.", "command"), { ...held, issue: 199 }])),
    ...pass("one", "2026-10-29T00:03:01.000Z", ready([flowing("The Worker gets its command.", "command")])),
  ];
  assert.equal((await filesOf({ ...facts, log: [...first, ...second] })).get("passes.txt"), [
    "2026-10-28T23:58:01.000Z #110 Hub | reason: The Architect works. | write: none",
    "2026-10-28T23:58:01.000Z #120 Blocked | reason: Waits for #115. | write: none",
    "2026-10-29T00:00:01.000Z failed pass | checkpoint: Ready | reason: Cannot read the board: GitHub returned HTTP 504.",
    "2026-10-29T00:01:01.000Z #120 Running | reason: none | write: none",
    "2026-10-29T00:02:01.000Z #110 Hub | reason: The Worker gets its command. | write: command",
    "",
  ].join("\n"));
});

test("passes.txt is empty without log lines or without a pass of the project, and a token in a pass's reason is redacted", async () => {
  assert.equal((await files()).get("passes.txt"), "");
  assert.equal((await filesOf({ ...facts, log: ["yada-timer-loop: 2026-10-29T10:00:00.000Z Round 1 started.", ...pass("other", "2026-10-29T10:00:01.000Z", ready([flowing("Other.", null)]))] })).get("passes.txt"), "");
  const leaked = pass("one", "2026-10-29T10:00:01.000Z", ready([flowing(`It read ${token}.`, null)]));
  assert.equal((await filesOf({ ...facts, log: leaked })).get("passes.txt"), "2026-10-29T10:00:01.000Z #110 Hub | reason: It read [redacted]. | write: none\n");
});

test("a step of an event that joins a round names its round's agent (Book chapter 19, \"The key\")", async () => {
  const { auditSteps } = await load();
  const item = { type: "pull_request" as const, number: 130, url: pullRequest.url, title: pullRequest.title, body: pullRequest.body, author: logins.author };
  const opened = { role: "Reviewer" as const, id: "PR_130", issue: 130, kind: "pull_request_created" as const, createdAt: "2026-10-29T12:00:00Z", author: logins.author, url: pullRequest.url, item };
  const joined = { ...opened, id: "IC_7", kind: "pull_request_comment_created" as const, createdAt: "2026-10-29T12:00:10Z", url: `${pullRequest.url}#IC_7`, keyId: "PR_130" };
  const steps = auditSteps(repository, [opened, joined], agents);
  assert.deepEqual(steps.map((step) => [step.command, step.agentId, step.startedAt]),
    [[pullRequest.url, reviewerId, "2026-10-29T12:00:40Z"], [joined.url, reviewerId, "2026-10-29T12:00:40Z"]]);
  // A living agent's message of a joined event's round is found by the round's event context.
  const living = [{ ...agents[0], entries: [entry("2026-10-29T12:00:50Z", { type: "user_message", text: '{"github":{"delivery_id":"PR_130"}}' })], state: state("someone", "Reviewer", 120) }];
  assert.deepEqual(auditSteps(repository, [joined], living).map((step) => step.agentId), ["someone"]);
});
