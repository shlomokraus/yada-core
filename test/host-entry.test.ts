import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fakePaseo } from "./fake-paseo.ts";

// The review gaps of the host settings (Book chapter 3, "The local override"). The settings path of a hook is data only: it can never
// select the program or the script. Each entry point validates a present project configuration with its local override in the same way.
// No test runs a hook, a provider, or a real gh: the paths are inert, and a fake gh only records a call that must not happen.
const startup = () => import("../src/startup.ts") as Promise<Record<string, any>>;
const agentCli = async (...args: unknown[]) => ((await import("../src/agent-cli.ts")).agentCli as (...args: unknown[]) => Promise<unknown>)(...args);

const source = fileURLToPath(new URL("..", import.meta.url));
const roles = { Product: { provider: "claude" }, Architect: { provider: "claude" } };
const github = { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } };
const project = (run: string[]) => ({
  github, owner: "alice",
  dispatch: {
    checkout: "/srv/tracked/one", baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/srv/tracked/decisions-key", roles,
    hooks: [{ name: "alert", on: "timer-failing", timeoutSeconds: 30, run }],
  },
});
const local = JSON.stringify({ dispatch: { hooks: { alert: { settings: "/srv/inert/alert.json" } } } });

async function load(configuration: unknown, localOverride?: string) {
  const { step } = await startup();
  const input = { type: "ProjectConfigRead", contents: JSON.stringify(configuration), ...localOverride === undefined ? {} : { localOverride } };
  return step({ phase: "Startup", checkpoint: "LoadProject", projectName: "one" }, input);
}

test("the settings path fills only the value after --settings, behind the fixed program and script", async () => {
  const { state, actions } = await load(project(["node", "projects/one/hooks/alert.ts", "--channel", "ops", "--settings", "{settings}"]), local);
  assert.equal(state.checkpoint, "ProjectLoaded", state.reason);
  assert.deepEqual(state.configuration.dispatch.hooks[0].run, ["node", "projects/one/hooks/alert.ts", "--channel", "ops", "--settings", "/srv/inert/alert.json"]);
  assert.equal(actions[0].type, "ReadBoard");
});

test("a placeholder in the command position, outside a --settings value, twice, or inside a longer argument fails with no action", async () => {
  const runs = [
    ["{settings}", "projects/one/hooks/alert.ts", "--settings", "{settings}"],
    ["{settings}"],
    ["node", "{settings}"],
    ["node", "{settings}", "--settings", "/srv/inert/fixed.json"],
    ["node", "--settings", "{settings}"],
    ["node", "projects/one/hooks/alert.ts", "{settings}"],
    ["node", "projects/one/hooks/alert.ts", "--other", "{settings}"],
    ["node", "projects/one/hooks/alert.ts", "--settings", "{settings}", "--settings", "{settings}"],
    ["node", "projects/one/hooks/alert.ts", "--settings", "{settings}", "{settings}"],
    ["node", "projects/one/hooks/alert.ts", "--settings={settings}"],
    ["node", "projects/one/hooks/alert.ts", "--settings", "{settings}/alert.json"],
    ["node{settings}", "projects/one/hooks/alert.ts", "--settings", "{settings}"],
  ];
  for (const run of runs) {
    for (const override of [local, undefined]) {
      const { state, actions } = await load(project(run), override);
      assert.equal(state.checkpoint, "ProjectLoadFailed", `${JSON.stringify(run)} ${override ?? "no local"}`);
      assert.deepEqual(actions, [], JSON.stringify(run));
      assert.doesNotMatch(state.reason, /\/srv\/inert/, JSON.stringify(run));
    }
  }
});

test("a literal hook without a placeholder loads unchanged", async () => {
  const literal = ["node", "projects/one/hooks/alert.ts", "--settings", "/srv/tracked/alert.json"];
  assert.deepEqual((await load(project(literal))).state.configuration.dispatch.hooks[0].run, literal);

});

