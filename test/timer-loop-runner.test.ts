import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireProjectLock } from "../src/lock.ts";

import * as runner from "../src/timer-loop-runner.ts";
const loopCli = fileURLToPath(new URL("../src/timer-loop-cli.ts", import.meta.url));

async function directoryWith(t: TestContext, files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "yada-loop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), contents);
  }
  return directory;
}

const ended = (exitStatus: number, durationMs: number) => ({ exitStatus, signal: null, timedOut: false, durationMs });

test("the loop runs round after round, logs each start and end, survives a round that throws, and waits from each round's start", async () => {
  const times = [0, 12_000, 60_000, 200_000, 260_000, 261_000];
  const results: unknown[] = [ended(0, 12_000), new Error("boom"), { exitStatus: null, signal: "SIGKILL", timedOut: true, durationMs: 1_000 }];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const changes = [false, true, true];
  let housekeeping = 0;
  let rounds = 0;
  await runner.runLoop({
    intervalMs: 60_000, roundLimitMs: 1_200_000,
    now: () => times.shift(),
    sleep: async (ms: number) => { sleeps.push(ms); },
    round: async (round: number) => {
      rounds = round;
      const result = results.shift();
      if (result instanceof Error) throw result;
      return result;
    },
    housekeeping: async () => { housekeeping += 1; },
    codeChanged: async () => changes.shift(),
    stopped: () => rounds === 3,
    log: (text: string) => logs.push(text),
  });
  assert.deepEqual(logs, [
    "Round 1 started.",
    "Round 1 ended: exit status 0 after 12.0 s.",
    "Round 2 started.",
    "Loop error in round 2: boom",
    "The loop's code changed. Restart the loop to run the new code.",
    "Round 3 started.",
    "Round 3 stopped at the round limit (1200 s) after 1.0 s.",
  ]);
  assert.deepEqual(sleeps, [48_000, 0]);
  assert.equal(housekeeping, 3);
});

test("the loop logs a failed housekeeping or code check and goes on", async () => {
  const logs: string[] = [];
  let rounds = 0;
  await runner.runLoop({
    intervalMs: 60_000, roundLimitMs: 1_200_000, now: () => 0, sleep: async () => {},
    round: async (round: number) => { rounds = round; return ended(0, 0); },
    housekeeping: async () => { throw new Error("EACCES"); },
    codeChanged: async () => { throw new Error("EIO"); },
    stopped: () => rounds === 2,
    log: (text: string) => logs.push(text),
  });
  assert.deepEqual(logs, [
    "Round 1 started.", "Round 1 ended: exit status 0 after 0.0 s.", "Loop error: EACCES", "Loop error: EIO",
    "Round 2 started.", "Round 2 ended: exit status 0 after 0.0 s.", "Loop error: EACCES", "Loop error: EIO",
  ]);
});

test("the ends 20, 20, 0 give the sleeps 0, 0, and the rest of the interval, and the chained rounds log their place in the chain (#198 C-3, C-5)", async () => {
  const times = [0, 5_000, 5_000, 10_000, 10_000, 15_000, 15_000, 16_000];
  const results = [ended(20, 5_000), ended(20, 5_000), ended(0, 5_000), ended(0, 1_000)];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const chained: unknown[] = [];
  let rounds = 0;
  await runner.runLoop({
    intervalMs: 60_000, roundLimitMs: 1_200_000, now: () => times.shift()!, sleep: async (ms: number) => { sleeps.push(ms); },
    round: (async (round: number, chain: boolean) => { rounds = round; chained.push(chain); return results.shift()!; }) as never,
    housekeeping: async () => {}, codeChanged: async () => false, stopped: () => rounds === 4, log: (text: string) => logs.push(text),
  });
  assert.deepEqual(sleeps, [0, 0, 55_000]);
  assert.deepEqual(chained, [false, true, true, false]);
  assert.deepEqual(logs, [
    "Round 1 started.", "Round 1 ended: exit status 20 after 5.0 s.",
    "Round 2 started after a write (1 of 10).", "Round 2 ended: exit status 20 after 5.0 s.",
    "Round 3 started after a write (2 of 10).", "Round 3 ended: exit status 0 after 5.0 s.",
    "Round 4 started.", "Round 4 ended: exit status 0 after 1.0 s.",
  ]);
});

