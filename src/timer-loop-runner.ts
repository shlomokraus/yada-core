import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chainLimit, expiredLogs, nextRound, roundEndText, silenceDue, silenceText } from "./timer-loop.ts";
import type { RoundEnd } from "./timer-loop.ts";

// The timer loop's shell: the loop itself, a round under the round limit with its output in the log, the log retention, and the
// code fingerprint. The rules are in src/timer-loop.ts. src/timer-loop-cli.ts wires this module to the host.

export type Log = (text: string) => void;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export type LoopServices = Readonly<{
  intervalMs: number;
  roundLimitMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  // chained is true for a chained round, which starts at once after a round that wrote.
  round: (round: number, chained: boolean) => Promise<RoundEnd>;
  housekeeping: () => Promise<void>;
  codeChanged: () => Promise<boolean>;
  stopped: () => boolean;
  log: Log;
}>;

// Runs round after round until stopped. Nothing that a round or the housekeeping throws ends the loop: it is logged, and the
// next round starts on time. A change to the loop's own code is logged once, because only a new loop runs it. The chain count
// stays in memory only, so a new loop starts with a full round.
export async function runLoop(services: LoopServices): Promise<void> {
  let changed = false;
  let chain = 0;
  for (let round = 1; !services.stopped(); round += 1) {
    const startedAt = services.now();
    services.log(chain === 0 ? `Round ${round} started.` : `Round ${round} started after a write (${chain} of ${chainLimit}).`);
    let end: RoundEnd | null = null;
    try {
      end = await services.round(round, chain > 0);
      services.log(roundEndText(round, end, services.roundLimitMs));
    } catch (error) {
      services.log(`Loop error in round ${round}: ${message(error)}`);
    }
    try {
      await services.housekeeping();
    } catch (error) {
      services.log(`Loop error: ${message(error)}`);
    }
    try {
      if (!changed && await services.codeChanged()) {
        changed = true;
        services.log("The loop's code changed. Restart the loop to run the new code.");
      }
    } catch (error) {
      services.log(`Loop error: ${message(error)}`);
    }
    if (services.stopped()) return;
    const next = nextRound(end, chain, startedAt, services.now(), services.intervalMs);
    chain = next.chain;
    await services.sleep(next.delayMs);
  }
}

// The silence watch of a round: every checkMs the round's log file's last write is read, and the round calls alert once when it
// has written no log line for limitMs. sinceMs is the time of its last line, or of its start.
export type Silence = Readonly<{ limitMs: number; checkMs: number; alert: (silentMs: number, sinceMs: number) => void }>;

export type RoundOptions = Readonly<{
  file: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; logPath: string; limitMs: number; killGraceMs: number;
  silence?: Silence;
}>;

// Runs one round in its own process group, with stdout and stderr appended straight to the log file, so the round's output
// reaches the log even when the loop stops. At limitMs the whole group gets SIGTERM, and SIGKILL killGraceMs later, so no
// process of a stopped round lives on. Each pass has its own group and its own pass limit, which ends before the round limit.
// With silence, a round without a log line for its limit calls its alert once. Never throws.
export function startRound(options: RoundOptions): Promise<RoundEnd> {
  let log: number;
  try {
    mkdirSync(dirname(options.logPath), { recursive: true, mode: 0o700 });
    log = openSync(options.logPath, "a", 0o600);
  } catch (error) {
    return Promise.resolve({ error: `Cannot open the log ${options.logPath}: ${message(error)}` });
  }
  return new Promise((done) => {
    const started = Date.now();
    let timedOut = false;
    let settled = false;
    let kill: NodeJS.Timeout | undefined;
    const signal = (child: ReturnType<typeof spawn>, name: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, name);
      } catch {
        // The group has already ended.
      }
    };
    const child = spawn(options.file, options.args, { cwd: options.cwd, env: options.env, stdio: ["ignore", log, log], detached: true });
    closeSync(log);
    const guard = setTimeout(() => {
      timedOut = true;
      signal(child, "SIGTERM");
      kill = setTimeout(() => signal(child, "SIGKILL"), options.killGraceMs);
    }, options.limitMs);
    let alerted = false;
    const silence = options.silence;
    const watch = silence && setInterval(() => {
      if (alerted) return;
      let lastWriteMs: number | null = null;
      try {
        lastWriteMs = statSync(options.logPath).mtimeMs;
      } catch {
        // No file counts from the round's start.
      }
      const silentMs = silenceDue(started, lastWriteMs, Date.now(), silence.limitMs);
      if (silentMs === null) return;
      alerted = true;
      silence.alert(silentMs, Date.now() - silentMs);
    }, silence.checkMs);
    const finish = (end: RoundEnd) => {
      if (settled) return;
      settled = true;
      clearInterval(watch);
      clearTimeout(guard);
      // A stopped round's group gets its SIGKILL even when the round itself ended at SIGTERM.
      if (!timedOut) clearTimeout(kill);
      done(end);
    };
    child.on("error", (error) => finish({ error: error.message }));
    child.on("exit", (code, signalName) => finish({ exitStatus: code, signal: signalName, timedOut, durationMs: Date.now() - started }));
  });
}

export type AlertOptions = Readonly<{
  file: string; script: string; cwd: string; env: NodeJS.ProcessEnv; logPath: string; limitMs: number; killGraceMs: number;
}>;

// The alert of a silent round: it logs the silence, then runs `<script> alert <round> <since> <silent ms>`, the timer command at
// the checkout's newest code, under its limit, with its output in the log. An alert that cannot start is logged. Never throws.
export async function stallAlert(round: number, silentMs: number, sinceMs: number, options: AlertOptions, log: Log): Promise<void> {
  const since = new Date(sinceMs).toISOString();
  log(silenceText(round, silentMs, since));
  const end = await startRound({
    file: options.file, args: [options.script, "alert", String(round), since, String(silentMs)], cwd: options.cwd, env: options.env,
    logPath: options.logPath, limitMs: options.limitMs, killGraceMs: options.killGraceMs,
  });
  if ("error" in end) log(`Stall alert of round ${round} could not start: ${end.error}`);
  else if (end.timedOut) log(`Stall alert of round ${round} stopped at its limit (${options.limitMs / 1000} s).`);
}

// Deletes the expired log files in directory. A missing directory has none; a failed deletion is logged.
export async function deleteExpiredLogs(directory: string, at: string, keepDays: number, log: Log): Promise<void> {
  const names = await readdir(directory).catch(() => []);
  for (const name of expiredLogs(names, at, keepDays)) {
    await unlink(join(directory, name)).catch((error) => log(`Cannot delete ${join(directory, name)}: ${message(error)}`));
  }
}

// A hash of the files' contents. A file that cannot be read counts as missing.
export async function codeFingerprint(files: readonly string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const file of files) {
    const contents = await readFile(file).catch(() => null);
    hash.update(contents === null ? `missing ${file}\0` : `file ${file} ${contents.length}\0`);
    if (contents !== null) hash.update(contents);
  }
  return hash.digest("hex");
}
