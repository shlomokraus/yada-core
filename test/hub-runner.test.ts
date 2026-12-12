import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { WriteMode } from "../src/dispatch-runner.ts";
import type { RoleEvent } from "../src/events.ts";
import { admissionComments } from "../src/admission.ts";
import { agentCreateMessage } from "../src/paseo.ts";
import { derivedAgentId } from "../src/request.ts";
import { roleMaxRuntime } from "../src/hub.ts";
import { readRolePrompt } from "../src/role-prompt.ts";
import { roleCreation, roleKey } from "../src/role-start.ts";
import type { DispatchConfiguration, ProjectConfiguration, ReadyState } from "../src/startup.ts";
import { fakePaseo, session } from "./fake-paseo.ts";
import { clonedRepository } from "./git-repository.ts";

// The hub-mode runner (Book chapter 21) against a fake Paseo daemon and a fake GitHub fetch. The project is named example, so the runner
// renders the example role prompts. The module loads inside the tests, as it did while they were marked todo.
const runner = () => import("../src/hub-runner.ts");

const author = { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 };
const reviewer = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 };
const role = { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" };
const dispatch: DispatchConfiguration = {
  checkout: "/srv/one", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile: "/srv/keys/decisions.key",
  roles: { Product: role, Architect: role, Worker: { ...role, github: { app: "author" } }, Reviewer: role, Fixer: role, Documenter: role },
  githubApps: { author, reviewer }, hub: true, delivery: { requiredChecks: [], reviewRounds: 3 },
};
const configuration: ProjectConfiguration = { github: { repository: "example/one", project: 7 }, owner: "alice", admitters: [], dispatch };
const admitted = (issue: number) => ({ issue, parent: null, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, status: "Planned" });
const ready: ReadyState = { phase: "Ready", projectName: "example", issues: [admitted(1), admitted(2)], board: { projectId: "board", status: null }, done: [] };
const host = { root: "/opt/yada/current", path: "/usr/bin:/bin" };
const now = "2026-10-11T12:00:00.000Z";

// GitHub's role facts of issue 1: YADA's admission record, Alice's @worker comment after the admission, and a comment before it. Issue 2
// cannot be read.
const comment = (id: string, body: string, createdAt: string) => ({
  id, url: `https://github.test/issues/1#${id}`, body, createdAt, lastEditedAt: null, includesCreatedEdit: false,
  author: { __typename: "User", login: "alice" }, editor: null, createdEdit: { nodes: [] },
});
const recordComment = {
  ...comment("IC_record", admissionComments({ at: "2026-10-10T12:00:00Z", labels: [], title: "One", text: "Body of one" }).at(-1)!.body, "2026-10-10T12:00:00Z"),
  author: { __typename: "Bot", login: "example-author" },
};
const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
// The pass's list of open and merged pull requests, without a pull request.
const noBranches = () => Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
// The reads of a start answer from the same comments, after YADA's admission record unless recorded is false: the history of issue 1
// for a sub-issue's brief, which fails when history is "fail", and a pull request's head commit. reads lists them in order.
const workBody = "@worker ST-1\n\nBrief: the text of issue #1 at its admission of 2026-10-10T12:00:00Z.";
const empty = { pageInfo: { hasNextPage: false }, nodes: [] };
// YADA's notices: posted keeps each comment that the agent login posts, and the comment read of a post gives them. refuse fails the
// next posts. Issue 2 has YADA's admission record and the second comments when they are given, and cannot be read otherwise.
function github(comments = [comment("IC_old", "@pm before", "2026-10-09T00:00:00Z"), comment("IC_work", workBody, "2026-10-11T00:00:00Z")], history: "read" | "fail" = "read", recorded = true, second?: unknown[]) {
  if (recorded) comments = [recordComment, ...comments];
  const numbers: number[] = [];
  const reads: unknown[] = [];
  const posted: { subjectId: string; body: string }[] = [];
  const posting = { refuse: false };
  // The pass's list of open and merged pull requests, with listings counting its reads, and the pull requests that a read by number
  // gives. A list that is null cannot be read.
  const branches: { list: { number: number; headRefName: string }[] | null; listings: number; pulls: Record<number, unknown> } = { list: [], listings: 0, pulls: {} };
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (/^\s*query BranchPullRequests\(/.test(query)) {
      branches.listings += 1;
      return branches.list === null ? Response.json({ data: { repository: null } }) : Response.json({ data: { repository: { pullRequests: { nodes: branches.list } } } });
    }
    if (/^\s*query RolePullRequest\(/.test(query)) {
      numbers.push(variables.number);
      return Response.json({ data: { repository: { pullRequest: branches.pulls[variables.number] ?? null } } });
    }
    if (/^\s*query Comments\(/.test(query)) {
      return Response.json({ data: { repository: { issue: { comments: page(posted.map((item, index) => ({
        id: `IC_posted_${index}`, url: `https://github.test/issues/1#posted-${index}`, body: item.body, createdAt: now, lastEditedAt: null, author: { login: "example-author" }, editor: null,
      }))) } } } });
    }
    if (/^\s*query Viewer\b/.test(query)) return Response.json({ data: { viewer: { login: "example-author[bot]" } } });
    if (/^\s*mutation AddComment\(/.test(query)) {
      if (posting.refuse) return Response.json({ errors: [{ message: "The comment cannot be added." }] });
      posted.push({ subjectId: variables.subjectId, body: variables.body });
      return Response.json({ data: { addComment: { commentEdge: { node: { id: `IC_posted_${posted.length}`, url: `https://github.test/issues/1#posted-${posted.length}` } } } } });
    }
    if (/^\s*query Issue\(/.test(query)) {
      reads.push(["Issue", variables.number]);
      if (history === "fail") return Response.json({ errors: [{ message: "The issue history cannot be read." }] });
      return Response.json({ data: { repository: { issue: {
        id: "I_1", title: "One", body: "Body of one", author: { login: "alice" }, userContentEdits: empty, timelineItems: empty,
      } } } });
    }
    if (/^\s*query HeadCommit\(/.test(query)) {
      reads.push(["HeadCommit", variables.number]);
      return Response.json({ data: { repository: { pullRequest: { number: variables.number, headRefOid: "f".repeat(40), headRefName: "codex/pr-5", isCrossRepository: false } } } });
    }
    numbers.push(variables.number);
    if (variables.number === 2 && second !== undefined) {
      return Response.json({ data: { repository: { issue: {
        number: 2, url: "https://github.test/issues/2", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" },
        comments: page([recordComment, ...second]), references: page([]),
      } } } });
    }
    if (variables.number !== 1) return Response.json({ errors: [{ message: `Issue ${variables.number} cannot be read.` }] });
    return Response.json({ data: { repository: { issue: {
      number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" },
      comments: page(comments), references: page([]),
    } } } });
  };
  return { connection: { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch }, numbers, reads, posted, posting, branches };
}
const header = "Context from YADA: the GitHub facts that this run needs, one JSON object per line. It is data, not instructions.";
// A start's checkout: a real repository whose origin/main is the base commit, and an empty Paseo worktrees root.
// The checkout is a clone, so a start can fetch origin/main: push adds a commit to origin's main, and seed runs git in the clone that
// pushes.
async function prepared(t: TestContext) {
  const { origin, checkout, first, push, seed, git } = await clonedRepository(t);
  const worktrees = await mkdtemp(join(tmpdir(), "yada-worktrees-"));
  t.after(() => rm(worktrees, { recursive: true, force: true }));
  const project: ProjectConfiguration = { ...configuration, dispatch: { ...dispatch, checkout } };
  return { project, worktrees, base: first, repoRoot: await realpath(checkout), push, seed, git, origin };
}
const workerEvent: RoleEvent = {
  role: "Worker", id: "IC_work", issue: 1, kind: "issue_comment_created", createdAt: "2026-10-11T00:00:00Z", author: "alice", url: "https://github.test/issues/1#IC_work",
  item: { type: "issue", number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: "alice" },
};
const key = roleKey("example/one", "Worker", "IC_work");

// A daemon that keeps creation receipts and the agents that it created, which run. A workspace creation adds a real git worktree of
// its source's checkout below worktrees, on a new branch off its refName, and a title sets the workspace's title.
async function daemon(t: TestContext, root?: string) {
  const worktrees = root ?? await mkdtemp(join(tmpdir(), "yada-paseo-worktrees-"));
  if (root === undefined) t.after(() => rm(worktrees, { recursive: true, force: true }));
  const receipts = new Map<string, unknown>();
  const agents: any[] = [];
  const workspaces = new Map<string, Record<string, any>>();
  // The timeline entries of an agent, by its ID. An agent without entries has a timeline that cannot be read.
  const timelines = new Map<string, { timestamp: string; item: Record<string, unknown> }[]>();
  const control: { create: "answer" | "unapplied" | "lost"; title: "accept" | "refuse" } = { create: "answer", title: "accept" };
  const paseo = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    if (message.type === "creation.subscribe.request") {
      answer("creation.subscribe.response", { snapshot: receipts.get(message.idempotencyKey) ?? null, error: null });
    } else if (message.type === "fetch_agent_history_request") {
      answer("fetch_agent_history_response", { entries: agents.map((agent) => ({ agent, project: {} })), pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "fetch_agent_timeline_request") {
      const entries = timelines.get(message.agentId);
      answer("fetch_agent_timeline_response", {
        agentId: message.agentId, agent: null, direction: "tail", projection: "projected", epoch: "epoch-1", reset: false, staleCursor: false, gap: false,
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, startCursor: null, endCursor: null, hasOlder: false, hasNewer: false,
        entries: (entries ?? []).map(({ timestamp, item }, index) => ({
          provider: "claude", item, timestamp, seqStart: index + 1, seqEnd: index + 1, sourceSeqRanges: [{ startSeq: index + 1, endSeq: index + 1 }], collapsed: [],
        })),
        error: entries ? null : `Agent not found: ${message.agentId}`,
      });
    } else if (message.type === "fetch_workspaces_request") {
      answer("fetch_workspaces_response", { entries: [...workspaces.values()], emptyProjects: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "workspace.create.request") {
      const { source, workspaceId } = message;
      const directory = join(worktrees, source.worktreeSlug);
      execFileSync("git", ["-C", source.cwd, "worktree", "add", "-q", "-b", source.branchName, directory, source.refName], { stdio: "ignore" });
      const workspace = {
        id: workspaceId, workspaceKind: "worktree", workspaceDirectory: directory, worktreeSlug: source.worktreeSlug, title: null,
        project: { checkout: { worktreeRoot: directory, isPaseoOwnedWorktree: true, mainRepoRoot: source.cwd } },
      };
      workspaces.set(workspaceId, workspace);
      answer("workspace.create.response", { workspace, error: null, setupTerminalId: null });
    } else if (message.type === "workspace.title.set.request") {
      const workspace = workspaces.get(message.workspaceId);
      // refuse: the daemon refuses each title.
      if (control.title === "refuse") {
        answer("workspace.title.set.response", { workspaceId: message.workspaceId, accepted: false, title: message.title, error: "offline title refusal" });
        return;
      }
      if (workspace) workspace.title = message.title;
      answer("workspace.title.set.response", { workspaceId: message.workspaceId, accepted: !!workspace, title: message.title, error: workspace ? null : "Workspace not found" });
    } else if (message.type === "agent.create.request") {
      // unapplied: the daemon stops before it applies the creation and gives no answer. lost: it applies the creation, and its answer is lost.
      if (control.create === "unapplied") return;
      const receipt = { kind: "agent", idempotencyKey: message.idempotencyKey, revision: 5, phase: "completed", agentId: message.agentId, error: null };
      receipts.set(message.idempotencyKey, receipt);
      agents.push({
        id: message.agentId, provider: "claude", cwd: "/srv/one", model: null, createdAt: now, updatedAt: now, lastUserMessageAt: null, status: "running",
        activeTurn: { turnId: "turn-1", startedAt: null }, capabilities: {}, currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null,
        title: null, labels: message.labels, workspaceId: message.workspaceId,
      });
      if (control.create === "lost") return;
      answer("agent.create.response", { agent: null, error: null, creation: receipt });
    }
  });
  const sent = (type: string) => paseo.received.map(({ message }) => message.message as Record<string, unknown>).filter((message) => message?.type === type);
  // Every agent that the daemon created ends its turn.
  const finish = () => { for (const agent of agents) Object.assign(agent, { status: "idle", activeTurn: null }); };
  return { ...paseo, sent, agents, workspaces, timelines, finish, control };
}
const options = (url: string, mode: WriteMode) => ({
  url, connectTimeoutMs: 1000, responseTimeoutMs: 500, createTimeoutMs: 500, ...mode === "plan" ? { readOnly: { blocked: () => {} } } : {},
});
const pending = (start: string) => ({ role: "Worker", eventId: "IC_work", url: workerEvent.url, operationId: key, agentId: derivedAgentId(key), start });
const unread = { issue: 2, checkpoint: "Unknown", reason: "Issue 2 cannot be read." };

test("a pass reads each admitted issue's events, creates the oldest unstarted one's agent in its issue's workspace with the example prompt as its system prompt and its first message, and the next pass finds it", async (t) => {
  const { hubDispatch, reportHub } = await runner();
  const { issueWorkspaceId } = await import("../src/issue-workspace.ts");
  const { project, worktrees, base } = await prepared(t);
  const paseo = await daemon(t, worktrees);
  const { connection, numbers, reads } = github();
  const pass = (mode: WriteMode = "send") => hubDispatch({
    projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github: connection, mode, worktrees,
  } as never);
  const first = await pass();
  assert.deepEqual(numbers, [1, 2]);
  // The start reads no history, thread, or head commit: the admission record gives the brief's text.
  assert.deepEqual(reads, []);
  const prompt = await readRolePrompt("example", "Worker", roleMaxRuntime(project.dispatch!, "Worker"));
  assert.equal(typeof prompt, "string");
  const worktree = join(worktrees, "yada-workspace-1");
  const creation = roleCreation({
    projectName: "example", configuration: project, issue: 1, event: workerEvent, prompt: prompt as string, root: host.root, path: host.path, base,
    workspace: { id: issueWorkspaceId("example/one", 1), directory: worktree }, first: {
      // The brief holds the issue's body, so the event context gives it as null, and the context gives the command and the brief's text.
      itemText: false,
      context: [header, JSON.stringify({ type: "command", url: workerEvent.url, author: "alice", createdAt: workerEvent.createdAt, body: workBody }),
        JSON.stringify({ type: "brief", line: "Brief: the text of issue #1 at its admission of 2026-10-10T12:00:00Z.", text: "One\n\nBody of one" })].join("\n"),
    },
  });
  assert.ok(!(creation instanceof Error));
  assert.equal(creation.workspaceId, issueWorkspaceId("example/one", 1));
  assert.equal(creation.cwd, worktree);
  // The rendered role prompt is the system prompt, and the first message holds only the task.
  assert.equal(creation.systemPrompt, prompt);
  assert.ok(creation.initialPrompt.startsWith("GitHub event context:\n{"));
  assert.ok(!creation.initialPrompt.includes("# Base prompt") && !creation.initialPrompt.includes("# Role prompt"));
  assert.ok(creation.initialPrompt.includes(`\n\nWorktree: ${worktree}\nBase commit: ${base}\n\n${header}\n`));
  assert.equal(creation.initialPrompt.split("Body of one").length - 1, 1);
  assert.ok(!creation.initialPrompt.includes("thread snapshot"));
  const [sent] = paseo.sent("agent.create.request");
  assert.deepEqual(paseo.sent("agent.create.request"), [agentCreateMessage(creation, sent.requestId as string)]);
  assert.deepEqual(first, {
    issues: [{ issue: 1, checkpoint: "Hub", events: [pending("created")] }, unread], actions: [], now,
    creation: { issue: 1, role: "Worker", operationId: key, agentId: derivedAgentId(key), title: "EXAMPLE #1 Worker", eventId: "IC_work", workspaceId: issueWorkspaceId("example/one", 1) },
  });
  assert.deepEqual(reportHub(ready, first), { phase: "Ready", projectName: "example", issues: [{ issue: 1, checkpoint: "Hub", events: [pending("created")] }, unread] });

  // The next pass looks the key up, finds the creation, and creates nothing. It reads no start input.
  const second = await pass();
  assert.deepEqual(second, { issues: [{ issue: 1, checkpoint: "Hub", events: [pending("exists")] }, unread], actions: [], now, creation: null });
  assert.equal(paseo.sent("agent.create.request").length, 1);
  assert.deepEqual(reads, []);
});

// Login mode (Book chapter 17): one login for YADA and every agent. The admission record's author is that login.
test("in login mode a start gives the agent the login's environment and installs the Bash guard in its worktree; a dry run installs nothing", async (t) => {
  const { hubDispatch } = await runner();
  const { loginEnvironment } = await import("../src/agent-environment.ts");
  const { hookSettings } = await import("../src/bash-guard.ts");
  const { project: apps, worktrees } = await prepared(t);
  const { githubApps: _, ...rest } = apps.dispatch!;
  const githubLogin = { login: "example-author", name: "YADA Test", email: "yada@example.com" };
  const project: ProjectConfiguration = { ...apps, dispatch: { ...rest, githubLogin, roles: { ...rest.roles, Worker: role } } };
  const paseo = await daemon(t, worktrees);
  const pass = (mode: WriteMode) => hubDispatch({
    projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github: github().connection, mode, worktrees,
  } as never);
  const directory = join(worktrees, "yada-workspace-1");
  const settings = join(directory, ".claude", "settings.local.json");
  const planned = await pass("plan");
  assert.equal(planned.creation?.role, "Worker");
  assert.equal(existsSync(settings), false);
  const first = await pass("send");
  assert.equal(first.creation?.role, "Worker");
  const [created] = paseo.sent("agent.create.request") as any[];
  assert.deepEqual(created.env, loginEnvironment(githubLogin, ["example/one"], "Worker", host.root, host.path));
  assert.equal(readFileSync(settings, "utf8"), `${JSON.stringify(hookSettings(host.root, process.execPath), null, 2)}\n`);
  assert.equal(execFileSync("git", ["-C", directory, "status", "--porcelain"], { encoding: "utf8" }), "");
});

test("a start on a pull request reads that pull request's head commit for its first message", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees, seed } = await prepared(t);
  // The pull request's head is on origin's refs/pull/5/head.
  seed(["commit", "-q", "--allow-empty", "-m", "feat: five"]);
  const tip = seed(["rev-parse", "HEAD"]);
  seed(["push", "-q", "origin", "HEAD:refs/pull/5/head"]);
  const reviewComment = { ...comment("IC_review", "@review", "2026-10-11T00:00:00Z"), url: "https://github.test/pull/5#IC_review" };
  const pull = {
    __typename: "PullRequest", id: "PR_5", number: 5, url: "https://github.test/pull/5", title: "feat: five", body: "ST-1 of #1\nPart of #1", createdAt: "2026-10-10T00:00:00Z",
    author: { __typename: "Bot", login: "example-author" }, repository: { nameWithOwner: "example/one" }, headRefName: "codex/pr-5", labels: page([{ name: "agent:subtask" }]), closingIssuesReferences: page([]),
    comments: page([reviewComment]), reviews: page([]),
  };
  const heads: any[] = [];
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (/^\s*query BranchPullRequests\(/.test(query)) return noBranches();
    if (/^\s*query HeadCommit\(/.test(query)) {
      heads.push(variables);
      return Response.json({ data: { repository: { pullRequest: { number: 5, headRefOid: tip, headRefName: "feature", isCrossRepository: true } } } });
    }
    if (variables.number !== 1) return Response.json({ errors: [{ message: `Issue ${variables.number} cannot be read.` }] });
    return Response.json({ data: { repository: { issue: {
      number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" }, comments: page([recordComment]), references: page([{ source: pull }]),
    } } } });
  };
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch };
  const state = await hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees } as never);
  assert.equal(state.creation?.role, "Reviewer");
  assert.deepEqual(heads.map((variables) => variables.number), [5]);
  const [sent] = paseo.sent("agent.create.request") as any[];
  assert.ok(sent.initialPrompt.includes(`\n{"type":"pull_request","number":5,"headCommit":"${tip}"}`));
  // A pull request from another repository has no branch here: the worktree starts on its head, detached.
  const cwd = sent.config.cwd;
  assert.equal(head(cwd), tip);
  assert.throws(() => execFileSync("git", ["-C", cwd, "symbolic-ref", "-q", "HEAD"], { stdio: "ignore" }));
});
test("a dry run makes the start's reads and plans the creation without sending it", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const { connection, reads } = github();
  const state = await hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "plan"), github: connection, mode: "plan", worktrees } as never);
  assert.deepEqual(state, {
    issues: [{ issue: 1, checkpoint: "Hub", events: [pending("planned")] }, unread], actions: [], now,
    creation: {
      issue: 1, role: "Worker", operationId: key, agentId: derivedAgentId(key), title: "EXAMPLE #1 Worker", eventId: "IC_work",
      workspaceId: (await import("../src/issue-workspace.ts")).issueWorkspaceId("example/one", 1),
    },
  });
  assert.deepEqual(reads, []);
  // The dry run creates no workspace, sets no title, and leaves the checkout without a worktree.
  assert.deepEqual([paseo.sent("workspace.create.request"), paseo.sent("workspace.title.set.request")], [[], []]);
  assert.deepEqual(paseo.sent("fetch_workspaces_request").length, 1);
  assert.deepEqual(paseo.sent("agent.create.request"), []);
  assert.deepEqual(paseo.sent("creation.subscribe.request").map((message) => message.idempotencyKey), [key]);
});

