import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { WriteMode } from "../src/dispatch-runner.ts";
import type { IssueComment } from "../src/github.ts";
import { issueWorkspaceId } from "../src/issue-workspace.ts";
import { derivedAgentId } from "../src/request.ts";
import type { BoardItem, DispatchConfiguration, ProjectConfiguration } from "../src/startup.ts";
import { fakePaseo, session } from "./fake-paseo.ts";

// The outputs of the Auditor (Book chapter 23): the audit stage reads the report of an Auditor whose run ended, and files its fixes as
// backlog issues, writes the record line, and posts one comment. The modules load inside the tests, as they did while the tests were
// marked todo.
const audit = () => import("../src/audit.ts");
const runner = () => import("../src/audit-runner.ts");

const repository = "example/one";
const yada = "example/yada";
const now = "2026-10-29T13:00:00.000Z";
const author = { appId: 1, keyFile: "/srv/keys/author.pem", login: "yada-bot", userId: 11 };
const reviewer = { appId: 2, keyFile: "/srv/keys/reviewer.pem", login: "yada-review", userId: 22 };
const role = { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" };
const auditor = {
  provider: "codex", model: "gpt-6-astra", modeId: "full-access", thinkingOptionId: "high", maxRuntime: "1h", idleTimeout: "15m",
  github: { app: "reviewer" as const, permissions: { contents: "read" } },
};
const dispatch: DispatchConfiguration = {
  checkout: "/srv/one", baseBranch: "main", agentLogin: author.login, decisionsKeyFile: "/srv/keys/decisions.key",
  roles: { Product: role, Architect: role, Worker: role, Auditor: auditor }, capacity: 1, githubApps: { author, reviewer }, hub: true,
  approvalRule: { words: "Approve.", at: "2026-10-01T00:00:00Z" }, audit: { since: "2026-10-29T11:00:00Z", yadaRepository: "example/yada" },
};
const configuration: ProjectConfiguration = { github: { repository, project: 7 }, owner: "alex", admitters: [], dispatch };
const item: BoardItem = {
  issue: 5, issueId: "I_5", itemId: "PVTI_5", state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-29T12:00:00Z", status: "Done",
  labels: [], labelChanges: [], parent: null, subIssues: [], blockedBy: [],
};
const closure: IssueComment = {
  id: "IC_closure", url: "https://github.test/issues/5#IC_closure", body: '<!-- yada-closure:v1 {"id":"c-1"} -->\nYADA closes this issue.',
  author: author.login, editor: null, createdAt: "2026-10-29T12:00:00Z", lastEditedAt: null,
};
const workerId = "agent-worker";
const steps = [
  { issue: 5, role: "Worker", command: "https://github.test/issues/5#IC_work", at: "2026-10-29T10:00:00Z", agentId: workerId, startedAt: "2026-10-29T10:00:10Z", delayMs: 10_000 },
];
const fix = (title: string, kind: string) => ({ title, body: `Change ${title}.`, kind });
const report = {
  version: 1, summary: "The Worker read files twice.",
  agents: [{ agentId: workerId, brief: "done", drift: "", time: [], wasted: [{ call: "cat a.ts", reason: "Read twice." }] }],
  promptFaults: [],
  bottlenecks: [
    { title: "First cause", evidence: "Step 1.", fix: fix("first", "bug") },
    { title: "Second cause", evidence: "Step 1.", fix: fix("second", "enhancement") },
  ],
};
const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });

// GitHub's answers, with state: the comments of issue 5 and the issues that YADA created in each repository. requests lists each query
// and mutation by name, and reads each read of created issues by its repository. fail makes the named request fail once, after GitHub
// made its write when made is true.
function github(viewer = `${author.login}[bot]`) {
  const comments: IssueComment[] = [closure];
  const issues: {
    id: string; number: number; state: "OPEN"; body: string; author: { login: string }; parent: null; title: string; labelIds: string[]; repository: string;
  }[] = [];
  const reads: string[] = [];
  const requests: string[] = [];
  // The since filter of each CreatedIssues read, or null without one. GitHub gives only the issues updated at or after it. A new
  // issue's update time is clock.at.
  const since: (string | null)[] = [];
  const clock = { at: now };
  const updated = new Map<number, string>();
  const failures = new Map<string, boolean>();
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const name = /^\s*(?:query|mutation) (\w+)/.exec(query)![1];
    requests.push(name);
    const failure = failures.get(name);
    failures.delete(name);
    if (failure === false) return Response.json({ errors: [{ message: `${name} failed.` }] });
    let answer: unknown;
    const nodes = () => page(comments.map(({ author: login, editor, ...rest }) => ({ ...rest, author: { login }, editor: editor && { login: editor } })));
    if (name === "Comments") answer = { repository: { issue: { comments: nodes() } } };
    // The batched read of the candidates' comments. Only issue 5 has comments.
    else if (name === "IssuesComments") {
      answer = { nodes: variables.ids.map((id: string) => ({ id, number: Number(id.slice(2)), comments: id === "I_5" ? nodes() : page([]) })) };
    } else if (name === "CreatedIssues") {
      since.push(variables.since ?? null);
      const read = `${variables.owner}/${variables.name}`;
      reads.push(read);
      const shown = issues.filter((issue) => issue.repository === read && (!variables.since || Date.parse(updated.get(issue.number)!) >= Date.parse(variables.since)));
      answer = { repository: { issues: page(shown.map(({ title: _, labelIds: __, repository: ___, ...rest }) => rest)) } };
    } else if (name === "Viewer") answer = { viewer: { login: viewer } };
    else if (name === "RepositoryId") answer = { repository: { id: `R_${variables.owner}/${variables.name}` } };
    else if (name === "LabelId") answer = { repository: { label: { id: `L_${variables.label}` } } };
    else if (name === "CreateLabeledIssue") {
      const number = 200 + issues.length + 1;
      updated.set(number, clock.at);
      issues.push({
        id: `I_${number}`, number, state: "OPEN", body: variables.body, author: { login: author.login }, parent: null, title: variables.title, labelIds: variables.labelIds,
        repository: variables.repositoryId.slice(2),
      });
      answer = { createIssue: { issue: { id: `I_${number}`, number, url: `https://github.test/issues/${number}` } } };
    } else if (name === "AddComment") {
      assert.equal(variables.subjectId, "I_5");
      const id = `IC_${comments.length}`;
      comments.push({ id, url: `https://github.test/issues/5#${id}`, body: variables.body, author: author.login, editor: null, createdAt: now, lastEditedAt: null });
      answer = { addComment: { commentEdge: { node: { id, url: `https://github.test/issues/5#${id}` } } } };
    } else throw new Error(`Unexpected GitHub request ${name}.`);
    if (failure === true) return Response.json({ errors: [{ message: `${name} lost its answer.` }] });
    return Response.json({ data: answer });
  };
  return {
    connection: { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch }, comments, issues, requests, reads, since, clock,
    fail: (name: string, made: boolean) => failures.set(name, made),
  };
}

