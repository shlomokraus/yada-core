import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runHookCommand } from "../src/hook-runner.ts";
import { failingBody, recoveryBody, stallBody } from "../src/incident.ts";
import { step } from "../src/startup.ts";
import * as timer from "../src/timer.ts";
import * as runner from "../src/timer-runner.ts";

// Timer hooks (Book chapter 11, "Timer hooks"): the hooks of a project on timer-failing, timer-recovered, and timer-stalled. The
// decision is pure; the round and the alert command run the due hooks with runHookCommand. The new module loads inside the tests, as
// it did while the tests were marked todo.
const hooks = () => import("../src/timer-hooks.ts") as Promise<Record<string, any>>;
const shell = runner as unknown as Record<string, any>;

const fixture = fileURLToPath(new URL("./fixtures/hook-command.mjs", import.meta.url));
const timerCli = fileURLToPath(new URL("../src/timer-cli.ts", import.meta.url));
const commit = "c".repeat(40);
const now = "2026-12-07T08:00:00.000Z";
const since = "2026-12-07T07:50:00.000Z";
const limits = { busyLimitMs: 600_000, passLimitMs: 600_000 };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const runId = (name: string, event: string, project: string, key: string) => `h-${digest(["yada.hook.v1", name, event, project, key])}`;
const recordLine = (id: string, hook: string, on: string, project: string) => `yada-hook-run:v1 ${JSON.stringify({ id, hook, on, project })}`;

const failed = (project: string, changes: Record<string, unknown> = {}) => ({
  project, startedAt: now, durationMs: 1000, commit, exitStatus: 1, classification: "failed", checkpoint: "BoardReadFailed",
  reason: "Board read failed", streak: 10, firstFailureAt: since, busySince: null, recovery: null, wrote: false, ...changes,
});
const healthy = (project: string, changes: Record<string, unknown> = {}) => ({
  ...failed(project), exitStatus: 0, classification: "healthy", checkpoint: "Done", reason: "", streak: 0, firstFailureAt: null,
  recovery: { at: "2026-12-07T07:55:00.000Z", after: 10 }, ...changes,
});
const alert = (name: string, on: string, run: readonly string[] = ["hooks/alert"], timeoutSeconds = 30) => ({ name, on, run, timeoutSeconds });
const failingText = 'The YADA timer has failed 10 passes in a row for project "one" since 2026-12-07T07:50:00.000Z. Last result: exit status 1, BoardReadFailed: Board read failed.';
const failingInput = (id: string, name: string, project: string, record: Record<string, any>, text: string) => JSON.stringify({
  version: 1, id, hook: name, event: "timer-failing", project, text,
  record: {
    startedAt: record.startedAt, commit: record.commit, exitStatus: record.exitStatus, checkpoint: record.checkpoint, reason: record.reason,
    streak: record.streak, firstFailureAt: record.firstFailureAt,
  },
  recovery: null,
});

test("timer-failing: a failed record under the threshold gives no run, and at the threshold the run with its ID, input, and record line", async () => {
  const { dueTimerHooks } = await hooks();
  const list = new Map([["one", [alert("alert", "timer-failing")]]]);
  assert.deepEqual(dueTimerHooks([failed("one", { streak: 9 })], [], list, 10), []);
  const id = runId("alert", "timer-failing", "one", since);
  assert.deepEqual(dueTimerHooks([failed("one")], [], list, 10), [{
    name: "alert", run: ["hooks/alert"], timeoutSeconds: 30, id,
    input: failingInput(id, "alert", "one", failed("one"), failingText),
    line: recordLine(id, "alert", "timer-failing", "one"),
  }]);
});

