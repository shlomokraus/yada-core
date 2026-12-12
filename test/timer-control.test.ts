import assert from "node:assert/strict";
import test from "node:test";

// The pure rules of npm run timer:status and npm run timer:stop (#26, plan C-5 to C-7): the loop's identification from the
// processes that hold a descriptor on the loop lock, the status text, and the stop transition with exact inputs and times.

const control = () => import("../src/timer-control.ts");
const checkout = "/home/runner/projects/YADA";
const loopRow = { pid: 4100, startTime: "777", state: "S", argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, locked: true };
const helperRow = { pid: 4101, startTime: "778", state: "S", argv: ["flock", "--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"], cwd: checkout, locked: true };
const rows = (...list: unknown[]) => ({ kind: "rows", rows: list });

test("the identification gives none without a lock file or without a locked row", async () => {
  const { identifyLoop } = await control();
  assert.deepEqual(identifyLoop({ kind: "missing" }, checkout), { kind: "none" });
  assert.deepEqual(identifyLoop(rows(), checkout), { kind: "none" });
  // A second loop that opened the file but did not get the lock holds no lock line.
  assert.deepEqual(identifyLoop(rows({ ...loopRow, pid: 4200, locked: false }), checkout), { kind: "none" });
});

test("the identification gives the loop for one exact match, also with an absolute path or next to the locked flock helper", async () => {
  const { identifyLoop } = await control();
  assert.deepEqual(identifyLoop(rows(loopRow), checkout), { kind: "loop", pid: 4100, startTime: "777" });
  assert.deepEqual(identifyLoop(rows(helperRow, loopRow), checkout), { kind: "loop", pid: 4100, startTime: "777" });
  const absolute = { ...loopRow, argv: ["/usr/bin/node", `${checkout}/src/timer-loop-cli.ts`], cwd: "/" };
  assert.deepEqual(identifyLoop(rows(absolute), checkout), { kind: "loop", pid: 4100, startTime: "777" });
});

test("a shell or npm whose command line contains src/timer-loop-cli.ts is never the loop", async () => {
  const { identifyLoop, isLoop } = await control();
  const wrapper = { ...loopRow, pid: 4300, argv: ["bash", "-c", "pkill -f src/timer-loop-cli.ts; node src/timer-loop-cli.ts"] };
  const npm = { ...loopRow, pid: 4301, argv: ["npm", "run", "timer"] };
  const sh = { ...loopRow, pid: 4302, argv: ["sh", "-c", "node src/timer-loop-cli.ts"] };
  for (const row of [wrapper, npm, sh]) assert.equal(isLoop(row, checkout), false);
  // Not even when such a process held the lock.
  assert.equal(identifyLoop(rows(wrapper, loopRow), checkout).kind, "loop");
  assert.deepEqual(identifyLoop(rows(wrapper, loopRow), checkout), { kind: "loop", pid: 4100, startTime: "777" });
  // Another checkout's loop, an unlocked descriptor, and another script do not match.
  assert.equal(isLoop({ ...loopRow, cwd: "/home/runner/projects/YADA-worktrees/x" }, checkout), false);
  assert.equal(isLoop({ ...loopRow, locked: false }, checkout), false);
  assert.equal(isLoop({ ...loopRow, argv: ["node", "src/timer-cli.ts"] }, checkout), false);
  assert.equal(isLoop({ ...loopRow, argv: ["node", "--inspect", "src/timer-loop-cli.ts"] }, checkout), false);
});

test("the identification cannot tell for a locked row that is not the loop, two loops, or a read error", async () => {
  const { identifyLoop } = await control();
  assert.deepEqual(identifyLoop(rows({ ...loopRow, argv: ["flock", "timer.loop.lock", "sleep", "60"] }), checkout), {
    kind: "unknown", reason: "the loop lock is held by pid 4100, which is not this checkout's loop.",
  });
  assert.deepEqual(identifyLoop(rows(loopRow, { ...loopRow, pid: 4200 }), checkout), {
    kind: "unknown", reason: "more than one process is this checkout's loop: pid 4100, 4200.",
  });
  assert.deepEqual(identifyLoop({ kind: "error", reason: "cannot read /proc: EIO" }, checkout), { kind: "unknown", reason: "cannot read /proc: EIO" });
});