// A daemon with the Auditor's creation receipt and the Auditor agent, which runs or has ended, and the issue's workspace at worktree, or
// no workspace when worktree is null.
async function daemon(
  t: TestContext, agentId: string, key: string, worktree: string | null, changes: { status?: string; phase?: string; agent?: boolean } = {},
) {
  const status = changes.status ?? "idle";
  const agent = {
    id: agentId, provider: "codex", cwd: worktree ?? "/nowhere", model: null, createdAt: "2026-10-29T12:10:00Z", updatedAt: "2026-10-29T12:40:00Z",
    lastUserMessageAt: null, status, activeTurn: status === "running" ? { turnId: "turn-1", startedAt: null } : null, capabilities: {},
    currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null, title: null, archivedAt: null,
    labels: { "yada.project": repository, "yada.issue": "5", "yada.key": key, "yada.role": "Auditor" },
  };
  const phase = changes.phase ?? "completed";
  const receipt = { kind: "agent", idempotencyKey: key, revision: 5, phase, agentId, error: phase === "failed" ? "The provider refused." : null };
  return fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    if (message.type === "creation.subscribe.request") answer("creation.subscribe.response", { snapshot: receipt, error: null });
    else if (message.type === "fetch_agent_history_request") {
      const agents = changes.agent === false ? [] : [agent];
      answer("fetch_agent_history_response", { entries: agents.map((entry) => ({ agent: entry, project: {} })), pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "fetch_workspaces_request") {
      const entries = worktree === null ? [] : [{
        id: issueWorkspaceId(repository, 5), workspaceKind: "worktree", workspaceDirectory: worktree, worktreeSlug: "yada-workspace-5",
        project: { checkout: { worktreeRoot: worktree, isPaseoOwnedWorktree: true, mainRepoRoot: "/srv/one" } },
      }];
      answer("fetch_workspaces_response", { subscriptionId: null, entries, emptyProjects: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else throw new Error(`Unexpected Paseo request ${message.type}.`);
  });
}

// The audits root for the records file, and the worktree of issue 5's workspace with the audit folder as the start wrote it, and the
// Auditor's report when it has one.
async function folder(t: TestContext, text: string | null = JSON.stringify(report)) {
  const audits = await mkdtemp(join(tmpdir(), "yada-audits-"));
  const worktree = await mkdtemp(join(tmpdir(), "yada-worktree-"));
  t.after(() => Promise.all([rm(audits, { recursive: true, force: true }), rm(worktree, { recursive: true, force: true })]));
  const path = join(worktree, ".yada-audit");
  await mkdir(join(path, "agents", workerId), { recursive: true });
  await writeFile(join(path, "audit.json"), JSON.stringify({ repository, issue: { number: 5, closedAt: "2026-10-29T12:00:00Z", admittedAt: "2026-10-29T09:00:00Z" } }));
  await writeFile(join(path, "timeline.json"), JSON.stringify({ events: [], steps, unknown: [] }));
  await writeFile(join(path, "agents", workerId, "agent.json"), JSON.stringify({ agentId: workerId, role: "Worker" }));
  if (text !== null) await writeFile(join(path, "report.json"), text);
  return { audits, worktree, path, records: join(audits, "yada.jsonl") };
}

async function setup(t: TestContext, options: { report?: string | null; status?: string; phase?: string; viewer?: string; workspace?: boolean } = {}) {
  const { auditKey } = await audit();
  const { auditIssues } = await runner();
  const key = auditKey(repository, 5);
  const agentId = derivedAgentId(key);
  const hub = github(options.viewer);
  const files = await folder(t, options.report === undefined ? JSON.stringify(report) : options.report);
  const paseo = await daemon(t, agentId, key, options.workspace === false ? null : files.worktree, options);
  const pass = (mode: WriteMode = "send", card: BoardItem = item) => auditIssues({
    projectName: "yada", configuration, items: [card], now, host: { root: "/opt/yada", path: "/usr/bin" }, mode, audits: files.audits, logs: "/nowhere", paseoHome: "/nowhere",
    paseo: { url: paseo.url, connectTimeoutMs: 1000, responseTimeoutMs: 500, createTimeoutMs: 500, ...mode === "plan" ? { readOnly: { blocked: () => {} } } : {} },
    github: hub.connection,
  });
  const identity = { issue: 5, operationId: key, agentId, folder: files.path, start: "exists" };
  return { pass, hub, paseo, files, identity, agentId };
}
const hash = (value: { title: string; body: string; kind: string }) => createHash("sha256").update(JSON.stringify([value.title, value.body, value.kind])).digest("hex").slice(0, 16);
const records = async (path: string) => (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("an ended Auditor's two fixes give two backlog issues with agent:backlog, then the record, then one comment, and no project mutation", async (t) => {
  const { pass, hub, files, identity, agentId } = await setup(t);
  const first = await pass();
  assert.deepEqual(first, { now, results: [{ ...identity, outputs: [{ write: "issue", result: "created", url: "https://github.test/issues/201" }] }], creation: null, unaudited: [], unclosed: [] });
  assert.equal(hub.issues.length, 1);
  assert.equal(hub.issues[0].title, "[agent-audit] first");
  // A fix without a target is a project fix. The pass reads the created issues of each repository once, the audited one first.
  assert.equal(hub.issues[0].repository, repository);
  assert.deepEqual(hub.reads, [repository, yada]);
  assert.deepEqual(hub.issues[0].labelIds, ["L_agent:backlog", "L_bug"]);
  assert.ok(hub.issues[0].body.endsWith(`<!-- yada-audit-fix:v1 {"issue":5,"fix":"${hash(report.bottlenecks[0].fix)}"} -->`));

  const second = await pass();
  assert.deepEqual(second.results, [{ ...identity, outputs: [{ write: "issue", result: "created", url: "https://github.test/issues/202" }] }]);
  assert.deepEqual(hub.issues[1].labelIds, ["L_agent:backlog", "L_enhancement"]);
  await assert.rejects(readFile(files.records));

  const third = await pass();
  assert.deepEqual(third.results, [{
    ...identity, outputs: [{ write: "record", result: "written" }, { write: "comment", result: "posted", url: "https://github.test/issues/5#IC_1" }],
  }]);
  assert.deepEqual(await records(files.records), [{
    issue: 5, agentId, admittedAt: "2026-10-29T09:00:00Z", closedAt: "2026-10-29T12:00:00Z", durationMs: 10_800_000, steps, wasted: { Worker: 1 },
    findings: { drifted: 0, promptFaults: 0, bottlenecks: 2 }, fixes: ["example/one#201", "example/one#202"], failure: null,
  }]);
  assert.equal(hub.comments.length, 2);
  assert.match(hub.comments[1].body, /^🤖 \*\*YADA\*\*\n\nAudit of #5 by the Auditor: The Worker read files twice\.\n/);
  assert.match(hub.comments[1].body, /- Fixes for the backlog: example\/one#201, example\/one#202\.\n\n<!-- yada-audit:v1 \{"issue":5\} -->$/);

  // A later pass finds the comment. It reads nothing more and writes nothing.
  const requests = hub.requests.length;
  assert.deepEqual(await pass(), { now, results: [], creation: null, unaudited: [5], unclosed: [] });
  assert.deepEqual(hub.requests.slice(requests), ["IssuesComments"]);
  assert.equal(hub.issues.length, 2);
  assert.equal((await records(files.records)).length, 1);
  // YADA sends only these mutations: no project item and no card move.
  assert.deepEqual([...new Set(hub.requests)].sort(), ["AddComment", "Comments", "CreateLabeledIssue", "CreatedIssues", "IssuesComments", "LabelId", "RepositoryId", "Viewer"]);
});

// #405: an output finds its backlog issues among the issues that YADA created since the close, which GitHub gives in one page.
test("each output reads only the issues that YADA created or changed since the close", async (t) => {
  const { pass, hub } = await setup(t);
  for (let index = 0; index < 3; index += 1) await pass();
  assert.ok(hub.since.length >= 3);
  assert.deepEqual(hub.since, Array(hub.since.length).fill("2026-10-29T12:00:00Z"));
});

// #412 review: the card's closedAt moves when the issue is reopened and closed again while the outputs are still written. The read
// takes its lower bound from the audit folder, which the stage writes once, at the Auditor's creation.
test("a fix issue that an earlier pass filed is found after the issue closes again later, and is not filed twice", async (t) => {
  const { pass, hub } = await setup(t);
  hub.clock.at = "2026-10-29T12:10:00Z";
  await pass();
  assert.equal(hub.issues.length, 1);
  const closedAgain = { ...item, closedAt: "2026-10-29T12:30:00Z" };
  hub.clock.at = now;
  const second = await pass("send", closedAgain);
  assert.equal(hub.issues.length, 2);
  assert.ok(!hub.issues[1].title.endsWith("first"), hub.issues[1].title);
  assert.ok(hub.since.every((at: string | null) => at === "2026-10-29T12:00:00Z"));
  assert.deepEqual(second.results[0].outputs, [{ write: "issue", result: "created", url: "https://github.test/issues/202" }]);
});

test("the stage reads its candidates' comments in one request before the first one, and a failed read fails the stage at the first candidate", async (t) => {
  const { pass, hub, identity } = await setup(t, { status: "running" });
  const { auditIssues } = await runner();
  const other: BoardItem = { ...item, issue: 6, issueId: "I_6", itemId: "PVTI_6", closedAt: "2026-10-29T11:30:00Z" };
  const both = (await pass()).results;
  assert.deepEqual(both, [identity]);
  const before = hub.requests.length;
  const state = await auditIssues({
    projectName: "yada", configuration, items: [other, item], now, host: { root: "/opt/yada", path: "/usr/bin" }, mode: "plan", audits: "/nowhere", logs: "/nowhere", paseoHome: "/nowhere",
    paseo: { url: "ws://127.0.0.1:9", connectTimeoutMs: 100, responseTimeoutMs: 100, createTimeoutMs: 100, readOnly: { blocked: () => {} } }, github: hub.connection,
  });
  // Issue 6 closed first and has no closure comment of YADA: it waits. Issue 5's comments come from the same request.
  assert.deepEqual(hub.requests.slice(before, before + 1), ["IssuesComments"]);
  assert.equal(hub.requests.slice(before).filter((name) => name === "Comments" || name === "IssuesComments").length, 1);
  assert.deepEqual([state.unaudited, state.results.map((result) => result.issue)], [[], [5]]);
  hub.fail("IssuesComments", false);
  assert.deepEqual(await pass(), { now, results: [], creation: null, unaudited: [], unclosed: [], reason: "Cannot audit issue #5: IssuesComments failed." });
});

test("a restart after each write repeats none: a lost answer of a creation or a comment, and a failed comment after the record", async (t) => {
  const { pass, hub, files, identity } = await setup(t);
  // GitHub creates the first issue, but its answer is lost. The pass fails, and the next pass files the second fix.
  hub.fail("CreateLabeledIssue", true);
  const lost = await pass();
  assert.equal(lost.results[0].outputs?.[0].result, "failed");
  await pass();
  assert.deepEqual(hub.issues.map((issue) => issue.title), ["[agent-audit] first", "[agent-audit] second"]);
  // The comment fails after the record. The next pass writes no second record line and posts the comment.
  hub.fail("AddComment", false);
  const failed = await pass();
  assert.deepEqual(failed.results[0].outputs?.map((output) => [output.write, output.result]), [["record", "written"], ["comment", "failed"]]);
  const { exitStatus } = await import("../src/exit-status.ts");
  const { reportAudits } = await runner();
  assert.equal(exitStatus(reportAudits({ phase: "Idle" as const, projectName: "yada" }, failed)), 1);
  const posted = await pass();
  assert.deepEqual(posted.results, [{ ...identity, outputs: [{ write: "comment", result: "posted", url: "https://github.test/issues/5#IC_1" }] }]);
  // The comment exists, so the pass after it writes nothing.
  assert.equal((await records(files.records)).length, 1);
  assert.deepEqual(await pass(), { now, results: [], creation: null, unaudited: [5], unclosed: [] });
  assert.equal(hub.comments.length, 2);
});

test("a running Auditor gives no output, and a dry run plans the next output with its repository and writes nothing", async (t) => {
  const running = await setup(t, { status: "running" });
  assert.deepEqual(await running.pass(), { now, results: [running.identity], creation: null, unaudited: [], unclosed: [] });
  assert.deepEqual(running.hub.requests, ["IssuesComments"]);

  const { pass, hub, files, identity } = await setup(t);
  assert.deepEqual((await pass("plan")).results, [{ ...identity, outputs: [{ write: "issue", result: "planned", title: "[agent-audit] first", repository }] }]);
  assert.equal(hub.issues.length, 0);
  await pass();
  await pass();
  assert.deepEqual((await pass("plan")).results, [{ ...identity, outputs: [{ write: "record", result: "planned" }, { write: "comment", result: "planned" }] }]);
  await assert.rejects(readFile(files.records));
  assert.equal(hub.comments.length, 1);
});

test("a run without a valid report, or a failed creation, gets one record with the reason and one failure comment", async (t) => {
  for (const [options, reason] of [
    [{ report: null }, "the Auditor wrote no report.json"],
    [{ report: "{" }, "report.json is not valid JSON"],
    [{ phase: "failed", report: null }, "Paseo creation failed: The provider refused."],
  ] as const) {
    const { pass, hub, files, identity, agentId } = await setup(t, options);
    const state = await pass();
    // A failed creation keeps the receipt's problem as the reason of its result.
    const problem = "phase" in options ? { reason } : {};
    assert.deepEqual(state.results, [{
      ...identity, ...problem, outputs: [{ write: "record", result: "written" }, { write: "comment", result: "posted", url: "https://github.test/issues/5#IC_1" }],
    }]);
    assert.deepEqual((await records(files.records)).map((line) => line.failure), [reason]);
    // Only a report.json that is not valid has a copy.
    const kept = options.report === "{" ? [join(files.audits, "example-one-5-invalid.json")] : [];
    const copy = kept.map((path) => ` YADA kept the report in ${path}.`).join("");
    assert.equal(hub.comments[1].body, `🤖 **YADA**\n\nAudit of #5: the Auditor run ${agentId} ended without a valid report: ${reason.replace(/\.$/, "")}.${copy}\n\n<!-- yada-audit:v1 {"issue":5} -->`);
    assert.equal(hub.issues.length, 0);
    assert.deepEqual((await readdir(files.audits)).sort(), [...kept.map((path) => path.split("/").at(-1)), "yada.jsonl"]);
  }
});

// #295: the stage copies a report.json that is not valid to the audits root before the comment, and so before the archive.
test("a report that is not valid is kept in the audits root under a fixed name, and the failure comment names the copy", async (t) => {
  const text = JSON.stringify({ ...report, agents: [{ ...report.agents[0], time: [{ what: "Tests" }] }] });
  const { pass, hub, files, agentId } = await setup(t, { report: text });
  const kept = join(files.audits, "example-one-5-invalid.json");
  // A stopped pass after the copy repeats it, to the same file.
  for (let index = 0; index < 2; index += 1) {
    await rm(files.records, { force: true });
    hub.comments.splice(1);
    await pass();
    assert.equal(await readFile(kept, "utf8"), text);
    assert.deepEqual((await readdir(files.audits)).sort(), ["example-one-5-invalid.json", "yada.jsonl"]);
  }
  assert.equal(hub.comments[1].body, `🤖 **YADA**\n\nAudit of #5: the Auditor run ${agentId} ended without a valid report: report.json has no valid agents[0]. `
    + `YADA kept the report in ${kept}.\n\n<!-- yada-audit:v1 {"issue":5} -->`);
  // A dry run copies nothing.
  const dry = await setup(t, { report: text });
  await dry.pass("plan");
  assert.deepEqual(await readdir(dry.files.audits), []);
});

test("a token of another login fails the output and writes nothing", async (t) => {
  const { pass, hub, files, identity } = await setup(t, { viewer: "alex" });
  const state = await pass();
  assert.deepEqual(state.results, [{ ...identity, outputs: [{ write: "issue", result: "failed", reason: "GH_TOKEN acts as alex, not dispatch.agentLogin yada-bot." }] }]);
  assert.equal(hub.issues.length, 0);
  await assert.rejects(readFile(files.records));
});

test("an ended Auditor whose workspace Paseo does not list gets no outputs, and the pass does not fail", async (t) => {
  const { pass, hub, files, identity } = await setup(t, { workspace: false });
  const { exitStatus } = await import("../src/exit-status.ts");
  const { reportAudits } = await runner();
  const state = await pass();
  assert.deepEqual(state, { now, results: [{ ...identity, folder: null, start: "skipped", reason: "Paseo lists no workspace of issue #5." }], creation: null, unaudited: [], unclosed: [] });
  assert.deepEqual(hub.issues, []);
  assert.equal(hub.comments.length, 1);
  await assert.rejects(readFile(files.records));
  assert.equal(exitStatus(reportAudits({ phase: "Idle" as const, projectName: "yada" }, state)), 0);
});

test("readPassLog reads the timer logs from the admission's UTC day to the close's, oldest first, and a missing file gives no lines", async (t) => {
  const { readPassLog } = await runner() as Record<string, any>;
  const logs = await mkdtemp(join(tmpdir(), "yada-logs-"));
  t.after(() => rm(logs, { recursive: true, force: true }));
  for (const day of ["2026-10-27", "2026-10-28", "2026-10-30", "2026-10-31"]) await writeFile(join(logs, `timer-${day}.log`), `${day} one\n${day} two\n`);
  assert.deepEqual(await readPassLog(logs, "2026-10-28T23:00:00.000Z", "2026-10-30T01:00:00.000Z"), [
    "2026-10-28 one", "2026-10-28 two", "", "2026-10-30 one", "2026-10-30 two", "",
  ]);
  assert.deepEqual(await readPassLog(logs, "2026-10-29T01:00:00.000Z", "2026-10-29T02:00:00.000Z"), []);
  assert.deepEqual(await readPassLog(join(logs, "missing"), "2026-10-28T00:00:00.000Z", "2026-10-31T00:00:00.000Z"), []);
  // The logs keep 14 days, so an older admission reads at most the 15 days up to the close.
  assert.deepEqual(await readPassLog(logs, "2026-01-01T00:00:00.000Z", "2026-11-14T00:00:00.000Z"), ["2026-10-31 one", "2026-10-31 two", ""]);
});

// The target of each fix (#197): a yada fix goes to YADA's repository with yada-lesson, a project fix to the audited repository, and a
// restart files neither again.
test("a report with a yada fix and a project fix files each in its repository once, also after a lost answer and a repeated pass", async (t) => {
  const targeted = { ...report, bottlenecks: [{ ...report.bottlenecks[0], fix: { ...report.bottlenecks[0].fix, target: "yada" } }, report.bottlenecks[1]] };
  const { pass, hub, files, identity } = await setup(t, { report: JSON.stringify(targeted) });
  // GitHub creates the yada fix's issue, but its answer is lost. The next pass finds it by its marker and files the project fix.
  hub.fail("CreateLabeledIssue", true);
  assert.equal((await pass()).results[0].outputs?.[0].result, "failed");
  assert.deepEqual(hub.issues.map((issue) => [issue.repository, issue.number, issue.labelIds]), [[yada, 201, ["L_agent:backlog", "L_bug", "L_yada-lesson"]]]);
  assert.ok(hub.issues[0].body.endsWith(`<!-- yada-audit-fix:v1 {"repository":"example/one","issue":5,"fix":"${hash(targeted.bottlenecks[0].fix)}"} -->`));
  assert.ok(hub.issues[0].body.includes("\n## Found in\n\nThe audit of example/one#5 by the Auditor run "));
  assert.deepEqual((await pass()).results, [{ ...identity, outputs: [{ write: "issue", result: "created", url: "https://github.test/issues/202" }] }]);
  assert.deepEqual(hub.issues.map((issue) => [issue.repository, issue.number, issue.labelIds]),
    [[yada, 201, ["L_agent:backlog", "L_bug", "L_yada-lesson"]], [repository, 202, ["L_agent:backlog", "L_enhancement"]]]);
  // Each pass reads the created issues of both repositories, the audited one first.
  assert.deepEqual(hub.reads, [repository, yada, repository, yada]);
  const done = await pass();
  assert.deepEqual(done.results[0].outputs?.map((output) => output.result), ["written", "posted"]);
  assert.deepEqual((await records(files.records))[0].fixes, ["example/yada#201", "example/one#202"]);
  assert.match(hub.comments[1].body, /\n- Fixes for the backlog: example\/yada#201, example\/one#202\.\n/);
  // A repeated pass files nothing again.
  assert.deepEqual(await pass(), { now, results: [], creation: null, unaudited: [5], unclosed: [] });
  assert.equal(hub.issues.length, 2);
  assert.equal(hub.comments.length, 2);
});