test("eleven ends of 20 give ten chained rounds and then the interval, and a thrown round gives the interval (#198 C-3, C-5)", async () => {
  const logs: string[] = [];
  const sleeps: number[] = [];
  const chained: unknown[] = [];
  let rounds = 0;
  await runner.runLoop({
    intervalMs: 60_000, roundLimitMs: 1_200_000, now: () => 0, sleep: async (ms: number) => { sleeps.push(ms); },
    round: (async (round: number, chain: boolean) => {
      rounds = round;
      chained.push(chain);
      if (round === 12) throw new Error("boom");
      return ended(20, 0);
    }) as never,
    housekeeping: async () => {}, codeChanged: async () => false, stopped: () => rounds === 14, log: (text: string) => logs.push(text),
  });
  assert.deepEqual(sleeps, [...Array(10).fill(0), 60_000, 60_000, 0]);
  assert.deepEqual(chained, [false, ...Array(10).fill(true), false, false, true]);
  const starts = logs.filter((line) => line.includes(" started"));
  assert.deepEqual(starts, [
    "Round 1 started.", ...Array.from({ length: 10 }, (_, index) => `Round ${index + 2} started after a write (${index + 1} of 10).`),
    "Round 12 started.", "Round 13 started.", "Round 14 started after a write (1 of 10).",
  ]);
  assert.ok(logs.includes("Loop error in round 12: boom"));
});

const roundOptions = (directory: string, script: string, changes: Record<string, unknown> = {}) => ({
  file: process.execPath, args: [join(directory, script)], cwd: directory, env: process.env,
  logPath: join(directory, "logs", "timer-2026-10-25.log"), limitMs: 60_000, killGraceMs: 1_000, ...changes,
});

