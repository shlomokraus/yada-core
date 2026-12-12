import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { costLine } from "../src/github.ts";
import { acquireProjectLock } from "../src/lock.ts";
import { clonedRepository } from "./git-repository.ts";

import * as runner from "../src/timer-runner.ts";
import * as timer from "../src/timer.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const timerCli = fileURLToPath(new URL("../src/timer-cli.ts", import.meta.url));
const limits = { busyLimitMs: 600_000, passLimitMs: 600_000 };
const secret = "ghs_timerTestToken0123456789";
const commit = "c".repeat(40);
let clock = 0;
const now = () => new Date(Date.UTC(2026, 9, 24, 8, 0, 0) + 1000 * clock++).toISOString();

async function directoryWith(t: TestContext, files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "yada-timer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), contents);
  }
  return directory;
}

const record = (project: string, changes: Record<string, unknown> = {}) => ({
  project, startedAt: "2026-10-24T07:59:00.000Z", durationMs: 1000, commit, exitStatus: 1, classification: "failed", checkpoint: "BoardReadFailed",
  reason: "Failed.", streak: 1, firstFailureAt: "2026-10-24T07:59:00.000Z", busySince: null, recovery: null, ...changes,
});

test("the record read takes the previous and current day's logs and gives the newest record of each project from the last 15 minutes", async (t) => {
  const now = "2026-10-25T00:05:00.000Z";
  const directory = await directoryWith(t, {
    "timer-2026-10-23.log": `${timer.recordLine(record("ancient", { startedAt: "2026-10-25T00:00:00.000Z" }))}\n`,
    "timer-2026-10-24.log": [
      timer.recordLine(record("yada", { startedAt: "2026-10-24T23:50:00.000Z", streak: 7 })),
      timer.recordLine(record("old", { startedAt: "2026-10-24T23:49:59.999Z" })),
      "yada-timer-loop: 2026-10-24T23:50:00.000Z Round 1 started.",
      `| ${timer.recordLine(record("quoted", { startedAt: "2026-10-25T00:00:00.000Z" }))}`,
      "",
    ].join("\n"),
    // A round that was stopped mid-write leaves a torn last line.
    "timer-2026-10-25.log": [
      timer.recordLine(record("yada", { startedAt: "2026-10-25T00:01:00.000Z", streak: 8 })),
      timer.recordLine(record("another", { startedAt: "2026-10-25T00:02:00.000Z", streak: 4 })),
      "yada-timer-record:v1 {torn",
    ].join("\n"),
  });
  const logs: string[] = [];
  const records = timer.recentRecords(await runner.readLogLines(directory, now, (line: string) => logs.push(line)), now, timer.recordWindowMs);
  assert.deepEqual([...records.keys()].sort(), ["another", "yada"]);
  assert.equal(records.get("yada").streak, 8);
  assert.equal(records.get("another").streak, 4);
  assert.deepEqual(logs, []);
});

test("missing logs give no lines; a log that cannot be read gives no lines and is logged", async (t) => {
  const quiet: string[] = [];
  assert.deepEqual(await runner.readLogLines(join(tmpdir(), "yada-no-such-logs"), "2026-10-25T08:00:00.000Z", (line: string) => quiet.push(line)), []);
  assert.deepEqual(quiet, []);
  const directory = await directoryWith(t, {
    "timer-2026-10-24.log": `${timer.recordLine(record("yada", { startedAt: "2026-10-25T07:59:00.000Z" }))}\n`,
    "timer-2026-10-25.log/inside": "",
  });
  const logs: string[] = [];
  assert.deepEqual(await runner.readLogLines(directory, "2026-10-25T08:00:00.000Z", (line: string) => logs.push(line)), []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^Cannot read the log .*timer-2026-10-25\.log: /);
});

test("a day file of 1,000,000 lines gives every line and no log line", async (t) => {
  const count = 1_000_000;
  const directory = await directoryWith(t, {
    "timer-2026-10-24.log": "previous\n",
    "timer-2026-10-25.log": Array.from({ length: count }, (_, index) => `line ${index}`).join("\n"),
  });
  const logs: string[] = [];
  const lines = await runner.readLogLines(directory, "2026-10-25T08:00:00.000Z", (line: string) => logs.push(line));
  assert.deepEqual(logs, []);
  assert.equal(lines.length, count + 2);
  assert.deepEqual(lines.slice(0, 3), ["previous", "", "line 0"]);
  assert.equal(lines[lines.length - 1], `line ${count - 1}`);
});

const gitIn = (directory: string) => (args: string[]) => runner.runCommand("git", ["-C", directory, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });

test("the update fast-forwards main to origin/main, also when only untracked files exist", async (t) => {
  const repository = await clonedRepository(t);
  assert.deepEqual(await runner.updateCheckout(gitIn(repository.checkout)), { ok: true, commit: repository.first });
  const next = repository.push();
  await writeFile(join(repository.checkout, "untracked.txt"), "local\n");
  assert.deepEqual(await runner.updateCheckout(gitIn(repository.checkout)), { ok: true, commit: next });
  assert.equal(repository.git(["rev-parse", "HEAD"]), next);
});

test("the update skips a checkout off main, with tracked changes, ahead of origin, diverged, or without a fetch, and leaves it as it was (AC-4)", async (t) => {
  const cases: [string, (repository: Awaited<ReturnType<typeof clonedRepository>>) => Promise<void> | void, RegExp][] = [
    ["another branch", (repository) => { repository.git(["checkout", "-q", "-b", "fix"]); }, /^Code update failed: the checkout is on branch fix, not main\.$/],
    ["detached", (repository) => { repository.git(["checkout", "-q", "--detach"]); }, /^Code update failed: the checkout is not on a branch\.$/],
    ["tracked change", (repository) => writeFile(join(repository.checkout, "tracked.txt"), "changed\n"), /^Code update failed: the checkout has changes to tracked files\.$/],
    ["staged change", async (repository) => { await writeFile(join(repository.checkout, "new.txt"), "new\n"); repository.git(["add", "new.txt"]); }, /^Code update failed: the checkout has changes to tracked files\.$/],
    ["ahead", (repository) => { repository.git(["commit", "-q", "--allow-empty", "-m", "local"]); }, /^Code update failed: main has commits that origin\/main does not have\.$/],
    ["diverged", (repository) => { repository.git(["commit", "-q", "--allow-empty", "-m", "local"]); repository.push(); }, /^Code update failed: main cannot fast-forward to origin\/main: \S/],
    ["fetch failure", (repository) => { repository.git(["remote", "set-url", "origin", join(repository.origin, "missing")]); repository.push(); }, /^Code update failed: git fetch failed: \S/],
  ];
  for (const [name, prepare, reason] of cases) {
    const repository = await clonedRepository(t);
    await prepare(repository);
    const head = repository.git(["rev-parse", "HEAD"]);
    const update = await runner.updateCheckout(gitIn(repository.checkout));
    assert.equal(update.ok, false, name);
    assert.match(update.reason, reason, name);
    assert.equal(update.commit, head, name);
    assert.equal(repository.git(["rev-parse", "HEAD"]), head, name);
  }
});

