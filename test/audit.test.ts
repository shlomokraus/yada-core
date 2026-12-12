import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { admissionComments } from "../src/admission.ts";
import type { WriteMode } from "../src/dispatch-runner.ts";
import type { IssueComment } from "../src/github.ts";
import { agentCreateMessage, workspaceCreateRequest, worktreePath } from "../src/paseo.ts";
import { derivedAgentId, derivedMessageId } from "../src/request.ts";
import { issueWorkspaceId } from "../src/issue-workspace.ts";
import type { AgentState, WorkspaceState } from "../src/paseo.ts";
import { readRolePrompt } from "../src/role-prompt.ts";
import { roleKey } from "../src/role-start.ts";
import type { BoardItem, DispatchConfiguration, ProjectConfiguration } from "../src/startup.ts";
import { fakePaseo, session } from "./fake-paseo.ts";
import { gitRepository } from "./git-repository.ts";

// The start of the Auditor (Book chapter 23): one read-only agent for each issue that YADA closed as completed. The modules load inside
// the tests, as they did while the tests were marked todo.
const audit = () => import("../src/audit.ts");
const runner = () => import("../src/audit-runner.ts");

const repository = "example/one";
const since = "2026-10-29T11:00:00Z";
const now = "2026-10-29T13:00:00.000Z";
const author = { appId: 1, keyFile: "/srv/keys/author.pem", login: "yada-bot[bot]", userId: 11 };
const reviewer = { appId: 2, keyFile: "/srv/keys/reviewer.pem", login: "yada-review[bot]", userId: 22 };
const role = { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" };
const auditor = {
  provider: "codex", model: "gpt-6-astra", modeId: "full-access", thinkingOptionId: "high", maxRuntime: "1h", idleTimeout: "15m",
  github: { app: "reviewer" as const, permissions: { contents: "read" } },
};
const dispatch: DispatchConfiguration = {
  checkout: "/srv/one", baseBranch: "main", agentLogin: author.login, decisionsKeyFile: "/srv/keys/decisions.key",
  roles: { Product: role, Architect: role, Worker: role, Auditor: auditor }, capacity: 1, githubApps: { author, reviewer }, hub: true,
  approvalRule: { words: "Approve.", at: "2026-10-01T00:00:00Z" }, audit: { since, yadaRepository: repository },
};
const configuration: ProjectConfiguration = { github: { repository, project: 7 }, owner: "alex", admitters: [], dispatch };

// A board item of issue N: its card in Done, closed as completed at closedAt.
function item(issue: number, changes: Partial<BoardItem> = {}): BoardItem {
  return {
    issue, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-29T12:00:00Z", status: "Done",
    labels: [], labelChanges: [], parent: null, subIssues: [], blockedBy: [], ...changes,
  };
}
// YADA's admission record of issue 5, admitted at 09:00: the audit folder takes the admission time from it.
const admissionRecordComment: IssueComment = {
  id: "IC_record", url: "https://github.test/issues/5#IC_record", author: author.login, editor: null, createdAt: "2026-10-29T09:00:00Z", lastEditedAt: null,
  body: admissionComments({ at: "2026-10-29T09:00:00Z", labels: [], title: "Five", text: "Body of five" }).at(-1)!.body,
};
const closure = (changes: Partial<IssueComment> = {}): IssueComment => ({
  id: "IC_closure", url: "https://github.test/issues/5#IC_closure", body: '<!-- yada-closure:v1 {"id":"c-1"} -->\nYADA closes this issue.',
  author: author.login, editor: null, createdAt: "2026-10-29T12:00:00Z", lastEditedAt: null, ...changes,
});

test("the audit key is the hex SHA-256 of the audit's version, the repository, and the issue", async () => {
  const { auditKey } = await audit();
  const expected = createHash("sha256").update(JSON.stringify(["yada.audit.v1", repository, 5])).digest("hex");
  assert.equal(auditKey(repository, 5), expected);
  assert.notEqual(auditKey(repository, 6), expected);
  assert.notEqual(auditKey("example/two", 5), expected);
});

test("a candidate's card is in Done and its issue closed as completed at or after since and at most 7 days before the pass, oldest close first", async () => {
  const { auditCandidates } = await audit();
  const issues = (items: BoardItem[], at = now) => auditCandidates(items, since, at).map((candidate) => candidate.issue);
  assert.deepEqual(issues([item(5)]), [5]);
  // Each false condition gives nothing.
  assert.deepEqual(issues([item(5, { status: "In work" })]), []);
  assert.deepEqual(issues([item(5, { status: null })]), []);
  assert.deepEqual(issues([item(5, { state: "OPEN", stateReason: null, closedAt: null })]), []);
  assert.deepEqual(issues([item(5, { stateReason: "NOT_PLANNED" })]), []);
  assert.deepEqual(issues([item(5, { stateReason: null })]), []);
  assert.deepEqual(issues([item(5, { closedAt: null })]), []);
  assert.deepEqual(issues([item(5, { closedAt: "2026-10-29T10:59:59.999Z" })]), []);
  // The boundaries: a close exactly at since counts, and so does one exactly 7 days before the pass, but not a millisecond earlier.
  assert.deepEqual(issues([item(5, { closedAt: since })]), [5]);
  assert.deepEqual(issues([item(5)], "2026-11-05T12:00:00.000Z"), [5]);
  assert.deepEqual(issues([item(5)], "2026-11-05T12:00:00.001Z"), []);
  // The oldest close goes first. Equal closes keep board order.
  assert.deepEqual(issues([item(7, { closedAt: "2026-10-29T12:30:00Z" }), item(5), item(6)]), [5, 6, 7]);
});

test("a sub-issue is no candidate, so its workspace does not wait for an audit and goes when its card is in Done", async () => {
  const { auditCandidates, auditedIssues } = await audit();
  // A sub-issue gets no closure comment, and the audit of its parent covers it.
  const items = [item(6), item(7, { parent: 6 })];
  assert.deepEqual(auditCandidates(items, since, now).map((candidate) => candidate.issue), [6]);
  assert.deepEqual(auditedIssues(items, since, now, { now, results: [], creation: null, unaudited: [], unclosed: [] }), [6]);
  assert.deepEqual(auditedIssues(items, since, now, null), [6]);
});

test("an issue is closed by YADA when a comment of the agent login, edited by nobody else, has the closure marker on its first line", async () => {
  const { closedByYada } = await import("../src/questions.ts");
  assert.equal(closedByYada([closure()], author.login), true);
  assert.equal(closedByYada([], author.login), false);
  assert.equal(closedByYada([closure({ author: "alex" })], author.login), false);
  assert.equal(closedByYada([closure({ editor: "alex", lastEditedAt: "2026-10-29T12:05:00Z" })], author.login), false);
  assert.equal(closedByYada([closure({ body: `🤖 **YADA**\n${closure().body}` })], author.login), false);
  assert.equal(closedByYada([closure({ body: '<!-- yada-question:v1 {"id":"q-1"} -->\nQuestion q-1.' })], author.login), false);
});

test("the Auditor's creation has the audit key, its issue's workspace, no worktree or MCP server, and a first message that names the folder", async () => {
  const { auditCreation, auditKey } = await audit();
  const key = auditKey(repository, 5);
  const workspace = { id: "wks_0123456789abcdef", directory: "/paseo/worktrees/h1/yada-workspace-5" };
  const creation = auditCreation({
    projectName: "example", configuration, issue: 5, closedAt: "2026-10-29T12:00:00Z", workspace, prompt: "The Auditor prompt", root: "/opt/yada", path: "/usr/bin",
  });
  assert.ok(!(creation instanceof Error));
  const { env, ...rest } = creation;
  assert.deepEqual(rest, {
    idempotencyKey: key, agentId: derivedAgentId(key), clientMessageId: derivedMessageId(key),
    provider: "codex", model: "gpt-6-astra", modeId: "full-access", thinkingOptionId: "high", cwd: workspace.directory, systemPrompt: "The Auditor prompt",
    initialPrompt: "Audit folder: /paseo/worktrees/h1/yada-workspace-5/.yada-audit\nBrief: audit the process of issue #5 of example/one, closed as "
      + "completed at 2026-10-29T12:00:00Z. Write your report to /paseo/worktrees/h1/yada-workspace-5/.yada-audit/report.json.\n"
      + "Check command: node /opt/yada/src/audit-check-cli.ts /paseo/worktrees/h1/yada-workspace-5/.yada-audit/report.json",
    workspaceId: workspace.id,
    labels: { "yada.project": repository, "yada.issue": "5", "yada.key": key, "yada.role": "Auditor" },
    title: "EXAMPLE #5 Auditor",
  });
  // The token comes from the reviewer app with read permissions only.
  assert.equal(env?.YADA_GITHUB_APP_ID, "2");
  assert.equal(env?.YADA_GITHUB_PERMISSIONS, JSON.stringify({ contents: "read" }));
  const without = auditCreation({
    projectName: "example", configuration: { ...configuration, dispatch: { ...dispatch, roles: { Product: role, Architect: role } } }, issue: 5,
    closedAt: "2026-10-29T12:00:00Z", workspace, prompt: "The Auditor prompt", root: "/opt/yada", path: "/usr/bin",
  });
  assert.ok(without instanceof Error);
  assert.equal(without.message, "The project configures no Auditor agent.");
});

// The runner against a fake Paseo daemon and a fake GitHub fetch.
const workerKey = roleKey(repository, "Worker", "IC_work");
const workerId = derivedAgentId(workerKey);
const workBody = "@worker\n🤖 **YADA**\n\nBrief: the text of issue #5 at its admission of 2026-10-29T09:00:00Z.";
const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });

