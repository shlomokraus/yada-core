import assert from "node:assert/strict";
import test from "node:test";

import { exitStatus } from "../src/exit-status.ts";
import { costLine } from "../src/github.ts";
import { budgetGate, classify, latestRecords, newestBudget, parseRecord, passArguments, passBlock, passLimit, recentRecords, recordLine, recordWindowMs, skippedOutcomes } from "../src/timer.ts";
import * as timer from "../src/timer.ts";

const limits = { busyLimitMs: 600_000, passLimitMs: 600_000 };
const commit = "c".repeat(40);
const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 9, 24, 8, minute, second)).toISOString();

type Pass = { exitStatus?: number | null; signal?: string | null; timedOut?: boolean; stdout?: string; project?: string; endedAt?: string };
const pass = (startedAt: string, { exitStatus = 0, signal = null, timedOut = false, stdout = "", project = "yada", endedAt }: Pass = {}) => ({
  kind: "pass", project, commit, startedAt, endedAt: endedAt ?? new Date(Date.parse(startedAt) + 5000).toISOString(), exitStatus, signal, timedOut, stdout,
});
const printed = (state: unknown) => JSON.stringify(state, null, 2);
const idle = printed({ phase: "Idle", projectName: "yada" });
const busyOutput = printed({ phase: "Startup", checkpoint: "ProjectLockFailed", projectName: "yada", reason: 'Cannot lock project "yada": Another Tracker run holds the project lock.' });
const boardFailed = printed({ phase: "Startup", checkpoint: "BoardReadFailed", projectName: "yada", reason: 'Cannot read the board for project "yada": GitHub returned HTTP 502.' });
const failedPass = (startedAt: string) => pass(startedAt, { exitStatus: 1, stdout: boardFailed });

// Folds the outcomes in order from no previous record, as successive rounds do.
function fold(outcomes: unknown[], previous: unknown = null) {
  const records: any[] = [];
  for (const outcome of outcomes) records.push(classify(outcome, records.at(-1) ?? previous, limits));
  return records;
}

test("a pass that exits with status 0 or 3 is healthy and starts from an empty fold", () => {
  assert.deepEqual(classify(pass(at(0), { stdout: idle }), null, limits), {
    project: "yada", startedAt: at(0), durationMs: 5000, commit, exitStatus: 0, classification: "healthy", checkpoint: "Idle", reason: "",
    streak: 0, firstFailureAt: null, busySince: null, recovery: null, wrote: false,
  });
  const waiting = printed({ phase: "Ready", projectName: "yada", issues: [] });
  assert.deepEqual(classify(pass(at(1), { exitStatus: 3, stdout: waiting }), null, limits), {
    project: "yada", startedAt: at(1), durationMs: 5000, commit, exitStatus: 3, classification: "healthy", checkpoint: "Ready", reason: "",
    streak: 0, firstFailureAt: null, busySince: null, recovery: null, wrote: false,
  });
});

test("a failed pass grows the streak from its first failure, and a healthy pass ends it with the recovery data", () => {
  const [first, second, healthy] = fold([failedPass(at(0)), failedPass(at(1)), pass(at(2), { stdout: idle })]);
  assert.deepEqual(first, {
    project: "yada", startedAt: at(0), durationMs: 5000, commit, exitStatus: 1, classification: "failed", checkpoint: "BoardReadFailed",
    reason: 'Cannot read the board for project "yada": GitHub returned HTTP 502.', streak: 1, firstFailureAt: at(0), busySince: null, recovery: null, wrote: false,
  });
  assert.equal(second.streak, 2);
  assert.equal(second.firstFailureAt, at(0));
  assert.deepEqual(healthy, {
    project: "yada", startedAt: at(2), durationMs: 5000, commit, exitStatus: 0, classification: "healthy", checkpoint: "Idle", reason: "",
    streak: 0, firstFailureAt: null, busySince: null, recovery: { at: at(2), after: 2 }, wrote: false,
  });
});