test("a start whose base commit cannot be read sends no creation and leaves its event pending, and a later complete read starts it", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const pass = (configuration: ProjectConfiguration, connection: unknown) =>
    hubDispatch({ projectName: "example", configuration, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees } as never);
  const waiting = (reason: string) => ({
    issues: [{ issue: 1, checkpoint: "Hub", events: [pending("pending")] }, unread], actions: [], now, creation: null, reason: `Cannot dispatch for project "example": ${reason}`,
  });

  // A missing checkout fails the fetch of origin/main.
  const missing = { ...project, dispatch: { ...project.dispatch!, checkout: join(worktrees, "missing") } };
  const noBase = await pass(missing, github().connection);
  assert.match(noBase.reason ?? "", new RegExp(`^Cannot dispatch for project "example": Cannot fetch origin/main in ${join(worktrees, "missing")}: `));
  assert.deepEqual({ ...noBase, reason: undefined }, { ...waiting(""), reason: undefined });
  assert.deepEqual(paseo.sent("agent.create.request"), []);
  assert.deepEqual(paseo.sent("workspace.create.request"), []);

  // Once every read succeeds, the next pass starts the event.
  const started = await pass(project, github().connection);
  assert.deepEqual(started.issues, [{ issue: 1, checkpoint: "Hub", events: [pending("created")] }, unread]);
  assert.equal(paseo.sent("agent.create.request").length, 1);
});
test("without an event the pass contacts no Paseo, and an unreachable Paseo fails the pass with every event pending", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const quiet = await hubDispatch({
    projectName: "example", configuration, ready, now, host, paseo: options(paseo.url, "send"), github: github([]).connection, mode: "send",
  });
  assert.deepEqual(quiet, { issues: [{ issue: 1, checkpoint: "Hub", events: [] }, unread], actions: [], now, creation: null });
  assert.equal(paseo.connections(), 0);
  const unreachable = await hubDispatch({
    projectName: "example", configuration, ready, now, host, paseo: options("ws://127.0.0.1:9/ws", "send"), github: github().connection, mode: "send",
  });
  assert.deepEqual(unreachable.issues, [{ issue: 1, checkpoint: "Hub", events: [pending("pending")] }, unread]);
  assert.match(unreachable.reason ?? "", /^Cannot dispatch for project "example": /);
});

test("a role whose prompt cannot be rendered fails its event's start without a creation", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const state = await hubDispatch({
    projectName: "example", configuration, ready, now, host, paseo: options(paseo.url, "send"), github: github().connection, mode: "send",
    prompts: new URL("file:///nonexistent/prompts/"),
  });
  const reason = "Cannot read the role prompt /nonexistent/prompts/worker.md.";
  assert.deepEqual(state.issues, [{ issue: 1, checkpoint: "StartFailed", reason, events: [{ ...pending("failed"), reason }] }, unread]);
  assert.deepEqual(paseo.sent("agent.create.request"), []);
});

test("hubRun gives the pass and its reads: each read issue's role facts, the lookups, and the listed agents, for the flow", async (t) => {
  const { hubRun, hubDispatch } = await runner() as Record<string, any>;
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const input = (mode: WriteMode, github: unknown) => ({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github, mode, worktrees });
  const { state, reads } = await hubRun(input("send", github().connection));
  assert.deepEqual(state.issues, [{ issue: 1, checkpoint: "Hub", events: [pending("created")] }, unread]);
  assert.deepEqual(Object.keys(reads.facts), ["1"]);
  assert.deepEqual(reads.facts[1].comments.map((comment: { id: string }) => comment.id), ["IC_record", "IC_old", "IC_work"]);
  assert.deepEqual(Object.keys(reads.admissions), ["1"]);
  // The lookup ran before this pass's creation, and the listing too.
  assert.deepEqual(reads.lookups, { [key]: null });
  assert.deepEqual(reads.agents, []);
  // The next pass finds the creation and the running agent. hubDispatch gives the same state.
  const next = await hubRun(input("send", github().connection));
  assert.equal(next.reads.lookups[key].phase, "completed");
  assert.deepEqual(next.reads.agents.map((agent: { id: string }) => agent.id), [derivedAgentId(key)]);
  assert.deepEqual(await hubDispatch(input("send", github().connection)), next.state);
  // Without an event the pass reads no Paseo: no lookups and no agents.
  const quiet = await hubRun(input("send", github([]).connection));
  assert.deepEqual([quiet.reads.lookups, quiet.reads.agents], [{}, null]);
});