async function directory(t: TestContext, entries: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "yada-host-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(entries)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

// The prompt command validates a present configuration and its local override as the run command does. A project with prompts and
// without a configuration file keeps the Hub's default run limit.
test("the prompt command loads a present configuration with its local override, and fails for an invalid one as run does", async (t) => {
  const trackedPolicy = JSON.stringify(project(["node", "projects/one/hooks/alert.ts", "--settings", "/srv/tracked/alert.json"]));
  const valid = await directory(t, {
    "example/config.json": trackedPolicy, "example/config.local.json": JSON.stringify({ dispatch: { checkout: "/srv/inert/yada" } }), "brief.md": "Do it.\n",
  });
  const tracked = await agentCli(["prompt", "example", "worker"], { projects: await directory(t, { "example/config.json": trackedPolicy }) });
  assert.equal(typeof tracked, "string");
  assert.equal(await agentCli(["prompt", "example", "worker"], { projects: valid }), tracked);
  assert.equal(typeof await agentCli(["prompt", "example", "worker"], { projects: await directory(t, { "other/config.json": "{}" }) }), "string");
  const cases: [Record<string, string>, RegExp][] = [
    [{ "example/config.json": trackedPolicy, "example/config.local.json": "{" }, /config\.local\.json must be valid JSON/],
    [{ "example/config.json": trackedPolicy, "example/config.local.json": '{"dispatch":{"agentLogin":"mallory"}}' }, /must contain only host settings/],
    [{ "example/config.json": "{" }, /must be valid JSON/],
    [{ "example/config.json": '{"github":{"repository":"example/one","project":7}}' }, /needs/],
  ];
  for (const [entries, reason] of cases) {
    const projects = await directory(t, { ...entries, "brief.md": "Do it.\n" });
    for (const args of [["prompt", "example", "worker"], ["run", "example", "worker", "--brief", join(projects, "brief.md")]]) {
      const result = await agentCli(args, { projects, paseo: { url: "ws://127.0.0.1:9/never" } });
      assert.ok(result instanceof Error, `${args[0]} ${JSON.stringify(entries)}`);
      assert.match(result.message, reason, `${args[0]} ${JSON.stringify(entries)}`);
    }
  }
  const unreadable = await directory(t, { "example/config.json": trackedPolicy });
  await mkdir(join(unreadable, "example", "config.local.json"));
  const result = await agentCli(["prompt", "example", "worker"], { projects: unreadable });
  assert.ok(result instanceof Error);
  assert.match(result.message, /Cannot read projects\/example\/config\.local\.json/);
});

// A fake gh on PATH that records each call. The tests assert that it is never called.
async function fakeGh(root: string): Promise<{ path: string; called: () => Promise<boolean> }> {
  const bin = join(root, "fake-bin");
  const marker = join(root, "gh-called");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gh"), `#!/bin/sh\necho called >> "${marker}"\necho ghs_fakeTokenThatIsNeverUsed000000\n`);
  await chmod(join(bin, "gh"), 0o755);
  return { path: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, called: () => stat(marker).then(() => true, () => false) };
}

function launch(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, node: string[] = []) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [...node, file, ...args], { cwd, env, timeout: 20_000 },
      (error, stdout, stderr) => done({ status: error ? Number(error.code) : 0, stdout, stderr }));
  });
}

const appConfig = JSON.stringify({
  github, owner: "alice",
  dispatch: {
    checkout: "/srv/tracked/one", baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/srv/tracked/decisions-key", roles,
    githubApps: { author: { appId: 1, keyFile: "/srv/inert/author.pem", login: "author-bot[bot]", userId: 11 } },
  },
});
const loginConfig = JSON.stringify({
  github: { ...github, repository: "example/two" }, owner: "alice",
  dispatch: {
    checkout: "/srv/tracked/two", baseBranch: "main", agentLogin: "agent-login", decisionsKeyFile: "/srv/tracked/decisions-key", roles,
    githubLogin: { login: "agent-login", name: "Agent", email: "agent@example.com" },
  },
});
const invalidLocal = { "{": /valid JSON/, '{"dispatch":{"agentLogin":"mallory"}}': /only host settings/ };

