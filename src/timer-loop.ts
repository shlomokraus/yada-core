// The timer loop's pure rules: when the next round starts, the daily log files, which of them have expired, and the loop's
// log lines. The shell is src/timer-loop-runner.ts; src/timer-loop-cli.ts is the entry point.

// The interval counts from each round's start. The round limit stops a round that hangs, SIGKILL follows SIGTERM after the grace.
// A round without a log line for the silence limit, checked every silenceCheckMs, alerts the owner once. The alert command has
// alertLimitMs.
export const loopDefaults = {
  intervalMs: 60_000, roundLimitMs: 1_200_000, killGraceMs: 10_000, keepLogDays: 14, silenceLimitMs: 300_000, silenceCheckMs: 30_000,
  alertLimitMs: 60_000,
} as const;

// The wait before the next round: the rest of the interval from the round's start, or none when the round took longer.
export function nextRoundDelay(startedAtMs: number, endedAtMs: number, intervalMs: number): number {
  return Math.max(0, startedAtMs + intervalMs - endedAtMs);
}

// The exit status of a round in which a healthy pass wrote (#198 plan C-2). Node.js does not use 20 for its own errors.
export const chainExitStatus = 20;

// The most chained rounds in a row.
export const chainLimit = 10;

// The next round after a round's end, or after a round that threw (end null), with chain chained rounds before it (#198 plan C-3).
// A round that ended by itself with chainExitStatus, under the chain limit, gives a chained round at once. Anything else gives a
// full round after the rest of the interval, and the chain starts again at 0.
export function nextRound(
  end: RoundEnd | null, chain: number, startedAtMs: number, endedAtMs: number, intervalMs: number,
): Readonly<{ delayMs: number; chain: number }> {
  const wrote = end !== null && !("error" in end) && !end.timedOut && end.signal === null && end.exitStatus === chainExitStatus;
  return wrote && chain < chainLimit
    ? { delayMs: 0, chain: chain + 1 }
    : { delayMs: nextRoundDelay(startedAtMs, endedAtMs, intervalMs), chain: 0 };
}

const dayMs = 86_400_000;
const day = (at: string) => at.slice(0, 10);
const logPattern = /^timer-(\d{4}-\d{2}-\d{2})\.log$/;

// The log file of the UTC day of at.
export function logFileName(at: string): string {
  return `timer-${day(at)}.log`;
}

// The log files that can hold a record of the last 15 minutes, oldest first: the previous UTC day's and the current one's.
export function recordLogNames(at: string): string[] {
  return [logFileName(new Date(Date.parse(at) - dayMs).toISOString()), logFileName(at)];
}

// The log files dated more than keepDays days before the UTC day of at. Other names are never expired.
export function expiredLogs(names: readonly string[], at: string, keepDays: number): string[] {
  const oldest = day(new Date(Date.parse(day(at)) - keepDays * dayMs).toISOString());
  return names.filter((name) => {
    const date = logPattern.exec(name)?.[1];
    return date !== undefined && !Number.isNaN(Date.parse(date)) && day(new Date(Date.parse(date)).toISOString()) === date && date < oldest;
  });
}

export const loopPrefix = "yada-timer-loop: ";

export function loopLine(at: string, text: string): string {
  return `${loopPrefix}${at} ${text}\n`;
}

export type RoundEnd =
  | Readonly<{ exitStatus: number | null; signal: string | null; timedOut: boolean; durationMs: number }>
  | Readonly<{ error: string }>;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function roundEndText(round: number, end: RoundEnd, roundLimitMs: number): string {
  if ("error" in end) return `Round ${round} could not start: ${end.error}`;
  if (end.timedOut) return `Round ${round} stopped at the round limit (${roundLimitMs / 1000} s) after ${seconds(end.durationMs)}.`;
  if (end.signal !== null) return `Round ${round} ended by signal ${end.signal} after ${seconds(end.durationMs)}.`;
  return `Round ${round} ended: exit status ${end.exitStatus} after ${seconds(end.durationMs)}.`;
}

// The silence of a round at nowMs, when it has reached limitMs, or else null. The silence counts from the round's log file's last
// write (lastWriteMs, null without a file), or from the round's start when that is later.
export function silenceDue(startedAtMs: number, lastWriteMs: number | null, nowMs: number, limitMs: number): number | null {
  const silentMs = nowMs - Math.max(startedAtMs, lastWriteMs ?? startedAtMs);
  return silentMs >= limitMs ? silentMs : null;
}

export function silenceText(round: number, silentMs: number, since: string): string {
  return `Round ${round} wrote no log line for ${Math.floor(silentMs / 1000)} s, since ${since}. The owner gets an alert.`;
}