test("a successful update starts the round at the new commit; a failed one records a skipped round and runs no round (AC-3, AC-4)", async (t) => {
  const repository = await clonedRepository(t);
  const next = repository.push();
  const calls: unknown[] = [];
  const status = await runner.updateRound(gitIn(repository.checkout), async (...args: unknown[]) => { calls.push(["skipped", ...args]); },
    async () => { calls.push(["round", repository.git(["rev-parse", "HEAD"])]); return 0; });
  assert.equal(status, 0);
  assert.deepEqual(calls, [["round", next]]);

  repository.git(["checkout", "-q", "-b", "fix"]);
  repository.push();
  calls.length = 0;
  assert.equal(await runner.updateRound(gitIn(repository.checkout), async (...args: unknown[]) => { calls.push(["skipped", ...args]); }, async () => { calls.push(["round"]); return 0; }), 0);
  assert.deepEqual(calls, [["skipped", next, "Code update failed: the checkout is on branch fix, not main."]]);
});

test("managed release runs its installed main without fetching and stops on a dirty checkout", async (t) => {
  const repository = await clonedRepository(t);
  const newer = repository.push();
  const calls: unknown[] = [];
  const run = () => runner.managedRound(gitIn(repository.checkout),
    async (commit: string, reason: string) => { calls.push(["skipped", commit, reason]); },
    async () => { calls.push(["round", repository.git(["rev-parse", "HEAD"])]); return 0; });
  assert.equal(await run(), 0);
  assert.deepEqual(calls, [["round", repository.first]]);
  assert.notEqual(newer, repository.first);
  calls.length = 0;
  await writeFile(join(repository.checkout, "tracked.txt"), "changed\n");
  assert.equal(await run(), 0);
  assert.deepEqual(calls, [["skipped", repository.first, "Managed release failed: the checkout has changes to tracked files."]]);
});

test("a local round runs the checkout's own commit on any branch, with changes and ahead of origin, without a fetch, and skips only a checkout without a commit", async (t) => {
  const { localRound } = runner as any;
  const repository = await clonedRepository(t);
  repository.git(["checkout", "-q", "-b", "demo"]);
  repository.git(["commit", "-q", "--allow-empty", "-m", "local only"]);
  const local = repository.git(["rev-parse", "HEAD"]);
  await writeFile(join(repository.checkout, "tracked.txt"), "changed\n");
  repository.push();
  const calls: unknown[] = [];
  const run = (git: (args: readonly string[]) => Promise<runner.CommandResult>) => localRound(git,
    async (commit: string, reason: string) => { calls.push(["skipped", commit, reason]); },
    async () => { calls.push(["round", repository.git(["rev-parse", "HEAD"])]); return 20; });
  assert.equal(await run(gitIn(repository.checkout)), 20);
  assert.deepEqual(calls, [["round", local]]);
  assert.equal(repository.git(["rev-parse", "origin/main"]), repository.first, "A local round must not fetch.");
  calls.length = 0;
  assert.equal(await run(async () => ({ status: 128, stdout: "", stderr: "fatal: ambiguous argument 'HEAD'" })), 0);
  assert.deepEqual(calls, [["skipped", "", "Local run failed: the checkout has no commit."]]);
});

test("the timer command runs only the projects of YADA_TIMER_PROJECTS, and with YADA_TIMER_NO_UPDATE=1 runs a branch ahead of origin without a fetch", async (t) => {
  const repository = await clonedRepository(t);
  repository.git(["checkout", "-q", "-b", "demo"]);
  repository.git(["commit", "-q", "--allow-empty", "-m", "local only"]);
  const local = repository.git(["rev-parse", "HEAD"]);
  repository.push();
  // A gh that prints a token, so that no pass reaches the host's gh.
  const bin = join(repository.checkout, "..", "bin");
  await mkdir(bin);
  await writeFile(join(bin, "gh"), "#!/bin/sh\necho ghs_fakeToken\n", { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, YADA_TIMER_PROJECTS: "demo", YADA_TIMER_NO_UPDATE: "1" };
  const result = await new Promise<{ status: unknown; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [timerCli], { cwd: repository.checkout, env, timeout: 30_000 }, (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split("\n").filter((line) => line.startsWith("yada-timer-pass ")).map((line) => line.split(" ")[1]), ["demo"]);
  const records = result.stdout.split("\n").filter((line) => line.startsWith(timer.recordPrefix)).map((line) => timer.parseRecord(line));
  assert.deepEqual(records.map((item) => [item?.project, item?.commit, item?.reason]), [["demo", local, 'Cannot read configuration for project "demo".']]);
  assert.equal(repository.git(["rev-parse", "HEAD"]), local);
  assert.equal(repository.git(["rev-parse", "origin/main"]), repository.first, "The round must not fetch.");

  const invalid = await new Promise<{ status: unknown; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [timerCli], { cwd: repository.checkout, env: { ...env, YADA_TIMER_PROJECTS: "demo,widget.x" }, timeout: 30_000 }, (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }));
  });
  assert.deepEqual(invalid, { status: 1, stdout: 'yada-timer: Cannot run the round: YADA_TIMER_PROJECTS holds "widget.x", which is not a project name.\n', stderr: "" });
});

function services(directory: string, previous: Map<string, unknown> = new Map(), passLimitMs = 600_000) {
  const written: string[] = [];
  const logged: string[] = [];
  const incidents: unknown[] = [];
  return {
    written, logged, incidents,
    services: {
      directory, enabledProjects: ["one", "two"], limits: { ...limits, passLimitMs }, now, write: (text: string) => { written.push(text); },
      log: (line: string) => { logged.push(line); },
      readLog: async () => [...previous.values()].map((item) => timer.recordLine(item as never)), incidents: async (records: unknown[]) => { incidents.push(records); },
    },
  };
}