test("the recovery is carried across healthy and busy records and cleared by the next failure", () => {
  const records = fold([failedPass(at(0)), pass(at(1)), pass(at(2)), pass(at(3), { exitStatus: 1, stdout: busyOutput }), pass(at(4)), failedPass(at(5))]);
  assert.deepEqual(records.map((record) => record.recovery), [null, { at: at(1), after: 1 }, { at: at(1), after: 1 }, { at: at(1), after: 1 }, { at: at(1), after: 1 }, null]);
  assert.deepEqual(records.map((record) => [record.classification, record.streak]), [["failed", 1], ["healthy", 0], ["healthy", 0], ["busy", 0], ["healthy", 0], ["failed", 1]]);
});

test("a busy pass neither grows nor ends a streak, and the busy run starts at its first busy pass (AC-5)", () => {
  const records = fold([failedPass(at(0)), failedPass(at(1)), pass(at(2), { exitStatus: 1, stdout: busyOutput }), pass(at(3), { exitStatus: 1, stdout: busyOutput }), failedPass(at(4))]);
  assert.deepEqual(records[2], {
    project: "yada", startedAt: at(2), durationMs: 5000, commit, exitStatus: 1, classification: "busy", checkpoint: "ProjectLockFailed",
    reason: 'Cannot lock project "yada": Another Tracker run holds the project lock.', streak: 2, firstFailureAt: at(0), busySince: at(2), recovery: null, wrote: false,
  });
  assert.deepEqual(records.map((record) => [record.classification, record.streak, record.busySince]), [
    ["failed", 1, null], ["failed", 2, null], ["busy", 2, at(2)], ["busy", 2, at(2)], ["failed", 3, null],
  ]);
  const healthyAfterBusy = fold([pass(at(0), { exitStatus: 1, stdout: busyOutput }), pass(at(1))]);
  assert.deepEqual(healthyAfterBusy.map((record) => [record.classification, record.streak, record.busySince, record.recovery]), [["busy", 0, at(0), null], ["healthy", 0, null, null]]);
});

test("busy results count as failed once the busy run reaches the busy limit: 9:59 is busy, 10:00 fails (AC-7)", () => {
  const busyAt = (startedAt: string) => pass(startedAt, { exitStatus: 1, stdout: busyOutput });
  const records = fold([busyAt(at(0)), busyAt(at(9, 59)), busyAt(at(10)), busyAt(at(11))]);
  assert.deepEqual(records.map((record) => [record.classification, record.streak, record.busySince, record.firstFailureAt]), [
    ["busy", 0, at(0), null], ["busy", 0, at(0), null], ["failed", 1, at(0), at(10)], ["failed", 2, at(0), at(10)],
  ]);
  assert.equal(records[2].reason, 'Cannot lock project "yada": Another Tracker run holds the project lock.');
});

test("a ProjectLockFailed for any other reason is failed (AC-6)", () => {
  const unusable = printed({ phase: "Startup", checkpoint: "ProjectLockFailed", projectName: "yada", reason: 'Cannot lock project "yada": EACCES: permission denied, open \'.yada/locks/yada.lock\'' });
  const record = classify(pass(at(0), { exitStatus: 1, stdout: unusable }), null, limits);
  assert.equal(record.classification, "failed");
  assert.equal(record.checkpoint, "ProjectLockFailed");
  assert.equal(record.streak, 1);
  // The busy text with another exit status is no busy pass either.
  assert.equal(classify(pass(at(0), { exitStatus: 2, stdout: busyOutput }), null, limits).classification, "failed");
});

test("a pass stopped at the pass limit fails without a checkpoint, whatever it printed (AC-7)", () => {
  const record = classify(pass(at(0), { exitStatus: null, signal: "SIGTERM", timedOut: true, stdout: idle, endedAt: at(10, 1) }), null, { ...limits, passLimitMs: 1000 });
  assert.deepEqual(record, {
    project: "yada", startedAt: at(0), durationMs: 601_000, commit, exitStatus: null, classification: "failed", checkpoint: null,
    reason: "Stopped at the pass limit (1 s).", streak: 1, firstFailureAt: at(0), busySince: null, recovery: null, wrote: false,
  });
  assert.equal(classify(pass(at(0), { exitStatus: 0, timedOut: true }), null, limits).reason, "Stopped at the pass limit (600 s).");
  assert.equal(classify(pass(at(0), { exitStatus: null, signal: "SIGKILL" }), null, limits).reason, "Ended by signal SIGKILL.");
});