test("the status prints the loop's pid or that no loop runs, and the last log line, with exit status 0, 3, or 1", async () => {
  const { statusReport } = await control();
  const line = { kind: "line", line: "yada-timer-loop: 2026-10-25T16:00:00.000Z Round 4 started." };
  assert.deepEqual(statusReport({ kind: "loop", pid: 4100, startTime: "777" }, line), {
    stdout: "Loop running: pid 4100.\nLast log line: yada-timer-loop: 2026-10-25T16:00:00.000Z Round 4 started.\n", stderr: "", exitStatus: 0,
  });
  assert.deepEqual(statusReport({ kind: "none" }, { kind: "none" }), { stdout: "No loop runs.\nLast log line: none.\n", stderr: "", exitStatus: 3 });
  assert.deepEqual(statusReport({ kind: "none" }, { kind: "error", reason: "Cannot read the log /x/timer-2026-10-25.log: EACCES" }), {
    stdout: "No loop runs.\n", stderr: "Cannot read the log /x/timer-2026-10-25.log: EACCES\n", exitStatus: 3,
  });
  assert.deepEqual(statusReport({ kind: "unknown", reason: "cannot read /proc: EIO" }, { kind: "none" }), {
    stdout: "", stderr: "Cannot tell whether a loop runs: cannot read /proc: EIO\n", exitStatus: 1,
  });
});

test("the newest log is the latest dated timer log by name, and its last line is the last non-empty one", async () => {
  const { newestLog, lastLine } = await control();
  assert.equal(newestLog(["timer-2026-10-24.log", "timer-2026-10-25.log", "timer-2026-10-23.log", "notes.txt", "timer-x.log"]), "timer-2026-10-25.log");
  assert.equal(newestLog(["notes.txt"]), null);
  assert.equal(newestLog([]), null);
  assert.equal(lastLine("a\nb\n\n"), "b");
  assert.equal(lastLine("a\nyada-timer-record:v1 {}"), "yada-timer-record:v1 {}");
  assert.equal(lastLine("\n\n"), null);
  assert.equal(lastLine(""), null);
});

type Transition = { state: Record<string, unknown> & { checkpoint: string }; actions: Array<Record<string, unknown> & { type: string }> };
async function drive(inputs: unknown[]) {
  const { startStop, stepStop } = await control();
  let { state, actions } = startStop(checkout) as Transition;
  const all = [...actions];
  for (const input of inputs) {
    ({ state, actions } = stepStop(state, input) as Transition);
    all.push(...actions);
  }
  return { state, actions: all };
}
const scanned = (scan: unknown) => ({ type: "Scanned", scan });
const done = (stdout: string, stderr: string, exitStatus: number) => ({ checkpoint: "Done", stdout, stderr, exitStatus });

test("stop without a running loop prints No loop runs., signals nothing, and exits 0", async () => {
  for (const scan of [{ kind: "missing" }, rows()]) {
    const { state, actions } = await drive([scanned(scan)]);
    assert.deepEqual(state, done("No loop runs.\n", "", 0));
    assert.deepEqual(actions, [{ type: "Scan" }]);
  }
});

test("stop that cannot tell whether a loop runs prints the reason, signals nothing, and exits 1", async () => {
  const { state, actions } = await drive([scanned({ kind: "error", reason: "cannot read /proc: EIO" })]);
  assert.deepEqual(state, done("", "Cannot tell whether a loop runs: cannot read /proc: EIO\n", 1));
  assert.deepEqual(actions, [{ type: "Scan" }]);
});

test("stop rechecks the pid right before the signal, sends SIGTERM to it alone, and reports it once it has ended", async () => {
  const { state, actions } = await drive([
    scanned(rows(helperRow, loopRow)),
    { type: "Rechecked", row: loopRow },
    { type: "Signalled", now: 1_000 },
    { type: "Polled", now: 1_100, process: { startTime: "777", state: "S" } },
    { type: "Polled", now: 1_200, process: null },
  ]);
  assert.deepEqual(state, done("Loop stopped: pid 4100.\n", "", 0));
  assert.deepEqual(actions, [
    { type: "Scan" }, { type: "Recheck", pid: 4100 }, { type: "Signal", pid: 4100, signal: "SIGTERM" },
    { type: "Poll", pid: 4100, delayMs: 100 }, { type: "Poll", pid: 4100, delayMs: 100 },
  ]);
});