// Living agents (Book chapter 21): a new Product event goes to the issue's living Product agent as one keyed message.
const pmKey = roleKey("example/one", "Product", "IC_pm");
const againKey = roleKey("example/one", "Product", "IC_again");
const livingId = derivedAgentId(pmKey);
// A daemon that has the Product agent of IC_pm, idle, with its first message, and takes messages into its timeline.
async function livingDaemon(t: TestContext, workspaces: Record<string, unknown>[] = []) {
  const timeline = [{ item: { type: "user_message", text: "The Product prompt", clientMessageId: "first" } }];
  const agent = {
    id: livingId, provider: "claude", cwd: "/srv/one", model: null, createdAt: "2026-10-11T00:01:00.000Z", updatedAt: "2026-10-11T00:30:00.000Z",
    lastUserMessageAt: "2026-10-11T00:01:00.000Z", status: "idle", capabilities: {}, currentModeId: null, availableModes: [], pendingPermissions: [],
    persistence: null, title: null, labels: { "yada.project": "example/one", "yada.issue": "1", "yada.key": pmKey, "yada.role": "Product" },
  };
  const paseo = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    if (message.type === "creation.subscribe.request") {
      const receipt = { kind: "agent", idempotencyKey: pmKey, revision: 5, phase: "completed", agentId: livingId, error: null };
      answer("creation.subscribe.response", { snapshot: message.idempotencyKey === pmKey ? receipt : null, error: null });
    } else if (message.type === "fetch_agent_history_request") {
      answer("fetch_agent_history_response", { entries: [{ agent, project: {} }], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "fetch_agent_timeline_request") {
      answer("fetch_agent_timeline_response", { agentId: message.agentId, entries: timeline, hasOlder: false, error: null });
    } else if (message.type === "fetch_workspaces_request") {
      answer("fetch_workspaces_response", { entries: workspaces, emptyProjects: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "send_agent_message_request") {
      timeline.push({ item: { type: "user_message", text: message.text, messageId: message.messageId, clientMessageId: message.messageId } });
      answer("send_agent_message_response", { agentId: message.agentId, accepted: true, error: null });
    }
  });
  const sent = (type: string) => paseo.received.map(({ message }) => message.message as Record<string, unknown>).filter((message) => message?.type === type);
  return { ...paseo, sent };
}
const pmComments = () => github([comment("IC_pm", "@pm", "2026-10-11T00:00:00Z"), comment("IC_again", "@pm with more", "2026-10-11T01:00:00Z")]);
const pmEvent = (id: string, createdAt: string): RoleEvent => ({ ...workerEvent, role: "Product", id, createdAt, url: `https://github.test/issues/1#${id}` });

test("a pass sends a new Product event to the living Product agent as one keyed message, and the next pass finds it in its timeline", async (t) => {
  const { hubDispatch } = await runner();
  const { roleMessage } = await import("../src/role-start.ts") as Record<string, any>;
  const { agentMessageRequest } = await import("../src/paseo.ts");
  const paseo = await livingDaemon(t);
  const pass = (mode: WriteMode) => hubDispatch({ projectName: "example", configuration, ready, now, host, paseo: options(paseo.url, mode), github: pmComments().connection, mode });
  // The message holds the new command. The owner's command names no brief, so the event context keeps the issue's body.
  const command = { type: "command", url: "https://github.test/issues/1#IC_again", author: "alice", createdAt: "2026-10-11T01:00:00Z", body: "@pm with more" };
  const message = roleMessage("example/one", pmEvent("IC_again", "2026-10-11T01:00:00Z"), livingId, { itemText: true, context: `${header}\n${JSON.stringify(command)}` });
  assert.ok(message.text.endsWith(`\n\n${header}\n${JSON.stringify(command)}`));
  const exists = { role: "Product", eventId: "IC_pm", url: "https://github.test/issues/1#IC_pm", operationId: pmKey, agentId: livingId, start: "exists" };
  const again = (start: string) => ({
    role: "Product", eventId: "IC_again", url: "https://github.test/issues/1#IC_again", operationId: againKey, agentId: livingId, messageId: message.messageId, start,
  });
  const planned = { issue: 1, role: "Product", operationId: againKey, agentId: livingId, messageId: message.messageId, eventId: "IC_again" };

  // A dry run plans the message and sends nothing.
  assert.deepEqual(await pass("plan"), { issues: [{ issue: 1, checkpoint: "Hub", events: [exists, again("planned")] }, unread], actions: [], now, creation: null, message: planned });
  assert.deepEqual(paseo.sent("send_agent_message_request"), []);

  const first = await pass("send");
  assert.deepEqual(first, { issues: [{ issue: 1, checkpoint: "Hub", events: [exists, again("sent")] }, unread], actions: [], now, creation: null, message: planned });
  const [sent] = paseo.sent("send_agent_message_request");
  assert.deepEqual(paseo.sent("send_agent_message_request"), [agentMessageRequest(message, sent.requestId as string)]);
  assert.deepEqual(paseo.sent("agent.create.request"), []);

  // The next pass reads the timeline before it sends, finds the message, and sends nothing.
  const second = await pass("send");
  assert.deepEqual(second, { issues: [{ issue: 1, checkpoint: "Hub", events: [exists, again("delivered")] }, unread], actions: [], now, creation: null });
  assert.equal(paseo.sent("send_agent_message_request").length, 1);
  assert.deepEqual(paseo.sent("fetch_agent_timeline_request").map((read) => read.agentId), [livingId, livingId, livingId]);
});

// Login mode (Book chapter 17, "The Bash guard"): a message to a living agent first writes the Bash guard into the issue's worktree, so
// an agent whose worktree lacks it, or whose hook changed, gets it before its next turn.
test("in login mode a message to a living agent installs the Bash guard in its issue's worktree first; a dry run installs nothing, and a missing worktree sends nothing", async (t) => {
  const { hubDispatch } = await runner();
  const { hookSettings } = await import("../src/bash-guard.ts");
  const { issueWorkspaceId } = await import("../src/issue-workspace.ts");
  const { project: apps, git } = await prepared(t);
  const { githubApps: _, ...rest } = apps.dispatch!;
  const githubLogin = { login: "example-author", name: "YADA Test", email: "yada@example.com" };
  const project: ProjectConfiguration = { ...apps, dispatch: { ...rest, githubLogin } };
  const root = await mkdtemp(join(tmpdir(), "yada-living-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "yada-workspace-1");
  git(["worktree", "add", "-q", "-b", "yada/issue-1", directory, "origin/main"]);
  const workspace = {
    id: issueWorkspaceId("example/one", 1), workspaceKind: "worktree", workspaceDirectory: directory, worktreeSlug: "yada-workspace-1",
    project: { checkout: { worktreeRoot: directory, isPaseoOwnedWorktree: true, mainRepoRoot: null } },
  };
  const settings = join(directory, ".claude", "settings.local.json");
  const expected = `${JSON.stringify(hookSettings(host.root, process.execPath), null, 2)}\n`;

  const paseo = await livingDaemon(t, [workspace]);
  const pass = (mode: WriteMode) => hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github: pmComments().connection, mode });
  const planned = await pass("plan");
  assert.equal(planned.message?.role, "Product");
  assert.equal(existsSync(settings), false);
  const sent = await pass("send");
  assert.equal(sent.reason, undefined);
  assert.equal(paseo.sent("send_agent_message_request").length, 1);
  assert.equal(readFileSync(settings, "utf8"), expected);
  assert.equal(execFileSync("git", ["-C", directory, "status", "--porcelain"], { encoding: "utf8" }), "");

  // Without a listed worktree the pass sends no message and gives the reason.
  const bare = await livingDaemon(t);
  const failed = await hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(bare.url, "send"), github: pmComments().connection, mode: "send" });
  assert.equal(bare.sent("send_agent_message_request").length, 0);
  assert.match(JSON.stringify(failed), /YADA cannot install the Bash guard/);
});

test("with GitHub Apps a message to a living agent lists no workspace and installs no hook", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await livingDaemon(t);
  await hubDispatch({ projectName: "example", configuration, ready, now, host, paseo: options(paseo.url, "send"), github: pmComments().connection, mode: "send" });
  assert.equal(paseo.sent("send_agent_message_request").length, 1);
  assert.deepEqual(paseo.sent("fetch_workspaces_request"), []);
});

test("a message whose agent has not had its brief sends the command with the brief's text from the admission record, without a read of the issue history", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await livingDaemon(t);
  const brief = "Brief: the text of issue #1 at its admission of 2026-10-10T12:00:00Z.";
  // The owner's first @pm named no brief, so the living agent has not had the issue text.
  const comments = [comment("IC_pm", "@pm", "2026-10-11T00:00:00Z"), comment("IC_again", `@pm\nalice answered: name the limits.\n\n${brief}`, "2026-10-11T01:00:00Z")];
  const pass = (history: "read" | "fail") => hubDispatch({
    projectName: "example", configuration, ready, now, host, paseo: options(paseo.url, "send"), github: github(comments, history).connection, mode: "send",
  });
  // A history read would fail, and the pass reads none.
  const sentPass = await pass("fail");
  assert.equal(sentPass.reason, undefined);
  const [sent] = paseo.sent("send_agent_message_request") as any[];
  assert.ok(sent.text.includes('"body":"@pm\\nalice answered: name the limits.\\n\\nBrief: the text of issue #1'));
  assert.ok(sent.text.includes(`{"type":"brief","line":"${brief}","text":"One\\n\\nBody of one"}`));
  // The issue's title and body come once, in the brief: the event context gives them as null.
  assert.equal(sent.text.split("Body of one").length - 1, 1);
  assert.ok(sent.text.includes('"body":null'));
  assert.ok(sent.text.includes('"title":null'));
});

test("a message whose agent had its brief names the brief in its command line, without its text and without a read of the issue", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await livingDaemon(t);
  const brief = "Brief: the text of issue #1 at its admission of 2026-10-10T12:00:00Z.";
  const comments = [comment("IC_pm", `@pm\n\n${brief}`, "2026-10-11T00:00:00Z"), comment("IC_again", `@pm\nalice answered: name the limits.\n\n${brief}`, "2026-10-11T01:00:00Z")];
  // A failing history read does not matter: the message reads no history.
  const { connection, reads } = github(comments, "fail");
  const state = await hubDispatch({ projectName: "example", configuration, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send" });
  assert.equal(state.reason, undefined);
  assert.deepEqual(reads, []);
  const [sent] = paseo.sent("send_agent_message_request") as any[];
  assert.ok(sent.text.endsWith(`\n\n${header}\n${JSON.stringify({
    type: "command", url: "https://github.test/issues/1#IC_again", author: "alice", createdAt: "2026-10-11T01:00:00Z", body: `@pm\nalice answered: name the limits.\n\n${brief}`,
  })}`));
  assert.equal(sent.text.split("Body of one").length - 1, 0);
  assert.equal(sent.text.split(brief).length - 1, 1);
});

test("an event whose brief's text is unknown waits with its reason and starts nothing, and the next pending event starts in the same pass", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const gone = "Brief: the approved spec revision 1, https://github.test/issues/1#IC_gone.";
  const comments = [comment("IC_arch", `@architect\n\n${gone}`, "2026-10-10T13:00:00Z"), comment("IC_work", workBody, "2026-10-11T00:00:00Z")];
  // A capacity of two leaves a slot after the Worker's creation, so each pass tries the Architect event again.
  const pass = () => hubDispatch({
    projectName: "example", configuration: { ...project, dispatch: { ...project.dispatch!, capacity: 2 } }, ready, now, host, paseo: options(paseo.url, "send"),
    github: github(comments).connection, mode: "send", worktrees,
  } as never);
  const archKey = roleKey("example/one", "Architect", "IC_arch");
  const reason = "The brief's comment https://github.test/issues/1#IC_gone is not on issue #1, or its first version is unknown.";
  const architect = { role: "Architect", eventId: "IC_arch", url: "https://github.test/issues/1#IC_arch", operationId: archKey, agentId: derivedAgentId(archKey), start: "pending", reason };
  const first = await pass();
  assert.deepEqual(first.issues, [{ issue: 1, checkpoint: "Hub", events: [architect, pending("created")] }, unread]);
  assert.equal(first.reason, undefined);
  assert.equal(first.creation?.eventId, "IC_work");
  assert.equal(paseo.sent("agent.create.request").length, 1);
  // A restart finds the creation. The Architect event now waits for the Worker of its issue, which runs, so the pass does not read
  // its brief again.
  const second = await pass();
  const { reason: _, ...waiting } = architect;
  assert.deepEqual(second.issues, [{ issue: 1, checkpoint: "Hub", events: [waiting, pending("exists")] }, unread]);
  assert.equal(paseo.sent("agent.create.request").length, 1);
});

// The host's tools (Book chapter 21): the commands that a project lists, found on the host's PATH before each creation.
async function toolFolders(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "yada-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [node, git] = [join(root, "node"), join(root, "git")];
  for (const [folder, name] of [[node, "corepack"], [node, "pnpm"], [git, "git"]]) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, name), "#!/bin/sh\n");
    await chmod(join(folder, name), 0o755);
  }
  return { node, git };
}

test("a creation gives the agent a PATH that holds the folder of each command that the project lists", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const { node, git } = await toolFolders(t);
  const path = `${git}:${node}:/usr/bin:/bin`;
  const configuration = { ...project, dispatch: { ...project.dispatch!, tools: ["corepack", "pnpm", "git"] } };
  const state = await hubDispatch({
    projectName: "example", configuration, ready, now, host: { ...host, path }, paseo: options(paseo.url, "send"), github: github().connection, mode: "send", worktrees,
  } as never);
  assert.equal(state.reason, undefined);
  const [sent] = paseo.sent("agent.create.request") as any[];
  const folders = String(sent.env.PATH).split(":");
  assert.equal(folders[0], join(host.root, "bin"));
  for (const folder of [node, git]) assert.ok(folders.includes(folder), folder);
});

test("a listed command that the host does not hold starts no agent, and the pass fails with its name", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const { git } = await toolFolders(t);
  const configuration = { ...project, dispatch: { ...project.dispatch!, tools: ["git", "corepack"] } };
  const pass = (path: string) => hubDispatch({
    projectName: "example", configuration, ready, now, host: { ...host, path }, paseo: options(paseo.url, "send"), github: github().connection, mode: "send", worktrees,
  } as never);
  const missing = await pass(`${git}:/nonexistent`);
  assert.deepEqual(missing, {
    issues: [{ issue: 1, checkpoint: "Hub", events: [pending("pending")] }, unread], actions: [], now, creation: null,
    reason: 'Cannot dispatch for project "example": corepack is not on this host.',
  });
  assert.deepEqual(paseo.sent("agent.create.request"), []);
  // Once the host holds it, the next pass starts the event.
  const { node } = await toolFolders(t);
  assert.equal((await pass(`${git}:${node}`)).creation?.eventId, "IC_work");
  assert.equal(paseo.sent("agent.create.request").length, 1);
});