test("a skipped round fails every project with the update's reason and no pass (AC-4)", () => {
  const outcomes = skippedOutcomes(["another", "yada"], commit, at(0), "Code update failed: the checkout is on branch fix, not main.");
  assert.deepEqual(outcomes, [
    { kind: "skipped", project: "another", commit, startedAt: at(0), endedAt: at(0), reason: "Code update failed: the checkout is on branch fix, not main." },
    { kind: "skipped", project: "yada", commit, startedAt: at(0), endedAt: at(0), reason: "Code update failed: the checkout is on branch fix, not main." },
  ]);
  const previous = classify(failedPass(at(0)), null, limits);
  assert.deepEqual(classify(outcomes[1], previous, limits), {
    project: "yada", startedAt: at(0), durationMs: 0, commit, exitStatus: null, classification: "failed", checkpoint: null,
    reason: "Code update failed: the checkout is on branch fix, not main.", streak: 2, firstFailureAt: at(0), busySince: null, recovery: null, wrote: false,
  });
});

test("the failure summary names the first failed issue, or the top-level reason, and output that does not parse is unreadable", () => {
  const ready = (issues: unknown[], reason?: string) => printed({ phase: "Ready", projectName: "yada", issues, ...reason ? { reason } : {} });
  const run = { step: "Product", operationId: "o".repeat(64), agentId: "agent" };
  const summary = (stdout: string) => {
    const { checkpoint, reason } = classify(pass(at(0), { exitStatus: 1, stdout }), null, limits);
    return [checkpoint, reason];
  };
  assert.deepEqual(summary(ready([
    { issue: 3, checkpoint: "Started", ...run },
    { issue: 4, checkpoint: "StartUncertain", ...run, reason: "Paseo creation is still at accepted." },
    { issue: 5, checkpoint: "Unknown", ...run, reason: "Second." },
  ], "Cannot dispatch for project \"yada\": closed.")), ["Ready", "Issue #4 StartUncertain: Paseo creation is still at accepted."]);
  assert.deepEqual(summary(ready([{ issue: 6, checkpoint: "Started", ...run, board: { from: "Planned", to: "In work", result: "failed", reason: "HTTP 502." } }])),
    ["Ready", "Issue #6 Started: HTTP 502."]);
  assert.deepEqual(summary(ready([{ issue: 7, checkpoint: "StartPending", step: "Product", operationId: "o".repeat(64) }], "Cannot dispatch for project \"yada\": closed.")),
    ["Ready", "Cannot dispatch for project \"yada\": closed."]);
  assert.deepEqual(summary("TypeError: boom\n    at main"), [null, "Unreadable output."]);
  assert.deepEqual(summary(""), [null, "Unreadable output."]);
  const long = printed({ phase: "Startup", checkpoint: "BoardReadFailed", projectName: "yada", reason: "x".repeat(400) });
  const [, reason] = summary(long);
  assert.equal(reason.length, 300);
  assert.equal(reason, `${"x".repeat(299)}…`);
});

test("the failure summary names a failed audit stage, also of an Idle pass, after the issues and the top-level reason", () => {
  const summary = (stdout: string) => {
    const { checkpoint, reason } = classify(pass(at(0), { exitStatus: 1, stdout }), null, limits);
    return [checkpoint, reason];
  };
  const audit = { issue: 5, operationId: "a".repeat(64), agentId: "agent", folder: "/audits/yada/5" };
  assert.deepEqual(summary(printed({ phase: "Idle", projectName: "yada", audit: { results: [], reason: "Cannot audit issue #5: HTTP 502." } })),
    ["Idle", "Audit: Cannot audit issue #5: HTTP 502."]);
  assert.deepEqual(summary(printed({ phase: "Idle", projectName: "yada", audit: { results: [{ ...audit, start: "exists" }, { ...audit, issue: 6, start: "uncertain", reason: "No answer." }] } })),
    ["Idle", "Audit of #6 uncertain: No answer."]);
  assert.deepEqual(summary(printed({ phase: "Ready", projectName: "yada", issues: [], audit: { results: [], reason: "Cannot audit issue #5: no." } })),
    ["Ready", "Audit: Cannot audit issue #5: no."]);
  // A failed output of an ended Auditor.
  const outputs = [{ write: "record", result: "written" }, { write: "comment", result: "failed", reason: "HTTP 502." }];
  assert.deepEqual(summary(printed({ phase: "Idle", projectName: "yada", audit: { results: [{ ...audit, start: "exists", outputs }] } })),
    ["Idle", "Audit of #5 comment failed: HTTP 502."]);
});