test("the timer selects only the listed projects, even when their configuration is invalid", async (t) => {
  const directory = await directoryWith(t, {
    "projects/yada/config.json": "{broken",
    "projects/widget/config.json": "{}",
    "projects/omitted/config.json": "{}",
    "projects/invalid/config.json": "{broken",
    "projects/missing/other.txt": "no configuration",
  });
  assert.deepEqual(runner.projectNames(["yada", "widget", "yada"]), ["widget", "yada"]);
  const calls: string[] = [];
  const round = services(directory);
  round.services.enabledProjects = ["yada"];
  const records = await runner.passRound(round.services, async (project) => {
    calls.push(project);
    return { outcome: { kind: "skipped", project, commit, startedAt: now(), endedAt: now(), reason: "test" }, stderr: "" };
  });
  assert.deepEqual(calls, ["yada"]);
  assert.deepEqual(records.map((item) => item.project), ["yada"]);
  assert.deepEqual((await runner.skippedRound(round.services, commit, "test")).map((item) => item.project), ["yada"]);
  const [failed] = await runner.passRound(round.services, runner.timerPass({
    cli, cwd: directory, env: process.env, commit, limits, killGraceMs: 1000, now, token: async () => secret,
  }));
  assert.deepEqual([failed.project, failed.classification, failed.checkpoint, failed.reason],
    ["yada", "failed", "ProjectLoadFailed", 'Configuration for project "yada" must be valid JSON.']);
  assert.equal(round.incidents.length, 3);
});

test("a missing allowlisted project directory produces a failed pass", async (t) => {
  const directory = await directoryWith(t, { "projects/widget/config.json": "{}" });
  const round = services(directory);
  round.services.enabledProjects = ["yada"];
  const [failed] = await runner.passRound(round.services, runner.timerPass({
    cli, cwd: directory, env: process.env, commit, limits, killGraceMs: 1000, now, token: async () => secret,
  }));
  assert.deepEqual([failed.project, failed.classification, failed.checkpoint, failed.reason],
    ["yada", "failed", "ProjectLoadFailed", 'Cannot read configuration for project "yada".']);
  assert.equal(round.incidents.length, 1);
});

test("a skipped round grows every enabled project's streak by one, writes their records, and then handles incidents (AC-4)", async (t) => {
  const directory = await directoryWith(t, { "projects/one/config.json": '{"timer":{"enabled":true}}', "projects/two/config.json": '{"timer":{"enabled":true}}', "projects/file.txt": "" });
  const round = services(directory, new Map([["one", record("one", { streak: 3 })]]));
  const records = await runner.skippedRound(round.services, commit, "Code update failed: the checkout has changes to tracked files.");
  assert.deepEqual(records.map((item: any) => [item.project, item.classification, item.streak, item.exitStatus, item.checkpoint, item.reason]), [
    ["one", "failed", 4, null, null, "Code update failed: the checkout has changes to tracked files."],
    ["two", "failed", 1, null, null, "Code update failed: the checkout has changes to tracked files."],
  ]);
  assert.deepEqual(round.written.join("").split("\n").filter((line) => line.startsWith("yada-timer-record:v1 ")), records.map(timer.recordLine));
  assert.deepEqual(round.incidents, [records]);
});