// The token command runs from a root of links to the YADA source, so it reads the projects of that root.
test("the token command fails for an invalid local override before any credential lookup, in both auth modes", async (t) => {
  for (const [name, config] of [["one", appConfig], ["two", loginConfig]]) {
    for (const [text, reason] of Object.entries(invalidLocal)) {
      const root = await directory(t, { [`projects/${name}/config.json`]: config, [`projects/${name}/config.local.json`]: text });
      await symlink(join(source, "src"), join(root, "src"));
      await symlink(join(source, "bin"), join(root, "bin"));
      const gh = await fakeGh(root);
      const env = { PATH: gh.path, HOME: join(root, "home"), XDG_CACHE_HOME: join(root, "cache") };
      const result = await launch(join(root, "src", "token-cli.ts"), [name], root, env, ["--preserve-symlinks", "--preserve-symlinks-main"]);
      assert.equal(result.status, 1, `${name} ${text}`);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^yada token: Local configuration projects\/\w+\/config\.local\.json /, `${name} ${text}`);
      assert.match(result.stderr, reason);
      assert.equal(await gh.called(), false, `${name} ${text}`);
      await assert.rejects(stat(join(root, "cache")), { code: "ENOENT" });
    }
  }
});

// The timer's round in a root without git: the code update is not part of the round process. The pass of a project whose configuration
// does not load is skipped without a token, so the round never asks gh for one.
test("the timer round skips the pass of a project whose local override is invalid, without a credential lookup", async (t) => {
  for (const [name, config] of [["one", appConfig], ["two", loginConfig]]) {
    for (const text of Object.keys(invalidLocal)) {
      const root = await directory(t, { [`projects/${name}/config.json`]: config, [`projects/${name}/config.local.json`]: text });
      const gh = await fakeGh(root);
      const env = {
        PATH: gh.path, HOME: join(root, "home"), XDG_CACHE_HOME: join(root, "cache"), YADA_TIMER_PROJECTS: name, YADA_TIMER_NO_INCIDENTS: "1",
      };
      const result = await launch(join(source, "src", "timer-cli.ts"), ["round"], root, env);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const record = JSON.parse(result.stdout.split("\n").find((line) => line.startsWith("yada-timer-record:v1 "))!.slice("yada-timer-record:v1 ".length));
      assert.deepEqual([record.project, record.classification, record.reason], [name, "failed", "Cannot get a GitHub token."], `${name} ${text}`);
      assert.equal(await gh.called(), false, `${name} ${text}`);
    }
  }
});

// The read of a project's files has three outcomes (Book chapter 3, "The local override"): missing, when neither config.json nor
// config.local.json exists; unreadable, when config.json exists but cannot be read, or when config.local.json exists without
// config.json; and read. A failed read is never the same as a missing project.
const files = () => import("../src/project-files.ts") as Promise<Record<string, any>>;
const boardOnly = JSON.stringify({ github, owner: "alice" });
const canDenyRead = typeof process.getuid === "function" && process.getuid() !== 0;

// The roots of the read cases: each holds the files of the project "example" under projects/.
async function readCases(t: TestContext) {
  const missing = await directory(t, { "projects/other/config.json": "{}" });
  const folder = await directory(t, { "projects/example/config.json/inner": "" });
  const orphan = await directory(t, { "projects/example/config.local.json": '{"dispatch":{"checkout":"/srv/inert/yada"}}' });
  const orphanFolder = await directory(t, { "projects/example/config.local.json/inner": "" });
  const denied = await directory(t, { "projects/example/config.json": boardOnly });
  await chmod(join(denied, "projects", "example", "config.json"), 0o000);
  return { missing, folder, orphan, orphanFolder, denied };
}