test("a StartUncertain pass that resolves in the next pass leaves a streak of one that the healthy pass ends (AC-13)", () => {
  const uncertain = printed({ phase: "Ready", projectName: "yada", issues: [{ issue: 4, step: "Product", checkpoint: "StartUncertain", operationId: "o".repeat(64), agentId: "a", reason: "Unknown." }] });
  const records = fold([pass(at(0), { exitStatus: 1, stdout: uncertain }), pass(at(1), { stdout: idle })]);
  assert.deepEqual(records.map((record) => [record.classification, record.streak]), [["failed", 1], ["healthy", 0]]);
});

test("the record line holds exactly the record's fields, round-trips, and stays small; malformed lines are no record (AC-16)", () => {
  const record = classify(failedPass(at(0)), classify(pass(at(-1)), classify(failedPass(at(-2)), null, limits), limits), limits);
  const line = recordLine(record);
  assert.ok(line.startsWith("yada-timer-record:v1 {"));
  assert.ok(!line.includes("\n"));
  assert.deepEqual(Object.keys(JSON.parse(line.slice("yada-timer-record:v1 ".length))), [
    "project", "startedAt", "durationMs", "commit", "exitStatus", "classification", "checkpoint", "reason", "streak", "firstFailureAt", "busySince", "recovery", "wrote",
  ]);
  assert.deepEqual(parseRecord(line), record);
  const longest = classify(pass(at(0), { exitStatus: 1, stdout: printed({ phase: "Startup", checkpoint: "BoardReadFailed", projectName: "yada", reason: "\"".repeat(400) }) }), null, limits);
  assert.ok(Buffer.byteLength(recordLine(longest)) < 2048);
  for (const malformed of [
    "", "yada-timer-record:v1", "yada-timer-record:v1 {", "yada-timer-record:v1 null", "yada-timer-record:v1 []",
    `yada-timer-record:v2 ${line.slice(21)}`, line.replace('"streak":1', '"streak":-1'), line.replace('"classification":"failed"', '"classification":"lost"'),
    line.replace(`"startedAt":"${at(0)}"`, '"startedAt":"yesterday"'), line.replace('"project":"yada"', '"project":""'),
    line.replace('"recovery":null', '"recovery":{"at":"x","after":1}'),
  ]) {
    assert.equal(parseRecord(malformed), null, malformed);
  }
});

test("the newest valid record of each project is its previous record", () => {
  const lines = [
    recordLine(classify(failedPass(at(0)), null, limits)),
    recordLine(classify(pass(at(0), { project: "another" }), null, limits)),
    "yada-timer-record:v1 {broken",
    recordLine(classify(pass(at(1)), null, limits)),
    "",
  ];
  const records = latestRecords(lines);
  assert.deepEqual([...records.keys()].sort(), ["another", "yada"]);
  assert.equal(records.get("yada").startedAt, at(1));
  assert.equal(records.get("another").classification, "healthy");
  assert.equal(latestRecords([]).size, 0);
});