test("timer-failing: the record line of the streak among the lines holds the run; without it the run comes again, and a new streak gets its own run", async () => {
  const { dueTimerHooks } = await hooks();
  const list = new Map([["one", [alert("alert", "timer-failing")]]]);
  const line = `yada-timer: ${recordLine(runId("alert", "timer-failing", "one", since), "alert", "timer-failing", "one")}`;
  assert.deepEqual(dueTimerHooks([failed("one", { streak: 11 })], ["", line], list, 10), []);
  // A failed hook logs no record line: the next round runs it again.
  assert.equal(dueTimerHooks([failed("one", { streak: 11 })], ["", "yada-timer: Timer hook alert failed: x"], list, 10).length, 1);
  // A quoted line of a pass's output is not a record.
  assert.equal(dueTimerHooks([failed("one", { streak: 11 })], [`| ${line}`], list, 10).length, 1);
  const later = "2026-12-07T07:58:00.000Z";
  const runs = dueTimerHooks([failed("one", { firstFailureAt: later })], [line], list, 10);
  assert.deepEqual(runs.map((run: { id: string }) => run.id), [runId("alert", "timer-failing", "one", later)]);
});

test("timer-recovered: a healthy record after a streak at the threshold runs within 1 hour of the recovery, one time", async () => {
  const { dueTimerHooks } = await hooks();
  const list = new Map([["one", [alert("alert", "timer-failing"), alert("back", "timer-recovered")]]]);
  const at = "2026-12-07T07:55:00.000Z";
  const id = runId("back", "timer-recovered", "one", at);
  const record = healthy("one");
  assert.deepEqual(dueTimerHooks([record], [], list, 10), [{
    name: "back", run: ["hooks/alert"], timeoutSeconds: 30, id,
    input: JSON.stringify({
      version: 1, id, hook: "back", event: "timer-recovered", project: "one",
      text: 'The YADA timer recovered for project "one" at 2026-12-07T07:55:00.000Z after 10 failed passes.',
      record: { startedAt: now, commit, exitStatus: 0, checkpoint: "Done", reason: "", streak: 0, firstFailureAt: null },
      recovery: { at, after: 10 },
    }),
    line: recordLine(id, "back", "timer-recovered", "one"),
  }]);
  assert.deepEqual(dueTimerHooks([record], [`yada-timer: ${recordLine(id, "back", "timer-recovered", "one")}`], list, 10), []);
  assert.equal(dueTimerHooks([healthy("one", { startedAt: "2026-12-07T08:54:59.999Z" })], [], list, 10).length, 1);
  assert.deepEqual(dueTimerHooks([healthy("one", { startedAt: "2026-12-07T08:55:00.000Z" })], [], list, 10), []);
  assert.deepEqual(dueTimerHooks([healthy("one", { startedAt: "2026-12-07T08:56:00.000Z" })], [], list, 10), []);
  assert.deepEqual(dueTimerHooks([healthy("one", { recovery: { at, after: 9 } })], [], list, 10), []);
  assert.deepEqual(dueTimerHooks([healthy("one", { recovery: null })], [], list, 10), []);
});

test("a busy record gives no run, and a project without hooks gives none", async () => {
  const { dueTimerHooks } = await hooks();
  const list = new Map([["one", [alert("alert", "timer-failing"), alert("back", "timer-recovered")]]]);
  assert.deepEqual(dueTimerHooks([failed("one", { classification: "busy", streak: 12 })], [], list, 10), []);
  assert.deepEqual(dueTimerHooks([failed("two")], [], list, 10), []);
});

test("the due runs come in the project order of the records, then in the list order of the hooks", async () => {
  const { dueTimerHooks } = await hooks();
  const both = [alert("second", "timer-failing"), alert("back", "timer-recovered"), alert("first", "timer-failing"), alert("stall", "timer-stalled")];
  const list = new Map([["one", both], ["two", both]]);
  const runs = dueTimerHooks([failed("two"), failed("one")], [], list, 10);
  assert.deepEqual(runs.map((run: { name: string; line: string }) => [run.name, JSON.parse(run.line.slice("yada-hook-run:v1 ".length)).project]), [
    ["second", "two"], ["first", "two"], ["second", "one"], ["first", "one"],
  ]);
});