// GitHub's answers: the comments of each issue, with YADA's closure comment on issue 5, and the role facts of issue 5. reads lists the
// queries in order.
function github(comments: Readonly<Record<number, IssueComment[]>> = { 5: [admissionRecordComment, closure()] }) {
  const reads: unknown[] = [];
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "GET") throw new Error("No pull request has a diff.");
    const { query, variables } = JSON.parse(String(init?.body));
    const name = /^\s*(?:query|mutation) (\w+)/.exec(query)![1];
    reads.push([name, variables.number ?? variables.login]);
    const nodes = (number: number) => page((comments[number] ?? []).map(({ author: login, editor, ...rest }) => ({ ...rest, author: { login }, editor: editor && { login: editor } })));
    if (name === "Comments") return Response.json({ data: { repository: { issue: { comments: nodes(variables.number) } } } });
    // The batched read of the candidates' comments.
    if (name === "IssuesComments") {
      reads.splice(-1, 1, [name, variables.ids.map((id: string) => Number(id.slice(2)))]);
      return Response.json({ data: { nodes: variables.ids.map((id: string) => ({ id, number: Number(id.slice(2)), comments: nodes(Number(id.slice(2))) })) } });
    }
    if (name === "RoleFacts") {
      const work = {
        id: "IC_work", url: "https://github.test/issues/5#IC_work", body: workBody, createdAt: "2026-10-29T10:00:00Z", lastEditedAt: null,
        includesCreatedEdit: false, author: { __typename: "Bot", login: author.login }, createdEdit: { nodes: [] },
      };
      return Response.json({ data: { repository: { issue: {
        number: variables.number, url: `https://github.test/issues/${variables.number}`, title: "Five", body: "Body of five",
        author: { __typename: "User", login: "alex" }, comments: page([work]), references: page([]),
      } } } });
    }
    if (name === "CreatedIssues") return Response.json({ data: { repository: { issues: page([]) } } });
    throw new Error(`Unexpected GitHub request ${name}.`);
  };
  return { connection: { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch }, reads };
}