test("the previous records are the newest of each project that started in the 15 minutes before the round", () => {
  const now = "2026-10-25T00:05:00.000Z";
  const started = (project: string, startedAt: string, exitStatus = 1) =>
    recordLine({ ...classify(pass(startedAt, { project, exitStatus, stdout: exitStatus === 0 ? idle : boardFailed }), null, limits) });
  const lines = [
    started("yada", "2026-10-24T23:49:59.999Z", 0),
    started("old", "2026-10-24T23:49:59.999Z"),
    started("yada", "2026-10-24T23:50:00.000Z"),
    "yada-timer-loop: 2026-10-25T00:04:00.000Z Round 9 started.",
    started("another", "2026-10-25T00:04:00.000Z", 0),
    "yada-timer-record:v1 {torn",
  ];
  assert.equal(recordWindowMs, 900_000);
  const records = recentRecords(lines, now, recordWindowMs);
  assert.deepEqual([...records.keys()].sort(), ["another", "yada"]);
  assert.deepEqual([records.get("yada").startedAt, records.get("yada").classification], ["2026-10-24T23:50:00.000Z", "failed"]);
  assert.equal(recentRecords([], now, recordWindowMs).size, 0);
});

test("the pass block has the header, every output line behind a bar, and the record line last; no output line passes for a record", () => {
  const record = classify(pass(at(0), { stdout: idle }), null, limits);
  const stdout = `${idle}\nyada-timer-record:v1 {"project":"yada"}\n`;
  const block = passBlock(record, stdout, "warning: one\n");
  assert.equal(block, [
    `yada-timer-pass yada ${at(0)}`, "| {", '|   "phase": "Idle",', '|   "projectName": "yada"', "| }", '| yada-timer-record:v1 {"project":"yada"}', "| warning: one",
    recordLine(record), "",
  ].join("\n"));
  assert.deepEqual(block.split("\n").filter((line) => line.startsWith("yada-timer-record:v1 ")), [recordLine(record)]);
  assert.equal(passBlock(record, "", ""), `yada-timer-pass yada ${at(0)}\n${recordLine(record)}\n`);
});

test("the timer runs a real --dispatch pass and never a dry run", () => {
  assert.deepEqual(passArguments("/srv/yada/src/cli.ts", "yada"), ["/srv/yada/src/cli.ts", "start", "yada", "--dispatch"]);
  assert.ok(!passArguments("/srv/yada/src/cli.ts", "yada").includes("--dry-run"));
});

test("the pass limit is 10 minutes unless YADA_TIMER_PASS_LIMIT_MS is a positive integer", () => {
  assert.equal(passLimit(undefined), 600_000);
  assert.equal(passLimit("1000"), 1000);
  for (const ignored of ["", "0", "-5", "1.5", "1e3", " 1000", "abc", "99999999999999999999"]) assert.equal(passLimit(ignored), 600_000, ignored);
});

test("the failure summary names a failed flow write or read of a hub-mode issue", () => {
  const summary = (flow: unknown) => classify(pass(at(0), {
    exitStatus: 1, stdout: printed({ phase: "Ready", projectName: "yada", issues: [{ issue: 3, checkpoint: "Hub", events: [], flow }] }),
  }), null, limits).reason;
  assert.equal(summary({ write: "label", id: "agent:approved", result: "failed", reason: "Repository example/one has no label agent:approved." }),
    "Issue #3 Hub: Repository example/one has no label agent:approved.");
  assert.equal(summary({ write: null, result: "failed", reason: "Cannot read the label events of issue example/one#3." }),
    "Issue #3 Hub: Cannot read the label events of issue example/one#3.");
});

test("a pass whose only issue is Queued, a result that waits for a later judging pass, is healthy, and a failure next to it names the failure", () => {
  const waits = "The Decisions API judges one result per pass. This result waits for a later pass.";
  const queued = {
    issue: 18, step: "Product", checkpoint: "Queued", operationId: "o".repeat(64), agentId: "agent", reason: waits,
    judgment: { id: "j-18", result: "uncertain", url: "https://github.test/18#judgment", recorded: "posted" },
  };
  // The exit status comes from the printed state, as the command derives it.
  const state = { phase: "Ready", projectName: "yada", issues: [queued] } as const;
  const status = exitStatus(state as never);
  assert.equal(status, 0);
  const after = classify(pass(at(1), { exitStatus: status, stdout: printed(state) }), classify(pass(at(0), { stdout: idle }), null, limits), limits);
  assert.deepEqual([after.classification, after.reason, after.streak, after.firstFailureAt], ["healthy", "", 0, null]);
  // Next to a real failure the pass fails, and the summary names the failed issue, not the Queued one.
  const failing = printed({ ...state, issues: [queued, { issue: 19, step: "Product", checkpoint: "Unknown", operationId: "o".repeat(64), agentId: "agent", reason: "GitHub returned HTTP 502." }] });
  const failed = classify(pass(at(2), { exitStatus: 1, stdout: failing }), after, limits);
  assert.deepEqual([failed.classification, failed.reason, failed.streak], ["failed", "Issue #19 Unknown: GitHub returned HTTP 502.", 1]);
});