// A GitHub that answers every board read with an empty board and records each request's Authorization header.
async function emptyBoard(t: TestContext) {
  const authorizations: (string | undefined)[] = [];
  const server = createServer(async (request, reply) => {
    for await (const _ of request);
    authorizations.push(request.headers.authorization);
    reply.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      data: { organization: { projectV2: { id: "board", statusField: null, workflows: { totalCount: 0, nodes: [] }, items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
    }));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`, authorizations };
}

const passEnvironment = (github: string) => ({
  ...process.env, GITHUB_GRAPHQL_URL: github, YADA_PASEO_URL: "ws://127.0.0.1:9/ws", YADA_DECISIONS_URL: "http://127.0.0.1:9/v1/decisions", GH_TOKEN: "",
});

test("a round runs the real --dispatch pass of each project; a project that fails to load grows only its own streak (AC-14, AC-16)", async (t) => {
  const directory = await directoryWith(t, {
    "projects/one/config.json": '{"timer":{"enabled":true},"github":{"repository":"example/one","project":7,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice"}',
    "projects/two/config.json": '{"timer":{"enabled":true},"owner":"alice"}',
  });
  const github = await emptyBoard(t);
  const previous = new Map([["one", record("one", { streak: 2 })], ["two", record("two", { streak: 5 })]]);
  const round = services(directory, previous);
  const pass = runner.timerPass({ cli, cwd: directory, env: passEnvironment(github.url), commit, limits, killGraceMs: 1000, now, token: async () => secret });
  const records = await runner.passRound(round.services, pass);
  assert.deepEqual(records.map((item: any) => [item.project, item.classification, item.exitStatus, item.checkpoint, item.streak, item.recovery?.after ?? null]), [
    ["one", "healthy", 0, "Idle", 0, 2],
    ["two", "failed", 1, "ProjectLoadFailed", 6, null],
  ]);
  assert.equal(records[1].reason, 'Configuration for project "two" needs github.repository in owner/repo form.');
  // The token reached the pass's GitHub requests and nothing else.
  assert.deepEqual(github.authorizations, [`bearer ${secret}`]);
  const log = round.written.join("");
  assert.ok(!log.includes(secret), "The token must not reach the log.");
  assert.ok(!JSON.stringify(records).includes(secret));
  assert.match(log, /^yada-timer-pass one \S+\n\| \{\n\|   "phase": "Idle",/m);
  assert.deepEqual(log.split("\n").filter((line) => line.startsWith("yada-timer-record:v1 ")).sort(), records.map(timer.recordLine).sort());
  assert.deepEqual(round.incidents, [records]);
});

test("a pass that finds the project lock held by another run is busy (AC-5)", async (t) => {
  const directory = await directoryWith(t, { "projects/one/config.json": '{"timer":{"enabled":true},"github":{"repository":"example/one","project":7,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice"}' });
  const lock = await acquireProjectLock(join(directory, ".yada", "locks", "one.lock"));
  assert.ok(lock);
  t.after(() => lock.close());
  const round = services(directory, new Map([["one", record("one", { streak: 3 })]]));
  const pass = runner.timerPass({ cli, cwd: directory, env: passEnvironment("http://127.0.0.1:9/graphql"), commit, limits, killGraceMs: 1000, now, token: async () => secret });
  const [busy] = await runner.passRound(round.services, pass);
  assert.deepEqual([busy.classification, busy.exitStatus, busy.checkpoint, busy.streak, busy.busySince], ["busy", 1, "ProjectLockFailed", 3, busy.startedAt]);
});

async function fakePass(t: TestContext, script: string) {
  const directory = await directoryWith(t, { "projects/one/config.json": '{"timer":{"enabled":true}}', "fake-pass.mjs": script });
  return { directory, cli: join(directory, "fake-pass.mjs") };
}

test("the pass gets `start <project> --dispatch` and a fresh token of that project only in its environment, never --dry-run", async (t) => {
  const fake = await fakePass(t, 'console.log(JSON.stringify({ phase: "Idle", projectName: process.argv[3], args: process.argv.slice(2), token: process.env.GH_TOKEN === process.env.EXPECTED }));\n');
  const tokens: string[] = [];
  const pass = runner.timerPass({
    cli: fake.cli, cwd: fake.directory, env: { ...process.env, EXPECTED: secret }, commit, limits, killGraceMs: 1000, now, token: async (project) => { tokens.push(project); return secret; },
  });
  const { outcome } = await pass("one");
  assert.equal(outcome.kind, "pass");
  assert.deepEqual(JSON.parse(outcome.stdout), { phase: "Idle", projectName: "one", args: ["start", "one", "--dispatch"], token: true });
  assert.deepEqual(tokens, ["one"]);
  assert.deepEqual([outcome.exitStatus, outcome.signal, outcome.timedOut, outcome.commit], [0, null, false, commit]);
});

test("the guard stops a pass at the pass limit with SIGTERM, then SIGKILL, and the record fails (AC-7)", async (t) => {
  const sleeping = await fakePass(t, "setTimeout(() => {}, 30_000);\n");
  const short = { ...limits, passLimitMs: 300 };
  const round = services(sleeping.directory, new Map(), 300);
  const [stopped] = await runner.passRound(round.services, runner.timerPass({ cli: sleeping.cli, cwd: sleeping.directory, env: process.env, commit, limits: short, killGraceMs: 300, now, token: async () => secret }));
  assert.deepEqual([stopped.classification, stopped.exitStatus, stopped.checkpoint, stopped.reason, stopped.streak], ["failed", null, null, "Stopped at the pass limit (0.3 s).", 1]);

  const stubborn = await fakePass(t, 'process.on("SIGTERM", () => console.log("ignored"));\nconsole.log("started");\nsetInterval(() => {}, 1000);\n');
  const started = Date.now();
  const result = await runner.guardedRun({ file: process.execPath, args: [stubborn.cli], cwd: stubborn.directory, env: process.env, limitMs: 500, killGraceMs: 300 });
  assert.deepEqual([result.exitStatus, result.signal, result.timedOut, result.stdout], [null, "SIGKILL", true, "started\nignored\n"]);
  assert.ok(Date.now() - started >= 800);
});

// Whether a process is gone: no such process, or a zombie that waits for its new parent.
async function gone(pid: number) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    // ps works on Linux and macOS: no line means no such process, and a state that starts with Z is a zombie.
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    if (state === "" || state.startsWith("Z")) return true;
    await new Promise((wait) => setTimeout(wait, 50));
  }
  return false;
}

// A pass that hangs: it ignores SIGTERM, and its child keeps the pass's stdout and stderr open after the pass ends.
const hangingPass = [
  'import { spawn } from "node:child_process";',
  'import { writeFileSync } from "node:fs";',
  'const child = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });',
  'writeFileSync("child.pid", String(child.pid));',
  'process.on("SIGTERM", () => console.log("ignored"));',
  'console.log("started");',
  "setInterval(() => {}, 1000);",
  "",
].join("\n");

test("the guard ends a hung pass at the pass limit also when the pass's child keeps its output open, and the child stops (#620)", async (t) => {
  const hung = await fakePass(t, hangingPass);
  const started = Date.now();
  const child = () => readFile(join(hung.directory, "child.pid"), "utf8").then(Number);
  let result;
  try {
    result = await Promise.race([
      runner.guardedRun({ file: process.execPath, args: [hung.cli], cwd: hung.directory, env: process.env, limitMs: 400, killGraceMs: 200 }),
      new Promise<never>((_, fail) => setTimeout(() => fail(new Error("The guard did not end the pass.")), 5_000).unref()),
    ]);
  } catch (error) {
    process.kill(await child(), "SIGKILL");
    throw error;
  }
  const elapsed = Date.now() - started;
  assert.ok(!("error" in result));
  assert.deepEqual([result.exitStatus, result.signal, result.timedOut, result.stdout], [null, "SIGKILL", true, "started\nignored\n"]);
  // The pass limit, the grace before SIGKILL, and at most one more grace for its output.
  assert.ok(elapsed >= 600 && elapsed < 2_000, `elapsed ${elapsed} ms`);
  assert.ok(await gone(await child()), "The pass's child must stop with the pass.");
});

test("a pass without a token or that cannot start is skipped and fails with its reason", async (t) => {
  const fake = await fakePass(t, "process.exit(0);\n");
  const failing = runner.timerPass({ cli: fake.cli, cwd: fake.directory, env: process.env, commit, limits, killGraceMs: 1000, now, token: async () => { throw new Error("example-gh: could not get a token"); } });
  const { outcome } = await failing("one");
  assert.deepEqual([outcome.kind, outcome.reason], ["skipped", "Cannot get a GitHub token."]);
  assert.equal(timer.classify(outcome, null, limits).reason, "Cannot get a GitHub token.");
  const unstartable = runner.timerPass({ cli: fake.cli, cwd: join(fake.directory, "missing"), env: process.env, commit, limits, killGraceMs: 1000, now, token: async () => secret });
  const result = await unstartable("one");
  assert.equal(result.outcome.kind, "skipped");
  assert.match(result.outcome.reason, /^Cannot start the pass: /);
});

test("the incident target comes from the incident project's configuration, checked by the Tracker's rules", () => {
  const yada = '{"github":{"repository":"example-org/automation","project":2,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice","dispatch":{"checkout":"/srv/yada","baseBranch":"main","agentLogin":"agent-bot","decisionsKeyFile":"/srv/key","roles":{"Product":{"provider":"claude"},"Architect":{"provider":"claude"}}}}';
  assert.deepEqual(runner.incidentTarget("yada", yada), { repository: "example-org/automation", owner: "alice", agentLogin: "agent-bot" });
  assert.equal(runner.incidentTarget("yada", null), 'Cannot read configuration for project "yada".');
  assert.equal(runner.incidentTarget("yada", "{"), 'Configuration for project "yada" must be valid JSON.');
  assert.equal(runner.incidentTarget("yada", '{"github":{"repository":"example-org/automation","project":2,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice"}'), 'Configuration for project "yada" needs dispatch.agentLogin for incidents.');
});

// YADA_TIMER_NO_INCIDENTS=1 keeps the incidents and the stall alert in the log (Book chapter 11, "A local run"): a host that runs only
// its own project writes no issue into YADA's repository or into its own project's repository.
test("with YADA_TIMER_NO_INCIDENTS=1 the incident target is a reason, also with YADA's usable configuration, and only the value 1 counts", () => {
  const yada = '{"github":{"repository":"example-org/automation","project":2,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice","dispatch":{"checkout":"/srv/yada","baseBranch":"main","agentLogin":"agent-bot","decisionsKeyFile":"/srv/key","roles":{"Product":{"provider":"claude"},"Architect":{"provider":"claude"}}}}';
  const off = "YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.";
  assert.equal(runner.incidentTarget("yada", yada, "1"), off);
  assert.equal(runner.incidentTarget(null, null, "1"), off);
  for (const value of [undefined, "", "0", "true", " 1"]) {
    assert.deepEqual(runner.incidentTarget("yada", yada, value), { repository: "example-org/automation", owner: "alice", agentLogin: "agent-bot" }, String(value));
  }
});

test("with YADA_TIMER_NO_INCIDENTS=1 neither the incidents of a failing streak nor a stall alert asks for a token or sends a request", async (t) => {
  const logs: string[] = [];
  const file = { path: join(await directoryWith(t, {}), "incidents.json"), now: readAt };
  let connects = 0;
  const connect = async () => { connects += 1; throw new Error("no connection"); };
  const off = runner.incidentTarget(null, null, "1");
  await runner.reconcileIncidents([record("yada", { streak: 10 }), record("demo", { streak: 12 })], off, connect, (line: string) => logs.push(line), file);
  await runner.sendStallAlert(off, connect, { round: 37, since: "2026-11-11T08:12:05.000Z", silentMs: 300_000 }, (line: string) => logs.push(line));
  assert.equal(connects, 0);
  await assert.rejects(readFile(file.path, "utf8"), { code: "ENOENT" });
  assert.deepEqual(logs, [
    "No incident write: YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.",
    "No stall alert: YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.",
  ]);
});

test("the alert command with YADA_TIMER_NO_INCIDENTS=1 logs its reason and reads no token, also with YADA's usable configuration", async (t) => {
  const yada = '{"github":{"repository":"example-org/automation","project":2,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice","dispatch":{"checkout":"/srv/yada","baseBranch":"main","agentLogin":"agent-bot","decisionsKeyFile":"/srv/key","roles":{"Product":{"provider":"claude"},"Architect":{"provider":"claude"}}}}';
  const directory = await directoryWith(t, { "projects/yada/config.json": yada });
  // A gh that fails the test when the CLI asks it for a token.
  const bin = await directoryWith(t, { gh: "#!/bin/sh\necho asked >&2\nexit 1\n" });
  await chmod(join(bin, "gh"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_GRAPHQL_URL: "http://127.0.0.1:9/graphql", YADA_TIMER_NO_INCIDENTS: "1" };
  assert.deepEqual(await launch(directory, ["alert", "37", "2026-11-11T08:12:05.000Z", "300000"], env), {
    status: 0, stdout: "yada-timer: No stall alert: YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.\n", stderr: "",
  });
});

// A GitHub that keeps incident issues and comments like the real one. viewer is the token's login. fail names an operation
// whose next request fails. requests lists every operation name.
function incidentGitHub(viewer = "agent-bot[bot]") {
  const issues: { id: string; number: number; state: string; body: string; author: string; comments: string[] }[] = [];
  const state = { viewer, fail: null as string | null, requests: [] as string[], filters: [] as string[] };
  const fetch = async (_url: unknown, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    const name = /^\s*(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
    state.requests.push(name);
    if (state.fail === name) {
      state.fail = null;
      return new Response("", { status: 502 });
    }
    const find = (id: string) => issues.find((issue) => issue.id === id)!;
    switch (name) {
      case "Viewer": return Response.json({ data: { viewer: { login: state.viewer } } });
      case "CreatedIssues":
        state.filters.push(variables.login);
        return Response.json({ data: { repository: { issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: issues.filter(() => variables.login === "agent-bot[bot]").map(({ id, number, state: open, body, author }) => ({ id, number, state: open, body, author: { login: author } })),
        } } } });
      case "Comments": {
        const issue = issues.find((item) => item.number === variables.number)!;
        return Response.json({ data: { repository: { issue: { comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: issue.comments.map((body, index) => ({ id: `IC_${index}`, url: `https://github.test/${issue.number}#c${index}`, body, createdAt: "2026-10-24T08:00:00Z", lastEditedAt: null, author: { login: "agent-bot" }, editor: null })),
        } } } } });
      }
      case "RepositoryId": return Response.json({ data: { repository: { id: "R_yada" } } });
      case "CreateIssue": {
        const number = 100 + issues.length;
        issues.push({ id: `I_${number}`, number, state: "OPEN", body: variables.body, author: "agent-bot", comments: [] });
        return Response.json({ data: { createIssue: { issue: { id: `I_${number}`, number } } } });
      }
      case "ReopenIssue": find(variables.id).state = "OPEN"; return Response.json({ data: { reopenIssue: { issue: { id: variables.id, state: "OPEN" } } } });
      case "CloseIssue": find(variables.id).state = "CLOSED"; return Response.json({ data: { closeIssue: { issue: { id: variables.id, state: "CLOSED" } } } });
      case "AddComment": find(variables.subjectId).comments.push(variables.body); return Response.json({ data: { addComment: { commentEdge: { node: { id: "IC_new", url: "https://github.test/c" } } } } });
    }
    throw new Error(`Unexpected request ${name}`);
  };
  return { issues, state, connect: async () => ({ url: "https://github.test/graphql", token: secret, fetch: fetch as typeof globalThis.fetch }) };
}