test("a round's stdout and stderr are appended to the log file, and its exit status is returned", async (t) => {
  const directory = await directoryWith(t, {
    "round.mjs": 'console.log("hello");\nconsole.error("oops");\nprocess.exitCode = 3;\n',
    "logs/timer-2026-10-25.log": "earlier\n",
  });
  const result = await runner.startRound(roundOptions(directory, "round.mjs"));
  assert.deepEqual([result.exitStatus, result.signal, result.timedOut], [3, null, false]);
  assert.ok(Number.isSafeInteger(result.durationMs) && result.durationMs >= 0);
  assert.equal(await readFile(join(directory, "logs", "timer-2026-10-25.log"), "utf8"), "earlier\nhello\noops\n");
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

test("the round limit stops the round's whole process group with SIGTERM, then SIGKILL", async (t) => {
  const directory = await directoryWith(t, {
    "round.mjs": [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'const pass = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'writeFileSync("pass.pid", String(pass.pid));',
      'process.on("SIGTERM", () => console.log("ignored"));',
      'console.log("started");',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  });
  const started = Date.now();
  const result = await runner.startRound(roundOptions(directory, "round.mjs", { limitMs: 500, killGraceMs: 300 }));
  assert.deepEqual([result.exitStatus, result.signal, result.timedOut], [null, "SIGKILL", true]);
  assert.ok(Date.now() - started >= 800);
  assert.equal(await readFile(join(directory, "logs", "timer-2026-10-25.log"), "utf8"), "started\nignored\n");
  assert.ok(await gone(Number(await readFile(join(directory, "pass.pid"), "utf8"))), "The round's pass must stop with the round.");
});

test("a round without a log line for the silence limit calls its alert once; a round that writes on time calls none (#620)", async (t) => {
  const directory = await directoryWith(t, {
    "silent.mjs": "setTimeout(() => {}, 700);\n",
    "talking.mjs": 'const timer = setInterval(() => console.log("line"), 50);\nsetTimeout(() => clearInterval(timer), 700);\n',
  });
  const alerts: [number, number][] = [];
  const silence = { limitMs: 200, checkMs: 25, alert: (silentMs: number, sinceMs: number) => alerts.push([silentMs, sinceMs]) };
  const started = Date.now();
  const silent = await runner.startRound(roundOptions(directory, "silent.mjs", { silence }));
  assert.deepEqual([silent.exitStatus, silent.timedOut], [0, false]);
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0][0] >= 200 && alerts[0][1] >= started - 5, JSON.stringify(alerts));
  alerts.length = 0;
  await runner.startRound(roundOptions(directory, "talking.mjs", { silence }));
  assert.deepEqual(alerts, []);
});

test("a round's alert logs the silence and runs the alert command into the log; an alert that cannot start is logged (#620)", async (t) => {
  const directory = await directoryWith(t, { "alert.mjs": 'console.log("alert " + process.argv.slice(2).join(" "));\n' });
  const logs: string[] = [];
  const logPath = join(directory, "logs", "timer-2026-11-11.log");
  const options = { file: process.execPath, script: join(directory, "alert.mjs"), cwd: directory, env: process.env, logPath, limitMs: 5_000, killGraceMs: 300 };
  await runner.stallAlert(37, 300_000, Date.parse("2026-11-11T08:12:05.000Z"), options, (line: string) => logs.push(line));
  assert.deepEqual(logs, ["Round 37 wrote no log line for 300 s, since 2026-11-11T08:12:05.000Z. The owner gets an alert."]);
  assert.equal(await readFile(logPath, "utf8"), "alert alert 37 2026-11-11T08:12:05.000Z 300000\n");
  logs.length = 0;
  await runner.stallAlert(38, 300_000, Date.parse("2026-11-11T08:12:05.000Z"), { ...options, cwd: join(directory, "missing") }, (line: string) => logs.push(line));
  assert.equal(logs.length, 2);
  assert.match(logs[1], /^Stall alert of round 38 could not start: /);
});

test("a round whose pass hangs: the pass limit stops the pass with a record that names it, the round ends by itself, and the silence alert came first (#620)", async (t) => {
  const timerRunner = new URL("../src/timer-runner.ts", import.meta.url).href;
  const directory = await directoryWith(t, {
    // The pass ignores SIGTERM, and its child keeps the pass's output open after the pass ends.
    "hang.mjs": [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'const child = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });',
      'writeFileSync("child.pid", String(child.pid));',
      'process.on("SIGTERM", () => {});',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "round.mjs": [
      `import { passRound, timerPass } from ${JSON.stringify(timerRunner)};`,
      "const now = () => new Date().toISOString();",
      "const limits = { busyLimitMs: 600_000, passLimitMs: 600 };",
      "await passRound({",
      '  directory: ".", enabledProjects: ["one"], limits, now, write: (text) => process.stdout.write(text),',
      '  log: (line) => process.stdout.write(`yada-timer: ${line}\\n`), readLog: async () => [], incidents: async () => {},',
      '}, timerPass({ cli: "hang.mjs", cwd: ".", env: process.env, commit: "c".repeat(40), limits, killGraceMs: 200, now, token: async () => "token" }));',
      "",
    ].join("\n"),
  });
  const alerts: number[] = [];
  const silence = { limitMs: 300, checkMs: 25, alert: (silentMs: number) => alerts.push(silentMs) };
  const result = await runner.startRound(roundOptions(directory, "round.mjs", { limitMs: 10_000, silence }));
  // The pass guard stops the pass's process group, so the pass's child is gone too.
  assert.ok(await gone(Number(await readFile(join(directory, "child.pid"), "utf8"))), "The pass's child must stop with the pass.");
  assert.deepEqual([result.exitStatus, result.signal, result.timedOut], [0, null, false]);
  assert.ok(!("error" in result) && result.durationMs < 5_000, JSON.stringify(result));
  assert.equal(alerts.length, 1);
  const lines = (await readFile(join(directory, "logs", "timer-2026-10-25.log"), "utf8")).trimEnd().split("\n");
  assert.match(lines[0], /^yada-timer-pass one \S+Z$/);
  const record = JSON.parse(lines.at(-1)!.replace(/^yada-timer-record:v1 /, ""));
  assert.deepEqual([record.project, record.classification, record.exitStatus, record.reason], ["one", "failed", null, "Stopped at the pass limit (0.6 s)."]);
});

test("a round that cannot start, or whose log cannot be opened, gives the reason", async (t) => {
  const directory = await directoryWith(t, { "round.mjs": "", "blocker": "" });
  const missing = await runner.startRound(roundOptions(directory, "round.mjs", { cwd: join(directory, "missing") }));
  assert.match(missing.error, /ENOENT/);
  const unopened = await runner.startRound(roundOptions(directory, "round.mjs", { logPath: join(directory, "blocker", "timer-2026-10-25.log") }));
  assert.match(unopened.error, /^Cannot open the log .*blocker\/timer-2026-10-25\.log: /);
});

test("housekeeping deletes the expired log files only, and logs a deletion that fails", async (t) => {
  const directory = await directoryWith(t, {
    "timer-2026-10-25.log": "", "timer-2026-10-11.log": "", "timer-2026-10-01.log": "", "notes.txt": "", "timer-2026-09-30.log/inside": "",
  });
  const logs: string[] = [];
  await runner.deleteExpiredLogs(directory, "2026-10-25T08:00:00.000Z", 14, (line: string) => logs.push(line));
  assert.deepEqual((await readdir(directory)).sort(), ["notes.txt", "timer-2026-09-30.log", "timer-2026-10-11.log", "timer-2026-10-25.log"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^Cannot delete .*timer-2026-09-30\.log: /);
  const quiet: string[] = [];
  await runner.deleteExpiredLogs(join(directory, "missing"), "2026-10-25T08:00:00.000Z", 14, (line: string) => quiet.push(line));
  assert.deepEqual(quiet, []);
});

test("the code fingerprint changes with the loop's files and never throws for a missing one", async (t) => {
  const directory = await directoryWith(t, { "a.ts": "one", "b.ts": "two" });
  const files = [join(directory, "a.ts"), join(directory, "b.ts")];
  const first = await runner.codeFingerprint(files);
  assert.equal(await runner.codeFingerprint(files), first);
  await writeFile(files[1], "three");
  const second = await runner.codeFingerprint(files);
  assert.notEqual(second, first);
  await rm(files[0]);
  assert.notEqual(await runner.codeFingerprint(files), second);
});

function launch(directory: string, args: string[]) {
  return new Promise<{ status: unknown; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [loopCli, ...args], { cwd: directory, timeout: 10_000 }, (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }));
  });
}