// A daemon with the issue's archived Worker agent and its timeline, and running agents of another issue that fill the capacity. It lists
// the active workspaces, keeps creation receipts, and a created agent runs. A created workspace is a new directory below worktrees,
// which the daemon lists from then on.
async function daemon(t: TestContext, running = 6, workspaces: unknown[] = [], worktrees = "/nowhere") {
  const receipts = new Map<string, unknown>();
  const wire = (id: string, labels: Record<string, string>, changes: Record<string, unknown> = {}) => ({
    id, provider: "claude", cwd: "/srv/one", model: null, createdAt: "2026-10-29T10:00:05Z", updatedAt: "2026-10-29T11:00:00Z", lastUserMessageAt: null,
    status: "idle", activeTurn: null, capabilities: {}, currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null, title: null,
    labels, archivedAt: null, ...changes,
  });
  const agents: any[] = [
    wire(workerId, { "yada.project": repository, "yada.issue": "5", "yada.key": workerKey, "yada.role": "Worker" }, { archivedAt: "2026-10-29T12:10:00Z" }),
    ...Array.from({ length: running }, (_, index) => wire(`busy-${index}`, { "yada.project": repository, "yada.issue": "9", "yada.role": "Worker" },
      { status: "running", activeTurn: { turnId: "turn-1", startedAt: null }, updatedAt: now })),
  ];
  const timeline = [
    { provider: "claude", timestamp: "2026-10-29T10:00:10Z", item: { type: "user_message", text: "The Worker's first message", clientMessageId: derivedMessageId(workerKey) } },
    { provider: "claude", timestamp: "2026-10-29T11:00:00Z", item: { type: "assistant_message", text: "Done." } },
  ];
  const paseo = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    if (message.type === "creation.subscribe.request") {
      answer("creation.subscribe.response", { snapshot: receipts.get(message.idempotencyKey) ?? null, error: null });
    } else if (message.type === "fetch_agent_history_request") {
      const matching = agents.filter((agent) => Object.entries(message.filter.labels ?? {}).every(([key, value]) => agent.labels[key] === value));
      answer("fetch_agent_history_response", { entries: matching.map((agent) => ({ agent, project: {} })), pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "fetch_workspaces_request") {
      answer("fetch_workspaces_response", { subscriptionId: null, entries: workspaces, emptyProjects: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "fetch_agent_timeline_request") {
      answer("fetch_agent_timeline_response", { agentId: message.agentId, entries: message.agentId === workerId ? timeline : [], hasOlder: false, error: null });
    } else if (message.type === "agent.create.request") {
      const receipt = { kind: "agent", idempotencyKey: message.idempotencyKey, revision: 5, phase: "completed", agentId: message.agentId, error: null };
      receipts.set(message.idempotencyKey, receipt);
      agents.push(wire(message.agentId, message.labels, { status: "running", activeTurn: { turnId: "turn-1", startedAt: null }, updatedAt: now }));
      answer("agent.create.response", { agent: null, error: null, creation: receipt });
    } else if (message.type === "workspace.create.request") {
      const directory = join(worktrees, message.source.worktreeSlug);
      mkdirSync(directory, { recursive: true });
      const workspace = { ...listed(message.workspaceId, directory), worktreeSlug: message.source.worktreeSlug };
      workspaces.push(workspace);
      answer("workspace.create.response", { workspace, error: null, setupTerminalId: null });
    }
  });
  const sent = (type: string) => paseo.received.map(({ message }) => message.message as Record<string, unknown>).filter((message) => message?.type === type);
  return { ...paseo, sent };
}

// Paseo's home with the Worker's stored record, YADA's root, a git repository whose HEAD the folder names, and the worktree of issue 5's
// workspace, a git repository with a tracked file, which the daemon lists as that workspace.
async function directories(t: TestContext) {
  const paseoHome = await mkdtemp(join(tmpdir(), "yada-paseo-home-"));
  t.after(() => rm(paseoHome, { recursive: true, force: true }));
  await mkdir(join(paseoHome, "agents", "srv-one"), { recursive: true });
  await writeFile(join(paseoHome, "agents", "srv-one", `${workerId}.json`), JSON.stringify({ config: { systemPrompt: "The Worker prompt" } }));
  const { directory: root } = await gitRepository(t, ["2026-10-01T00:00:00Z"]);
  const { directory: worktree } = await gitRepository(t, ["2026-10-01T00:00:00Z"]);
  await writeFile(join(worktree, "README.md"), "Five\n");
  execFileSync("git", ["-C", worktree, "add", "README.md"]);
  execFileSync("git", ["-C", worktree, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "README"]);
  return { paseoHome, root, worktree, workspaceId: issueWorkspaceId(repository, 5) };
}
// The issue's workspace as fetch_workspaces_response describes it: a Paseo-owned worktree of the checkout.
const listed = (id: string, directory: string) => ({
  id, workspaceKind: "worktree", workspaceDirectory: directory, worktreeSlug: "yada-workspace-5",
  project: { checkout: { worktreeRoot: directory, isPaseoOwnedWorktree: true, mainRepoRoot: "/srv/one" } },
});
const status = (directory: string) => execFileSync("git", ["-C", directory, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
const options = (url: string, mode: WriteMode) => ({
  url, connectTimeoutMs: 1000, responseTimeoutMs: 500, createTimeoutMs: 500, ...mode === "plan" ? { readOnly: { blocked: () => {} } } : {},
});

async function files(directory: string): Promise<string[]> {
  return (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1)).sort();
}

test("a candidate gets one creation in its issue's workspace with the capacity full, its folder ignored by git, and a pass with the receipt writes and creates nothing", async (t) => {
  const { auditIssues } = await runner();
  const { auditCreation, auditKey } = await audit();
  const { paseoHome, root, worktree, workspaceId } = await directories(t);
  const paseo = await daemon(t, 6, [listed("wks_other", "/paseo/worktrees/h1/other"), listed(workspaceId, worktree)]);
  const { connection, reads } = github();
  // The timer logs: the close's day holds a pass of issue 5. The day before the admission's day is not read.
  const logs = await mkdtemp(join(tmpdir(), "yada-logs-"));
  t.after(() => rm(logs, { recursive: true, force: true }));
  const block = (at: string, reason: string) => [`yada-timer-pass example ${at}`, "| {", '|   "phase": "Ready",', '|   "issues": [',
    `|     { "issue": 5, "checkpoint": "Hub", "flow": { "write": null, "reason": "${reason}" } }`, "|   ]", "| }", ""].join("\n");
  await writeFile(join(logs, "timer-2026-10-28.log"), block("2026-10-28T23:00:00.000Z", "Too early."));
  await writeFile(join(logs, "timer-2026-10-29.log"), block("2026-10-29T10:00:00.000Z", "The Worker works."));
  const pass = (mode: WriteMode = "send") => auditIssues({
    projectName: "example", configuration, items: [item(5)], now, host: { root, path: "/usr/bin" }, paseo: options(paseo.url, mode), github: connection, mode,
    audits: "/nowhere", logs, paseoHome,
  });
  const key = auditKey(repository, 5);
  const folder = join(worktree, ".yada-audit");
  // A folder that an earlier pass wrote before it stopped is replaced.
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "stale.json"), "{}");

  const first = await pass();
  const result = { issue: 5, operationId: key, agentId: derivedAgentId(key), folder };
  assert.deepEqual(first, {
    now, results: [{ ...result, start: "created" }], creation: { issue: 5, operationId: key, agentId: derivedAgentId(key), title: "EXAMPLE #5 Auditor", folder },
    unaudited: [], unclosed: [],
  });
  assert.deepEqual(reads, [["IssuesComments", [5]], ["RoleFacts", 5], ["CreatedIssues", author.login]]);
  // The folder has mode 700 and the files of the audit, and no temporary sibling remains. Git ignores the folder, so the worktree stays clean.
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(worktree)).sort(), [".git", ".yada-audit", "README.md"]);
  assert.equal(status(worktree), "");
  const written = await files(folder);
  assert.ok(!written.includes("stale.json"));
  assert.equal(await readFile(join(folder, ".gitignore"), "utf8"), "*\n");
  for (const path of ["audit.json", "timeline.json", "github/backlog.json", "github/issues/5.json", `agents/${workerId}/agent.json`, "prompts/auditor.md"]) {
    assert.ok(written.includes(path), path);
  }
  const head = (await import("node:child_process")).execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const facts = JSON.parse(await readFile(join(folder, "audit.json"), "utf8"));
  assert.deepEqual(facts.issue, {
    number: 5, url: "https://github.test/issues/5", title: "Five", author: "alex", state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-29T12:00:00Z",
    admittedAt: "2026-10-29T09:00:00Z",
  });
  assert.deepEqual(facts.yada, { head });
  assert.equal(await readFile(join(folder, "agents", workerId, "system-prompt.md"), "utf8"), "The Worker prompt");
  assert.equal(await readFile(join(folder, "passes.txt"), "utf8"), "2026-10-29T10:00:00.000Z #5 Hub | reason: The Worker works. | write: none\n");
  assert.equal(await readFile(join(folder, "prompts", "auditor.md"), "utf8"), await readFile(new URL("../prompts/auditor.md", import.meta.url), "utf8"));
  // One creation, with the rendered Auditor prompt, although the running agents fill the capacity of 1.
  const prompt = await readRolePrompt("example", "Auditor", "1h");
  assert.equal(typeof prompt, "string");
  const creation = auditCreation({
    projectName: "example", configuration, issue: 5, closedAt: "2026-10-29T12:00:00Z", workspace: { id: workspaceId, directory: worktree }, prompt: prompt as string,
    root, path: "/usr/bin",
  });
  assert.ok(!(creation instanceof Error));
  const [sent] = paseo.sent("agent.create.request");
  assert.deepEqual(paseo.sent("agent.create.request"), [agentCreateMessage(creation, sent.requestId as string)]);
  assert.ok((sent.initialPrompt as string).startsWith(`Audit folder: ${folder}\n`));
  assert.equal(sent.workspaceId, workspaceId);
  // The stage creates no workspace.
  assert.deepEqual(paseo.received.map(({ message }) => (message.message as { type?: string })?.type).filter((type) => /workspace/.test(type ?? "") && type !== "fetch_workspaces_request"), []);

  // The next pass finds the receipt. It writes no folder and creates nothing.
  await rm(folder, { recursive: true });
  const second = await pass();
  assert.deepEqual(second, { now, results: [{ ...result, start: "exists" }], creation: null, unaudited: [], unclosed: [] });
  assert.equal(paseo.sent("agent.create.request").length, 1);
  assert.deepEqual((await readdir(worktree)).sort(), [".git", "README.md"]);
  assert.deepEqual(reads.slice(3), [["IssuesComments", [5]]]);
});

test("an issue without YADA's closure comment gives nothing and waits for it, and a dry run plans the folder and the creation and writes neither", async (t) => {
  const { auditIssues } = await runner();
  const { auditKey } = await audit();
  const { paseoHome, root, worktree, workspaceId } = await directories(t);
  const paseo = await daemon(t, 0, [listed(workspaceId, worktree)]);
  const input = (mode: WriteMode, comments?: Readonly<Record<number, IssueComment[]>>) => ({
    projectName: "example", configuration, items: [item(4, { closedAt: "2026-10-29T11:30:00Z" }), item(5), item(6, { status: "In work" })], now,
    host: { root, path: "/usr/bin" }, paseo: options(paseo.url, mode), github: github(comments).connection, mode, audits: "/nowhere", logs: "/nowhere", paseoHome,
  });
  const none = await auditIssues(input("send", { 5: [closure({ author: "alex" })] }));
  // GitHub can close an issue at the merge, before YADA's closure comment. Its workspace waits for that comment and the audit.
  assert.deepEqual(none, { now, results: [], creation: null, unaudited: [], unclosed: [4, 5] });
  assert.deepEqual(paseo.sent("creation.subscribe.request"), []);
  assert.deepEqual(paseo.connections(), 0);

  // Issue 4 closed first but has no closure comment. Issue 5 is the oldest candidate.
  const key = auditKey(repository, 5);
  const folder = join(worktree, ".yada-audit");
  const planned = await auditIssues(input("plan"));
  assert.deepEqual(planned, {
    now, results: [{ issue: 5, operationId: key, agentId: derivedAgentId(key), folder, start: "planned" }],
    creation: { issue: 5, operationId: key, agentId: derivedAgentId(key), title: "EXAMPLE #5 Auditor", folder }, unaudited: [], unclosed: [4],
  });
  assert.deepEqual(paseo.sent("agent.create.request"), []);
  assert.deepEqual((await readdir(worktree)).sort(), [".git", "README.md"]);
});