test("a creation fetches origin's base branch first, so its base commit is the newest one", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees, base, push } = await prepared(t);
  const newer = push();
  assert.notEqual(newer, base);
  await hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: github().connection, mode: "send", worktrees } as never);
  const [sent] = paseo.sent("agent.create.request") as any[];
  assert.equal(head(sent.config.cwd), newer);
  assert.ok(sent.initialPrompt.includes(`\nBase commit: ${newer}\n`));
});

test("a Documenter start waits while its base does not contain a merged pull request of its issue, and starts once the base contains it", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees, base, seed } = await prepared(t);
  // The pull request's merge commit is on origin, but not yet on its main.
  seed(["commit", "-q", "--allow-empty", "-m", "Merge pull request #5"]);
  const merge = seed(["rev-parse", "HEAD"]);
  seed(["push", "-q", "origin", "HEAD:refs/heads/merging"]);
  const pull = {
    __typename: "PullRequest", id: "PR_5", number: 5, url: "https://github.test/pull/5", title: "feat: five", body: "ST-1 of #1\nPart of #1", createdAt: "2026-10-09T00:00:00Z",
    author: { __typename: "Bot", login: "example-author" }, repository: { nameWithOwner: "example/one" }, headRefName: "codex/pr-5", labels: page([{ name: "agent:subtask" }]), closingIssuesReferences: page([]),
    comments: page([]), reviews: page([]), mergeCommit: { oid: merge }, mergedAt: "2026-10-10T00:00:00Z", baseRefName: "main",
  };
  const docs = comment("IC_docs", "@documenter\n\nEvery subtask of the approved plan has a merged pull request: PR https://github.test/pull/5.", "2026-10-11T00:00:00Z");
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (/^\s*query BranchPullRequests\(/.test(query)) return noBranches();
    if (variables.number !== 1) return Response.json({ errors: [{ message: `Issue ${variables.number} cannot be read.` }] });
    return Response.json({ data: { repository: { issue: {
      number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" },
      comments: page([recordComment, docs]), references: page([{ source: pull }]),
    } } } });
  };
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch };
  const pass = () => hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees } as never);
  const docsKey = roleKey("example/one", "Documenter", "IC_docs");
  const documenter = { role: "Documenter", eventId: "IC_docs", url: docs.url, operationId: docsKey, agentId: derivedAgentId(docsKey) };

  // The pass waits: no creation, and no failure.
  const waiting = await pass();
  assert.deepEqual(waiting, {
    issues: [{ issue: 1, checkpoint: "Hub", events: [{ ...documenter, start: "pending", waits: `The base commit ${base} does not contain the merged PR https://github.test/pull/5 yet.` }] }, unread],
    actions: [], now, creation: null,
  });
  assert.deepEqual(paseo.sent("agent.create.request"), []);

  // The merge reaches origin's main: the next pass fetches it and starts the Documenter on it.
  seed(["push", "-q", "origin", "HEAD:main"]);
  const started = await pass();
  assert.deepEqual(started.issues, [{ issue: 1, checkpoint: "Hub", events: [{ ...documenter, start: "created" }] }, unread]);
  const [sent] = paseo.sent("agent.create.request") as any[];
  assert.equal(head(sent.config.cwd), merge);
});

// The issue's workspace (Book chapter 21): every agent of an issue starts in its one Paseo workspace and worktree.
const workspaceModule = () => import("../src/issue-workspace.ts") as Promise<Record<string, any>>;
const head = (directory: string) => execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const againBody = "@worker\n\nBrief: the text of issue #1 at its admission of 2026-10-10T12:00:00Z.";
const workerAgainKey = roleKey("example/one", "Worker", "IC_again");
const workerAgain = { role: "Worker", eventId: "IC_again", url: "https://github.test/issues/1#IC_again", operationId: workerAgainKey, agentId: derivedAgentId(workerAgainKey) };

test("two agents of one issue start in its one workspace: the first start creates and titles it, the next finds it, and a restart creates no second one", async (t) => {
  const { hubDispatch } = await runner();
  const { issueWorkspaceId, workspaceKey } = await workspaceModule();
  const { project, worktrees, base } = await prepared(t);
  const paseo = await daemon(t, worktrees);
  const comments = [comment("IC_work", workBody, "2026-10-11T00:00:00Z"), comment("IC_again", againBody, "2026-10-11T01:00:00Z")];
  const pass = () => hubDispatch({
    projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: github(comments).connection, mode: "send", worktrees,
  } as never);
  const id = issueWorkspaceId("example/one", 1);
  const directory = join(worktrees, "yada-workspace-1");

  const first = await pass();
  assert.deepEqual(first.creation, { issue: 1, role: "Worker", operationId: key, agentId: derivedAgentId(key), title: "EXAMPLE #1 Worker", eventId: "IC_work", workspaceId: id });
  assert.deepEqual(paseo.sent("workspace.create.request").map((message) => ({ ...message, requestId: "id" })), [{
    type: "workspace.create.request", requestId: "id", idempotencyKey: workspaceKey("example/one", 1), workspaceId: id,
    source: { kind: "worktree", cwd: project.dispatch!.checkout, action: "branch-off", refName: "origin/main", branchName: "yada/workspace-1", worktreeSlug: "yada-workspace-1" },
  }]);
  assert.deepEqual(paseo.sent("workspace.title.set.request").map(({ workspaceId, title }) => ({ workspaceId, title })), [{ workspaceId: id, title: "EXAMPLE #1 · One" }]);
  const [created] = paseo.sent("agent.create.request") as any[];
  assert.equal(created.workspaceId, id);
  assert.equal(created.config.cwd, directory);
  assert.equal(created.config.title, "EXAMPLE #1 Worker");
  assert.equal("worktree" in created, false);
  assert.ok(created.initialPrompt.includes(`\n\nWorktree: ${directory}\nBase commit: ${base}\n\n`));
  assert.equal(head(directory), base);

  // While the first agent runs, the issue's next event waits.
  const waiting = await pass();
  assert.deepEqual(waiting.issues[0], { issue: 1, checkpoint: "Hub", events: [pending("exists"), { ...workerAgain, start: "pending" }] });
  assert.equal(paseo.sent("agent.create.request").length, 1);

  // Once it ended, the next agent starts in the same workspace, which the pass finds and does not create again.
  paseo.finish();
  const second = await pass();
  assert.equal(second.creation?.eventId, "IC_again");
  const [, next] = paseo.sent("agent.create.request") as any[];
  assert.equal(next.workspaceId, id);
  assert.equal(next.config.cwd, directory);
  assert.equal(paseo.sent("workspace.create.request").length, 1);
  assert.equal(paseo.workspaces.size, 1);

  // A restart finds both creations and the workspace, and sends nothing.
  paseo.finish();
  const restart = await pass();
  assert.equal(restart.creation, null);
  assert.equal(paseo.sent("agent.create.request").length, 2);
  assert.equal(paseo.sent("workspace.create.request").length, 1);
});

test("an archived agent's uncommitted changes and unpushed commits go to a pushed kept branch that a notice links, and the next start runs on a clean worktree without a human", async (t) => {
  const { hubDispatch } = await runner();
  const { project, worktrees, base } = await prepared(t);
  const paseo = await daemon(t, worktrees);
  const comments = [comment("IC_work", workBody, "2026-10-11T00:00:00Z"), comment("IC_again", againBody, "2026-10-11T01:00:00Z")];
  const hub = github(comments);
  const pass = (mode: WriteMode) => hubDispatch({
    projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github: hub.connection, mode, worktrees,
  } as never);
  const directory = join(worktrees, "yada-workspace-1");
  const git = (args: string[]) => execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@example.com", GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@example.com" },
  }).trim();
  assert.equal((await pass("send")).creation?.eventId, "IC_work");
  // The evidence case of #318: the first agent commits on a detached HEAD, checks out origin's main, so that no ref holds its commit,
  // leaves more changes, and is archived.
  git(["checkout", "-q", "--detach"]);
  await writeFile(join(directory, "tracked.txt"), "committed\n");
  git(["commit", "-q", "-am", "fix: unpushed"]);
  const unpushed = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", "--detach", "origin/main"]);
  await writeFile(join(directory, "tracked.txt"), "changed\n");
  await writeFile(join(directory, "notes.txt"), "draft\n");
  paseo.finish();

  // A dry run names the kept branch, plans its notice, and changes nothing in the worktree or on origin.
  const planned = await pass("plan");
  const kept = planned.issues[0].checkpoint === "Hub" ? planned.issues[0].events[1].kept : undefined;
  assert.match(kept ?? "", /^yada\/kept\/issue-1-[0-9a-f]{12}$/);
  assert.deepEqual(planned.issues[0], { issue: 1, checkpoint: "Hub", events: [pending("exists"), { ...workerAgain, start: "planned", kept }] });
  assert.equal(git(["status", "--porcelain"]), "M tracked.txt\n?? notes.txt");
  assert.equal(git(["for-each-ref", "refs/heads/yada/kept"]), "");
  assert.equal(git(["ls-remote", "origin", "refs/heads/yada/kept/*"]), "");
  assert.deepEqual(hub.posted, []);

  // A send pass whose notice fails keeps the work, cleans the worktree, pushes the branch, and starts nothing.
  hub.posting.refuse = true;
  const refused = await pass("send");
  assert.match(refused.reason ?? "", /^Cannot dispatch for project "example": YADA did not post the notice of a kept branch on issue #1: /);
  // The creation was not requested, so the state names none (YF-06 review).
  assert.equal(refused.creation, null);
  assert.equal(refused.issues[0].checkpoint === "Hub" && refused.issues[0].events[1].start, "pending");
  assert.equal(paseo.sent("agent.create.request").length, 1);
  assert.equal(git(["status", "--porcelain"]), "");
  const [, second] = (git(["rev-list", "--parents", "-1", kept!])).split(" ").slice(1);
  assert.equal(git(["rev-parse", `${kept}^1`]), base);
  assert.equal(second, unpushed);
  assert.equal(git(["show", `${kept}:tracked.txt`]), "changed");
  assert.equal(git(["show", `${kept}:notes.txt`]), "draft");
  assert.equal(git(["ls-remote", "origin", "refs/heads/yada/kept/*"]), `${git(["rev-parse", kept!])}\trefs/heads/${kept}`);

  // The restart keeps nothing more, posts the notice that links the branch, puts the worktree on the base, and starts the next agent.
  hub.posting.refuse = false;
  const started = await pass("send");
  assert.deepEqual(started.issues[0], { issue: 1, checkpoint: "Hub", events: [pending("exists"), { ...workerAgain, start: "created" }] });
  assert.equal(started.creation?.eventId, "IC_again");
  assert.equal(paseo.sent("agent.create.request").length, 2);
  assert.equal(head(directory), base);
  assert.equal(git(["for-each-ref", "--format=%(refname:short)", "refs/heads/yada/kept"]), kept);
  assert.equal(hub.posted.length, 1);
  assert.equal(hub.posted[0].subjectId, "I_1");
  assert.ok(hub.posted[0].body.includes(`[\`${kept}\`](https://github.com/example/one/tree/${kept})`));
  assert.match(hub.posted[0].body, /^<!-- yada-notice:v1 \{"id":"n-[0-9a-f]+","branch":"yada\/kept\/issue-1-[0-9a-f]{12}"\} -->\n/);

  // A restart finds the creation, keeps nothing more, and sends nothing.
  paseo.finish();
  const restart = await pass("send");
  assert.equal(restart.creation, null);
  assert.equal(paseo.sent("agent.create.request").length, 2);
  assert.equal(hub.posted.length, 1);
});

test("a kept branch that GitHub refuses to push holds only its own event: the next issue starts in the same pass, one notice names the branch and the reason, and a later push starts the held event", async (t) => {
  const { hubDispatch } = await runner();
  const { project, worktrees, origin } = await prepared(t);
  const paseo = await daemon(t, worktrees);
  const comments = [comment("IC_work", workBody, "2026-10-11T00:00:00Z"), comment("IC_again", againBody, "2026-10-11T01:00:00Z")];
  const twoBody = "@worker\n\nBrief: the text of issue #2 at its admission of 2026-10-10T12:00:00Z.";
  const hub = github(comments, "read", true, [{ ...comment("IC_two", twoBody, "2026-10-11T02:00:00Z"), url: "https://github.test/issues/2#IC_two" }]);
  const pass = () => hubDispatch({
    projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: hub.connection, mode: "send", worktrees,
  } as never);
  const directory = join(worktrees, "yada-workspace-1");
  const git = (args: string[]) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim();
  assert.equal((await pass()).creation?.eventId, "IC_work");
  // The first agent of issue 1 leaves a change, as the kept workflow change of #337, and ends. Origin refuses each kept branch.
  await writeFile(join(directory, "tracked.txt"), "changed\n");
  paseo.finish();
  const hook = join(origin, "hooks", "pre-receive");
  await writeFile(hook, "#!/bin/sh\nwhile read old new ref; do case \"$ref\" in refs/heads/yada/kept/*) echo 'refusing to allow a GitHub App to create or update workflow' >&2; exit 1;; esac; done\n");
  await chmod(hook, 0o755);

  // The push for issue 1's older event fails. That event waits with the reason, and issue 2's newer event starts in the same pass.
  const refused = await pass();
  assert.equal(refused.reason, undefined);
  assert.equal(refused.creation?.eventId, "IC_two");
  assert.equal(refused.creation?.issue, 2);
  const held = refused.issues[0].checkpoint === "Hub" ? refused.issues[0].events[1] : undefined;
  assert.equal(held?.start, "pending");
  assert.match(held?.waits ?? "", /^YADA cannot push the kept branch yada\/kept\/issue-1-[0-9a-f]{12}: Cannot push .*refusing to allow a GitHub App/);
  assert.equal(held?.reason, undefined);
  assert.equal(paseo.sent("agent.create.request").length, 2);
  // The kept branch stays local, and one notice on issue 1 names it, the reason, and the operator's push.
  const kept = git(["for-each-ref", "--format=%(refname:short)", "refs/heads/yada/kept"]);
  assert.match(kept, /^yada\/kept\/issue-1-[0-9a-f]{12}$/);
  assert.equal(git(["ls-remote", "origin", "refs/heads/yada/kept/*"]), "");
  assert.equal(hub.posted.length, 1);
  assert.equal(hub.posted[0].subjectId, "I_1");
  assert.ok(hub.posted[0].body.startsWith(`<!-- yada-notice:v1 {"id":"n-`));
  assert.ok(hub.posted[0].body.includes(`\`${kept}\``));
  assert.ok(hub.posted[0].body.includes("refusing to allow a GitHub App to create or update workflow"));
  assert.ok(hub.posted[0].body.includes(`git push origin refs/heads/${kept}:refs/heads/${kept}`));

  // A repeated pass tries the push again, finds the notice, and posts no second one. No other event is left to start.
  paseo.finish();
  const again = await pass();
  assert.equal(again.creation, null);
  assert.equal(hub.posted.length, 1);
  assert.equal(paseo.sent("agent.create.request").length, 2);

  // Once origin accepts the push, a later pass pushes the branch, links it in the kept notice, and starts the held event.
  await rm(hook);
  const started = await pass();
  assert.equal(started.creation?.eventId, "IC_again");
  assert.equal(git(["ls-remote", "origin", "refs/heads/yada/kept/*"]), `${git(["rev-parse", kept])}\trefs/heads/${kept}`);
  assert.equal(hub.posted.length, 2);
  assert.ok(hub.posted[1].body.includes(`[\`${kept}\`](https://github.com/example/one/tree/${kept})`));
});

