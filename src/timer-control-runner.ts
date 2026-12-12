import { open, readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { identifyLoop, lastLine, newestLog, startStop, statusReport, stepStop } from "./timer-control.ts";
import type { LastLine, ProcessRow, Report, Scan, StopAction, StopInput } from "./timer-control.ts";

// The shell of npm run timer:status and npm run timer:stop. It reads the processes through a process table: on Linux /proc under
// a root path, /proc by default, so that tests can use a small fake tree, and on macOS lsof and ps. It reads the clock, sleeps, and
// signals. Every decision lives in src/timer-control.ts.

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? null;
// Processes come and go, and another user's descriptors are not readable: such an entry is skipped.
const skipped = (error: unknown) => ["ENOENT", "ESRCH", "EACCES", "EPERM", "ENOTDIR"].includes(code(error) ?? "");

export const loopLockPath = (checkout: string) => join(checkout, ".yada", "locks", "timer.loop.lock");
export const logsPath = (checkout: string) => join(checkout, ".yada", "logs");

type Inode = Readonly<{ dev: number; ino: number }>;
const flockLine = /^lock:\s+\d+: FLOCK\s/m;

// The row of pid when it has a descriptor on the lock's inode, or null. The first such descriptor counts.
async function readRow(proc: string, pid: number, lock: Inode): Promise<ProcessRow | null> {
  const base = join(proc, String(pid));
  let fds: string[];
  try {
    fds = await readdir(join(base, "fd"));
  } catch (error) {
    if (skipped(error)) return null;
    throw error;
  }
  for (const fd of fds) {
    try {
      const target = await stat(join(base, "fd", fd));
      if (target.dev !== lock.dev || target.ino !== lock.ino) continue;
      const [fdinfo, cmdline, cwd, statText] = await Promise.all([
        readFile(join(base, "fdinfo", fd), "utf8"), readFile(join(base, "cmdline"), "utf8"), readlink(join(base, "cwd")), readFile(join(base, "stat"), "utf8"),
      ]);
      const fields = statFields(statText);
      return { pid, startTime: fields.startTime, state: fields.state, argv: cmdline.split("\0").slice(0, -1), cwd, locked: flockLine.test(fdinfo) };
    } catch (error) {
      if (skipped(error)) continue;
      throw error;
    }
  }
  return null;
}

// The comm field may hold spaces and parentheses, so the fields after it start after the last ")". The state is field 3,
// the start time field 22.
function statFields(text: string): { state: string; startTime: string } {
  const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
  if (rest.length < 20) throw new Error("malformed stat");
  return { state: rest[0], startTime: rest[19] };
}

async function lockInode(lockPath: string): Promise<Inode | null> {
  try {
    const { dev, ino } = await stat(lockPath);
    return { dev, ino };
  } catch (error) {
    if (code(error) === "ENOENT") return null;
    throw error;
  }
}

// Every process with a descriptor on the loop lock's inode, in pid order.
export async function scanLock(lockPath: string, proc = "/proc"): Promise<Scan> {
  let lock: Inode | null;
  try {
    lock = await lockInode(lockPath);
  } catch (error) {
    return { kind: "error", reason: `cannot read the loop lock ${lockPath}: ${message(error)}` };
  }
  if (lock === null) return { kind: "missing" };
  try {
    const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    const rows: ProcessRow[] = [];
    for (const pid of pids) {
      const row = await readRow(proc, pid, lock);
      if (row !== null) rows.push(row);
    }
    return { kind: "rows", rows };
  } catch (error) {
    return { kind: "error", reason: `cannot read ${proc}: ${message(error)}` };
  }
}

// One pid read again, right before the signal: its row, or null when it no longer has a descriptor on the lock.
export async function recheck(lockPath: string, pid: number, proc = "/proc"): Promise<ProcessRow | null> {
  const lock = await lockInode(lockPath);
  return lock === null ? null : await readRow(proc, pid, lock);
}

async function poll(proc: string, pid: number): Promise<{ startTime: string; state: string } | null> {
  try {
    return statFields(await readFile(join(proc, String(pid), "stat"), "utf8"));
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ESRCH") return null;
    throw error;
  }
}

// The reads of the processes: every process with a descriptor on the loop lock, one pid again, and one pid's start time and state,
// or null when it is gone.
export type ProcessTable = Readonly<{
  scan: (lockPath: string) => Promise<Scan>;
  recheck: (lockPath: string, pid: number) => Promise<ProcessRow | null>;
  poll: (pid: number) => Promise<Readonly<{ startTime: string; state: string }> | null>;
  // What a failed recheck or poll of pid could not read, for its reason.
  source: (pid: number, read: "recheck" | "poll") => string;
}>;

// Linux: /proc under the root path proc.
export function procTable(proc = "/proc"): ProcessTable {
  return {
    scan: (lockPath) => scanLock(lockPath, proc), recheck: (lockPath, pid) => recheck(lockPath, pid, proc), poll: (pid) => poll(proc, pid),
    source: (pid, read) => read === "recheck" ? join(proc, String(pid)) : join(proc, String(pid), "stat"),
  };
}

export type Run = (file: string, args: readonly string[]) => Promise<Readonly<{ status: number | null; stdout: string; stderr: string }>>;

// The probe opens the lock file for reading and asks F_GETLK whether a write lock would conflict. macOS reports a flock(2) lock
// there too, so the probe finds the lock without taking it. It prints held or free. The layout is the struct flock of macOS.
const probe = 'open(my $f, "<", $ARGV[0]) or die "open: $!\\n"; my $s = pack("q q l s s", 0, 0, 0, F_WRLCK, SEEK_SET); '
  + 'fcntl($f, F_GETLK, $s) or die "F_GETLK: $!\\n"; my $type = (unpack("q q l s s", $s))[3]; print $type == F_UNLCK ? "free\\n" : "held\\n";';
// ps -o lstart=,stat=,command=: five words of the start time, the state, and the command line.
const psRow = /^\s*(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\S+)\s+(.*?)\s*$/;

// macOS: no /proc. lsof lists the processes with a descriptor on the lock file, ps gives the start time (lstart, to the second),
// the state, and the command line of each, and lsof its working directory. lsof shows no flock lock on macOS, so the probe tells
// whether any process holds the lock, and while it is held each process with a descriptor counts as locked. The arguments are the
// command line split at spaces, so an argument with a space makes a process that is not the loop. run runs a command to its end.
export function darwinTable(run: Run): ProcessTable {
  const failure = (what: string, result: Readonly<{ status: number | null; stderr: string }>) =>
    new Error(`${what} failed (${result.status ?? "no status"}): ${result.stderr.trim().split("\n")[0] ?? ""}`);
  async function held(lockPath: string): Promise<boolean> {
    const result = await run("perl", ["-MFcntl=F_GETLK,F_WRLCK,F_UNLCK,SEEK_SET", "-e", probe, lockPath]);
    const answer = result.stdout.trim();
    if (result.status !== 0 || (answer !== "held" && answer !== "free")) throw failure("the lock probe", result);
    return answer === "held";
  }
  async function pids(lockPath: string): Promise<number[]> {
    const result = await run("lsof", ["-t", "--", lockPath]);
    // lsof exits with status 1 when no process has the file open.
    if (result.status === 1 && result.stdout.trim() === "") return [];
    if (result.status !== 0) throw failure("lsof", result);
    return result.stdout.split("\n").filter((line) => /^\d+$/.test(line)).map(Number).sort((a, b) => a - b);
  }
  async function status(pid: number): Promise<{ startTime: string; state: string; command: string } | null> {
    const result = await run("ps", ["-ww", "-o", "lstart=,stat=,command=", "-p", String(pid)]);
    const match = psRow.exec(result.stdout.split("\n")[0] ?? "");
    // ps exits with status 1 and prints nothing for a pid that is gone.
    if (result.status !== 0 || match === null) return null;
    return { startTime: match[1].split(/\s+/).join(" "), state: match[2][0], command: match[3] };
  }
  async function cwd(pid: number): Promise<string | null> {
    const result = await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
    const line = result.stdout.split("\n").find((text) => text.startsWith("n"));
    return result.status === 0 && line !== undefined ? line.slice(1) : null;
  }
  async function row(pid: number, locked: boolean): Promise<ProcessRow | null> {
    const process = await status(pid);
    const directory = process === null ? null : await cwd(pid);
    if (process === null || directory === null) return null;
    return { pid, startTime: process.startTime, state: process.state, argv: process.command.split(" ").filter((arg) => arg !== ""), cwd: directory, locked };
  }
  return {
    async scan(lockPath) {
      try {
        await stat(lockPath);
      } catch (error) {
        if (code(error) === "ENOENT") return { kind: "missing" };
        return { kind: "error", reason: `cannot read the loop lock ${lockPath}: ${message(error)}` };
      }
      try {
        const locked = await held(lockPath);
        const rows: ProcessRow[] = [];
        for (const pid of await pids(lockPath)) {
          const next = await row(pid, locked);
          if (next !== null) rows.push(next);
        }
        return { kind: "rows", rows };
      } catch (error) {
        return { kind: "error", reason: `cannot read the processes: ${message(error)}` };
      }
    },
    async recheck(lockPath, pid) {
      if (await lockInode(lockPath) === null) return null;
      const locked = await held(lockPath);
      return (await pids(lockPath)).includes(pid) ? await row(pid, locked) : null;
    },
    async poll(pid) {
      const process = await status(pid);
      return process === null ? null : { startTime: process.startTime, state: process.state };
    },
    source: (pid) => `pid ${pid} through ps and lsof`,
  };
}

// The last non-empty line of the newest daily log. It reads the file from its end, 64 KiB at a time, until a full line is in hand.
export async function readLastLogLine(logs: string): Promise<LastLine> {
  let names: string[];
  try {
    names = await readdir(logs);
  } catch (error) {
    if (code(error) === "ENOENT") return { kind: "none" };
    return { kind: "error", reason: `Cannot read the log directory ${logs}: ${message(error)}` };
  }
  const name = newestLog(names);
  if (name === null) return { kind: "none" };
  const path = join(logs, name);
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      let start = size;
      let tail = Buffer.alloc(0);
      while (start > 0) {
        const length = Math.min(65_536, start);
        start -= length;
        const chunk = Buffer.alloc(length);
        await file.read(chunk, 0, length, start);
        tail = Buffer.concat([chunk, tail]);
        // A newline before the last non-empty line's text means that line is complete.
        const text = tail.toString("utf8").replace(/\n+$/, "");
        if (text.includes("\n")) break;
      }
      const line = lastLine(tail.toString("utf8"));
      return line === null ? { kind: "none" } : { kind: "line", line };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { kind: "error", reason: `Cannot read the log ${path}: ${message(error)}` };
  }
}