test("a hub-mode pass with only Held issues is healthy", () => {
  const reason = "It waits for #7.";
  const state = { phase: "Ready", projectName: "widget", issues: [1, 2].map((issue) => ({ issue, checkpoint: "Held", reason, flow: { write: null, reason } })) };
  assert.equal(exitStatus(state as never), 0);
  const record = classify(pass(at(0), { exitStatus: exitStatus(state as never), stdout: printed(state), project: "widget" }), null, limits);
  assert.deepEqual([record.classification, record.streak, record.reason], ["healthy", 0, ""]);
});

// The budget gate (#199 plan C-2): the round takes each project's GraphQL budget from the cost line of its newest pass block.
const budgetBlock = (project: string, startedAt: string, budget: { remaining: number; limit: number; resetAt: string } | null) => passBlock(
  classify(pass(startedAt, { project, stdout: idle }), null, limits), idle,
  `${costLine({ cost: 30, queries: 30, writes: 0, rest: 0, budget })}\n`,
).split("\n").filter((line) => line !== "");
const reset = at(30);

test("the newest pass block of a project gives the budget of its cost line and its start", () => {
  const lines = [
    ...budgetBlock("yada", at(0), { remaining: 4000, limit: 5000, resetAt: reset }),
    ...budgetBlock("widget", at(1), { remaining: 100, limit: 5000, resetAt: reset }),
    "yada-timer: yada-github: GraphQL cost 3 in 3 queries and 0 writes, 0 REST requests. Remaining 7 of 5000 until 2026-10-24T08:30:00.000Z.",
    ...budgetBlock("yada", at(2), { remaining: 3000, limit: 5000, resetAt: reset }),
  ];
  assert.deepEqual(newestBudget(lines, "yada"), { startedAt: at(2), budget: { remaining: 3000, limit: 5000, resetAt: reset } });
  assert.deepEqual(newestBudget(lines, "widget"), { startedAt: at(1), budget: { remaining: 100, limit: 5000, resetAt: reset } });
  assert.equal(newestBudget(lines, "other"), null);
  // A newest block without a cost line, or with "Remaining unknown.", has no budget, also when an older block has one.
  assert.deepEqual(newestBudget([...lines, ...budgetBlock("yada", at(3), null)], "yada"), { startedAt: at(3), budget: null });
  const skipped = passBlock(classify({ kind: "skipped", project: "yada", commit, startedAt: at(4), endedAt: at(4), reason: "Cannot get a GitHub token." }, null, limits), "", "");
  assert.deepEqual(newestBudget([...lines, ...skipped.split("\n")], "yada"), { startedAt: at(4), budget: null });
  // A cost line outside the project's block does not count.
  assert.deepEqual(newestBudget([...budgetBlock("widget", at(0), { remaining: 1, limit: 5000, resetAt: reset }), `| ${costLine({ cost: 1, queries: 1, writes: 0, rest: 0, budget: { remaining: 2, limit: 5000, resetAt: reset } })}`], "yada"), null);
});