test("the loop has ended when its pid is gone, belongs to a new process, or is a zombie", async () => {
  for (const process of [null, { startTime: "999", state: "S" }, { startTime: "777", state: "Z" }, { startTime: "777", state: "X" }]) {
    const { state } = await drive([scanned(rows(loopRow)), { type: "Rechecked", row: loopRow }, { type: "Signalled", now: 0 }, { type: "Polled", now: 100, process }]);
    assert.deepEqual(state, done("Loop stopped: pid 4100.\n", "", 0));
  }
});

test("a failed recheck scans again at most 3 times and then cannot tell, without a signal", async () => {
  const reused = { ...loopRow, startTime: "900" };
  const { state: once, actions: first } = await drive([scanned(rows(loopRow)), { type: "Rechecked", row: reused }, scanned(rows()), ]);
  assert.deepEqual(once, done("No loop runs.\n", "", 0));
  assert.deepEqual(first, [{ type: "Scan" }, { type: "Recheck", pid: 4100 }, { type: "Scan" }]);

  const failures = [null, reused, { ...loopRow, locked: false }, { ...loopRow, argv: ["bash", "-c", "x"] }];
  const inputs = failures.flatMap((row) => [scanned(rows(loopRow)), { type: "Rechecked", row }]);
  const { state, actions } = await drive(inputs);
  assert.deepEqual(state, done("", "Cannot tell whether a loop runs: pid 4100 changed between its lookup and its recheck 4 times.\n", 1));
  assert.equal(actions.filter((action) => action.type === "Scan").length, 4);
  assert.equal(actions.some((action) => action.type === "Signal"), false);
});

test("a loop that ended before the signal gives No loop runs. and another signal error cannot tell", async () => {
  const before = [scanned(rows(loopRow)), { type: "Rechecked", row: loopRow }];
  assert.deepEqual((await drive([...before, { type: "SignalFailed", code: "ESRCH", message: "kill ESRCH" }])).state, done("No loop runs.\n", "", 0));
  assert.deepEqual((await drive([...before, { type: "SignalFailed", code: "EPERM", message: "kill EPERM" }])).state,
    done("", "Cannot tell whether a loop runs: cannot signal pid 4100: kill EPERM\n", 1));
  assert.deepEqual((await drive([scanned(rows(loopRow)), { type: "RecheckFailed", reason: "cannot read /proc/4100/fdinfo/20: EIO" }])).state,
    done("", "Cannot tell whether a loop runs: cannot read /proc/4100/fdinfo/20: EIO\n", 1));
});

test("a loop that has not ended 30 s after SIGTERM is reported with exit status 1, and no SIGKILL ever follows", async () => {
  const alive = { startTime: "777", state: "S" };
  const { state: waiting } = await drive([
    scanned(rows(loopRow)), { type: "Rechecked", row: loopRow }, { type: "Signalled", now: 5_000 }, { type: "Polled", now: 34_999, process: alive },
  ]);
  assert.equal(waiting.checkpoint, "Wait");
  const { state, actions } = await drive([
    scanned(rows(loopRow)), { type: "Rechecked", row: loopRow }, { type: "Signalled", now: 5_000 },
    { type: "Polled", now: 5_100, process: alive }, { type: "Polled", now: 35_000, process: alive },
  ]);
  assert.deepEqual(state, done("", "The loop (pid 4100) did not end within 30 s.\n", 1));
  assert.deepEqual(actions.filter((action) => action.type === "Signal"), [{ type: "Signal", pid: 4100, signal: "SIGTERM" }]);
  assert.equal(actions.at(-1)?.type, "Poll");
  const { state: unreadable } = await drive([
    scanned(rows(loopRow)), { type: "Rechecked", row: loopRow }, { type: "Signalled", now: 5_000 }, { type: "PollFailed", reason: "cannot read /proc/4100/stat: EIO" },
  ]);
  assert.deepEqual(unreadable, done("", "Cannot tell whether a loop runs: cannot read /proc/4100/stat: EIO\n", 1));
});

test("stop rejects an input that its checkpoint does not expect", async () => {
  const { startStop, stepStop } = await control();
  assert.throws(() => stepStop(startStop(checkout).state, { type: "Signalled", now: 0 }), /cannot accept Signalled at Scan/);
});