const target = { repository: "example-org/automation", owner: "alice", agentLogin: "agent-bot" };

const readAt = "2026-10-24T08:00:00.000Z";
const views = (path: string) => readFile(path, "utf8").then((text) => JSON.parse(text).views);

test("incidents: no GitHub contact without a record that needs it; an incident opens once at 10 failures and recovers with a comment and a close", async (t) => {
  const github = incidentGitHub();
  const logs: string[] = [];
  const file = { path: join(await directoryWith(t, {}), ".yada", "cache", "incidents.json"), now: readAt };
  const reconcile = (records: unknown[], into = target) => runner.reconcileIncidents(records, into, github.connect, (line: string) => logs.push(line), file);
  let connects = 0;
  const counted = async () => { connects += 1; return github.connect(); };
  await runner.reconcileIncidents([record("yada", { streak: 9 }), record("yada", { classification: "busy", streak: 12 })], target, counted, (line: string) => logs.push(line), file);
  assert.equal(connects, 0);

  await reconcile([record("yada", { streak: 10, firstFailureAt: "2026-10-24T07:50:00.000Z" }), record("another", { streak: 3 })]);
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "RepositoryId", "CreateIssue"]);
  assert.deepEqual(github.state.filters, ["agent-bot[bot]"]);
  assert.equal(github.issues.length, 1);
  assert.equal(github.issues[0].body.split("\n")[0], '<!-- yada-incident:v1 {"project":"yada"} -->');
  assert.match(github.issues[0].body, /^@alice The YADA timer has failed 10 passes in a row for project "yada" since 2026-10-24T07:50:00.000Z\.$/m);
  assert.deepEqual(logs, ["Incident open for project yada: done, issue #100."]);

  assert.deepEqual(await views(file.path), { yada: { issue: { id: "I_100", number: 100, open: true, phase: "failing" } } });

  // The incident file shows the streak as reported, so the next failure reads nothing.
  github.state.requests.length = 0;
  await reconcile([record("yada", { streak: 11 })]);
  assert.deepEqual(github.state.requests, []);

  github.state.requests.length = 0;
  await reconcile([record("yada", { classification: "healthy", streak: 0, reason: "", exitStatus: 0, firstFailureAt: null, recovery: { at: "2026-10-24T08:10:00.000Z", after: 11 } })]);
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "Comments", "AddComment", "CloseIssue"]);
  assert.deepEqual(github.issues[0].comments, ['<!-- yada-incident-recovered:v1 {"project":"yada"} -->\nThe YADA timer recovered for project "yada" at 2026-10-24T08:10:00.000Z after 11 failed passes.']);
  assert.equal(github.issues[0].state, "CLOSED");
  assert.deepEqual(await views(file.path), { yada: { issue: { id: "I_100", number: 100, open: false, phase: "recovered" } } });

  github.state.requests.length = 0;
  await reconcile([record("yada", { classification: "healthy", streak: 0, reason: "", exitStatus: 0, firstFailureAt: null })]);
  assert.deepEqual(github.state.requests, []);

  // A new streak reopens the same issue, then comments.
  github.state.requests.length = 0;
  await reconcile([record("yada", { streak: 10 })]);
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "Comments", "ReopenIssue", "AddComment"]);
  assert.equal(github.issues.length, 1);
  assert.equal(github.issues[0].state, "OPEN");
  assert.ok(!JSON.stringify(github.issues).includes(secret));
});