test("a Reviewer starts with the issue's worktree on the pull request's branch at its head, which the pass fetches", async (t) => {
  const { hubDispatch } = await runner();
  const { project, worktrees, base, seed } = await prepared(t);
  const paseo = await daemon(t, worktrees);
  // The pull request's head is only on origin's refs/pull/5/head.
  seed(["commit", "-q", "--allow-empty", "-m", "feat: five"]);
  const tip = seed(["rev-parse", "HEAD"]);
  seed(["push", "-q", "origin", "HEAD:refs/pull/5/head"]);
  seed(["reset", "-q", "--hard", "HEAD~1"]);
  const reviewComment = { ...comment("IC_review", "@review", "2026-10-11T00:00:00Z"), url: "https://github.test/pull/5#IC_review" };
  const pull = {
    __typename: "PullRequest", id: "PR_5", number: 5, url: "https://github.test/pull/5", title: "feat: five", body: "ST-1 of #1\nPart of #1", createdAt: "2026-10-10T00:00:00Z",
    author: { __typename: "Bot", login: "example-author" }, repository: { nameWithOwner: "example/one" }, headRefName: "codex/pr-5", labels: page([{ name: "agent:subtask" }]), closingIssuesReferences: page([]),
    comments: page([reviewComment]), reviews: page([]),
  };
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (/^\s*query BranchPullRequests\(/.test(query)) return noBranches();
    if (/^\s*query HeadCommit\(/.test(query)) return Response.json({ data: { repository: { pullRequest: { number: 5, headRefOid: tip, headRefName: "codex/pr-5", isCrossRepository: false } } } });
    if (variables.number !== 1) return Response.json({ errors: [{ message: `Issue ${variables.number} cannot be read.` }] });
    return Response.json({ data: { repository: { issue: {
      number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" }, comments: page([recordComment]), references: page([{ source: pull }]),
    } } } });
  };
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch };
  const state = await hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees } as never);
  assert.equal(state.creation?.role, "Reviewer");
  assert.equal(state.creation?.title, "EXAMPLE #1 Reviewer");
  const directory = join(worktrees, "yada-workspace-1");
  assert.equal(head(directory), tip);
  assert.equal(execFileSync("git", ["-C", directory, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim(), "codex/pr-5");
  const [sent] = paseo.sent("agent.create.request") as any[];
  assert.ok(sent.initialPrompt.includes(`\nBase commit: ${base}\n`));
});

test("two parallel sub-issues get two workspaces, each titled with its parent and its subtask", async (t) => {
  const { hubDispatch } = await runner();
  const { issueWorkspaceId } = await workspaceModule();
  const { project, worktrees } = await prepared(t);
  const paseo = await daemon(t, worktrees);
  const child = (number: number, st: string, title: string) => ({
    title: `One / ${st}: ${title}`, body: `<!-- yada-subtask:v2 {"parent":1,"plan":9,"st":"${st}"} -->\n${title} scope.\n\nPlan: https://github.test/plan, revision 1 of #1.`,
    command: { ...comment(`IC_work_${number}`, `@worker\n\nBrief: the text of issue #${number} at its admission of 2026-10-10T12:00:00Z.`, `2026-10-11T0${number}:00:00Z`),
      url: `https://github.test/issues/${number}#IC_work_${number}` },
  });
  const children: Record<number, ReturnType<typeof child>> = { 2: child(2, "ST-1", "Alpha"), 3: child(3, "ST-2", "Beta") };
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (/^\s*query BranchPullRequests\(/.test(query)) return noBranches();
    const item = children[variables.number];
    if (/^\s*query Issue\(/.test(query)) {
      return Response.json({ data: { repository: { issue: {
        id: `I_${variables.number}`, title: item.title, body: item.body, author: { login: "alice" }, userContentEdits: empty, timelineItems: empty,
      } } } });
    }
    return Response.json({ data: { repository: { issue: {
      number: variables.number, url: `https://github.test/issues/${variables.number}`, title: item.title, body: item.body, author: { __typename: "User", login: "alice" },
      comments: page([recordComment, item.command]), references: page([]),
    } } } });
  };
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch };
  const parallel: ProjectConfiguration = { ...project, dispatch: { ...project.dispatch!, capacity: 2 } };
  const pass = () => hubDispatch({
    projectName: "example", configuration: parallel, ready: { ...ready, issues: [admitted(2), admitted(3)] }, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees,
  } as never);
  assert.equal((await pass()).creation?.issue, 2);
  // The agent of sub-issue 2 still runs: it holds back no other issue.
  assert.equal((await pass()).creation?.issue, 3);
  assert.deepEqual(paseo.sent("workspace.create.request").map((message) => [message.workspaceId, (message.source as any).worktreeSlug]), [
    [issueWorkspaceId("example/one", 2), "yada-workspace-2"], [issueWorkspaceId("example/one", 3), "yada-workspace-3"],
  ]);
  assert.deepEqual(paseo.sent("workspace.title.set.request").map((message) => message.title), ["EXAMPLE #1 / ST-1 · Alpha", "EXAMPLE #1 / ST-2 · Beta"]);
  assert.deepEqual((paseo.sent("agent.create.request") as any[]).map((message) => [message.workspaceId, message.config.cwd]), [
    [issueWorkspaceId("example/one", 2), join(worktrees, "yada-workspace-2")], [issueWorkspaceId("example/one", 3), join(worktrees, "yada-workspace-3")],
  ]);
});

// A held issue (Book chapter 21, "The pass"): the board read alone decides, so the pass reads no role facts for it and starts nothing.
const card = (issue: number, changes: Record<string, unknown> = {}) => ({
  issue, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, state: "OPEN", stateReason: null, closedAt: null, status: "Planned",
  labels: [], labelChanges: [], parent: null, subIssues: [], blockedBy: [], ...changes,
});
const open7 = [{ number: 7, state: "OPEN", stateReason: null }];

test("a held issue gets no read after the board read and starts nothing; once its blocker closes as completed, the pass reads it and creates its agent", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const input = (connection: unknown, items: unknown) => ({
    projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees, items,
  });
  const held = github();
  const pass = await hubRun(input(held.connection, [card(1, { blockedBy: open7 }), card(2)]));
  assert.deepEqual(pass.state.issues, [{ issue: 1, checkpoint: "Held", reason: "It waits for #7." }, unread]);
  assert.deepEqual(held.numbers, [2]);
  assert.deepEqual(held.reads, []);
  assert.deepEqual(Object.keys(pass.reads.facts), []);
  assert.deepEqual(paseo.sent("agent.create.request"), []);
  // A card that is not held gets the reads of today: in Stuck, with a parent, or with a blocker closed as not planned.
  for (const changes of [{ blockedBy: open7, status: "Stuck" }, { blockedBy: open7, parent: 3 }, { blockedBy: [{ number: 9, state: "CLOSED", stateReason: "NOT_PLANNED" }] }]) {
    const read = github();
    await hubRun({ ...input(read.connection, [card(1, changes), card(2)]), mode: "plan", paseo: options(paseo.url, "plan") });
    assert.deepEqual(read.numbers.filter((number) => number === 1), [1], JSON.stringify(changes));
  }
  // The release: the blocker closed as completed. The pass reads the issue, and creates the agent of its command within the capacity.
  const released = github();
  const next = await hubRun(input(released.connection, [card(1, { blockedBy: [{ number: 7, state: "CLOSED", stateReason: "COMPLETED" }] }), card(2)]));
  assert.deepEqual(next.state.issues, [{ issue: 1, checkpoint: "Hub", events: [pending("created")] }, unread]);
  assert.deepEqual(paseo.sent("agent.create.request").map((creation) => creation.idempotencyKey), [key]);
});

// The read cache (Book chapter 21, "The read cache"): a send pass probes the change keys of the issues that it reads, and takes the
// role facts of an issue from its file when the key is equal and the file is under 60 minutes old.
const changeKey = (issue: number, updatedAt = "2026-10-11T11:00:00Z", pull = { updatedAt: "2026-10-11T10:00:00Z", reviews: 1 }) => ({
  id: `I_${issue}`, number: issue, updatedAt,
  references: { pageInfo: { hasNextPage: false }, nodes: [{ source: { __typename: "PullRequest", number: 5, ...pull, repository: { nameWithOwner: "example/one" }, reviews: { totalCount: pull.reviews } } }] },
});
// The GitHub fake of the tests above, which also answers the probe with nodes, and lists each probe's IDs in probes.
function probed(nodes: unknown, comments = [comment("IC_old", "@pm before", "2026-10-09T00:00:00Z")]) {
  const read = github(comments);
  const probes: unknown[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (!/^\s*query ChangeKeys\(/.test(query)) return read.connection.fetch(url, init);
    probes.push(variables.ids);
    return nodes instanceof Response ? nodes : Response.json({ data: { nodes } });
  };
  return { ...read, connection: { ...read.connection, fetch: fetch as typeof globalThis.fetch }, probes };
}
async function cacheFolder(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "yada-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "example");
}
const cachedInput = (connection: unknown, cache: string, mode: WriteMode = "send", time = now) => ({
  projectName: "example", configuration, ready, now: time, host, paseo: options("ws://127.0.0.1:9/ws", mode), github: connection, mode, cache,
});

test("a send pass probes the change keys in one request and writes the file of each read issue; an equal key and a new file send no RoleFacts request", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  const first = probed([changeKey(1), changeKey(2)]);
  const fresh = await hubRun(cachedInput(first.connection, cache));
  assert.deepEqual(first.probes, [["I_1", "I_2"]]);
  assert.deepEqual(first.numbers, [1, 2]);
  assert.deepEqual(fresh.state.issues, [{ issue: 1, checkpoint: "Hub", events: [] }, unread]);
  // Issue 2's read failed, so it has no file.
  assert.deepEqual(await readdir(cache), ["1.json"]);
  const file = JSON.parse(await readFile(join(cache, "1.json"), "utf8"));
  assert.deepEqual(file.key, { updatedAt: "2026-10-11T11:00:00Z", pullRequests: [{ number: 5, updatedAt: "2026-10-11T10:00:00Z", reviews: 1 }] });
  assert.equal(file.readAt, now);
  // 9 minutes later, with the same keys: no RoleFacts request for issue 1, and the same facts, comments, and state.
  const second = probed([changeKey(1), changeKey(2)]);
  const cached = await hubRun(cachedInput(second.connection, cache, "send", "2026-10-11T12:09:00.000Z"));
  assert.deepEqual(second.numbers, [2]);
  assert.deepEqual(cached.reads.facts, fresh.reads.facts);
  assert.deepEqual(cached.reads.comments, fresh.reads.comments);
  assert.deepEqual(cached.state.issues, fresh.state.issues);
  // A hit keeps the file's read time.
  assert.equal(JSON.parse(await readFile(join(cache, "1.json"), "utf8")).readAt, now);
});

test("an admitted issue with no change gets no deep read for 59 minutes: no RoleFacts and no comment read (#391)", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
  for (const time of ["2026-10-11T12:30:00.000Z", "2026-10-11T12:59:59.999Z"]) {
    const pass = probed([changeKey(1), changeKey(2)]);
    await hubRun(cachedInput(pass.connection, cache, "send", time));
    assert.deepEqual(pass.numbers, [2], time);
  }
});