test("the loop command rejects arguments, and exits at once while another loop holds the loop lock", async (t) => {
  const directory = await directoryWith(t, { "projects/one/config.json": '{"timer":{"enabled":true}}' });
  assert.deepEqual(await launch(directory, ["now"]), { status: 1, stdout: "", stderr: "Usage: node src/timer-loop-cli.ts\n" });
  const lock = await acquireProjectLock(join(directory, ".yada", "locks", "timer.loop.lock"));
  assert.ok(lock);
  t.after(() => lock.close());
  const held = await launch(directory, []);
  assert.equal(held.status, 0);
  assert.match(held.stdout, /^yada-timer-loop: \S+Z Another loop runs\.\n$/);
});

async function logText(directory: string) {
  const names = (await readdir(join(directory, ".yada", "logs")).catch(() => [])).sort();
  return (await Promise.all(names.map((name) => readFile(join(directory, ".yada", "logs", name), "utf8")))).join("");
}

test("the loop runs a round into the day's log, where the round's records land, and SIGTERM stops it", async (t) => {
  // Not a git checkout, so the round's code update fails and the round records a skipped pass. The host file lists the projects.
  const directory = await directoryWith(t, { "projects/one/config.json": "{}", "yada.local.json": '{"timer":{"projects":["two","one"]}}' });
  const child = spawn(process.execPath, [loopCli], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  const closed = new Promise<[number | null, string | null]>((done) => child.on("close", (code, signal) => done([code, signal])));
  for (let attempt = 0; attempt < 300 && !(await logText(directory)).includes("Round 1 ended"); attempt += 1) {
    await new Promise((wait) => setTimeout(wait, 100));
  }
  child.kill("SIGTERM");
  assert.deepEqual(await closed, [0, null]);
  const lines = (await logText(directory)).trimEnd().split("\n");
  const stamp = "yada-timer-loop: \\S+Z ";
  assert.match(lines[0], new RegExp(`^${stamp}Loop started: pid ${child.pid}\\.$`));
  assert.match(lines[1], new RegExp(`^${stamp}Round 1 started\\.$`));
  // Each listed project gets its pass block, in name order.
  for (const [index, project] of ["one", "two"].entries()) {
    assert.match(lines[2 + 2 * index], new RegExp(`^yada-timer-pass ${project} \\S+Z$`));
    const record = JSON.parse(lines[3 + 2 * index].replace(/^yada-timer-record:v1 /, ""));
    assert.deepEqual([record.project, record.classification, record.streak, record.reason], [project, "failed", 1, "Code update failed: the checkout is not on a branch."]);
  }
  assert.match(lines[6], new RegExp(`^${stamp}Round 1 ended: exit status 0 after \\d+\\.\\d s\\.$`));
  assert.match(lines[7], new RegExp(`^${stamp}Loop stopped by SIGTERM\\.$`));
  assert.equal(lines.length, 8);
  // The loop's own lines also go to its stdout; the round's go only to the log.
  assert.deepEqual(stdout.trimEnd().split("\n").map((line) => line.replace(/^yada-timer-loop: \S+Z /, "")), [
    `Loop started: pid ${child.pid}.`, "Round 1 started.", lines[6].replace(/^yada-timer-loop: \S+Z /, ""), "Loop stopped by SIGTERM.",
  ]);
});