test("an issue that a person closed as completed without a pull request gets its Auditor after YADA's closure comment of the closed route (#348)", async (t) => {
  const { auditIssues } = await runner();
  const { auditKey } = await audit();
  const { closedClosureBody } = await import("../src/questions.ts") as any;
  const { paseoHome, root, worktree, workspaceId } = await directories(t);
  const paseo = await daemon(t, 0, [listed(workspaceId, worktree)]);
  const closed = closure({ body: closedClosureBody({ repository, issue: 5 }) });
  // The role facts of issue 5 name no pull request.
  const planned = await auditIssues({
    projectName: "example", configuration, items: [item(5)], now, host: { root, path: "/usr/bin" }, paseo: options(paseo.url, "send"),
    github: github({ 5: [admissionRecordComment, closed] }).connection, mode: "send", audits: "/nowhere", logs: "/nowhere", paseoHome,
  });
  const key = auditKey(repository, 5);
  assert.deepEqual(planned.results.map(({ issue, start }) => [issue, start]), [[5, "created"]]);
  assert.equal(paseo.sent("agent.create.request").length, 1);
  assert.equal(planned.creation?.operationId, key);
});

test("an issue whose workspace is gone gets its audit workspace and its Auditor in it, a later pass finds both, and a dry run creates neither", async (t) => {
  const { auditIssues } = await runner();
  const { auditKey } = await audit();
  const { auditWorkspace, auditWorkspaceId } = await import("../src/issue-workspace.ts") as Record<string, any>;
  const { paseoHome, root } = await directories(t);
  const worktrees = await mkdtemp(join(tmpdir(), "yada-paseo-worktrees-"));
  t.after(() => rm(worktrees, { recursive: true, force: true }));
  const paseo = await daemon(t, 0, [listed("wks_other", "/paseo/worktrees/h1/other")], worktrees);
  const { connection, reads } = github();
  const pass = (mode: WriteMode = "send", project = configuration) => auditIssues({
    projectName: "example", configuration: project, items: [item(5)], now, host: { root, path: "/usr/bin" }, paseo: options(paseo.url, mode), github: connection,
    mode, audits: "/nowhere", logs: "/nowhere", paseoHome, worktrees,
  });
  const key = auditKey(repository, 5);
  const agentId = derivedAgentId(key);
  const workspaceId = auditWorkspaceId(repository, 5);

  // A dry run plans the folder in the directory that Paseo would give the audit workspace, and creates no workspace.
  const checkout = { ...configuration, dispatch: { ...dispatch, checkout: root } };
  const plannedFolder = join(worktreePath(worktrees, realpathSync(root), "yada/audit-5"), ".yada-audit");
  assert.deepEqual(await pass("plan", checkout), {
    now, results: [{ issue: 5, operationId: key, agentId, folder: plannedFolder, start: "planned" }],
    creation: { issue: 5, operationId: key, agentId, title: "EXAMPLE #5 Auditor", folder: plannedFolder }, unaudited: [], unclosed: [],
  });
  assert.deepEqual([paseo.sent("workspace.create.request"), paseo.sent("agent.create.request")], [[], []]);

  // The pass creates the audit workspace with its keyed creation, writes the folder in it, and starts the Auditor in it.
  const directory = join(worktrees, "yada-audit-5");
  const folder = join(directory, ".yada-audit");
  assert.deepEqual(await pass(), {
    now, results: [{ issue: 5, operationId: key, agentId, folder, start: "created" }],
    creation: { issue: 5, operationId: key, agentId, title: "EXAMPLE #5 Auditor", folder }, unaudited: [], unclosed: [],
  });
  const [created] = paseo.sent("workspace.create.request");
  assert.deepEqual(paseo.sent("workspace.create.request"), [workspaceCreateRequest(auditWorkspace(configuration, 5), created.requestId as string)]);
  const [sent] = paseo.sent("agent.create.request");
  assert.equal(sent.workspaceId, workspaceId);
  assert.equal((sent.config as { cwd: string }).cwd, directory);
  assert.ok((sent.initialPrompt as string).startsWith(`Audit folder: ${folder}\n`));
  assert.ok((await readdir(folder)).includes("audit.json"));
  // Without a timer log, passes.txt is empty, and the audit continues.
  assert.equal(await readFile(join(folder, "passes.txt"), "utf8"), "");

  // The next pass finds the audit workspace and the Auditor's receipt. It creates neither again.
  const count = reads.length;
  assert.deepEqual(await pass(), { now, results: [{ issue: 5, operationId: key, agentId, folder, start: "exists" }], creation: null, unaudited: [], unclosed: [] });
  assert.deepEqual([paseo.sent("workspace.create.request").length, paseo.sent("agent.create.request").length], [1, 1]);
  assert.deepEqual(reads.slice(count), [["IssuesComments", [5]]]);
});

test("a refused creation of the audit workspace ends the stage with its reason, and writes no folder and no Auditor", async (t) => {
  const { auditIssues } = await runner();
  const { paseoHome, root } = await directories(t);
  const paseo = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    if (message.type === "creation.subscribe.request") answer("creation.subscribe.response", { snapshot: null, error: null });
    else if (message.type === "fetch_workspaces_request") {
      answer("fetch_workspaces_response", { subscriptionId: null, entries: [], emptyProjects: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "workspace.create.request") answer("workspace.create.response", { workspace: null, error: "No space left.", setupTerminalId: null });
    else throw new Error(`Unexpected Paseo request ${message.type}.`);
  });
  const state = await auditIssues({
    projectName: "example", configuration, items: [item(5)], now, host: { root, path: "/usr/bin" }, paseo: options(paseo.url, "send"), github: github().connection,
    mode: "send", audits: "/nowhere", logs: "/nowhere", paseoHome, worktrees: "/nowhere",
  });
  const { auditWorkspaceId } = await import("../src/issue-workspace.ts") as Record<string, any>;
  assert.deepEqual(state, {
    now, results: [], creation: null, unaudited: [], unclosed: [],
    reason: `Cannot audit issue #5: Paseo did not create the audit workspace ${auditWorkspaceId(repository, 5)} of issue #5: No space left.`,
  });
});

