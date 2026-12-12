import { join, resolve } from "node:path";

// The pure rules of npm run timer:status and npm run timer:stop: which process is the checkout's loop, the status text, and the
// stop transition. The loop holds .yada/locks/timer.loop.lock, and the kernel lists that lock only in the fdinfo of a descriptor of
// the open file description that holds it. So the loop is a process with such a locked descriptor whose arguments are exactly
// the loop's. The shell is src/timer-control-runner.ts; src/timer-control-cli.ts is the entry point.

// A process with a descriptor on the loop lock's inode. startTime is field 22 of /proc/<pid>/stat, state its field 3, and locked
// tells whether that descriptor's fdinfo has a FLOCK lock line.
export type ProcessRow = Readonly<{ pid: number; startTime: string; state: string; argv: readonly string[]; cwd: string; locked: boolean }>;
export type Scan =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "rows"; rows: readonly ProcessRow[] }>
  | Readonly<{ kind: "error"; reason: string }>;
export type Identification =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "loop"; pid: number; startTime: string }>
  | Readonly<{ kind: "unknown"; reason: string }>;
export type Report = Readonly<{ stdout: string; stderr: string; exitStatus: number }>;

// The loop is `node src/timer-loop-cli.ts`: a shell, npm, or a wrapper that only names the file never holds the lock's
// descriptor, and its arguments differ.
export function isLoop(row: ProcessRow, checkout: string): boolean {
  return row.locked && row.argv.length === 2 && resolve(row.cwd, row.argv[1]) === join(checkout, "src", "timer-loop-cli.ts");
}

// The flock helper that took the lock for the loop holds the same descriptor for a moment. It is ignored next to the loop.
export function identifyLoop(scan: Scan, checkout: string): Identification {
  if (scan.kind === "missing") return { kind: "none" };
  if (scan.kind === "error") return { kind: "unknown", reason: scan.reason };
  const locked = scan.rows.filter((row) => row.locked);
  const loops = locked.filter((row) => isLoop(row, checkout));
  const pids = (list: readonly ProcessRow[]) => list.map((row) => row.pid).join(", ");
  if (loops.length === 1) return { kind: "loop", pid: loops[0].pid, startTime: loops[0].startTime };
  if (loops.length > 1) return { kind: "unknown", reason: `more than one process is this checkout's loop: pid ${pids(loops)}.` };
  if (locked.length > 0) return { kind: "unknown", reason: `the loop lock is held by pid ${pids(locked)}, which is not this checkout's loop.` };
  return { kind: "none" };
}

const cannotTell = (reason: string) => `Cannot tell whether a loop runs: ${reason}\n`;

// The newest log's last line, none without a log or a non-empty line, or the reason why the log cannot be read.
export type LastLine = Readonly<{ kind: "line"; line: string }> | Readonly<{ kind: "none" }> | Readonly<{ kind: "error"; reason: string }>;

// timer:status never signals and never takes the lock. Exit status 0 when the loop runs, 3 when none runs, and 1 when it cannot tell.
export function statusReport(loop: Identification, last: LastLine): Report {
  if (loop.kind === "unknown") return { stdout: "", stderr: cannotTell(loop.reason), exitStatus: 1 };
  const head = loop.kind === "loop" ? `Loop running: pid ${loop.pid}.\n` : "No loop runs.\n";
  const exitStatus = loop.kind === "loop" ? 0 : 3;
  if (last.kind === "error") return { stdout: head, stderr: `${last.reason}\n`, exitStatus };
  return { stdout: `${head}Last log line: ${last.kind === "line" ? last.line : "none."}\n`, stderr: "", exitStatus };
}

const logPattern = /^timer-\d{4}-\d{2}-\d{2}\.log$/;

// The newest daily log by name, or null.
export function newestLog(names: readonly string[]): string | null {
  return names.filter((name) => logPattern.test(name)).sort().at(-1) ?? null;
}

// The last non-empty line of text, or null.
export function lastLine(text: string): string | null {
  return text.split("\n").filter((line) => line !== "").at(-1) ?? null;
}

// The stop sends SIGTERM only, waits this long for the loop to end, and polls at this interval.
export const stopWaitMs = 30_000;
export const pollMs = 100;
// A recheck that no longer finds the same loop scans again at most this many times.
export const maxRescans = 3;