test("the project read tells a missing policy from an unreadable one and from an orphan local override, without file content", async (t) => {
  const { readProjectFiles } = await files();
  const roots = await readCases(t);
  assert.deepEqual(await readProjectFiles(join(roots.missing, "projects"), "example"), { status: "missing" });
  const unreadable = (reason: RegExp) => async (root: string) => {
    const read = await readProjectFiles(join(root, "projects"), "example");
    assert.equal(read.status, "unreadable", root);
    assert.match(read.reason, reason, root);
    assert.doesNotMatch(read.reason, /srv\/inert|alice/, root);
    assert.equal("contents" in read, false);
  };
  await unreadable(/^Cannot read projects\/example\/config\.json\.$/)(roots.folder);
  if (canDenyRead) await unreadable(/^Cannot read projects\/example\/config\.json\.$/)(roots.denied);
  await unreadable(/^projects\/example\/config\.local\.json exists without projects\/example\/config\.json\.$/)(roots.orphan);
  await unreadable(/^projects\/example\/config\.local\.json exists without projects\/example\/config\.json\.$/)(roots.orphanFolder);
  const read = await directory(t, { "projects/example/config.json": boardOnly, "projects/example/config.local.json": "{}" });
  assert.deepEqual(await readProjectFiles(join(read, "projects"), "example"), { status: "read", contents: boardOnly, localOverride: "{}" });
  assert.deepEqual(await readProjectFiles(join(roots.denied, "projects"), "none"), { status: "missing" });
});

test("the agent command: a true prompt-only project renders, and an unreadable policy or an orphan local override fails both commands", async (t) => {
  const roots = await readCases(t);
  assert.equal(typeof await agentCli(["prompt", "example", "worker"], { projects: join(roots.missing, "projects") }), "string");
  const brief = join(roots.missing, "brief.md");
  await writeFile(brief, "Do it.\n");
  for (const [root, reason] of [
    [roots.folder, /^Cannot read projects\/example\/config\.json\.$/], [roots.orphan, /config\.local\.json exists without/],
    [roots.orphanFolder, /config\.local\.json exists without/], ...canDenyRead ? [[roots.denied, /^Cannot read projects\/example\/config\.json\.$/]] : [],
  ] as [string, RegExp][]) {
    for (const args of [["prompt", "example", "worker"], ["run", "example", "worker", "--brief", brief]]) {
      const result = await agentCli(args, { projects: join(root, "projects"), paseo: { url: "ws://127.0.0.1:9/never" } });
      assert.ok(result instanceof Error, `${args[0]} ${root}`);
      assert.match(result.message, reason, `${args[0]} ${root}`);
    }
  }
});

test("a valid board-only project renders its prompt, and its run is a configuration error before any provider or git call", async (t) => {
  const projects = await directory(t, { "example/config.json": boardOnly, "brief.md": "Do it.\n" });
  assert.equal(typeof await agentCli(["prompt", "example", "worker"], { projects }), "string");
  // A fake Paseo that records each connection. The run must make none.
  const paseo = await fakePaseo(t);
  const options = { projects, path: "", paseo: { url: paseo.url, connectTimeoutMs: 1000, responseTimeoutMs: 1000, createTimeoutMs: 1000 } };
  const result = await agentCli(["run", "example", "worker", "--brief", join(projects, "brief.md")], options);
  assert.ok(result instanceof Error && !(result instanceof TypeError), String(result));
  assert.equal(result.message, 'Configuration for project "example" needs dispatch for a run.');
  assert.equal(paseo.connections(), 0);
  assert.deepEqual(paseo.received, []);
});

test("the token command, the timer round, the stall alert, and the Tracker fail closed for an unreadable policy or an orphan local override", async (t) => {
  for (const kind of ["folder", "orphan", ...canDenyRead ? ["denied"] : []] as const) {
    const roots = await readCases(t);
    const root = roots[kind];
    await writeFile(join(root, "yada.local.json"), '{"timer":{"incidentProject":"example"}}');
    await symlink(join(source, "src"), join(root, "src"));
    await symlink(join(source, "bin"), join(root, "bin"));
    const gh = await fakeGh(root);
    const env = { PATH: gh.path, HOME: join(root, "home"), XDG_CACHE_HOME: join(root, "cache") };
    const reason = kind === "orphan" ? "projects/example/config.local.json exists without projects/example/config.json." : "Cannot read projects/example/config.json.";

    const token = await launch(join(root, "src", "token-cli.ts"), ["example"], root, env, ["--preserve-symlinks", "--preserve-symlinks-main"]);
    assert.deepEqual(token, { status: 1, stdout: "", stderr: `yada token: ${reason}\n` }, kind);

    const round = await launch(join(source, "src", "timer-cli.ts"), ["round"], root, { ...env, YADA_TIMER_PROJECTS: "example", YADA_TIMER_NO_INCIDENTS: "1" });
    const record = JSON.parse(round.stdout.split("\n").find((line) => line.startsWith("yada-timer-record:v1 "))!.slice("yada-timer-record:v1 ".length));
    assert.deepEqual([record.project, record.classification, record.reason], ["example", "failed", "Cannot get a GitHub token."], kind);

    const alert = await launch(join(source, "src", "timer-cli.ts"), ["alert", "3", "2026-11-11T08:12:05.000Z", "300000"], root, env);
    assert.deepEqual(alert, { status: 0, stdout: `yada-timer: No stall alert: ${reason}\n`, stderr: "" }, kind);

    const tracker = await launch(join(source, "src", "cli.ts"), ["start", "example"], root,
      { ...env, GH_TOKEN: "inert", GITHUB_GRAPHQL_URL: "http://127.0.0.1:9/graphql", YADA_PASEO_URL: "ws://127.0.0.1:9/never" });
    assert.equal(tracker.status, 1, kind);
    const failure = JSON.parse(tracker.stdout);
    assert.deepEqual([failure.checkpoint, failure.reason], ["ProjectLoadFailed", reason], kind);

    assert.equal(await gh.called(), false, kind);
    await assert.rejects(stat(join(root, "cache")), { code: "ENOENT" });
  }
});