export async function runStatus(options: Readonly<{ checkout: string; proc?: string; table?: ProcessTable }>): Promise<Report> {
  const table = options.table ?? procTable(options.proc);
  const loop = identifyLoop(await table.scan(loopLockPath(options.checkout)), options.checkout);
  return statusReport(loop, loop.kind === "unknown" ? { kind: "none" } : await readLastLogLine(logsPath(options.checkout)));
}

export type StopOptions = Readonly<{
  checkout: string; proc?: string; table?: ProcessTable;
  now: () => number; sleep: (ms: number) => Promise<void>;
  // Signals one pid, never a process group.
  kill: (pid: number, signal: "SIGTERM") => Promise<void> | void;
}>;

export async function runStop(options: StopOptions): Promise<Report> {
  const { checkout, proc = "/proc" } = options;
  const table = options.table ?? procTable(proc);
  const lockPath = loopLockPath(checkout);
  let { state, actions } = startStop(checkout);
  while (actions.length > 0) {
    const [action, ...rest] = actions;
    const next = stepStop(state, await perform(action));
    state = next.state;
    actions = [...rest, ...next.actions];
  }
  if (state.checkpoint !== "Done") throw new Error(`Stop ended at ${state.checkpoint}.`);
  const { stdout, stderr, exitStatus } = state;
  return { stdout, stderr, exitStatus };

  async function perform(action: StopAction): Promise<StopInput> {
    switch (action.type) {
      case "Scan":
        return { type: "Scanned", scan: await table.scan(lockPath) };
      case "Recheck":
        try {
          return { type: "Rechecked", row: await table.recheck(lockPath, action.pid) };
        } catch (error) {
          return { type: "RecheckFailed", reason: `cannot read ${table.source(action.pid, "recheck")}: ${message(error)}` };
        }
      case "Signal":
        try {
          await options.kill(action.pid, action.signal);
          return { type: "Signalled", now: options.now() };
        } catch (error) {
          return { type: "SignalFailed", code: code(error), message: message(error) };
        }
      case "Poll":
        await options.sleep(action.delayMs);
        try {
          const process = await table.poll(action.pid);
          return { type: "Polled", now: options.now(), process };
        } catch (error) {
          return { type: "PollFailed", reason: `cannot read ${table.source(action.pid, "poll")}: ${message(error)}` };
        }
    }
  }
}