export type StopState = Readonly<{ checkout: string }> & (
  | Readonly<{ checkpoint: "Scan"; rescans: number }>
  | Readonly<{ checkpoint: "Recheck"; rescans: number; pid: number; startTime: string }>
  | Readonly<{ checkpoint: "Signal"; pid: number; startTime: string }>
  | Readonly<{ checkpoint: "Wait"; pid: number; startTime: string; deadline: number }>
);
export type StopDone = Readonly<{ checkpoint: "Done" }> & Report;
export type StopAction =
  | Readonly<{ type: "Scan" }>
  | Readonly<{ type: "Recheck"; pid: number }>
  | Readonly<{ type: "Signal"; pid: number; signal: "SIGTERM" }>
  | Readonly<{ type: "Poll"; pid: number; delayMs: number }>;
export type StopInput =
  | Readonly<{ type: "Scanned"; scan: Scan }>
  | Readonly<{ type: "Rechecked"; row: ProcessRow | null }>
  | Readonly<{ type: "RecheckFailed"; reason: string }>
  | Readonly<{ type: "Signalled"; now: number }>
  | Readonly<{ type: "SignalFailed"; code: string | null; message: string }>
  // process is null when /proc has no entry for the pid.
  | Readonly<{ type: "Polled"; now: number; process: Readonly<{ startTime: string; state: string }> | null }>
  | Readonly<{ type: "PollFailed"; reason: string }>;
type Transition = Readonly<{ state: StopState | StopDone; actions: readonly StopAction[] }>;

const finish = (stdout: string, stderr: string, exitStatus: number): Transition => ({ state: { checkpoint: "Done", stdout, stderr, exitStatus }, actions: [] });
const noLoop = () => finish("No loop runs.\n", "", 0);
const unknown = (reason: string) => finish("", cannotTell(reason), 1);

export function startStop(checkout: string): Transition {
  return { state: { checkout, checkpoint: "Scan", rescans: 0 }, actions: [{ type: "Scan" }] };
}

export function stepStop(state: StopState | StopDone, input: StopInput): Transition {
  const reject = (): never => { throw new Error(`Stop cannot accept ${input.type} at ${state.checkpoint}.`); };
  if (state.checkpoint === "Done") return reject();
  const { checkout } = state;

  if (state.checkpoint === "Scan") {
    if (input.type !== "Scanned") return reject();
    const loop = identifyLoop(input.scan, checkout);
    if (loop.kind === "none") return noLoop();
    if (loop.kind === "unknown") return unknown(loop.reason);
    return { state: { checkout, checkpoint: "Recheck", rescans: state.rescans, pid: loop.pid, startTime: loop.startTime }, actions: [{ type: "Recheck", pid: loop.pid }] };
  }

  if (state.checkpoint === "Recheck") {
    if (input.type === "RecheckFailed") return unknown(input.reason);
    if (input.type !== "Rechecked") return reject();
    const { pid, startTime } = state;
    // The same process, still the loop and still holding the lock, right before the signal. A reused pid fails this.
    if (input.row !== null && input.row.pid === pid && input.row.startTime === startTime && isLoop(input.row, checkout)) {
      return { state: { checkout, checkpoint: "Signal", pid, startTime }, actions: [{ type: "Signal", pid, signal: "SIGTERM" }] };
    }
    if (state.rescans >= maxRescans) return unknown(`pid ${pid} changed between its lookup and its recheck ${maxRescans + 1} times.`);
    return { state: { checkout, checkpoint: "Scan", rescans: state.rescans + 1 }, actions: [{ type: "Scan" }] };
  }

  if (state.checkpoint === "Signal") {
    if (input.type === "SignalFailed") return input.code === "ESRCH" ? noLoop() : unknown(`cannot signal pid ${state.pid}: ${input.message}`);
    if (input.type !== "Signalled") return reject();
    const { pid, startTime } = state;
    return { state: { checkout, checkpoint: "Wait", pid, startTime, deadline: input.now + stopWaitMs }, actions: [{ type: "Poll", pid, delayMs: pollMs }] };
  }

  if (input.type === "PollFailed") return unknown(input.reason);
  if (input.type !== "Polled") return reject();
  const { process } = input;
  if (process === null || process.startTime !== state.startTime || process.state === "Z" || process.state === "X") {
    return finish(`Loop stopped: pid ${state.pid}.\n`, "", 0);
  }
  // No SIGKILL ever follows: the owner decides what to do with a loop that does not end.
  if (input.now >= state.deadline) return finish("", `The loop (pid ${state.pid}) did not end within ${stopWaitMs / 1000} s.\n`, 1);
  return { state, actions: [{ type: "Poll", pid: state.pid, delayMs: pollMs }] };
}