test("the budget gate runs, slows, or holds a pass at the 25 % and 5 % boundaries and at the reset", () => {
  const newest = (remaining: number, startedAt = at(0), limit = 5000) => ({ startedAt, budget: { remaining, limit, resetAt: reset } });
  const slow = (remaining: number) => `Project yada runs one pass every 5 minutes until ${reset}: ${remaining} of 5000 points remain.`;
  const wait = (remaining: number) => `Project yada waits for the GitHub GraphQL limit until ${reset}: ${remaining} of 5000 points remain.`;
  // No line, or no budget in it, runs the pass.
  assert.deepEqual(budgetGate("yada", null, at(1), []), { run: true, line: null });
  assert.deepEqual(budgetGate("yada", { startedAt: at(0), budget: null }, at(1), []), { run: true, line: null });
  // At least 25 % runs.
  assert.deepEqual(budgetGate("yada", newest(1250), at(1), []), { run: true, line: null });
  assert.deepEqual(budgetGate("yada", newest(5000), at(1), []), { run: true, line: null });
  // Under 25 % and at least 5 %: one pass 5 minutes or more after the block's start.
  assert.deepEqual(budgetGate("yada", newest(1249), at(4, 59), []), { run: false, line: slow(1249) });
  assert.deepEqual(budgetGate("yada", newest(1249), at(5), []), { run: true, line: slow(1249) });
  assert.deepEqual(budgetGate("yada", newest(250), at(1), []), { run: false, line: slow(250) });
  // Under 5 %: no pass until the reset.
  assert.deepEqual(budgetGate("yada", newest(249), at(1), []), { run: false, line: wait(249) });
  assert.deepEqual(budgetGate("yada", newest(0), at(29, 59), []), { run: false, line: wait(0) });
  assert.deepEqual(budgetGate("yada", newest(0), at(30), []), { run: true, line: null });
  assert.deepEqual(budgetGate("yada", newest(1000), at(31), []), { run: true, line: null });
  // A line that the log already holds is not logged again. Another project's line or another budget's line does not count.
  assert.deepEqual(budgetGate("yada", newest(0), at(2), [`yada-timer: ${wait(0)}`]), { run: false, line: null });
  assert.deepEqual(budgetGate("yada", newest(1249), at(6), [`yada-timer: ${slow(1249)}`]), { run: true, line: null });
  assert.deepEqual(budgetGate("yada", newest(0), at(2), [`yada-timer: ${wait(0).replace("yada", "widget")}`, `yada-timer: ${wait(1)}`]), { run: false, line: wait(0) });
});

// The chain (#198 plan C-1, C-2, C-4): a round that wrote starts the next round at once, which passes only writers and due projects.
const cost = (writes: number, budget: { remaining: number; limit: number; resetAt: string } | null = { remaining: 4000, limit: 5000, resetAt: reset }) =>
  costLine({ cost: 30, queries: 30 - writes, writes, rest: 0, budget });

test("a pass wrote when the last GitHub cost line of its stderr shows more than 0 writes (#198 C-1)", () => {
  const { passWrote } = timer as never as { passWrote: (stderr: string) => boolean };
  assert.equal(passWrote(`${cost(1)}\n`), true);
  assert.equal(passWrote(`warning\n${cost(3, null)}\n`), true);
  assert.equal(passWrote(`${cost(0)}\n`), false);
  assert.equal(passWrote(""), false);
  assert.equal(passWrote("warning\n"), false);
  // The last of two lines counts.
  assert.equal(passWrote(`${cost(2)}\n${cost(0)}\n`), false);
  assert.equal(passWrote(`${cost(0)}\n${cost(1)}`), true);
  // Only a whole line counts.
  assert.equal(passWrote(`said ${cost(1)}\n`), false);
});

test("the record line has wrote as its last key; a line without wrote reads as false, and a wrote that is no boolean is no record (#198 C-1)", () => {
  const record = classify(pass(at(0), { stdout: idle }), null, limits, true as never);
  assert.equal(record.wrote, true);
  assert.equal(classify(pass(at(0), { stdout: idle }), null, limits).wrote, false);
  const line = recordLine(record);
  const keys = Object.keys(JSON.parse(line.slice(timer.recordPrefix.length)));
  assert.equal(keys.at(-1), "wrote");
  assert.equal(keys.length, 13);
  assert.deepEqual(parseRecord(line), record);
  const old = line.replace(',"wrote":true', "");
  assert.ok(!old.includes("wrote"));
  assert.deepEqual(parseRecord(old), { ...record, wrote: false });
  for (const value of ['"yes"', "1", "null"]) assert.equal(parseRecord(line.replace('"wrote":true', `"wrote":${value}`)), null, value);
});