test("the text of the three events is the wording of the incident and the stall alert, which do not change", async () => {
  const { stallHookRuns } = await hooks();
  const record = failed("one", { reason: "Ends well!" }) as never;
  assert.equal(failingBody(record, "alice"), [
    '<!-- yada-incident:v1 {"project":"one"} -->',
    '@alice The YADA timer has failed 10 passes in a row for project "one" since 2026-12-07T07:50:00.000Z.',
    "Last result: exit status 1, BoardReadFailed: Ends well!",
    "The timer log on the host has every pass. YADA will comment and close this issue when a pass succeeds again.",
  ].join("\n"));
  assert.equal(recoveryBody(healthy("one") as never), '<!-- yada-incident-recovered:v1 {"project":"one"} -->\nThe YADA timer recovered for project "one" at 2026-12-07T07:55:00.000Z after 10 failed passes.');
  assert.equal(stallBody("alice", 7, now, 300_500), [
    "<!-- yada-timer-stall:v1 -->",
    "@alice Round 7 of the YADA timer has written no log line for 300 s, since 2026-12-07T08:00:00.000Z. A pass or the round can hang.",
    "The loop stops the round at the round limit. Check the timer log on the host and `npm run timer:status`. Close this issue when the timer runs again.",
  ].join("\n"));
  const { dueTimerHooks } = await hooks();
  const [none] = dueTimerHooks([failed("one", { exitStatus: null, checkpoint: null, reason: "Cannot start the pass" })], [], new Map([["one", [alert("alert", "timer-failing")]]]), 10);
  assert.equal(JSON.parse(none.input).text, 'The YADA timer has failed 10 passes in a row for project "one" since 2026-12-07T07:50:00.000Z. Last result: exit status none, no pass: Cannot start the pass.');
  assert.deepEqual(stallHookRuns("one", [alert("alert", "timer-failing"), alert("stall", "timer-stalled", ["hooks/stall"], 20)], { round: 7, since: now, silentMs: 300_500 }), [{
    name: "stall", run: ["hooks/stall"], timeoutSeconds: 20, id: null, line: null,
    input: JSON.stringify({
      version: 1, hook: "stall", event: "timer-stalled", project: "one",
      text: "Round 7 of the YADA timer has written no log line for 300 s, since 2026-12-07T08:00:00.000Z. A pass or the round can hang.",
      round: 7, since: now, silentMs: 300_500,
    }),
  }]);
});

const writers = { owner: "alice", admitters: [], date: "2026-10-31" };
const configuration = (dispatch: Record<string, unknown> = {}) => JSON.stringify({
  github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice",
  dispatch: {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/srv/keys/decisions.key",
    roles: { Product: { provider: "claude" }, Architect: { provider: "claude" } }, ...dispatch,
  },
});
const load = (contents: string) => step({ phase: "Startup", checkpoint: "LoadProject", projectName: "one" }, { type: "ProjectConfigRead", contents }).state as Record<string, any>;

test("validation: each timer event loads also without dispatch.humanMerge, and an unknown event names the four events", async () => {
  const { timerHookSettings } = await hooks();
  for (const on of ["timer-failing", "timer-recovered", "timer-stalled"]) {
    const loaded = load(configuration({ hooks: [{ name: "alert", on, run: ["hooks/alert"] }] }));
    assert.equal(loaded.checkpoint, "ProjectLoaded", on);
    assert.deepEqual(loaded.configuration.dispatch.hooks, [alert("alert", on)]);
  }
  assert.deepEqual(load(configuration({ hooks: [{ name: "alert", on: "timer-done", run: ["hooks/alert"] }] })).reason,
    'Configuration for project "one" needs dispatch.hooks[0].on as a known event: review-ready, timer-failing, timer-recovered, timer-stalled.');
  // A review-ready hook still needs the human merge.
  assert.deepEqual(load(configuration({ hooks: [alert("alert", "timer-failing"), alert("announce", "review-ready")] })).reason,
    'Configuration for project "one" needs dispatch.humanMerge when a hook of dispatch.hooks is on review-ready.');
  // The timer reads the hooks with the startup rules, or gives the reason why it has none.
  assert.deepEqual(timerHookSettings(configuration({ hooks: [alert("alert", "timer-failing")] }), "one"), [alert("alert", "timer-failing")]);
  assert.deepEqual(timerHookSettings(configuration(), "one"), []);
  assert.equal(timerHookSettings(null, "one"), 'Cannot read configuration for project "one".');
  assert.equal(timerHookSettings(configuration({ hooks: [] }), "one"), 'Configuration for project "one" needs dispatch.hooks as a non-empty list of hooks.');
});