test("an issue that GitHub closed at the merge keeps its workspace: the next pass archives nothing, then the closure comment follows and the audit starts", async (t) => {
  const { auditIssues } = await runner();
  const { auditedIssues, auditKey } = await audit();
  const archive = await import("../src/archive.ts");
  const { paseoHome, root, worktree, workspaceId } = await directories(t);
  const paseo = await daemon(t, 0, [listed(workspaceId, worktree)]);
  const pass = (comments: Readonly<Record<number, IssueComment[]>>) => auditIssues({
    projectName: "example", configuration, items: [item(5)], now, host: { root, path: "/usr/bin" }, paseo: options(paseo.url, "send"), github: github(comments).connection,
    mode: "send", audits: "/nowhere", logs: "/nowhere", paseoHome,
  });
  // The archive stage of the same pass, with an idle Worker of the Done issue in the issue's workspace.
  const workspace: WorkspaceState = { id: workspaceId, kind: "worktree", directory: worktree, slug: "yada-workspace-5", worktreeRoot: worktree, paseoOwned: true, mainRepoRoot: "/srv/one" };
  const worker: AgentState = {
    id: workerId, labels: { "yada.project": repository, "yada.issue": "5", "yada.key": workerKey, "yada.role": "Worker" }, status: "idle", activeTurnId: null,
    pendingPermissions: 0, lastError: null, updatedAt: "2026-10-29T11:00:00Z", createdAt: "2026-10-29T10:00:05Z", archivedAt: null, workspaceId,
  };
  const archives = (audited: readonly number[]) => {
    let transition = archive.startArchive({ repository, checkout: "/srv/one", now, retired: [], done: [5], audited });
    const actions = [];
    for (const input of [{ type: "ProjectAgentsListed", agents: [worker] }, { type: "WorkspacesListed", workspaces: [workspace] }, { type: "ActiveAgentsListed", agents: [worker] },
      { type: "AgentArchiveAnswered", agentId: worker.id, archivedAt: now, error: null }]) {
      if (transition.state.checkpoint === "Done") break;
      transition = archive.stepArchive(transition.state, input as never);
      actions.push(...transition.actions);
    }
    return actions.filter((action) => action.type.startsWith("Archive"));
  };

  // The merge closed the issue, and YADA's closure comment does not exist yet: the issue's workspace waits, and the stage starts nothing.
  const merged = await pass({ 5: [] });
  assert.deepEqual(merged, { now, results: [], creation: null, unaudited: [], unclosed: [5] });
  assert.deepEqual(auditedIssues([item(5)], dispatch.audit!.since, now, merged), [5]);
  assert.deepEqual(archives(auditedIssues([item(5)], dispatch.audit!.since, now, merged)), [{ type: "ArchiveAgent", agentId: workerId }]);
  // Without the wait, the same pass would archive the workspace after the Worker.
  assert.deepEqual(archives([]), [{ type: "ArchiveAgent", agentId: workerId }, { type: "ArchiveWorkspace", workspaceId }]);

  // The closure comment follows, and the next pass starts the Auditor in the issue's workspace.
  const key = auditKey(repository, 5);
  const closed = await pass({ 5: [closure()] });
  assert.deepEqual(closed.results, [{ issue: 5, operationId: key, agentId: derivedAgentId(key), folder: join(worktree, ".yada-audit"), start: "created" }]);
  assert.equal(paseo.sent("agent.create.request")[0].workspaceId, workspaceId);
  assert.deepEqual(paseo.sent("workspace.create.request"), []);
});

// A failed read of one candidate's facts is the fault of that issue (#636): its faulted result has the reason, it gets no folder and
// no Auditor, the stage continues with the next candidate, and the fault does not fail the pass.
test("a failed read of one candidate's facts records the fault on that issue, writes no folder for it, the next candidate gets its Auditor, and the pass does not fail", async (t) => {
  const { auditIssues } = await runner();
  const { auditKey } = await audit();
  const { paseoHome, root, worktree, workspaceId } = await directories(t);
  const other = await mkdtemp(join(tmpdir(), "yada-worktree-6-"));
  t.after(() => rm(other, { recursive: true, force: true }));
  const paseo = await daemon(t, 0, [listed(workspaceId, worktree), listed(issueWorkspaceId(repository, 6), other)]);
  const six = closure({ id: "IC_closure_6", url: "https://github.test/issues/6#IC_closure_6", createdAt: "2026-10-29T12:30:00Z" });
  const { connection } = github({ 5: [admissionRecordComment, closure()], 6: [six] });
  const failing = { ...connection, fetch: (async (url: string, init?: RequestInit) => {
    if (/RoleFacts/.test(String(init?.body)) && JSON.parse(String(init?.body)).variables.number === 5) {
      return Response.json({ errors: [{ message: "Issue 5 cannot be read." }] });
    }
    return connection.fetch(url, init);
  }) as typeof globalThis.fetch };
  const state = await auditIssues({
    projectName: "example", configuration, items: [item(5), item(6, { closedAt: "2026-10-29T12:30:00Z" })], now, host: { root, path: "/usr/bin" },
    paseo: options(paseo.url, "send"), github: failing, mode: "send", audits: "/nowhere", logs: "/nowhere", paseoHome,
  });
  const [five, sixKey] = [auditKey(repository, 5), auditKey(repository, 6)];
  assert.equal(state.reason, undefined);
  assert.equal(state.results.length, 2);
  const { reason, ...fault } = state.results[0];
  assert.deepEqual(fault, { issue: 5, operationId: five, agentId: derivedAgentId(five), folder: join(worktree, ".yada-audit"), start: "faulted" });
  assert.match(reason ?? "", /Issue 5 cannot be read/);
  assert.deepEqual(state.results[1], { issue: 6, operationId: sixKey, agentId: derivedAgentId(sixKey), folder: join(other, ".yada-audit"), start: "created" });
  assert.equal(state.creation?.issue, 6);
  assert.deepEqual(paseo.sent("agent.create.request").map((sent) => sent.workspaceId), [issueWorkspaceId(repository, 6)]);
  assert.deepEqual((await readdir(worktree)).sort(), [".git", "README.md"]);
  assert.ok((await readdir(other)).includes(".yada-audit"));
  const { auditFailed } = await audit();
  assert.equal(auditFailed({ results: state.results }), false);
  assert.equal(auditFailed({ results: [state.results[0]] }), false);
});

test("the issues whose workspace waits for an audit are the candidates that the stage did not find with their audit comment", async () => {
  const { auditedIssues } = await audit();
  const items = [item(4, { closedAt: "2026-10-29T11:30:00Z" }), item(5), item(6, { status: "In work" }), item(7, { closedAt: "2026-10-20T12:00:00Z" })];
  assert.deepEqual(auditedIssues(items, since, now, null), [4, 5]);
  assert.deepEqual(auditedIssues(items, since, now, { now, results: [], creation: null, unaudited: [4], unclosed: [] }), [5]);
});

test("the report adds the stage's results and reason to the printed state, and a failure makes the pass exit with status 1", async () => {
  const { reportAudits } = await runner();
  const { exitStatus } = await import("../src/exit-status.ts");
  const idle = { phase: "Idle" as const, projectName: "example" };
  const result = { issue: 5, operationId: "k", agentId: "a", folder: "/audits/yada/5" };
  assert.deepEqual(reportAudits(idle, { now, results: [], creation: null, unaudited: [], unclosed: [] }), idle);
  assert.deepEqual(reportAudits(idle, null), idle);
  const created = reportAudits(idle, { now, results: [{ ...result, start: "created" }], creation: null, unaudited: [], unclosed: [] });
  assert.deepEqual(created, { ...idle, audit: { results: [{ ...result, start: "created" }] } });
  assert.equal(exitStatus(created), 0);
  assert.equal(exitStatus(reportAudits(idle, { now, results: [], creation: null, unaudited: [], unclosed: [], reason: "Cannot audit issue #5: no." })), 1);
  assert.equal(exitStatus(reportAudits(idle, { now, results: [{ ...result, start: "uncertain", reason: "No answer." }], creation: null, unaudited: [], unclosed: [] })), 1);
  assert.equal(exitStatus(reportAudits(idle, { now, results: [{ ...result, start: "failed", reason: "Refused." }], creation: null, unaudited: [], unclosed: [] })), 1);
});