test("a stall alert opens the stall issue, then comments on it while it is open; another login or a failed write gives a log line (#620)", async () => {
  const github = incidentGitHub();
  const logs: string[] = [];
  const alert = (into: unknown = target, connect = github.connect) =>
    runner.sendStallAlert(into, connect, { round: 37, since: "2026-11-11T08:12:05.000Z", silentMs: 300_000 }, (line: string) => logs.push(line));
  await alert();
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "RepositoryId", "CreateIssue"]);
  assert.equal(github.issues[0].body.split("\n")[0], "<!-- yada-timer-stall:v1 -->");
  assert.match(github.issues[0].body, /^@alice Round 37 of the YADA timer has written no log line for 300 s, since 2026-11-11T08:12:05\.000Z\./m);
  github.state.requests.length = 0;
  await alert();
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "AddComment"]);
  assert.equal(github.issues.length, 1);
  assert.equal(github.issues[0].comments.length, 1);
  github.state.fail = "AddComment";
  await alert();
  await alert(target, incidentGitHub("someone").connect);
  await alert("Cannot read configuration for project \"yada\".");
  assert.deepEqual(logs, [
    "Stall alert: issue opened, #100.",
    "Stall alert: comment added, #100.",
    "Stall alert failed: GitHub returned HTTP 502.",
    "No stall alert: GH_TOKEN acts as someone, not dispatch.agentLogin agent-bot.",
    'No stall alert: Cannot read configuration for project "yada".',
  ]);
  assert.ok(!JSON.stringify(github.issues).includes(secret));
});

test("the alert command takes a round, a time, and the silent milliseconds, and logs why it makes no alert without a configuration (#620)", async (t) => {
  const directory = await directoryWith(t, {});
  const usage = { status: 1, stdout: "", stderr: "Usage: node src/timer-cli.ts [round] [chain] | alert <round> <since> <silent ms>\n" };
  for (const args of [["alert"], ["alert", "0", "2026-11-11T08:12:05.000Z", "300000"], ["alert", "37", "yesterday", "300000"], ["alert", "37", "2026-11-11T08:12:05.000Z", "x"], ["alert", "37", "2026-11-11T08:12:05.000Z", "300000", "chain"]]) {
    assert.deepEqual(await launch(directory, args), usage, args.join(" "));
  }
  assert.deepEqual(await launch(directory, ["alert", "37", "2026-11-11T08:12:05.000Z", "300000"]), {
    status: 0, stdout: "yada-timer: No stall alert: yada.local.json names no timer.incidentProject.\n", stderr: "",
  });
  await writeFile(join(directory, "yada.local.json"), '{"timer":{"incidentProject":"yada"}}');
  assert.deepEqual(await launch(directory, ["alert", "37", "2026-11-11T08:12:05.000Z", "300000"]), {
    status: 0, stdout: 'yada-timer: No stall alert: Cannot read configuration for project "yada".\n', stderr: "",
  });
});