// The shell: a directory with project configurations, a round with fixed records, and the hook command of the fixture.
async function directoryWith(t: TestContext, files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "yada-timer-hooks-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), contents);
  }
  return directory;
}

const command = (folder: string, mode: string) => [process.execPath, fixture, folder, mode];
const previous = (project: string, streak: number) => timer.recordLine(failed(project, { startedAt: "2026-12-07T07:59:00.000Z", streak, firstFailureAt: since }) as never);

function round(directory: string, lines: readonly string[], enabledProjects: readonly string[], run = runHookCommand) {
  const logged: string[] = [];
  const written: string[] = [];
  const incidents: unknown[][] = [];
  const log = (line: string) => { logged.push(line); };
  const services = {
    directory, enabledProjects, limits, now: () => now, write: (text: string) => { written.push(text); }, log,
    readLog: async () => lines,
    incidents: async (records: unknown[]) => { incidents.push(records); },
    hooks: (records: unknown[], read: readonly string[]) => shell.runTimerHooks(records, read, { directory, run, log }),
  };
  return { services, logged, written, incidents };
}

const skippedPass = async (project: string) => ({ outcome: { kind: "skipped" as const, project, commit, startedAt: now, endedAt: now, reason: "Cannot start the pass" }, stderr: "" });
const skippedText = (project: string) => `The YADA timer has failed 10 passes in a row for project "${project}" since 2026-12-07T07:50:00.000Z. Last result: exit status none, no pass: Cannot start the pass.`;
const skippedRecord = { startedAt: now, commit, exitStatus: null, checkpoint: null, reason: "Cannot start the pass", streak: 10, firstFailureAt: since };

test("a timer hook that exits with 0 gets the exact input, and the round logs its record line", async (t) => {
  const folder = await directoryWith(t, {});
  const directory = await directoryWith(t, { "projects/one/config.json": configuration({ hooks: [{ name: "alert", on: "timer-failing", run: command(folder, "ok") }] }) });
  const { services, logged, written, incidents } = round(directory, [previous("one", 9)], ["one"]);
  const records = await runner.passRound(services as never, skippedPass);
  const id = runId("alert", "timer-failing", "one", since);
  assert.equal(await readFile(join(folder, "input.json"), "utf8"), JSON.stringify({
    version: 1, id, hook: "alert", event: "timer-failing", project: "one", text: skippedText("one"), record: skippedRecord, recovery: null,
  }));
  assert.deepEqual(logged, [recordLine(id, "alert", "timer-failing", "one")]);
  assert.equal(records[0].streak, 10);
  assert.equal(written.length, 1);
  assert.equal(incidents.length, 1);
});

test("a timer hook that fails logs the failure line and no record line, and the round's records and exit status stay as without the hook", async (t) => {
  const folder = await directoryWith(t, {});
  const directory = await directoryWith(t, { "projects/one/config.json": configuration({ hooks: [{ name: "alert", on: "timer-failing", run: command(folder, "fail") }] }) });
  const hooked = round(directory, [previous("one", 9)], ["one"]);
  const records = await runner.passRound(hooked.services as never, skippedPass);
  assert.deepEqual(hooked.logged, ["Timer hook alert failed: The hook alert exited with status 3: the last line"]);
  const plain = round(directory, [previous("one", 9)], ["one"]);
  const { hooks: _, ...withoutHooks } = plain.services;
  const unhooked = await runner.passRound(withoutHooks as never, skippedPass);
  assert.deepEqual(records, unhooked);
  assert.deepEqual(hooked.written, plain.written);
  assert.deepEqual(hooked.incidents, plain.incidents);
  assert.equal(timer.roundExitStatus(records), timer.roundExitStatus(unhooked));
});