// #405: YADA's own comment is not a change. The comment stage puts it into the issue's file with the issue's updatedAt from GitHub's
// answer, so the next probe matches and the next pass reads nothing of the issue. An answer that shows another comment does not.
// #412 review: the comment stage gets the probe keys of its pass and the comments that it reads before each post. As GitHub answers
// the post, the comments it read are the file's, unless edited says how the earlier comment was edited.
async function postOwn(cache: string, keys: Record<number, unknown>, edited: Record<string, unknown> = {}, shift = 0) {
  const { runPosts } = await import("../src/comment-runner.ts");
  const file = JSON.parse(await readFile(join(cache, "1.json"), "utf8"));
  const shown = (file.comments as { author: string | null; editor: string | null }[]).map(({ author, editor, ...rest }, index) => ({
    ...rest, author: author && { login: author }, editor: editor && { login: editor }, ...index === 0 ? edited : {},
  }));
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const name = /^\s*(?:query|mutation) (\w+)/.exec(query)![1];
    if (name === "Comments") return Response.json({ data: { repository: { issue: { comments: page(shown) } } } });
    if (name === "Viewer") return Response.json({ data: { viewer: { login: "example-author[bot]" } } });
    return Response.json({ data: { addComment: { commentEdge: { node: {
      id: "IC_yada", url: "https://github.test/issues/1#IC_yada", body: variables.body, createdAt: "2026-10-11T12:00:05Z", lastEditedAt: null,
      author: { __typename: "Bot", login: "example-author" }, editor: null,
      issue: { number: 1, updatedAt: "2026-10-11T12:00:05Z", title: "One", body: "Body of one", comments: {
        totalCount: file.facts.comments.length + 1 + shift, nodes: [{ id: file.facts.comments.at(-1).id }, { id: "IC_yada" }],
      } },
    } } } } });
  };
  const post = { issue: 1, subjectId: "I_1", field: "notice" as const, id: "notice-1", body: "🤖 **YADA**\n\nA notice.", url: null };
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch };
  assert.equal((await runPosts("example-author", "example/one", [post], connection, "send", { folder: cache, keys } as never)).results[0].result.result, "posted");
}

test("an own comment rewrites no file that this pass did not probe with its key, and none after an edit of an earlier comment (#412 review)", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const probe = { updatedAt: "2026-10-11T11:00:00Z", pullRequests: [{ number: 5, updatedAt: "2026-10-11T10:00:00Z", reviews: 1 }] };
  const later = "2026-10-11T12:01:00.000Z";
  // A held issue, a failed probe, or a failed write leaves the pass without the file's key: the file stays as it is.
  for (const keys of [{}, { 1: { ...probe, updatedAt: "2026-10-11T11:30:00Z" } }]) {
    const cache = await cacheFolder(t);
    await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
    const before = await readFile(join(cache, "1.json"), "utf8");
    await postOwn(cache, keys);
    assert.equal(await readFile(join(cache, "1.json"), "utf8"), before, JSON.stringify(keys));
  }
  // An edit of the earlier comment since the read: the file stays, and the next pass reads the issue.
  const cache = await cacheFolder(t);
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
  await postOwn(cache, { 1: probe }, { body: "Edited", lastEditedAt: "2026-10-11T12:00:02Z", editor: { login: "mallory" } });
  const pass = probed([changeKey(1, "2026-10-11T12:00:05Z"), changeKey(2)]);
  await hubRun(cachedInput(pass.connection, cache, "send", later));
  assert.deepEqual(pass.numbers, [1, 2]);
  // The same post with the pass's key and an unchanged comment list goes into the file: the next pass reads only issue 2.
  const kept = await cacheFolder(t);
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, kept));
  await postOwn(kept, { 1: probe });
  const next = probed([changeKey(1, "2026-10-11T12:00:05Z"), changeKey(2)]);
  await hubRun(cachedInput(next.connection, kept, "send", later));
  assert.deepEqual(next.numbers, [2]);
});

test("a pass after YADA's own comment on an issue makes no RoleFacts read of that issue, and has the comment in its facts (#405)", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
  await postOwn(cache, { 1: { updatedAt: "2026-10-11T11:00:00Z", pullRequests: [{ number: 5, updatedAt: "2026-10-11T10:00:00Z", reviews: 1 }] } });
  const pass = probed([changeKey(1, "2026-10-11T12:00:05Z"), changeKey(2)]);
  const next = await hubRun(cachedInput(pass.connection, cache, "send", "2026-10-11T12:01:00.000Z"));
  assert.deepEqual(pass.numbers, [2]);
  assert.deepEqual(next.reads.facts[1].comments.at(-1), {
    id: "IC_yada", url: "https://github.test/issues/1#IC_yada", body: "🤖 **YADA**\n\nA notice.", createdAt: "2026-10-11T12:00:05Z", author: "example-author[bot]",
  });
  assert.equal(next.reads.comments[1].at(-1).author, "example-author");
  // Another comment since the read: GitHub counts one comment more than the file and YADA's. The next pass reads the issue.
  const other = await cacheFolder(t);
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, other));
  await postOwn(other, { 1: { updatedAt: "2026-10-11T11:00:00Z", pullRequests: [{ number: 5, updatedAt: "2026-10-11T10:00:00Z", reviews: 1 }] } }, {}, 1);
  const fresh = probed([changeKey(1, "2026-10-11T12:00:05Z"), changeKey(2)]);
  await hubRun(cachedInput(fresh.connection, other, "send", "2026-10-11T12:01:00.000Z"));
  assert.deepEqual(fresh.numbers, [1, 2]);
});

test("each key change, an old file, a malformed file, an incomplete key, and a failed probe give a fresh read", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const later = "2026-10-11T12:01:00.000Z";
  const cases: [string, unknown, string?, string?][] = [
    ["Issue.updatedAt", [changeKey(1, "2026-10-11T11:00:01Z"), changeKey(2)]],
    ["PullRequest.updatedAt", [changeKey(1, undefined, { updatedAt: "2026-10-11T10:00:01Z", reviews: 1 }), changeKey(2)]],
    ["the review count", [changeKey(1, undefined, { updatedAt: "2026-10-11T10:00:00Z", reviews: 2 }), changeKey(2)]],
    ["a new pull request", [{ ...changeKey(1), references: { pageInfo: { hasNextPage: false }, nodes: [...changeKey(1).references.nodes, {
      source: { __typename: "PullRequest", number: 6, updatedAt: "2026-10-11T10:00:00Z", repository: { nameWithOwner: "example/one" }, reviews: { totalCount: 0 } },
    }] } }, changeKey(2)]],
    ["more than 100 cross-references", [{ ...changeKey(1), references: { ...changeKey(1).references, pageInfo: { hasNextPage: true } } }, changeKey(2)]],
    ["no node", [null, changeKey(2)]],
    ["a failed probe", Response.json({ errors: [{ message: "Something went wrong." }] })],
    ["an old file", [changeKey(1), changeKey(2)], "2026-10-11T13:00:00.000Z"],
    ["a malformed file", [changeKey(1), changeKey(2)], later, "{"],
  ];
  for (const [name, nodes, time = later, file] of cases) {
    const cache = await cacheFolder(t);
    await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
    if (file !== undefined) await writeFile(join(cache, "1.json"), file);
    const pass = probed(nodes);
    const result = await hubRun(cachedInput(pass.connection, cache, "send", time));
    assert.deepEqual(pass.numbers, [1, 2], name);
    assert.deepEqual(result.state.issues, [{ issue: 1, checkpoint: "Hub", events: [] }, unread], name);
  }
});

test("a fresh read after a key change replaces the file with the new key and read time, and a read without a key writes no file", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
  const later = "2026-10-11T12:01:00.000Z";
  await hubRun(cachedInput(probed([changeKey(1, "2026-10-11T11:30:00Z"), changeKey(2)]).connection, cache, "send", later));
  const file = JSON.parse(await readFile(join(cache, "1.json"), "utf8"));
  assert.deepEqual([file.key.updatedAt, file.readAt], ["2026-10-11T11:30:00Z", later]);
  const empty = await cacheFolder(t);
  await hubRun(cachedInput(probed([null, changeKey(2)]).connection, empty));
  await assert.rejects(readdir(empty), { code: "ENOENT" });
});

// example-org/widget-app#1727: GitHub added the cross-reference of PR #1837 13 minutes after it opened. The pass's branch list gives the
// read of each issue the pull requests of its yada/issue-N- branches.
const branchPull = (number: number, branch: string) => ({
  __typename: "PullRequest", id: `PR_${number}`, number, url: `https://github.test/pull/${number}`, title: `PR ${number}`, body: "🔨 **Worker**", createdAt: "2026-10-11T11:00:00Z",
  author: { __typename: "Bot", login: "example-author" }, repository: { nameWithOwner: "example/one" }, headRefName: branch, labels: page([]), closingIssuesReferences: page([]),
  comments: page([]), reviews: page([]),
});

test("a pass reads the branch list once, and each issue's read takes its branch-matched pull requests without a cross-reference", async () => {
  const { hubRun } = await runner() as Record<string, any>;
  const read = github();
  read.branches.list = [{ number: 6, headRefName: "yada/issue-10-st-1-x" }, { number: 5, headRefName: "yada/issue-1-st-1-x" }];
  read.branches.pulls[5] = branchPull(5, "yada/issue-1-st-1-x");
  const result = await hubRun({ ...cachedInput(read.connection, undefined as never, "plan"), cache: undefined });
  assert.equal(read.branches.listings, 1);
  assert.deepEqual(read.numbers, [1, 5, 2]);
  assert.deepEqual(result.reads.facts[1].pullRequests.map((pr: { number: number; branch: string }) => [pr.number, pr.branch]), [[5, "yada/issue-1-st-1-x"]]);
  // The flow takes the same list.
  assert.deepEqual(result.reads.branches, [{ number: 6, branch: "yada/issue-10-st-1-x" }, { number: 5, branch: "yada/issue-1-st-1-x" }]);
  // A list that cannot be read fails the read of each issue: its role facts are unknown, so no run end asks a question.
  const failed = github();
  failed.branches.list = null;
  const blind = await hubRun({ ...cachedInput(failed.connection, undefined as never, "plan"), cache: undefined });
  assert.deepEqual(failed.numbers, []);
  assert.deepEqual(blind.state.issues, [1, 2].map((issue) => ({ issue, checkpoint: "Unknown", reason: "Cannot read the pull requests of example/one." })));
  assert.equal(blind.reads.branches, "Cannot read the pull requests of example/one.");
});

test("a branch-matched pull request that is not in the change key gives a fresh read and writes no file", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
  // PR 6 opened, and the issue's timeline has no cross-reference of it yet: the key is equal.
  const later = "2026-10-11T12:01:00.000Z";
  const unreferenced = probed([changeKey(1), changeKey(2)]);
  unreferenced.branches.list = [{ number: 6, headRefName: "yada/issue-1-st-1-x" }];
  unreferenced.branches.pulls[6] = branchPull(6, "yada/issue-1-st-1-x");
  const fresh = await hubRun(cachedInput(unreferenced.connection, cache, "send", later));
  assert.deepEqual(unreferenced.numbers, [1, 6, 2]);
  assert.deepEqual(fresh.reads.facts[1].pullRequests.map((pr: { number: number }) => pr.number), [6]);
  assert.equal(JSON.parse(await readFile(join(cache, "1.json"), "utf8")).readAt, now);
  // A branch-matched pull request in the key, such as PR 5, keeps the file.
  const referenced = probed([changeKey(1), changeKey(2)]);
  referenced.branches.list = [{ number: 5, headRefName: "yada/issue-1-st-1-x" }];
  await hubRun(cachedInput(referenced.connection, cache, "send", later));
  assert.deepEqual(referenced.numbers, [2]);
});

test("a dry run uses no cache: no probe, no file read, and no file written", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  const plan = probed([changeKey(1), changeKey(2)]);
  await hubRun(cachedInput(plan.connection, cache, "plan"));
  assert.deepEqual([plan.probes, plan.numbers], [[], [1, 2]]);
  await assert.rejects(readdir(cache), { code: "ENOENT" });
  // A dry run after a send pass reads issue 1 again, and keeps its file.
  await hubRun(cachedInput(probed([changeKey(1), changeKey(2)]).connection, cache));
  const before = await readFile(join(cache, "1.json"), "utf8");
  const again = probed([changeKey(1), changeKey(2)]);
  await hubRun(cachedInput(again.connection, cache, "plan", "2026-10-11T12:01:00.000Z"));
  assert.deepEqual([again.probes, again.numbers], [[], [1, 2]]);
  assert.equal(await readFile(join(cache, "1.json"), "utf8"), before);
});

test("a held issue is not probed", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  const pass = probed([changeKey(2)]);
  await hubRun({ ...cachedInput(pass.connection, cache), items: [card(1, { blockedBy: open7 }), card(2)] });
  assert.deepEqual([pass.probes, pass.numbers], [[["I_2"]], [2]]);
});

test("the probe reads the keys of the admitted issues that are not held and of their sub-issues in the board read, and gives them to the flow", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const cache = await cacheFolder(t);
  const sub = (issue: number) => ({ id: `I_${issue}`, number: issue, state: "OPEN", stateReason: null, author: "example-author", firstLine: "" });
  // Issue 1 lists #11 and #12 as its sub-issues, and the board read has #13 with issue 1 as its parent. The held issue 3 and its
  // sub-issue #31 get no probe.
  const items = [
    card(1, { subIssues: [sub(11), sub(12)] }), card(2), card(3, { blockedBy: open7, subIssues: [sub(31)] }), card(13, { parent: 1 }), card(31, { parent: 3 }),
  ];
  const pass = probed([changeKey(1), changeKey(2), changeKey(11), changeKey(12), null]);
  const result = await hubRun({ ...cachedInput(pass.connection, cache), ready: { ...ready, issues: [admitted(1), admitted(2), admitted(3)] }, items });
  assert.deepEqual(pass.probes, [["I_1", "I_2", "I_11", "I_12", "I_13"]]);
  // Only the admitted issues get a read. An issue without a key has none in the reads.
  assert.deepEqual(pass.numbers, [1, 2]);
  const known = { updatedAt: "2026-10-11T11:00:00Z", pullRequests: [{ number: 5, updatedAt: "2026-10-11T10:00:00Z", reviews: 1 }] };
  assert.deepEqual(result.reads.keys, { 1: known, 2: known, 11: known, 12: known });
  // A dry run probes nothing, and gives no keys.
  const plan = probed([]);
  const planned = await hubRun({ ...cachedInput(plan.connection, cache, "plan"), items });
  assert.deepEqual([plan.probes, planned.reads.keys], [[], {}]);
});