test("incidents: another login or an unusable configuration writes nothing, and a failed write is retried by the next round (AC-11)", async (t) => {
  const logs: string[] = [];
  const file = { path: join(await directoryWith(t, {}), "incidents.json"), now: readAt };
  const other = incidentGitHub("someone");
  await runner.reconcileIncidents([record("yada", { streak: 10 })], target, other.connect, (line: string) => logs.push(line), file);
  assert.deepEqual(other.state.requests, ["Viewer"]);
  await runner.reconcileIncidents([record("yada", { streak: 10 })], "Cannot read configuration for project \"yada\".", other.connect, (line: string) => logs.push(line), file);
  assert.deepEqual(other.state.requests, ["Viewer"]);
  await assert.rejects(readFile(file.path, "utf8"), { code: "ENOENT" });
  assert.deepEqual(logs, [
    "No incident write: GH_TOKEN acts as someone, not dispatch.agentLogin agent-bot.",
    'No incident write: Cannot read configuration for project "yada".',
  ]);

  const github = incidentGitHub();
  logs.length = 0;
  const reconcile = (streak: number) => runner.reconcileIncidents([record("yada", { streak })], target, github.connect, (line: string) => logs.push(line), file);
  github.state.fail = "CreateIssue";
  await reconcile(10);
  assert.equal(github.issues.length, 0);
  assert.deepEqual(logs, ["Incident open for project yada failed: GitHub returned HTTP 502."]);
  // The file holds the view before the failed write, so the write is still due.
  assert.deepEqual(await views(file.path), { yada: { issue: null } });
  github.state.fail = "CreatedIssues";
  await reconcile(11);
  assert.equal(github.issues.length, 0);
  github.state.requests.length = 0;
  await reconcile(12);
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "RepositoryId", "CreateIssue"]);
  github.state.requests.length = 0;
  await reconcile(13);
  assert.deepEqual(github.state.requests, []);
  assert.equal(github.issues.length, 1);
  assert.deepEqual(logs.slice(1), ["No incident write: GitHub returned HTTP 502.", "Incident open for project yada: done, issue #100."]);
});

test("incidents: a settled round gets no token and sends no request; an old, future, or malformed file, a missing view, and a failed comment read read again (#254 C-5)", async (t) => {
  const directory = await directoryWith(t, {});
  const path = join(directory, "incidents.json");
  const github = incidentGitHub();
  github.issues.push({ id: "I_100", number: 100, state: "OPEN", body: '<!-- yada-incident:v1 {"project":"yada"} -->\nfailing', author: "agent-bot", comments: [] });
  const logs: string[] = [];
  let connects = 0;
  const counted = async () => { connects += 1; return github.connect(); };
  const failing = record("yada", { streak: 12 });
  const healthy = record("another", { classification: "healthy", streak: 0, reason: "", exitStatus: 0, firstFailureAt: null });
  const reconcile = (now: string) => runner.reconcileIncidents([failing, healthy], target, counted, (line: string) => logs.push(line), { path, now });
  const settled = JSON.stringify({ version: 1, readAt, views: { yada: { issue: { id: "I_100", number: 100, open: true, phase: "failing" } }, another: { issue: null } } });
  await writeFile(path, settled);
  for (const now of [readAt, "2026-10-24T08:59:59.999Z"]) await reconcile(now);
  assert.equal(connects, 0);
  assert.deepEqual(github.state.requests, []);
  assert.equal(await readFile(path, "utf8"), settled);

  // Each of these reads both projects again and writes their views with the new readAt.
  const stale = [
    ["2026-10-24T09:00:00.000Z", settled],
    ["2026-10-24T07:59:59.999Z", settled],
    [readAt, "{"],
    [readAt, JSON.stringify({ version: 1, readAt, views: { yada: { issue: { id: "I_100", number: 100, open: true, phase: "failing" } } } })],
  ];
  for (const [now, text] of stale) {
    await writeFile(path, text);
    github.state.requests.length = 0;
    await reconcile(now);
    assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "Comments"], `${now} ${text}`);
    assert.equal(await readFile(path, "utf8"), JSON.stringify({ version: 1, readAt: now, views: JSON.parse(settled).views }));
  }
  assert.equal(connects, 4);

  // A failed comment read leaves the project out of the file, so the next round reads again.
  await writeFile(path, "{");
  github.state.fail = "Comments";
  await reconcile(readAt);
  assert.deepEqual(await views(path), { another: { issue: null } });
  github.state.requests.length = 0;
  await reconcile(readAt);
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "Comments"]);
  assert.deepEqual(logs, ["Incident read for project yada failed: GitHub returned HTTP 502."]);

  // A failed file write is logged, and the next round reads again.
  const blocked = { path: join(directory, "file", "incidents.json"), now: readAt };
  await writeFile(join(directory, "file"), "");
  logs.length = 0;
  github.state.requests.length = 0;
  for (let round = 0; round < 2; round += 1) {
    await runner.reconcileIncidents([failing], target, github.connect, (line: string) => logs.push(line), blocked);
  }
  assert.deepEqual(github.state.requests, ["Viewer", "CreatedIssues", "Comments", "Viewer", "CreatedIssues", "Comments"]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], new RegExp(`^Cannot write the incident file ${blocked.path.replace(/[.\\/]/g, "\\$&")}: `));
});

function launch(directory: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return new Promise<{ status: unknown; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [timerCli, ...args], { cwd: directory, env, timeout: 10_000 }, (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }));
  });
}

test("the timer command rejects other arguments, and exits at once without a record while the previous round holds the round lock", async (t) => {
  const directory = await directoryWith(t, { "projects/one/config.json": "{}" });
  assert.deepEqual(await launch(directory, ["round", "--dry-run"]), { status: 1, stdout: "", stderr: "Usage: node src/timer-cli.ts [round] [chain] | alert <round> <since> <silent ms>\n" });
  // Without YADA_TIMER_PROJECTS and without the host file, the round has no project list: it runs no pass and writes no record.
  const { YADA_TIMER_PROJECTS: _, ...unset } = process.env;
  const noList = "yada-timer: Cannot run the round: No project list: set timer.projects in yada.local.json or YADA_TIMER_PROJECTS.\n";
  assert.deepEqual(await launch(directory, [], unset), { status: 1, stdout: noList, stderr: "" });
  await writeFile(join(directory, "yada.local.json"), '{"timer":{"owner":"mallory"}}');
  assert.deepEqual(await launch(directory, [], unset), {
    status: 1, stdout: "yada-timer: Cannot run the round: yada.local.json must contain only timer.projects and timer.incidentProject.\n", stderr: "",
  });
  await writeFile(join(directory, "yada.local.json"), '{"timer":{"projects":["one"]}}');
  const lock = await acquireProjectLock(join(directory, ".yada", "locks", "timer.round.lock"));
  assert.ok(lock);
  t.after(() => lock.close());
  assert.deepEqual(await launch(directory, []), { status: 0, stdout: "yada-timer: The previous round still runs.\n", stderr: "" });
});