test("with YADA_TIMER_NO_INCIDENTS=1 the round logs the No incident write line as today, and the timer hook still runs", async (t) => {
  const folder = await directoryWith(t, {});
  const directory = await directoryWith(t, { "projects/one/config.json": configuration({ hooks: [{ name: "alert", on: "timer-failing", run: command(folder, "ok") }] }) });
  const { services, logged } = round(directory, [previous("one", 9)], ["one"]);
  const off = runner.incidentTarget(null, null, "1");
  services.incidents = (records: unknown[]) => runner.reconcileIncidents(records as never, off, async () => { throw new Error("no connection"); },
    services.log, { path: join(directory, "incidents.json"), now });
  await runner.passRound(services as never, skippedPass);
  const id = runId("alert", "timer-failing", "one", since);
  assert.deepEqual(logged, [
    "No incident write: YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.",
    recordLine(id, "alert", "timer-failing", "one"),
  ]);
  assert.equal(JSON.parse(await readFile(join(folder, "input.json"), "utf8")).id, id);
});

test("a project whose configuration does not load gives the No timer hook line, and a project without hooks or without a configuration file gives no run and no line", async (t) => {
  const directory = await directoryWith(t, {
    "projects/one/config.json": configuration(), "projects/three/config.json": configuration({ hooks: [] }), "projects/two/config.json/inside": "",
  });
  const calls: unknown[] = [];
  const fake = async (input: unknown) => { calls.push(input); return { status: 0, signal: null, timedOut: false, error: null, stderr: "" }; };
  const { services, logged } = round(directory, [previous("one", 9), previous("two", 9), previous("three", 9), previous("four", 9)], ["one", "two", "three", "four"], fake as never);
  const records = await runner.passRound(services as never, skippedPass);
  assert.deepEqual(records.map((record) => record.streak), [10, 10, 10, 10]);
  assert.deepEqual(calls, []);
  assert.deepEqual(logged, [
    'No timer hook for project "three": Configuration for project "three" needs dispatch.hooks as a non-empty list of hooks.',
    'No timer hook for project "two": Cannot read projects/two/config.json.',
  ]);
});

test("a skipped round's failed records count for timer-failing", async (t) => {
  const folder = await directoryWith(t, {});
  const directory = await directoryWith(t, { "projects/one/config.json": configuration({ hooks: [{ name: "alert", on: "timer-failing", run: command(folder, "ok") }] }) });
  const { services, logged } = round(directory, [previous("one", 9)], ["one"]);
  const records = await runner.skippedRound(services as never, commit, "Code update failed: the checkout is not on a branch.");
  assert.equal(records[0].streak, 10);
  const id = runId("alert", "timer-failing", "one", since);
  assert.deepEqual(logged, [recordLine(id, "alert", "timer-failing", "one")]);
  assert.deepEqual(JSON.parse(await readFile(join(folder, "input.json"), "utf8")).record, {
    ...skippedRecord, reason: "Code update failed: the checkout is not on a branch.",
  });
});

test("the alert command runs the stall alert as today and then the timer-stalled hook of each project of the timer's list", async (t) => {
  const folder = await directoryWith(t, {});
  const directory = await directoryWith(t, {
    "projects/one/config.json": configuration({ hooks: [{ name: "stall", on: "timer-stalled", run: command(folder, "ok"), timeoutSeconds: 20 }] }),
  });
  const env = { ...process.env, GITHUB_GRAPHQL_URL: "http://127.0.0.1:9/graphql", YADA_TIMER_NO_INCIDENTS: "1", YADA_TIMER_PROJECTS: "one" };
  const result = await new Promise<{ status: unknown; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [timerCli, "alert", "7", now, "300000"], { cwd: directory, env, timeout: 20_000 }, (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }));
  });
  assert.deepEqual(result, { status: 0, stdout: "yada-timer: No stall alert: YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.\n", stderr: "" });
  assert.equal(await readFile(join(folder, "input.json"), "utf8"), JSON.stringify({
    version: 1, hook: "stall", event: "timer-stalled", project: "one",
    text: "Round 7 of the YADA timer has written no log line for 300 s, since 2026-12-07T08:00:00.000Z. A pass or the round can hang.",
    round: 7, since: now, silentMs: 300000,
  }));
});