test("the timer hooks log an unreadable policy, and a missing project has no hooks and no line", async (t) => {
  const { runTimerHooks } = await import("../src/timer-runner.ts") as Record<string, any>;
  const roots = await readCases(t);
  const record = {
    project: "example", startedAt: "2026-11-11T08:00:00.000Z", durationMs: 1, commit: "", exitStatus: 1, classification: "failed", checkpoint: null,
    reason: "test", streak: 10, firstFailureAt: "2026-11-11T07:00:00.000Z", busySince: null, recovery: null, wrote: false,
  };
  for (const [root, lines] of [
    [roots.missing, []], [roots.folder, ['No timer hook for project "example": Cannot read projects/example/config.json.']],
    [roots.orphan, ['No timer hook for project "example": projects/example/config.local.json exists without projects/example/config.json.']],
  ] as [string, string[]][]) {
    const logged: string[] = [];
    const run = async () => { throw new Error("no hook may run"); };
    await runTimerHooks([record], [], { directory: root, run, log: (line: string) => logged.push(line) });
    assert.deepEqual(logged, lines, root);
  }
});

// A configured file can be a symbolic link whose target is gone for a while. Such a link is present: a failed read of it is a read
// error, never the absence that selects the tracked defaults or no host file. A link to a readable file reads as that file.
async function linkCases(t: TestContext) {
  const target = await directory(t, { "policy.json": boardOnly, "local.json": '{"github":{"boardOwner":"shared-org","project":42}}', "host.json": '{"timer":{"projects":["example"]}}' });
  const root = await directory(t, { "projects/example/.keep": "" });
  const link = (to: string, at: string) => symlink(to, join(root, at));
  return { root, target, link };
}

test("a broken link of config.json, config.local.json, or yada.local.json is unreadable, and a link to a readable file reads", async (t) => {
  const { readProjectFiles } = await files();
  const { readTimerHost } = await import("../src/timer-runner.ts") as Record<string, any>;
  const linked = await linkCases(t);
  await linked.link(join(linked.target, "policy.json"), "projects/example/config.json");
  await linked.link(join(linked.target, "local.json"), "projects/example/config.local.json");
  await linked.link(join(linked.target, "host.json"), "yada.local.json");
  assert.deepEqual(await readProjectFiles(join(linked.root, "projects"), "example"),
    { status: "read", contents: boardOnly, localOverride: '{"github":{"boardOwner":"shared-org","project":42}}' });
  assert.deepEqual(await readTimerHost(linked.root), { projects: ["example"], incidentProject: null });

  const gone = join(linked.target, "gone.json");
  const policy = await linkCases(t);
  await policy.link(gone, "projects/example/config.json");
  assert.deepEqual(await readProjectFiles(join(policy.root, "projects"), "example"), { status: "unreadable", reason: "Cannot read projects/example/config.json." });
  await policy.link(join(policy.target, "local.json"), "projects/example/config.local.json");
  assert.deepEqual(await readProjectFiles(join(policy.root, "projects"), "example"), { status: "unreadable", reason: "Cannot read projects/example/config.json." });

  const local = await linkCases(t);
  await local.link(join(local.target, "policy.json"), "projects/example/config.json");
  await local.link(gone, "projects/example/config.local.json");
  assert.deepEqual(await readProjectFiles(join(local.root, "projects"), "example"), { status: "read", contents: boardOnly, localOverride: null });

  const orphan = await linkCases(t);
  await orphan.link(gone, "projects/example/config.local.json");
  assert.deepEqual(await readProjectFiles(join(orphan.root, "projects"), "example"),
    { status: "unreadable", reason: "projects/example/config.local.json exists without projects/example/config.json." });

  const host = await linkCases(t);
  await host.link(gone, "yada.local.json");
  assert.equal(await readTimerHost(host.root), "Cannot read yada.local.json.");
  assert.deepEqual(await readTimerHost((await linkCases(t)).root), { projects: null, incidentProject: null });
});