test("a round exits with status 20 only when one of its records is healthy and wrote (#198 C-2)", () => {
  const { roundExitStatus } = timer as never as { roundExitStatus: (records: readonly unknown[]) => number };
  const healthy = classify(pass(at(0), { stdout: idle }), null, limits);
  const failed = classify(failedPass(at(0)), null, limits);
  const busyRecord = classify(pass(at(0), { exitStatus: 1, stdout: busyOutput }), null, limits);
  assert.equal(busyRecord.classification, "busy");
  assert.equal(roundExitStatus([]), 0);
  assert.equal(roundExitStatus([healthy]), 0);
  assert.equal(roundExitStatus([{ ...failed, wrote: true }, { ...busyRecord, wrote: true }]), 0);
  assert.equal(roundExitStatus([{ ...failed, wrote: true }, { ...healthy, wrote: true }]), 20);
});

test("a chained round passes a project whose newest record is healthy and wrote, or that is due by the interval (#198 C-4)", () => {
  const { passesInChain } = timer as never as { passesInChain: (previous: unknown, newest: unknown, now: string, intervalMs: number) => boolean };
  const block = (startedAt: string) => ({ startedAt, budget: null });
  const healthy = classify(pass(at(0), { stdout: idle }), null, limits);
  const failed = classify(failedPass(at(0)), null, limits);
  // A writer passes at once.
  assert.equal(passesInChain({ ...healthy, wrote: true }, block(at(0)), at(0, 1), 60_000), true);
  // A failed or busy writer, and a healthy pass without a write, wait for the interval.
  assert.equal(passesInChain({ ...failed, wrote: true }, block(at(0)), at(0, 1), 60_000), false);
  assert.equal(passesInChain(healthy, block(at(0)), at(0, 1), 60_000), false);
  // A project is due 60,000 ms after the start of its newest block, or without a block.
  const start = at(0);
  const later = (ms: number) => new Date(Date.parse(start) + ms).toISOString();
  assert.equal(passesInChain(healthy, block(start), later(59_999), 60_000), false);
  assert.equal(passesInChain(healthy, block(start), later(60_000), 60_000), true);
  assert.equal(passesInChain(null, block(start), later(60_000), 60_000), true);
  assert.equal(passesInChain(null, null, start, 60_000), true);
  assert.equal(passesInChain(healthy, null, start, 60_000), true);
});

test("YADA_TIMER_PROJECTS names the timer's projects; unset, it keeps the host file's list, and any name that is not a project name fails", () => {
  const { timerProjectList } = timer as any;
  const allowlist = ["widget", "yada"];
  assert.deepEqual(timerProjectList(undefined, allowlist), { ok: true, projects: ["widget", "yada"] });
  assert.deepEqual(timerProjectList("demo", allowlist), { ok: true, projects: ["demo"] });
  assert.deepEqual(timerProjectList(" demo , other_2 ", allowlist), { ok: true, projects: ["demo", "other_2"] });
  assert.deepEqual(timerProjectList("", allowlist), { ok: false, reason: "YADA_TIMER_PROJECTS names no project." });
  assert.deepEqual(timerProjectList(" ", allowlist), { ok: false, reason: "YADA_TIMER_PROJECTS names no project." });
  for (const [value, name] of [["timer.round", "timer.round"], ["demo,,yada", ""], ["-x", "-x"], ["a/b", "a/b"]]) {
    assert.deepEqual(timerProjectList(value, allowlist), { ok: false, reason: `YADA_TIMER_PROJECTS holds "${name}", which is not a project name.` }, value);
  }
});

test("the round's code mode is the managed release with YADA_MANAGED_RELEASE=1, else no update with YADA_TIMER_NO_UPDATE=1, else the update", () => {
  const { roundMode } = timer as any;
  assert.equal(roundMode(undefined, undefined), "update");
  assert.equal(roundMode("1", undefined), "managed");
  assert.equal(roundMode(undefined, "1"), "local");
  assert.equal(roundMode("1", "1"), "managed");
  for (const value of ["0", "", "true", "yes", " 1"]) {
    assert.equal(roundMode(undefined, value), "update", value);
    assert.equal(roundMode(value, undefined), "update", value);
  }
});