// The outputs of the Auditor (Book chapter 23, "The outputs"): its report becomes backlog issues, one record line, and one comment.
const auditorId = () => audit().then(({ auditKey }) => derivedAgentId(auditKey(repository, 5)));
const reviewerId = "agent-reviewer";
const steps = [
  { issue: 5, role: "Worker", command: "https://github.test/issues/5#IC_work", at: "2026-10-29T10:00:00Z", agentId: workerId, startedAt: "2026-10-29T10:00:10Z", delayMs: 10_000 },
  { issue: 5, role: "Reviewer", command: "https://github.test/issues/5#IC_review", at: "2026-10-29T11:00:00Z", agentId: reviewerId, startedAt: "2026-10-29T11:02:05Z", delayMs: 125_000 },
  { issue: 5, role: "Fixer", command: "https://github.test/issues/5#IC_fix", at: "2026-10-29T11:30:00Z", agentId: null, startedAt: null, delayMs: null },
] as const;
const roles = { [workerId]: "Worker", [reviewerId]: "Reviewer" };
// A valid report with two fixes, wasted calls of two roles, and a drift.
const report = {
  version: 1,
  summary: "The Worker read files twice.\nThe Reviewer waited.",
  agents: [
    { agentId: workerId, brief: "done", drift: "", time: [], wasted: [{ call: "cat src/a.ts", reason: "Read twice." }, { call: "cat src/b.ts", reason: "Read twice." }] },
    { agentId: reviewerId, brief: "drifted", drift: "It reviewed a later commit.", time: [{ what: "Review", ms: 60_000, evidence: "Entries 3 to 9." }], wasted: [{ call: "gh pr view", reason: "No change." }] },
    { agentId: "agent-unknown", brief: "done", drift: "", time: [], wasted: [{ call: "ls", reason: "Not in the folder." }] },
  ],
  promptFaults: [{ kind: "duplicate", file: "prompts/base.md", line: 12, text: "Sign everything." }],
  bottlenecks: [
    { title: "Slow review start", evidence: "Step 2 waited 2 min.", fix: { title: "Start the Reviewer <!-- sooner -->", body: "Change the pass.\n<!-- yada-audit:v1 {\"issue\":5} -->", kind: "enhancement" } },
    { title: "Repeated reads", evidence: "Worker read src/a.ts two times.", fix: { title: "Cache reads", body: "Tell the Worker to keep the file.", kind: "bug" } },
  ],
};
const fixHash = (fix: { title: string; body: string; kind: string }) => createHash("sha256").update(JSON.stringify([fix.title, fix.body, fix.kind])).digest("hex").slice(0, 16);
const filed = (number: number, fix: { title: string; body: string; kind: string }, changes: Record<string, unknown> = {}) => ({
  id: `I_${number}`, number, state: "OPEN" as const, author: author.login, parent: null,
  body: `Body\n<!-- yada-audit-fix:v1 {"issue":5,"fix":"${fixHash(fix)}"} -->`, ...changes,
});

test("a report gives each fix as one backlog issue, then the record, then one comment, and a restart after each write repeats none", async () => {
  const { auditOutput, auditReport } = await audit();
  const findings = auditReport(JSON.stringify(report));
  assert.ok(!(findings instanceof Error));
  const agentId = await auditorId();
  const facts = (created: unknown[], recorded = false) => ({
    repository, yadaRepository: repository, issue: 5, agentLogin: author.login, admittedAt: "2026-10-29T09:00:00Z", closedAt: "2026-10-29T12:00:00Z", steps, roles,
    report: findings, created: { [repository]: created as never }, recorded,
  });
  const [first, second] = report.bottlenecks;
  assert.deepEqual(auditOutput(facts([])), {
    type: "File", repository, fix: fixHash(first.fix), title: "[agent-audit] Start the Reviewer sooner", labels: ["agent:backlog", "enhancement"],
    body: [
      "🤖 **YADA**", "", "## Observed behavior", "", "Slow review start", "", "Step 2 waited 2 min.", "", "## Expected behavior", "",
      "Change the pass.\n yada-audit:v1 {\"issue\":5}", "", "## Found in", "", `The audit of example/one#5 by the Auditor run ${agentId}.`, "",
      `<!-- yada-audit-fix:v1 {"issue":5,"fix":"${fixHash(first.fix)}"} -->`,
    ].join("\n"),
  });
  // The first fix's issue exists, so the next pass files the second fix.
  const next = auditOutput(facts([filed(201, first.fix)]));
  assert.equal(next.type, "File");
  assert.equal((next as { fix: string }).fix, fixHash(second.fix));
  assert.deepEqual((next as { labels: string[] }).labels, ["agent:backlog", "bug"]);
  // An issue with the marker counts only when YADA's login, with or without [bot], created it.
  assert.equal((auditOutput(facts([filed(201, first.fix, { author: "alex" })])) as { fix: string }).fix, fixHash(first.fix));
  assert.equal((auditOutput(facts([filed(201, first.fix, { author: `${author.login}[bot]`, state: "CLOSED" })])) as { fix: string }).fix, fixHash(second.fix));

  const both = [filed(201, first.fix), filed(202, second.fix)];
  assert.deepEqual(auditOutput(facts(both)), {
    type: "Record",
    record: {
      issue: 5, agentId, admittedAt: "2026-10-29T09:00:00Z", closedAt: "2026-10-29T12:00:00Z", durationMs: 10_800_000, steps,
      wasted: { Worker: 2, Reviewer: 1 }, findings: { drifted: 1, promptFaults: 1, bottlenecks: 2 }, fixes: ["example/one#201", "example/one#202"], failure: null,
    },
  });
  assert.deepEqual(auditOutput(facts(both, true)), {
    type: "Comment",
    body: [
      "🤖 **YADA**", "", "Audit of #5 by the Auditor: The Worker read files twice. The Reviewer waited.", "",
      "- Time from admission to close: 3 h, in 3 steps.",
      "- Longest delay from a command to its agent's start: Reviewer, https://github.test/issues/5#IC_review, 2 min 5 s.",
      "- Wasted tool calls: Worker 2, Reviewer 1.",
      "- Fixes for the backlog: example/one#201, example/one#202.", "", '<!-- yada-audit:v1 {"issue":5} -->',
    ].join("\n"),
  });
});

// The target of each fix (#197): a yada fix goes to YADA's repository with yada-lesson, and its marker names the audited repository there.
test("a yada fix goes to YADA's repository with yada-lesson and a marker that names the audited repository, a project fix to the audited one, and both count once", async () => {
  const { auditOutput, auditReport } = await audit();
  const [first, second] = report.bottlenecks;
  const findings = auditReport(JSON.stringify({ ...report, bottlenecks: [{ ...first, fix: { ...first.fix, target: "yada" } }, second] }));
  assert.ok(!(findings instanceof Error));
  const agentId = await auditorId();
  const yada = "example/yada";
  const facts = (created: Record<string, unknown[]>, recorded = false) => ({
    repository, yadaRepository: yada, issue: 5, agentLogin: author.login, admittedAt: "2026-10-29T09:00:00Z", closedAt: "2026-10-29T12:00:00Z", steps, roles,
    report: findings, created: created as never, recorded,
  });
  const yadaMarker = `<!-- yada-audit-fix:v1 {"repository":"example/one","issue":5,"fix":"${fixHash(first.fix)}"} -->`;
  const filing = auditOutput(facts({ [repository]: [], [yada]: [] }));
  assert.deepEqual(filing, {
    type: "File", repository: yada, fix: fixHash(first.fix), title: "[agent-audit] Start the Reviewer sooner", labels: ["agent:backlog", "enhancement", "yada-lesson"],
    body: [
      "🤖 **YADA**", "", "## Observed behavior", "", "Slow review start", "", "Step 2 waited 2 min.", "", "## Expected behavior", "",
      "Change the pass.\n yada-audit:v1 {\"issue\":5}", "", "## Found in", "", `The audit of example/one#5 by the Auditor run ${agentId}.`, "", yadaMarker,
    ].join("\n"),
  });
  // The marker of the audited repository does not count in YADA's repository, and the issue of the audited repository does not count for a yada fix.
  const plain = `Body\n<!-- yada-audit-fix:v1 {"issue":5,"fix":"${fixHash(first.fix)}"} -->`;
  assert.equal((auditOutput(facts({ [repository]: [filed(201, first.fix)], [yada]: [filed(7, first.fix, { body: plain })] })) as { repository: string }).repository, yada);
  // The yada fix has its issue in YADA's repository, also a closed one. The project fix goes to the audited repository.
  const lesson = filed(400, first.fix, { body: `Body\n${yadaMarker}`, state: "CLOSED", author: `${author.login}[bot]` });
  const next = auditOutput(facts({ [repository]: [], [yada]: [lesson] }));
  assert.deepEqual([next.type, (next as { repository: string }).repository, (next as { labels: string[] }).labels, (next as { fix: string }).fix],
    ["File", repository, ["agent:backlog", "bug"], fixHash(second.fix)]);
  assert.ok((next as { body: string }).body.endsWith(`<!-- yada-audit-fix:v1 {"issue":5,"fix":"${fixHash(second.fix)}"} -->`));
  // Another author's issue with the marker does not count.
  assert.equal((auditOutput(facts({ [repository]: [], [yada]: [{ ...lesson, author: "alex" }] })) as { repository: string }).repository, yada);
  // With both issues, the record and the comment name each fix with its full repository name, in the order of the bottlenecks.
  const both = { [repository]: [filed(201, second.fix)], [yada]: [lesson] };
  const record = auditOutput(facts(both));
  assert.deepEqual(record.type === "Record" && record.record.fixes, ["example/yada#400", "example/one#201"]);
  const comment = auditOutput(facts(both, true));
  assert.ok(comment.type === "Comment" && comment.body.includes("\n- Fixes for the backlog: example/yada#400, example/one#201.\n"));
});