test("the Tracker, the token command, and the timer round stop for a broken link before a board read or a credential lookup", async (t) => {
  for (const at of ["projects/example/config.json", "projects/example/config.local.json", "yada.local.json"]) {
    const linked = await linkCases(t);
    const { root } = linked;
    if (at !== "projects/example/config.json") await linked.link(join(linked.target, "policy.json"), "projects/example/config.json");
    await linked.link(join(linked.target, "gone.json"), at);
    await symlink(join(source, "src"), join(root, "src"));
    await symlink(join(source, "bin"), join(root, "bin"));
    const gh = await fakeGh(root);
    const env = { PATH: gh.path, HOME: join(root, "home"), XDG_CACHE_HOME: join(root, "cache") };
    // A fake GraphQL server records each request. The Tracker must send none.
    const requests: string[] = [];
    const { createServer } = await import("node:http");
    const server = createServer((request, reply) => { requests.push(request.url ?? ""); reply.writeHead(500).end(); });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    t.after(() => server.close());
    const graphql = `http://127.0.0.1:${(server.address() as { port: number }).port}/graphql`;

    if (at === "yada.local.json") {
      const round = await launch(join(source, "src", "timer-cli.ts"), ["round"], root, { ...env, YADA_TIMER_NO_INCIDENTS: "1" });
      assert.deepEqual(round, { status: 1, stdout: "yada-timer: Cannot run the round: Cannot read yada.local.json.\n", stderr: "" });
    } else {
      const reason = at.endsWith("config.json") ? "Cannot read projects/example/config.json." : "Cannot read projects/example/config.local.json.";
      const tracker = await launch(join(source, "src", "cli.ts"), ["start", "example"], root,
        { ...env, GH_TOKEN: "inert", GITHUB_GRAPHQL_URL: graphql, YADA_PASEO_URL: "ws://127.0.0.1:9/never" });
      assert.equal(tracker.status, 1, at);
      const failure = JSON.parse(tracker.stdout);
      assert.deepEqual([failure.checkpoint, failure.reason], ["ProjectLoadFailed", reason], at);
      const token = await launch(join(root, "src", "token-cli.ts"), ["example"], root, env, ["--preserve-symlinks", "--preserve-symlinks-main"]);
      assert.equal(token.status, 1, at);
      assert.equal(token.stdout, "");
      if (at.endsWith("config.json")) assert.equal(token.stderr, `yada token: ${reason}\n`);
      const round = await launch(join(source, "src", "timer-cli.ts"), ["round"], root, { ...env, YADA_TIMER_PROJECTS: "example", YADA_TIMER_NO_INCIDENTS: "1" });
      const record = JSON.parse(round.stdout.split("\n").find((line) => line.startsWith("yada-timer-record:v1 "))!.slice("yada-timer-record:v1 ".length));
      assert.deepEqual([record.classification, record.reason], ["failed", "Cannot get a GitHub token."], at);
    }
    assert.deepEqual(requests, [], at);
    assert.equal(await gh.called(), false, at);
    await assert.rejects(stat(join(root, "cache")), { code: "ENOENT" });
  }
});