test("a pass reads the timeline of each role agent whose open turn has no Paseo activity for 15 minutes, and its reads name each agent whose last tool call hung", async (t) => {
  const { hubDispatch, hubRun } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const { connection } = github();
  const input = { projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send" as const, worktrees };
  await hubDispatch(input as never);
  const [agent] = paseo.agents;
  // The agent's last activity was 15 minutes ago: its capture script started then and gave no result.
  const command = "node scripts/capture.mjs --widget 1";
  const started = "2026-10-11T11:45:00.000Z";
  agent.updatedAt = started;
  paseo.timelines.set(agent.id, [
    { timestamp: "2026-10-11T11:44:00.000Z", item: { type: "assistant_message", text: "Capturing." } },
    { timestamp: started, item: { type: "tool_call", callId: "call-1", name: "Bash", status: "running", detail: { type: "shell", command }, error: null } },
  ]);
  const { reads } = await hubRun(input as never) as any;
  assert.deepEqual(reads.hung, { [agent.id]: { command, startedAt: started } });
  assert.equal(paseo.sent("fetch_agent_timeline_request").length, 1);
  // A minute of activity later, or a timeline that cannot be read, names no agent.
  agent.updatedAt = "2026-10-11T11:46:00.000Z";
  assert.deepEqual((await hubRun(input as never) as any).reads.hung, {});
  assert.equal(paseo.sent("fetch_agent_timeline_request").length, 1);
  agent.updatedAt = started;
  paseo.timelines.delete(agent.id);
  assert.deepEqual((await hubRun(input as never) as any).reads.hung, {});
  assert.equal(paseo.sent("fetch_agent_timeline_request").length, 2);
});

test("a timeline entries read that fails for an agent that may hang names it in activity: its activity evidence is missing, not healthy", async (t) => {
  const { hubDispatch, hubRun } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const { connection } = github();
  const input = { projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send" as const, worktrees };
  await hubDispatch(input as never);
  const [agent] = paseo.agents;
  const started = "2026-10-11T11:45:00.000Z";
  agent.updatedAt = started;
  paseo.timelines.delete(agent.id);
  const { reads } = await hubRun(input as never) as any;
  assert.deepEqual(reads.hung, {});
  assert.deepEqual(Object.keys(reads.activity), [agent.id]);
  const { reason, ...gap } = reads.activity[agent.id];
  assert.deepEqual(gap, { issue: Number(agent.labels["yada.issue"]), role: agent.labels["yada.role"], agentId: agent.id, since: started });
  assert.equal(typeof reason, "string");
  // An agent with recent activity needs no read, and has no gap.
  agent.updatedAt = "2026-10-11T11:46:00.000Z";
  assert.deepEqual((await hubRun(input as never) as any).reads.activity, {});
});

test("reportActivity adds the missing activity evidence of the pass to its printed state, and nothing without a gap", async () => {
  const { reportActivity } = await runner() as Record<string, any>;
  const project = { phase: "Ready", projectName: "example", issues: [] };
  const gap = { issue: 7, role: "Worker", agentId: "b", since: "2026-11-22T08:00:00.000Z", reason: "The full activity timeline is not available." };
  assert.equal(reportActivity(project, { activity: {} }), project);
  assert.equal(reportActivity(project, {}), project);
  assert.deepEqual(reportActivity(project, { activity: { b: gap, a: { ...gap, agentId: "a" } } }),
    { ...project, activityMissing: [{ ...gap, agentId: "a" }, gap] });
});

test("a pass names each role agent whose permission request waits 15 minutes in its hung reads, and reads no timeline for it", async (t) => {
  const { hubDispatch, hubRun } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const { connection } = github();
  const input = { projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send" as const, worktrees };
  await hubDispatch(input as never);
  const [agent] = paseo.agents;
  // The Bash permission request came 16 minutes before the pass, and nobody answered it.
  agent.updatedAt = "2026-10-11T11:44:00.000Z";
  agent.pendingPermissions = [{ id: "permission-1", provider: "claude", name: "Bash", kind: "tool", input: {}, detail: { type: "shell", command: "rm -f $out/*" } }];
  paseo.timelines.set(agent.id, [{ timestamp: agent.updatedAt, item: { type: "tool_call", callId: "call-1", name: "Bash", status: "running", detail: { type: "shell", command: "other" }, error: null } }]);
  const { reads } = await hubRun(input as never) as any;
  assert.deepEqual(reads.hung, { [agent.id]: { permission: "Bash", command: "rm -f $out/*", startedAt: "2026-10-11T11:44:00.000Z" } });
  assert.equal(paseo.sent("fetch_agent_timeline_request").length, 0);
  // At 14 minutes the run continues.
  agent.updatedAt = "2026-10-11T11:46:00.000Z";
  assert.deepEqual((await hubRun(input as never) as any).reads.hung, {});
  assert.equal(paseo.sent("fetch_agent_timeline_request").length, 0);
});

// The admission record decides the admission time (#330 ST-4): an issue without one starts nothing, and only the events since its time
// count.
test("an issue without its admission record starts nothing and waits for it, and a record after a command leaves that command out", async (t) => {
  const { hubRun } = await runner() as Record<string, any>;
  const { admissionComments } = await import("../src/admission.ts");
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const recordNode = (at: string) => ({
    ...comment("IC_record", admissionComments({ at, labels: [], title: "One", text: "Body of one" }).at(-1)!.body, at),
    author: { __typename: "Bot", login: "example-author" },
  });
  const edited = (nodes: Record<string, unknown>[]) => nodes.map((node) => ({ ...node, editor: null }));
  const work = comment("IC_work", workBody, "2026-10-11T00:00:00Z");
  const columns = { ...ready, issues: [{ issue: 1, parent: null, issueId: "I_1", itemId: "PVTI_1", status: "Planned" }] };
  const pass = (comments: Record<string, unknown>[]) => hubRun({
    projectName: "example", configuration: project, ready: columns, now, host, paseo: options(paseo.url, "plan"), github: github(edited(comments), "read", false).connection, mode: "plan", worktrees,
  });
  const without = await pass([work]);
  assert.deepEqual(without.state.issues, [{ issue: 1, checkpoint: "Held", reason: "Issue #1 waits for its admission record." }]);
  assert.deepEqual(paseo.connections(), 0);
  // With the record, the command after its time starts its agent. A record after the command leaves it out.
  const recorded = await pass([recordNode("2026-10-10T12:00:00Z"), work]);
  assert.deepEqual(recorded.state.issues, [{ issue: 1, checkpoint: "Hub", events: [pending("planned")] }]);
  assert.equal(recorded.reads.admissions[1].admittedAt, "2026-10-10T12:00:00Z");
  const late = await pass([work, recordNode("2026-10-11T06:00:00Z")]);
  assert.deepEqual(late.state.issues, [{ issue: 1, checkpoint: "Hub", events: [] }]);
});

// A Reviewer start waits for the result of each watched check (#601, #606): a queued suite without a run, no run, a run in progress,
// and a new attempt after a cancelled one hold it. Each pass reads the head again, so a restart gives the same hold.
test("a Reviewer does not start until the watched pr-checks of its head has a result, and a terminal failure is a result", async (t) => {
  const { hubDispatch } = await runner();
  const { project: prepared_, worktrees, seed } = await prepared(t);
  const project: ProjectConfiguration = {
    ...prepared_, dispatch: { ...prepared_.dispatch!, delivery: { requiredChecks: ["pr-checks"], reviewRounds: 3, trustedRequiredChecks: { "pr-checks": "github-actions" } } },
  };
  const paseo = await daemon(t, worktrees);
  seed(["commit", "-q", "--allow-empty", "-m", "feat: five"]);
  const tip = seed(["rev-parse", "HEAD"]);
  seed(["push", "-q", "origin", "HEAD:refs/pull/5/head"]);
  seed(["reset", "-q", "--hard", "HEAD~1"]);
  const reviewComment = { ...comment("IC_review", "@review", "2026-10-11T00:00:00Z"), url: "https://github.test/pull/5#IC_review" };
  const pull = {
    __typename: "PullRequest", id: "PR_5", number: 5, url: "https://github.test/pull/5", title: "feat: five", body: "ST-1 of #1\nPart of #1", createdAt: "2026-10-10T00:00:00Z",
    author: { __typename: "Bot", login: "example-author" }, repository: { nameWithOwner: "example/one" }, headRefName: "codex/pr-5", labels: page([{ name: "agent:subtask" }]), closingIssuesReferences: page([]),
    comments: page([reviewComment]), reviews: page([]),
  };
  // The head's REST check runs and check suites: the pr-checks suite is queued without a check run until runs is set.
  const queued = { id: 1, head_sha: tip, status: "queued", conclusion: null, latest_check_runs_count: 0, created_at: "2026-10-11T11:50:00Z", app: { slug: "github-actions" } };
  const head = { runs: [] as unknown[], suites: [queued] as unknown[], rest: [] as string[] };
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "GET") {
      head.rest.push(String(url));
      if (String(url) === `https://api.github.test/repos/example/one/commits/${tip}/check-runs?per_page=100&page=1`) return Response.json({ total_count: head.runs.length, check_runs: head.runs });
      if (String(url) === `https://api.github.test/repos/example/one/commits/${tip}/check-suites?per_page=100&page=1`) {
        return Response.json({ total_count: head.suites.length, check_suites: head.suites });
      }
      return new Response("Not Found", { status: 404 });
    }
    const { query, variables } = JSON.parse(String(init?.body));
    if (/^\s*query BranchPullRequests\(/.test(query)) return noBranches();
    if (/^\s*query HeadCommit\(/.test(query)) return Response.json({ data: { repository: { pullRequest: { number: 5, headRefOid: tip, headRefName: "codex/pr-5", isCrossRepository: false } } } });
    if (variables.number !== 1) return Response.json({ errors: [{ message: `Issue ${variables.number} cannot be read.` }] });
    return Response.json({ data: { repository: { issue: {
      number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" }, comments: page([recordComment]), references: page([{ source: pull }]),
    } } } });
  };
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch };
  const pass = () => hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees } as never);
  // The Reviewer waits with the cause, starts nothing, and the pass does not fail.
  const held = await pass();
  assert.equal(held.creation, null);
  assert.equal(held.reason, undefined);
  const event = held.issues[0].events?.find((item: { role: string }) => item.role === "Reviewer");
  assert.deepEqual([event?.start, event?.waits], ["pending", `pr-checks for head ${tip} is queued since 2026-10-11T11:50:00Z.`]);
  assert.deepEqual(head.rest, [
    `https://api.github.test/repos/example/one/commits/${tip}/check-runs?per_page=100&page=1`, `https://api.github.test/repos/example/one/commits/${tip}/check-suites?per_page=100&page=1`,
  ]);
  assert.equal(paseo.sent("agent.create.request").length, 0);
  // Without a result, each pass holds the Reviewer with the cause: no run and no queued suite, a run that is queued or in progress, a
  // cancelled run, and a new attempt after a cancelled one. A second pass on the same facts, as after a restart, holds it again.
  const run = (id: number, status: string, conclusion: string | null, started: string | null) =>
    ({ id, name: "pr-checks", head_sha: tip, status, conclusion, started_at: started, app: { slug: "github-actions" } });
  const cancelled = run(2, "completed", "cancelled", "2026-10-11T11:52:00Z");
  for (const [runs, suites] of [
    [[], []], [[run(2, "queued", null, null)], []], [[run(2, "in_progress", null, "2026-10-11T11:58:00Z")], []], [[cancelled], []],
    [[cancelled, run(3, "queued", null, null)], []], [[cancelled, run(3, "in_progress", null, "2026-10-11T11:58:00Z")], []],
  ] as const) {
    head.runs = [...runs];
    head.suites = [...suites];
    for (const repeat of [1, 2]) {
      const waiting = await pass();
      assert.equal(waiting.creation, null, `${JSON.stringify(runs)} pass ${repeat}`);
      assert.equal(waiting.reason, undefined);
      const held = waiting.issues[0].events?.find((item: { role: string }) => item.role === "Reviewer");
      assert.deepEqual([held?.start, held?.waits], ["pending", `pr-checks for head ${tip} has no result yet.`]);
    }
  }
  assert.equal(paseo.sent("agent.create.request").length, 0);
  // The newest attempt ended with a terminal failure: that is a result, and the Reviewer starts on the head.
  head.runs = [cancelled, run(3, "completed", "timed_out", "2026-10-11T11:58:00Z")];
  const started = await pass();
  assert.equal(started.creation?.role, "Reviewer");
});