test("in YADA's own project, a yada fix keeps the marker of the audited repository and gets yada-lesson, and a fix without a target is a project fix", async () => {
  const { auditOutput, auditReport } = await audit();
  const [first, second] = report.bottlenecks;
  const findings = auditReport(JSON.stringify({ ...report, bottlenecks: [{ ...first, fix: { ...first.fix, target: "yada" } }, second] }));
  assert.ok(!(findings instanceof Error));
  const facts = (created: unknown[]) => ({
    repository, yadaRepository: repository, issue: 5, agentLogin: author.login, admittedAt: null, closedAt: "2026-10-29T12:00:00Z", steps, roles,
    report: findings, created: { [repository]: created as never }, recorded: false,
  });
  const lesson = auditOutput(facts([]));
  assert.deepEqual([lesson.type, (lesson as { repository: string }).repository, (lesson as { labels: string[] }).labels], ["File", repository, ["agent:backlog", "enhancement", "yada-lesson"]]);
  assert.ok((lesson as { body: string }).body.endsWith(`<!-- yada-audit-fix:v1 {"issue":5,"fix":"${fixHash(first.fix)}"} -->`));
  const project = auditOutput(facts([filed(201, first.fix)]));
  assert.deepEqual([(project as { repository: string }).repository, (project as { labels: string[] }).labels], [repository, ["agent:backlog", "bug"]]);
  const record = auditOutput(facts([filed(201, first.fix), filed(202, second.fix)]));
  assert.deepEqual(record.type === "Record" && record.record.fixes, ["example/one#201", "example/one#202"]);
});

test("a report without a fix, a wasted call, a measured step, or an admission says so in the comment", async () => {
  const { auditOutput, auditReport } = await audit();
  const findings = auditReport(JSON.stringify({ ...report, agents: [], promptFaults: [], bottlenecks: [] }));
  assert.ok(!(findings instanceof Error));
  const comment = auditOutput({
    repository, yadaRepository: repository, issue: 5, agentLogin: author.login, admittedAt: null, closedAt: "2026-10-29T12:00:00Z", steps: [steps[2]], roles,
    report: findings, created: {}, recorded: true,
  });
  assert.deepEqual(comment, {
    type: "Comment",
    body: [
      "🤖 **YADA**", "", "Audit of #5 by the Auditor: The Worker read files twice. The Reviewer waited.", "",
      "- Time from admission to close: unknown, in 1 step.",
      "- Longest delay from a command to its agent's start: unknown.",
      "- Wasted tool calls: None.",
      "- Fixes for the backlog: None.", "", '<!-- yada-audit:v1 {"issue":5} -->',
    ].join("\n"),
  });
});

test("a run without a valid report gets a record with the reason and then the failure comment", async () => {
  const { auditOutput } = await audit();
  const agentId = await auditorId();
  const facts = (recorded: boolean) => ({
    repository, yadaRepository: repository, issue: 5, agentLogin: author.login, admittedAt: "2026-10-29T09:00:00Z", closedAt: "2026-10-29T12:00:00Z", steps, roles,
    report: new Error("the Auditor wrote no report.json"), created: {}, recorded,
  });
  assert.deepEqual(auditOutput(facts(false)), {
    type: "Record",
    record: {
      issue: 5, agentId, admittedAt: "2026-10-29T09:00:00Z", closedAt: "2026-10-29T12:00:00Z", durationMs: 10_800_000, steps,
      wasted: {}, findings: null, fixes: [], failure: "the Auditor wrote no report.json",
    },
  });
  assert.deepEqual(auditOutput(facts(true)), {
    type: "Comment",
    body: `🤖 **YADA**\n\nAudit of #5: the Auditor run ${agentId} ended without a valid report: the Auditor wrote no report.json.\n\n<!-- yada-audit:v1 {"issue":5} -->`,
  });
});

// #295: the first message names the check command of the report, and the failure comment names the copy of a report that is not valid.
test("the Auditor's first message names the check command of its report in YADA's root", async () => {
  const { auditCreation } = await audit();
  const workspace = { id: "wks_0123456789abcdef", directory: "/paseo/worktrees/h1/yada-workspace-5" };
  const creation = auditCreation({
    projectName: "example", configuration, issue: 5, closedAt: "2026-10-29T12:00:00Z", workspace, prompt: "The Auditor prompt", root: "/opt/yada", path: "/usr/bin",
  });
  assert.ok(!(creation instanceof Error));
  assert.ok(creation.initialPrompt.endsWith(
    "/.yada-audit/report.json.\nCheck command: node /opt/yada/src/audit-check-cli.ts /paseo/worktrees/h1/yada-workspace-5/.yada-audit/report.json"));
});

test("the copy of a report that is not valid has a fixed name, and the failure comment names it", async () => {
  const { auditOutput, keptReportPath } = await audit();
  assert.equal(keptReportPath("/home/yada/.yada/audits", "example-org/widget-app", 1711), "/home/yada/.yada/audits/example-org-widget-app-1711-invalid.json");
  const agentId = await auditorId();
  const kept = keptReportPath("/audits", repository, 5);
  const comment = auditOutput({
    repository, yadaRepository: repository, issue: 5, agentLogin: author.login, admittedAt: null, closedAt: "2026-10-29T12:00:00Z", steps, roles,
    report: new Error("report.json has no valid agents[0]"), created: {}, recorded: true, kept,
  });
  assert.deepEqual(comment, {
    type: "Comment",
    body: `🤖 **YADA**\n\nAudit of #5: the Auditor run ${agentId} ended without a valid report: report.json has no valid agents[0]. `
      + `YADA kept the report in ${kept}.\n\n<!-- yada-audit:v1 {"issue":5} -->`,
  });
});