test("a project whose newest cost line shows 0 waits: the round logs the wait line one time in two rounds, and the other project passes (#199 C-2)", async (t) => {
  const directory = await directoryWith(t, {});
  const resetAt = "2026-10-24T09:00:00.000Z";
  const held = record("one", { startedAt: "2026-10-24T07:59:00.000Z", classification: "healthy", exitStatus: 0, checkpoint: "Idle", reason: "", streak: 0, firstFailureAt: null });
  const cost = costLine({ cost: 40, queries: 40, writes: 0, rest: 0, budget: { remaining: 0, limit: 5000, resetAt } });
  const lines: string[] = [`yada-timer-pass one ${held.startedAt}`, `| ${cost}`, timer.recordLine(held as never)];
  const incidents: unknown[] = [];
  const round = {
    directory, enabledProjects: ["one", "two"], limits, now,
    write: (text: string) => { lines.push(...text.replace(/\n$/, "").split("\n")); },
    log: (line: string) => { lines.push(`yada-timer: ${line}`); },
    readLog: async () => [...lines],
    incidents: async (records: unknown[]) => { incidents.push(records); },
  };
  const calls: string[] = [];
  const pass = async (project: string) => {
    calls.push(project);
    const at = now();
    return { outcome: { kind: "pass", project, commit, startedAt: at, endedAt: at, exitStatus: 0, signal: null, timedOut: false, stdout: '{"phase":"Idle"}' }, stderr: "" } as const;
  };
  const first = await runner.passRound(round as never, pass);
  const second = await runner.passRound(round as never, pass);
  assert.deepEqual(calls, ["two", "two"]);
  assert.deepEqual([first, second].map((records) => records.map((item) => item.project)), [["two"], ["two"]]);
  assert.deepEqual(lines.filter((line) => line.startsWith("yada-timer: ")),
    [`yada-timer: Project one waits for the GitHub GraphQL limit until ${resetAt}: 0 of 5000 points remain.`]);
  // The held project writes no block and no record, and its incidents see only the other project.
  assert.deepEqual(lines.filter((line) => line.startsWith("yada-timer-pass one ")), [`yada-timer-pass one ${held.startedAt}`]);
  assert.deepEqual(lines.filter((line) => line.startsWith(timer.recordPrefix)).length, 3);
  assert.deepEqual(incidents, [first, second]);
});

test("the timer command rejects `round chain x` and `chain round`, and a chained round exits with 0 while the previous round holds the round lock (#198 C-4)", async (t) => {
  const directory = await directoryWith(t, { "projects/one/config.json": "{}", "yada.local.json": '{"timer":{"projects":["one"]}}' });
  for (const args of [["round", "chain", "x"], ["chain", "round"], ["chain", "chain"]]) {
    assert.deepEqual(await launch(directory, args), { status: 1, stdout: "", stderr: "Usage: node src/timer-cli.ts [round] [chain] | alert <round> <since> <silent ms>\n" }, args.join(" "));
  }
  const lock = await acquireProjectLock(join(directory, ".yada", "locks", "timer.round.lock"));
  assert.ok(lock);
  t.after(() => lock.close());
  assert.deepEqual(await launch(directory, ["chain"]), { status: 0, stdout: "yada-timer: The previous round still runs.\n", stderr: "" });
});

test("a chained round passes only the writer and the due project, the budget gate still holds a low writer, and each record tells whether its pass wrote (#198 C-1, C-4)", async (t) => {
  const directory = await directoryWith(t, {});
  const roundAt = "2026-10-24T08:01:00.000Z";
  const resetAt = "2026-10-24T09:00:00.000Z";
  const budget = (remaining: number) => ({ remaining, limit: 5000, resetAt });
  const healthy = { classification: "healthy", exitStatus: 0, checkpoint: "Idle", reason: "", streak: 0, firstFailureAt: null };
  // writer: wrote 10 s before. due: last passed exactly 60 s before. waiting: passed 59 s before without a write. low: wrote, under 25 %.
  const blocks = [
    ["writer", "2026-10-24T08:00:50.000Z", true, 4000], ["due", "2026-10-24T08:00:00.000Z", false, 4000],
    ["waiting", "2026-10-24T08:00:01.000Z", false, 4000], ["low", "2026-10-24T08:00:50.000Z", true, 1000],
  ] as const;
  const lines = blocks.flatMap(([project, startedAt, wrote, remaining]) => [
    `yada-timer-pass ${project} ${startedAt}`, `| ${costLine({ cost: 30, queries: 29, writes: wrote ? 1 : 0, rest: 0, budget: budget(remaining) })}`,
    timer.recordLine(record(project, { ...healthy, startedAt, wrote }) as never),
  ]);
  const written: string[] = [];
  const round = {
    directory, enabledProjects: ["due", "low", "waiting", "writer"], limits, now: () => roundAt,
    write: (text: string) => { written.push(text); }, log: () => {}, readLog: async () => [...lines], incidents: async () => {},
  };
  const calls: string[] = [];
  const pass = async (project: string) => {
    calls.push(project);
    const writes = project === "writer" ? 2 : 0;
    return {
      outcome: { kind: "pass", project, commit, startedAt: roundAt, endedAt: roundAt, exitStatus: 0, signal: null, timedOut: false, stdout: '{"phase":"Idle"}' },
      stderr: `${costLine({ cost: 30, queries: 28, writes, rest: 0, budget: budget(3900) })}\n`,
    } as const;
  };
  const chained = await (runner.passRound as never as (...args: unknown[]) => Promise<{ project: string; wrote: boolean }[]>)(round, pass, true);
  assert.deepEqual(calls.sort(), ["due", "writer"]);
  assert.deepEqual(chained.map((item) => [item.project, item.wrote]), [["due", false], ["writer", true]]);
  assert.ok(written.join("").includes('"wrote":true}'));
  // A full round passes every project that the budget gate lets run.
  calls.length = 0;
  await runner.passRound(round as never, pass);
  assert.deepEqual(calls.sort(), ["due", "waiting", "writer"]);
});