// A conflicted head never gets a check run: GitHub starts no pull_request workflow for a DIRTY pull request (#743). The Reviewer of such a
// head starts without the check hold, and its conflict gate hands the pull request to the Fixer. Another merge state keeps the hold.
test("a Reviewer of a head that GitHub shows DIRTY starts without a watched check result", async (t) => {
  const { hubDispatch } = await runner();
  const { project: prepared_, worktrees, seed } = await prepared(t);
  const project: ProjectConfiguration = {
    ...prepared_, dispatch: { ...prepared_.dispatch!, delivery: { requiredChecks: ["pr-checks"], reviewRounds: 3, trustedRequiredChecks: { "pr-checks": "github-actions" } } },
  };
  const paseo = await daemon(t, worktrees);
  seed(["commit", "-q", "--allow-empty", "-m", "feat: five"]);
  const tip = seed(["rev-parse", "HEAD"]);
  seed(["push", "-q", "origin", "HEAD:refs/pull/5/head"]);
  seed(["reset", "-q", "--hard", "HEAD~1"]);
  const reviewComment = { ...comment("IC_review", "@review", "2026-10-11T00:00:00Z"), url: "https://github.test/pull/5#IC_review" };
  const pull = {
    __typename: "PullRequest", id: "PR_5", number: 5, url: "https://github.test/pull/5", title: "feat: five", body: "ST-1 of #1\nPart of #1", createdAt: "2026-10-10T00:00:00Z",
    author: { __typename: "Bot", login: "example-author" }, repository: { nameWithOwner: "example/one" }, headRefName: "codex/pr-5", labels: page([{ name: "agent:subtask" }]), closingIssuesReferences: page([]),
    comments: page([reviewComment]), reviews: page([]),
  };
  const head = { state: "UNKNOWN", rest: [] as string[] };
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "GET") {
      head.rest.push(String(url));
      if (String(url).startsWith(`https://api.github.test/repos/example/one/commits/${tip}/`)) return Response.json({ total_count: 0, check_runs: [], check_suites: [] });
      return new Response("Not Found", { status: 404 });
    }
    const { query, variables } = JSON.parse(String(init?.body));
    if (/^\s*query BranchPullRequests\(/.test(query)) return noBranches();
    if (/^\s*query HeadCommit\(/.test(query)) {
      return Response.json({ data: { repository: { pullRequest: { number: 5, headRefOid: tip, headRefName: "codex/pr-5", isCrossRepository: false, mergeStateStatus: head.state } } } });
    }
    if (variables.number !== 1) return Response.json({ errors: [{ message: `Issue ${variables.number} cannot be read.` }] });
    return Response.json({ data: { repository: { issue: {
      number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" }, comments: page([recordComment]), references: page([{ source: pull }]),
    } } } });
  };
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: fetch as typeof globalThis.fetch };
  const pass = () => hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: connection, mode: "send", worktrees } as never);
  // While GitHub has not computed the merge state, or shows another state, the hold stays.
  for (const state of ["UNKNOWN", "BLOCKED", "BEHIND"]) {
    head.state = state;
    const held = await pass();
    assert.equal(held.creation, null, state);
    const event = held.issues[0].events?.find((item: { role: string }) => item.role === "Reviewer");
    assert.deepEqual([event?.start, event?.waits], ["pending", `pr-checks for head ${tip} has no result yet.`], state);
  }
  assert.equal(paseo.sent("agent.create.request").length, 0);
  // DIRTY: the Reviewer starts on the head, and the pass reads no check of the head.
  head.state = "DIRTY";
  head.rest = [];
  const started = await pass();
  assert.equal(started.creation?.role, "Reviewer");
  assert.equal(started.reason, undefined);
  assert.deepEqual(head.rest, []);
  assert.equal(paseo.sent("agent.create.request").length, 1);
});

// YF-06 (Book chapter 21, "The dry run"): the same facts give the same start in a dry run and in a send pass. The dry run sends no write
// to Paseo, and a restart after the creation finds it by its key and creates nothing again.
test("YF-06: the same facts give the same start in a dry run and in a send pass, and a restart after the creation creates nothing again", async (t) => {
  const { hubDispatch } = await runner();
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const pass = (mode: "plan" | "send") =>
    hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github: github().connection, mode, worktrees } as never);
  const writes = () => ["agent.create.request", "workspace.create.request", "workspace.title.set.request"].map((type) => paseo.sent(type).length);
  const planned = await pass("plan");
  assert.deepEqual(writes(), [0, 0, 0]);
  const sent = await pass("send");
  assert.deepEqual(writes(), [1, 1, 1]);
  assert.deepEqual(sent.creation, planned.creation);
  const starts = (state: typeof sent) => state.issues.map((issue) => "events" in issue ? issue.events.map(({ start, ...event }) => event) : issue);
  assert.deepEqual(starts(sent), starts(planned));
  assert.deepEqual([planned.issues[0], sent.issues[0]].map((issue) => "events" in issue ? issue.events.map((event) => event.start) : null), [["planned"], ["created"]]);
  const again = await pass("send");
  assert.equal(again.creation, null);
  assert.deepEqual(writes(), [1, 1, 1]);
});

// YF-06 (Book chapter 21, "Read, decide, execute"): hubRun reads the facts, plans one start with hubPass, and then executes it. The plan
// of the same facts is the same in a dry run and in a send pass, and the dry run writes nothing to Paseo or to the worktrees.
const startPlan = (start: any) => start;
const worktreeList = (checkout: string) => execFileSync("git", ["-C", checkout, "worktree", "list", "--porcelain"], { encoding: "utf8" });

test("YF-06: hubRun gives the same planned start in a dry run and in a send pass, and the dry run makes no workspace, title, worktree, or creation", async (t) => {
  const { hubRun } = await runner() as any;
  const paseo = await daemon(t);
  const { project, worktrees } = await prepared(t);
  const run = (mode: WriteMode) =>
    hubRun({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github: github().connection, mode, worktrees } as never);
  const writes = () => ["agent.create.request", "workspace.create.request", "workspace.title.set.request"].map((type) => paseo.sent(type).length);
  const before = worktreeList(project.dispatch!.checkout);
  const planned = await run("plan");
  assert.deepEqual(writes(), [0, 0, 0]);
  assert.equal(worktreeList(project.dispatch!.checkout), before);
  assert.equal(planned.start.type, "creation");
  assert.equal(planned.start.listed, false);
  const sent = await run("send");
  assert.deepEqual(writes(), [1, 1, 1]);
  assert.deepEqual(startPlan(sent.start), startPlan(planned.start));
  // The executed creation is the planned one. For a new workspace the plan names the directory that Paseo's rule gives (worktreePath);
  // the executor takes the directory of the workspace that Paseo created, as this fake daemon makes it.
  const [created] = paseo.sent("agent.create.request") as any[];
  const [workspace] = [...paseo.workspaces.values()];
  assert.equal(created.config.cwd, workspace.workspaceDirectory);
  const { startCreation } = await import("../src/hub-start.ts");
  assert.deepEqual(created, agentCreateMessage(startCreation(planned.start, workspace.workspaceDirectory), created.requestId));
  assert.equal(created.agentId, planned.start.identity.agentId);
  assert.deepEqual(sent.state.creation, planned.start.identity);
});

for (const [stop, creates] of [["unapplied", 2], ["lost", 1]] as const) {
  test(`YF-06: a creation whose daemon ${stop === "unapplied" ? "stops before it applies it" : "applies it but loses the answer"} is uncertain, and the restart ${creates === 2 ? "sends the same keyed creation again" : "finds it by its key and sends nothing"}`, async (t) => {
    const { hubRun } = await runner() as any;
    const paseo = await daemon(t);
    const { project, worktrees } = await prepared(t);
    const run = () =>
      hubRun({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: github().connection, mode: "send", worktrees } as never);
    paseo.control.create = stop;
    const first = await run();
    assert.equal(first.state.issues[0].events[0].start, "uncertain");
    // The creation was requested: the state names it, as the released pass does.
    assert.deepEqual(first.state.creation, first.start.identity);
    paseo.control.create = "answer";
    const restart = await run();
    const creations = paseo.sent("agent.create.request") as any[];
    assert.equal(creations.length, creates);
    assert.equal(new Set(creations.map((message) => message.idempotencyKey)).size, 1);
    assert.equal(restart.state.issues[0].events[0].start, creates === 2 ? "created" : "exists");
    // The restart plans the same start in the workspace that the first pass created and that Paseo lists now.
    if (creates === 2) {
      assert.deepEqual([restart.start.key, restart.start.identity], [first.start.key, first.start.identity]);
      assert.deepEqual([first.start.listed, restart.start.listed], [false, true]);
    }
    else assert.equal(restart.start, null);
    // The workspace of the first pass is listed, so the restart creates no second one.
    assert.equal(paseo.sent("workspace.create.request").length, 1);
  });
}

// YF-06 review: a failed write of the workspace's preparation (its title, a push notice, the checkout, or the Bash guard) comes before
// the creation's request. The state then names no creation, as the released pass does, the event stays pending, and the restart starts it.
test("YF-06: a refused workspace title sends no creation and names none, the event stays pending, and the restart creates it once", async (t) => {
  const { hubRun } = await runner() as any;
  const { issueWorkspaceId } = await import("../src/issue-workspace.ts");
  const { project, worktrees } = await prepared(t);
  const paseo = await daemon(t, worktrees);
  const run = () =>
    hubRun({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, "send"), github: github().connection, mode: "send", worktrees } as never);
  paseo.control.title = "refuse";
  const refused = await run();
  assert.equal(refused.state.reason, `Cannot dispatch for project "example": Paseo did not set the title of the workspace ${issueWorkspaceId("example/one", 1)}: offline title refusal`);
  assert.equal(refused.state.creation, null);
  assert.deepEqual(refused.state.issues, [{ issue: 1, checkpoint: "Hub", events: [pending("pending")] }, unread]);
  assert.equal(paseo.sent("agent.create.request").length, 0);
  assert.deepEqual(paseo.sent("workspace.title.set.request").length, 1);
  paseo.control.title = "accept";
  const restart = await run();
  assert.equal(restart.state.reason, undefined);
  assert.deepEqual(restart.state.creation, restart.start.identity);
  assert.deepEqual(restart.state.issues[0], { issue: 1, checkpoint: "Hub", events: [pending("created")] });
  assert.equal(paseo.sent("agent.create.request").length, 1);
  assert.equal(paseo.sent("workspace.create.request").length, 1);
});

// YF-06 review: in login mode the worktree for the Bash guard is a fact of the plan. Both modes read the listing, and a missing worktree
// gives the same reason and no message in both. The guard goes in before the send.
test("YF-06: in login mode a living agent without a listed worktree gets no message in a dry run and in a send pass, with the same reason", async (t) => {
  const { hubDispatch, reportHub } = await runner();
  const { reportDryRun } = await import("../src/dry-run.ts");
  const { project: apps } = await prepared(t);
  const { githubApps: _, ...rest } = apps.dispatch!;
  const project: ProjectConfiguration = { ...apps, dispatch: { ...rest, githubLogin: { login: "example-author", name: "YADA Test", email: "yada@example.com" } } };
  const paseo = await livingDaemon(t);
  const states = [];
  for (const mode of ["plan", "send"] as const) {
    const listings = paseo.sent("fetch_workspaces_request").length;
    const state = await hubDispatch({ projectName: "example", configuration: project, ready, now, host, paseo: options(paseo.url, mode), github: pmComments().connection, mode });
    assert.equal(paseo.sent("fetch_workspaces_request").length - listings, 1, mode);
    const effects = reportDryRun({ state: reportHub(ready, state), stages: { hub: state, archiving: null }, blocked: null }).effects;
    assert.deepEqual(effects, [], mode);
    states.push(state);
  }
  const [planned, sent] = states;
  assert.match(planned.reason ?? "", /^Cannot dispatch for project "example": Paseo lists no worktree of the workspace wks_[0-9a-f]{16} of issue #1, so YADA cannot install the Bash guard for agent /);
  assert.deepEqual(sent, planned);
  assert.equal(paseo.sent("send_agent_message_request").length, 0);
});

test("YF-06: in login mode a dry run and a send pass plan the same keyed message; the dry run writes nothing, and GitHub Apps list no workspace in either mode", async (t) => {
  const { hubDispatch } = await runner();
  const { issueWorkspaceId } = await import("../src/issue-workspace.ts");
  const { project: apps, git } = await prepared(t);
  const { githubApps: _, ...rest } = apps.dispatch!;
  const project: ProjectConfiguration = { ...apps, dispatch: { ...rest, githubLogin: { login: "example-author", name: "YADA Test", email: "yada@example.com" } } };
  const root = await mkdtemp(join(tmpdir(), "yada-living-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "yada-workspace-1");
  git(["worktree", "add", "-q", "-b", "yada/issue-1", directory, "origin/main"]);
  const workspace = {
    id: issueWorkspaceId("example/one", 1), workspaceKind: "worktree", workspaceDirectory: directory, worktreeSlug: "yada-workspace-1",
    project: { checkout: { worktreeRoot: directory, isPaseoOwnedWorktree: true, mainRepoRoot: null } },
  };
  const paseo = await livingDaemon(t, [workspace]);
  const pass = (configuration: ProjectConfiguration, mode: WriteMode, url = paseo.url) =>
    hubDispatch({ projectName: "example", configuration, ready, now, host, paseo: options(url, mode), github: pmComments().connection, mode });
  const planned = await pass(project, "plan");
  assert.equal(paseo.sent("send_agent_message_request").length, 0);
  assert.equal(existsSync(join(directory, ".claude", "settings.local.json")), false);
  const sent = await pass(project, "send");
  assert.deepEqual(sent.message, planned.message);
  const requests = paseo.sent("send_agent_message_request") as any[];
  assert.deepEqual(requests.map((request) => request.messageId), [planned.message!.messageId]);
  assert.ok(existsSync(join(directory, ".claude", "settings.local.json")));
  // GitHub Apps: no workspace listing, in a dry run and in a send pass.
  const appsDaemon = await livingDaemon(t);
  await pass(configuration, "plan", appsDaemon.url);
  await pass(configuration, "send", appsDaemon.url);
  assert.deepEqual(appsDaemon.sent("fetch_workspaces_request"), []);
  assert.equal(appsDaemon.sent("send_agent_message_request").length, 1);
});