test("the report reader checks each field, keeps 5 bottlenecks at most, and gives the reason of an invalid report", async () => {
  const { auditReport } = await audit();
  const many = Array.from({ length: 7 }, (_, index) => ({ ...report.bottlenecks[1], title: `Cause ${index}` }));
  const kept = auditReport(JSON.stringify({ ...report, bottlenecks: many }));
  assert.ok(!(kept instanceof Error));
  assert.deepEqual(kept.bottlenecks.map((bottleneck) => bottleneck.title), ["Cause 0", "Cause 1", "Cause 2", "Cause 3", "Cause 4"]);
  assert.deepEqual(auditReport(JSON.stringify(report)), report);
  // A summary of exactly 600 characters is valid, and one more is not.
  assert.ok(!(auditReport(JSON.stringify({ ...report, summary: "a".repeat(600) })) instanceof Error));
  const reason = (value: unknown) => {
    const result = auditReport(typeof value === "string" ? value : JSON.stringify(value));
    return result instanceof Error ? result.message : null;
  };
  assert.equal(reason("{"), "report.json is not valid JSON");
  assert.equal(reason([]), "report.json is not a JSON object");
  assert.equal(reason({ ...report, version: 2 }), "report.json has no version 1");
  assert.equal(reason({ ...report, summary: "a".repeat(601) }), "report.json has no valid summary of 600 characters or less");
  assert.equal(reason({ ...report, summary: " " }), "report.json has no valid summary of 600 characters or less");
  assert.equal(reason({ ...report, agents: {} }), "report.json has no valid agents");
  assert.equal(reason({ ...report, agents: [{ ...report.agents[0], brief: "partly" }] }), "report.json has no valid agents[0]");
  assert.equal(reason({ ...report, agents: [{ ...report.agents[0], wasted: [{ call: 1, reason: "x" }] }] }), "report.json has no valid agents[0]");
  assert.equal(reason({ ...report, agents: [{ ...report.agents[0], time: [{ what: "x", ms: -1, evidence: "y" }] }] }), "report.json has no valid agents[0]");
  assert.equal(reason({ ...report, promptFaults: [{ ...report.promptFaults[0], kind: "typo" }] }), "report.json has no valid promptFaults[0]");
  assert.equal(reason({ ...report, promptFaults: [{ ...report.promptFaults[0], line: 0 }] }), "report.json has no valid promptFaults[0]");
  assert.equal(reason({ ...report, bottlenecks: [report.bottlenecks[0], { ...report.bottlenecks[1], fix: { ...report.bottlenecks[1].fix, kind: "chore" } }] }),
    "report.json has no valid bottlenecks[1]");
  assert.equal(reason({ ...report, bottlenecks: [{ ...report.bottlenecks[0], fix: { ...report.bottlenecks[0].fix, title: "" } }] }), "report.json has no valid bottlenecks[0]");
  // A fix's target is project or yada, and a fix without one is a project fix (#197 C-1).
  const targeted = { ...report, bottlenecks: [{ ...report.bottlenecks[0], fix: { ...report.bottlenecks[0].fix, target: "yada" } }, { ...report.bottlenecks[1], fix: { ...report.bottlenecks[1].fix, target: "project" } }] };
  assert.deepEqual(auditReport(JSON.stringify(targeted)), targeted);
  for (const target of ["other", "YADA", "", null, 1]) {
    assert.equal(reason({ ...report, bottlenecks: [{ ...report.bottlenecks[0], fix: { ...report.bottlenecks[0].fix, target } }] }), "report.json has no valid bottlenecks[0]", String(target));
  }
});

test("the records file tells which issues have a record line, and a new line goes after the others", async () => {
  const { recordedIssues, recordsText } = await audit();
  assert.deepEqual(recordedIssues(""), new Set());
  assert.deepEqual(recordedIssues('{"issue":4}\nnot json\n{"issue":"5"}\n{"issue":6}'), new Set([4, 6]));
  assert.equal(recordsText("", { issue: 5 } as never), '{"issue":5}\n');
  assert.equal(recordsText('{"issue":4}\n', { issue: 5 } as never), '{"issue":4}\n{"issue":5}\n');
  // A last line without its line break, which a stopped write can leave, gets one.
  assert.equal(recordsText('{"issue":4}', { issue: 5 } as never), '{"issue":4}\n{"issue":5}\n');
});

test("an issue has its audit comment when a comment of the agent login, edited by nobody else, ends with the issue's audit marker", async () => {
  const { auditCommented } = await audit();
  const comment = closure({ body: 'Audit.\n\n<!-- yada-audit:v1 {"issue":5} -->\n' });
  assert.equal(auditCommented([comment], author.login, 5), true);
  assert.equal(auditCommented([comment], author.login, 6), false);
  assert.equal(auditCommented([closure()], author.login, 5), false);
  assert.equal(auditCommented([{ ...comment, author: "alex" }], author.login, 5), false);
  assert.equal(auditCommented([{ ...comment, editor: "alex" }], author.login, 5), false);
});

test("the stage classifies every candidate from its one comment read before its loop, also one that the loop does not reach; a failed read classifies none", async (t) => {
  const { auditIssues } = await runner();
  const { paseoHome, root, worktree, workspaceId } = await directories(t);
  const paseo = await daemon(t, 0, [listed(workspaceId, worktree)]);
  const audited = (issue: number) => closure({ id: `IC_audit_${issue}`, body: `Audit.\n\n<!-- yada-audit:v1 ${JSON.stringify({ issue })} -->` });
  const items = [item(5), item(6, { closedAt: "2026-10-29T12:10:00Z" }), item(7, { closedAt: "2026-10-29T12:20:00Z" })];
  const pass = (connection: ReturnType<typeof github>["connection"]) => auditIssues({
    projectName: "example", configuration, items, now, host: { root, path: "/usr/bin" }, paseo: options(paseo.url, "send"), github: connection,
    mode: "send", audits: "/nowhere", logs: "/nowhere", paseoHome,
  });
  // Issue 5 gets its Auditor and ends the loop. Issue 6 has its audit comment, and issue 7 has no closure comment of YADA.
  const { connection, reads } = github({ 5: [admissionRecordComment, closure()], 6: [closure(), audited(6)], 7: [] });
  const state = await pass(connection);
  assert.deepEqual(state.results.map((result) => [result.issue, result.start]), [[5, "created"]]);
  assert.deepEqual([state.unaudited, state.unclosed], [[6], [7]]);
  assert.deepEqual(reads.filter((read) => (read as unknown[])[0] === "IssuesComments"), [["IssuesComments", [5, 6, 7]]]);

  const failing = { ...connection, fetch: (async () => Response.json({ errors: [{ message: "No comments." }] })) as typeof globalThis.fetch };
  const failed = await pass(failing);
  assert.deepEqual([failed.unaudited, failed.unclosed, failed.results], [[], [], []]);
  assert.match(failed.reason ?? "", /^Cannot audit issue #5: /);
});

test("an audit waits for a candidate without its audit comment that has YADA's closure comment; with no stage every candidate waits", async () => {
  const { auditWaits } = await audit() as Record<string, any>;
  const items = [
    item(4, { closedAt: "2026-10-29T11:30:00Z" }), item(5), item(6, { status: "In work" }), item(7, { closedAt: "2026-10-20T12:00:00Z" }),
    item(8, { parent: 4 }), item(9, { stateReason: "NOT_PLANNED" }), item(10, { closedAt: "2026-10-29T12:30:00Z" }),
  ];
  const stage = (unaudited: number[], unclosed: number[]) => ({ now, results: [], creation: null, unaudited, unclosed });
  // A sub-issue, an issue not closed as completed, and one closed before since are no candidates.
  assert.deepEqual(auditWaits(items, since, now, null), [4, 5, 10]);
  assert.deepEqual(auditWaits(items, since, now, stage([], [])), [4, 5, 10]);
  assert.deepEqual(auditWaits(items, since, now, stage([4], [10])), [5]);
  // The 7-day boundary: a close exactly 7 days before the pass still waits, one a millisecond earlier no more.
  assert.deepEqual(auditWaits([item(5)], since, "2026-11-05T12:00:00.000Z", null), [5]);
  assert.deepEqual(auditWaits([item(5)], since, "2026-11-05T12:00:00.001Z", null), []);
});
