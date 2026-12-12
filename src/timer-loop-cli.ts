import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireProjectLock } from "./lock.ts";
import { logFileName, loopDefaults, loopLine } from "./timer-loop.ts";
import { codeFingerprint, deleteExpiredLogs, runLoop, stallAlert, startRound } from "./timer-loop-runner.ts";

// The timer loop's entry point: `node src/timer-loop-cli.ts` in the canonical checkout. It takes the loop lock and then runs
// `node src/timer-cli.ts`, one round, about every 60 seconds until it is stopped. After a round in which a healthy pass wrote, it
// runs `node src/timer-cli.ts chain` at once. Its own lines go to stdout and to the day's log in .yada/logs/, and each round's
// output goes straight to that log. A round without a log line for the silence limit runs `node src/timer-cli.ts alert`, which
// alerts the owner.

const directory = process.cwd();
const logs = resolve(".yada", "logs");
const timerCli = fileURLToPath(new URL("./timer-cli.ts", import.meta.url));
const code = ["timer-loop-cli.ts", "timer-loop-runner.ts", "timer-loop.ts", "lock.ts"].map((name) => fileURLToPath(new URL(`./${name}`, import.meta.url)));
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

// A closed stdout must not stop the loop: the log file still gets every line.
process.stdout.on("error", () => {});

function log(text: string) {
  const at = new Date().toISOString();
  const line = loopLine(at, text);
  process.stdout.write(line);
  try {
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    appendFileSync(join(logs, logFileName(at)), line, { mode: 0o600 });
  } catch (error) {
    process.stderr.write(`yada-timer-loop: Cannot write the log: ${message(error)}\n`);
  }
}

if (process.argv.length > 2) {
  console.error("Usage: node src/timer-loop-cli.ts");
  process.exit(1);
}

// A project name cannot contain a dot, so no project's lock file can be the loop lock.
let lock;
try {
  lock = await acquireProjectLock(join(resolve(".yada", "locks"), "timer.loop.lock"));
} catch (error) {
  log(`Cannot take the loop lock: ${message(error)}`);
  process.exit(1);
}
if (!lock) {
  log("Another loop runs.");
  process.exit(0);
}

let running: number | null = null;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    log(`Loop stopped by ${signal}.`);
    // The round runs in its own process group, so it ends as it would have, and its records reach the log.
    if (running !== null) log(`Round ${running} keeps running to its end.`);
    process.exit(0);
  });
}
// A closed terminal does not stop the loop.
process.on("SIGHUP", () => log("Loop ignored SIGHUP."));
process.on("uncaughtException", (error) => log(`Loop error: ${message(error)}`));
process.on("unhandledRejection", (error) => log(`Loop error: ${message(error)}`));

log(`Loop started: pid ${process.pid}.`);
const fingerprint = await codeFingerprint(code);
await runLoop({
  intervalMs: loopDefaults.intervalMs,
  roundLimitMs: loopDefaults.roundLimitMs,
  now: Date.now,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  round: async (round, chained) => {
    running = round;
    try {
      return await startRound({
        file: process.execPath, args: chained ? [timerCli, "chain"] : [timerCli], cwd: directory, env: process.env, logPath: join(logs, logFileName(new Date().toISOString())),
        limitMs: loopDefaults.roundLimitMs, killGraceMs: loopDefaults.killGraceMs,
        silence: {
          limitMs: loopDefaults.silenceLimitMs, checkMs: loopDefaults.silenceCheckMs,
          alert: (silentMs, sinceMs) => void stallAlert(round, silentMs, sinceMs, {
            file: process.execPath, script: timerCli, cwd: directory, env: process.env, logPath: join(logs, logFileName(new Date().toISOString())),
            limitMs: loopDefaults.alertLimitMs, killGraceMs: loopDefaults.killGraceMs,
          }, log).catch((error) => log(`Loop error: ${message(error)}`)),
        },
      });
    } finally {
      running = null;
    }
  },
  housekeeping: () => deleteExpiredLogs(logs, new Date().toISOString(), loopDefaults.keepLogDays, log),
  codeChanged: async () => await codeFingerprint(code) !== fingerprint,
  stopped: () => false,
  log,
});
