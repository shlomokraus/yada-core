import assert from "node:assert/strict";
import test from "node:test";

import * as loop from "../src/timer-loop.ts";

test("the loop starts a round 60 seconds after the previous round started, or at once when that round took longer", () => {
  const { nextRoundDelay, loopDefaults } = loop;
  assert.equal(loopDefaults.intervalMs, 60_000);
  assert.equal(nextRoundDelay(1_000, 13_500, 60_000), 47_500);
  assert.equal(nextRoundDelay(1_000, 61_000, 60_000), 0);
  assert.equal(nextRoundDelay(1_000, 400_000, 60_000), 0);
});

test("the round limit is 20 minutes, SIGKILL follows SIGTERM after 10 seconds, and logs are kept 14 days", () => {
  assert.deepEqual(loop.loopDefaults, {
    intervalMs: 60_000, roundLimitMs: 1_200_000, killGraceMs: 10_000, keepLogDays: 14, silenceLimitMs: 300_000, silenceCheckMs: 30_000, alertLimitMs: 60_000,
  });
});

test("a round is silent from its start or its log's last write, and its alert is due once at the silence limit (#620)", () => {
  const { silenceDue, silenceText } = loop;
  assert.equal(silenceDue(1_000, null, 300_999, 300_000), null);
  assert.equal(silenceDue(1_000, null, 301_000, 300_000), 300_000);
  // A write before the round's start counts from the start.
  assert.equal(silenceDue(1_000, 500, 301_000, 300_000), 300_000);
  assert.equal(silenceDue(1_000, 100_000, 399_999, 300_000), null);
  assert.equal(silenceDue(1_000, 100_000, 400_000, 300_000), 300_000);
  assert.equal(silenceText(37, 300_000, "2026-11-11T08:12:05.000Z"),
    "Round 37 wrote no log line for 300 s, since 2026-11-11T08:12:05.000Z. The owner gets an alert.");
});

test("each UTC day has one log file, and the record read covers the previous day and the current one", () => {
  const { logFileName, recordLogNames } = loop;
  assert.equal(logFileName("2026-10-25T00:00:00.000Z"), "timer-2026-10-25.log");
  assert.equal(logFileName("2026-10-25T23:59:59.999Z"), "timer-2026-10-25.log");
  assert.deepEqual(recordLogNames("2026-10-25T00:05:00.000Z"), ["timer-2026-10-24.log", "timer-2026-10-25.log"]);
  assert.deepEqual(recordLogNames("2026-03-01T12:00:00.000Z"), ["timer-2026-02-28.log", "timer-2026-03-01.log"]);
});

test("a log file older than 14 days has expired; other files in the directory are never touched", () => {
  const names = [
    "timer-2026-10-25.log", "timer-2026-10-11.log", "timer-2026-10-10.log", "timer-2025-12-31.log",
    "notes.txt", "timer-latest.log", "timer-2026-10-10.log.bak", "timer-2026-13-40.log",
  ];
  assert.deepEqual(loop.expiredLogs(names, "2026-10-25T08:00:00.000Z", 14), ["timer-2026-10-10.log", "timer-2025-12-31.log"]);
  assert.deepEqual(loop.expiredLogs([], "2026-10-25T08:00:00.000Z", 14), []);
});

test("a loop line has the prefix, the time, and the text, and a round's end names its status, signal, limit, or start error", () => {
  const { loopLine, roundEndText } = loop;
  assert.equal(loopLine("2026-10-25T08:00:00.000Z", "Round 1 started."), "yada-timer-loop: 2026-10-25T08:00:00.000Z Round 1 started.\n");
  assert.equal(roundEndText(3, { exitStatus: 0, signal: null, timedOut: false, durationMs: 12_345 }, 1_200_000), "Round 3 ended: exit status 0 after 12.3 s.");
  assert.equal(roundEndText(3, { exitStatus: 1, signal: null, timedOut: false, durationMs: 400 }, 1_200_000), "Round 3 ended: exit status 1 after 0.4 s.");
  assert.equal(roundEndText(4, { exitStatus: null, signal: "SIGSEGV", timedOut: false, durationMs: 1_000 }, 1_200_000), "Round 4 ended by signal SIGSEGV after 1.0 s.");
  assert.equal(roundEndText(5, { exitStatus: null, signal: "SIGKILL", timedOut: true, durationMs: 1_210_000 }, 1_200_000), "Round 5 stopped at the round limit (1200 s) after 1210.0 s.");
  assert.equal(roundEndText(6, { error: "spawn /opt/node ENOENT" }, 1_200_000), "Round 6 could not start: spawn /opt/node ENOENT");
});

test("a round that ended by itself with status 20 starts the next round at once, at most 10 in a row; any other end waits for the interval (#198 C-3)", () => {
  const { nextRound, chainExitStatus, chainLimit } = loop as never as {
    nextRound: (end: unknown, chain: number, startedAtMs: number, endedAtMs: number, intervalMs: number) => unknown; chainExitStatus: number; chainLimit: number;
  };
  assert.equal(chainExitStatus, 20);
  assert.equal(chainLimit, 10);
  const end = (exitStatus: number | null, changes: Record<string, unknown> = {}) => ({ exitStatus, signal: null, timedOut: false, durationMs: 12_000, ...changes });
  assert.deepEqual(nextRound(end(20), 0, 1_000, 13_000, 60_000), { delayMs: 0, chain: 1 });
  assert.deepEqual(nextRound(end(20), 9, 1_000, 13_000, 60_000), { delayMs: 0, chain: 10 });
  assert.deepEqual(nextRound(end(20), 10, 1_000, 13_000, 60_000), { delayMs: 48_000, chain: 0 });
  for (const other of [
    end(0), end(1), end(null, { signal: "SIGSEGV" }), end(20, { timedOut: true }), end(null, { signal: "SIGKILL", timedOut: true }), { error: "spawn /opt/node ENOENT" }, null,
  ]) {
    assert.deepEqual(nextRound(other, 0, 1_000, 13_000, 60_000), { delayMs: 48_000, chain: 0 }, JSON.stringify(other));
    assert.deepEqual(nextRound(other, 4, 1_000, 13_000, 60_000), { delayMs: 48_000, chain: 0 }, JSON.stringify(other));
  }
  // A full round that took longer than the interval starts the next round at once.
  assert.deepEqual(nextRound(end(0), 0, 1_000, 61_000, 60_000), { delayMs: 0, chain: 0 });
});
