import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, stat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { derivedAgentId } from "../src/request.ts";
import { fakePaseo, session } from "./fake-paseo.ts";
import { clonedRepository } from "./git-repository.ts";

// src/agent-cli.ts as a person runs it (Book chapter 17), with a temporary brief file.
const root = fileURLToPath(new URL("..", import.meta.url));
const cli = join(root, "src", "agent-cli.ts");
const roles = ["product", "architect", "worker", "reviewer", "fixer", "documenter"];
const lead = "A person started you by hand, not a GitHub event. You have no event context, no command, and no context from YADA, and YADA "
  + "does not track this run. The brief below is your task: it takes the place of the issue text and of the brief of your command. "
  + "Where your prompt reads the event context, your command, or the context from YADA, use the brief.";

function run(args: string[]) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [cli, ...args], { cwd: root, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => done({ status: error ? Number(error.code) : 0, stdout, stderr }));
  });
}

async function brief(t: TestContext, text: string) {
  const directory = await mkdtemp(join(tmpdir(), "yada-agent-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "brief.md");
  await writeFile(file, text);
  return file;
}

// The in-process CLI. It loads inside the tests, as it did while they were marked todo.
const agentCli = async (...args: unknown[]) => ((await import("../src/agent-cli.ts")).agentCli as (...args: unknown[]) => Promise<unknown>)(...args);

const rendered = async (role: string, runtime = "1h") => {
  const { readRolePrompt } = await import("../src/role-prompt.ts");
  const text = await readRolePrompt("example", (role[0].toUpperCase() + role.slice(1)) as never, runtime);
  assert.ok(typeof text === "string");
  return text;
};

test("the prompt command prints each role prompt of the example byte for byte", async () => {
  for (const project of ["example"]) {
    for (const role of roles) {
      assert.deepEqual(await run(["prompt", project, role]), { status: 0, stdout: await rendered(role), stderr: "" }, `${project} ${role}`);
    }
  }
});

test("the prompt command with a brief prints the role prompt, the First message heading, and the first message", async (t) => {
  const file = await brief(t, "Report the version.\n\n");
  for (const project of ["example"]) {
    for (const role of roles) {
      const stdout = `${(await rendered(role)).replace(/\n+$/, "")}\n\n# First message\n\n${lead}\n\nBrief:\nReport the version.\n`;
      assert.deepEqual(await run(["prompt", project, role.toUpperCase(), "--brief", file]), { status: 0, stdout, stderr: "" }, `${project} ${role}`);
    }
  }
});

test("each error writes one line to stderr, nothing to stdout, and exits with status 1", async (t) => {
  const names = (await readdir(join(root, "projects"))).sort();
  const available = [];
  for (const name of names) if (await stat(join(root, "projects", name, "prompts", "values.json")).then((file) => file.isFile(), () => false)) available.push(name);
  const failed = (reason: string) => ({ status: 1, stdout: "", stderr: `yada agent: ${reason}\n` });
  const usage = "Usage: node src/agent-cli.ts prompt <project> <role> [--brief <file>] | run <project> <role> --brief <file> [--base <ref>] [--branch <name>]";
  assert.deepEqual(await run([]), failed(usage));
  assert.deepEqual(await run(["prompt", "example", "worker", "extra"]), failed(usage));
  assert.deepEqual(await run(["prompt", "missing", "worker"]), failed(`Unknown project "missing". The projects are ${available.join(", ")}.`));
  assert.deepEqual(await run(["prompt", "../example", "worker"]), failed(`Unknown project "../example". The projects are ${available.join(", ")}.`));
  assert.deepEqual(await run(["prompt", "example", "auditor"]), failed('Unknown role "auditor". The roles are product, architect, worker, reviewer, fixer, documenter.'));
  const empty = await brief(t, "\n");
  assert.deepEqual(await run(["prompt", "example", "worker", "--brief", empty]), failed(`The brief ${empty} is empty.`));
  const missing = join(root, "missing-brief.md");
  assert.deepEqual(await run(["prompt", "example", "worker", "--brief", missing]), failed(`Cannot read the brief ${missing}.`));
});

// The run command against a fake Paseo daemon, in process, with a cloned checkout and a synthetic app configuration whose checkout is that
// clone. A workspace creation adds a real git worktree of the clone below a temporary worktrees root.
const runId = "7d3f6c1e-2b4a-4c8d-9e0f-1a2b3c4d5e6f";
const agentKey = createHash("sha256").update(JSON.stringify(["yada.manual.v1", "example/widget", "Worker", runId])).digest("hex");
const workspaceKey = createHash("sha256").update(JSON.stringify(["yada.manual-workspace.v1", "example/widget", "Worker", runId])).digest("hex");
const workspaceId = `wks_${workspaceKey.slice(0, 16)}`;
const defaultBranch = `yada/manual-worker-${agentKey.slice(0, 8)}`;

// creation is the phase of each agent creation's receipt, or null for an answer with only an error.
async function started(t: TestContext, options: { tools?: string[]; creation?: string | null; workspace?: boolean } = {}) {
  const { creation = "completed", workspace: creates = true } = options;
  const clone = await clonedRepository(t);
  const directory = await mkdtemp(join(tmpdir(), "yada-agent-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const worktrees = join(directory, "worktrees");
  const projects = join(directory, "projects");
  const own = JSON.parse(await readFile(join(root, "projects", "example", "config.json"), "utf8"));
  const role = { provider: "claude", modeId: "default" };
  own.dispatch = {
    checkout: clone.checkout, tools: options.tools ?? ["git"], baseBranch: "main", agentLogin: "widget-author-bot",
    decisionsKeyFile: "/srv/keys/decisions", githubApps: { author: { appId: 101, keyFile: "/srv/keys/app.pem", login: "widget-author-bot[bot]", userId: 11 },
      reviewer: { appId: 102, keyFile: "/srv/keys/reviewer.pem", login: "widget-reviewer-bot[bot]", userId: 12 } },
    roles: { Product: role, Architect: role, Worker: { ...role, model: "claude-opus-5-5", thinkingOptionId: "medium", maxRuntime: "3h", idleTimeout: "20m" },
      Reviewer: role, Fixer: role, Documenter: role }, delivery: { requiredChecks: ["tests"] },
  };
  await mkdir(join(projects, "example"), { recursive: true });
  await writeFile(join(projects, "example", "config.json"), JSON.stringify(own));
  const file = await brief(t, "Report git config user.name.\n");
  const paseo = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    if (message.type === "workspace.create.request") {
      if (!creates) return answer("workspace.create.response", { workspace: null, error: "The worktree cannot be created.", setupTerminalId: null });
      const { source } = message;
      const path = join(worktrees, source.worktreeSlug);
      execFileSync("git", ["-C", source.cwd, "worktree", "add", "-q", "-b", source.branchName, path, source.refName], { stdio: "ignore" });
      answer("workspace.create.response", {
        workspace: {
          id: message.workspaceId, workspaceKind: "worktree", workspaceDirectory: path, worktreeSlug: source.worktreeSlug, title: null,
          project: { checkout: { worktreeRoot: path, isPaseoOwnedWorktree: true, mainRepoRoot: source.cwd } },
        },
        error: null, setupTerminalId: null,
      });
    } else if (message.type === "agent.create.request") {
      if (creation === null) return answer("agent.create.response", { agent: null, error: "The provider is not available.", creation: undefined });
      const receipt = {
        kind: "agent", idempotencyKey: message.idempotencyKey, revision: 5, phase: creation, agentId: message.agentId,
        error: creation === "completed" ? null : "The agent did not start.",
      };
      answer("agent.create.response", { agent: null, error: null, creation: receipt });
    }
  });
  const sent = (type: string) => paseo.received.map(({ message }) => message.message as Record<string, any>).filter((message) => message?.type === type);
  const call = (args: string[]) => agentCli(args, {
    projects, root: "/opt/yada", path: process.env.PATH ?? "", runId: () => runId,
    paseo: { url: paseo.url, connectTimeoutMs: 1000, responseTimeoutMs: 1000, createTimeoutMs: 5000 },
  });
  return { ...clone, worktrees, file, paseo, sent, call, worktree: join(worktrees, defaultBranch.replace(/[^a-z0-9]+/g, "-")) };
}

test("the run command creates a new workspace on the fetched base and starts the role's agent there, and prints its ID", async (t) => {
  const run = await started(t);
  const newer = run.push();
  assert.equal(await run.call(["run", "example", "worker", "--brief", run.file]), `${derivedAgentId(agentKey)}\n`);
  assert.deepEqual(run.sent("workspace.create.request").map(({ workspaceId: id, source }) => ({ id, refName: source.refName, branchName: source.branchName, cwd: source.cwd })),
    [{ id: workspaceId, refName: "origin/main", branchName: defaultBranch, cwd: run.checkout }]);
  const [created] = run.sent("agent.create.request");
  assert.equal(created.workspaceId, workspaceId);
  assert.deepEqual([created.config.model, created.config.modeId, created.config.thinkingOptionId, created.config.cwd], ["claude-opus-5-5", "default", "medium", run.worktree]);
  assert.equal(created.env.YADA_GITHUB_APP_ID, "101");
  assert.deepEqual(created.labels, { "yada.manual.project": "example/widget", "yada.manual.role": "Worker" });
  assert.equal(created.config.systemPrompt, await rendered("worker", "3h"));
  assert.match(created.initialPrompt, new RegExp(`\\n\\nWorktree: ${run.worktree}\\nBase commit: ${newer}\\nRole limits: idleTimeout 20m, maxRuntime 3h\\.\\n\\nBrief:\\nReport git config user\\.name\\.$`));
  // The worktree is on the run's branch at the base commit that the run fetched.
  const git = (args: string[]) => execFileSync("git", ["-C", run.worktree, ...args], { encoding: "utf8" }).trim();
  assert.deepEqual([git(["rev-parse", "HEAD"]), git(["branch", "--show-current"])], [newer, defaultBranch]);
});

test("the run command puts the worktree on the commit of --base and on the branch of --branch", async (t) => {
  const run = await started(t);
  run.push();
  assert.equal(await run.call(["run", "example", "worker", "--brief", run.file, "--base", run.first, "--branch", "yada/fix-parser"]), `${derivedAgentId(agentKey)}\n`);
  const git = (args: string[]) => execFileSync("git", ["-C", run.worktree, ...args], { encoding: "utf8" }).trim();
  assert.deepEqual([git(["rev-parse", "HEAD"]), git(["branch", "--show-current"])], [run.first, "yada/fix-parser"]);
  assert.match(run.sent("agent.create.request")[0].initialPrompt, new RegExp(`\\nBase commit: ${run.first}\\n`));
});

test("the run command makes no Paseo write before each read: an unknown base or a missing tool sends nothing", async (t) => {
  const run = await started(t);
  const unknown = await run.call(["run", "example", "worker", "--brief", run.file, "--base", "nope"]);
  assert.ok(unknown instanceof Error && unknown.message.startsWith(`Cannot read the commit of nope in ${run.checkout}: `), String(unknown));
  assert.deepEqual(run.sent("workspace.create.request"), []);
  const tool = await started(t, { tools: ["git", "yada-no-such-tool"] });
  assert.deepEqual(await tool.call(["run", "example", "worker", "--brief", tool.file]), new Error("yada-no-such-tool is not on this host."));
  assert.equal(tool.paseo.connections(), 0);
  const missing = await run.call(["run", "example", "worker", "--brief", join(root, "missing-brief.md")]);
  assert.deepEqual(missing, new Error(`Cannot read the brief ${join(root, "missing-brief.md")}.`));
});

test("a run's error after the workspace names the workspace and its directory, and an unclear creation names the agent", async (t) => {
  const failed = await started(t, { creation: "failed" });
  assert.deepEqual(await failed.call(["run", "example", "worker", "--brief", failed.file]),
    new Error(`Paseo creation failed: The agent did not start. The workspace ${workspaceId} is at ${failed.worktree}.`));
  const refused = await started(t, { creation: null });
  assert.deepEqual(await refused.call(["run", "example", "worker", "--brief", refused.file]),
    new Error(`Paseo did not create the agent: The provider is not available. The workspace ${workspaceId} is at ${refused.worktree}.`));
  const unclear = await started(t, { creation: "prompt_started" });
  assert.deepEqual(await unclear.call(["run", "example", "worker", "--brief", unclear.file]),
    new Error(`Paseo creation is still at prompt_started. The agent ${derivedAgentId(agentKey)} may exist. The workspace ${workspaceId} is at ${unclear.worktree}.`));
  const none = await started(t, { workspace: false });
  assert.deepEqual(await none.call(["run", "example", "worker", "--brief", none.file]),
    new Error(`Paseo did not create the workspace ${workspaceId}: The worktree cannot be created.`));
  assert.deepEqual(none.sent("agent.create.request"), []);
});

test("a run of a project without a configuration file is an error", async () => {
  const projects = await mkdtemp(join(tmpdir(), "yada-agent-projects-"));
  try {
    const file = join(projects, "brief.md");
    await writeFile(file, "Do it.\n");
    assert.deepEqual(await agentCli(["run", "example", "worker", "--brief", file], { projects }), new Error('Cannot read the configuration of project "example".'));
  } finally {
    await rm(projects, { recursive: true, force: true });
  }
});

test("the run command as a process writes the usage error for a run without a brief", async () => {
  const usage = "Usage: node src/agent-cli.ts prompt <project> <role> [--brief <file>] | run <project> <role> --brief <file> [--base <ref>] [--branch <name>]";
  assert.deepEqual(await run(["run", "example", "worker"]), { status: 1, stdout: "", stderr: `yada agent: ${usage}\n` });
});
