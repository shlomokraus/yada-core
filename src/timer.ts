import { auditFailed } from "./audit.ts";
import type { AuditReport } from "./audit.ts";
import { failedIssue } from "./exit-status.ts";
import type { PrintedIssue } from "./exit-status.ts";
import type { GitHubBudget } from "./github.ts";
import { projectLockBusy, projectNamePattern } from "./startup.ts";
import { chainExitStatus } from "./timer-loop.ts";

// The timer's pure rules: the classification of one pass, the fold that carries a project's streak from record to record, the
// log record line, and the pass block that the round writes to the log. Nothing here reads the clock or the environment.

// One project's result in a round. A pass ran the Tracker command. A skipped outcome ran no pass: the code update failed, or
// the pass could not get a token or could not start. Times are ISO strings that the shell read.
export type PassOutcome =
  | Readonly<{
    kind: "pass"; project: string; commit: string; startedAt: string; endedAt: string;
    exitStatus: number | null; signal: string | null; timedOut: boolean; stdout: string;
  }>
  | Readonly<{ kind: "skipped"; project: string; commit: string; startedAt: string; endedAt: string; reason: string }>;

export type Classification = "healthy" | "busy" | "failed";

// The log record of one pass. It carries the fold, so the next round needs only the newest record of each project.
// checkpoint is the printed phase or startup checkpoint, null when no pass printed one. reason is a short failure summary of at
// most 300 characters, "" when healthy. streak counts consecutive counted failures; busy passes do not count. busySince is the
// start of the current unbroken busy run. recovery is set by the healthy pass that ended a streak and carried until the next failure.
// wrote tells whether the pass's GitHub cost line shows a write.
export type TimerRecord = Readonly<{
  project: string;
  startedAt: string;
  durationMs: number;
  commit: string;
  exitStatus: number | null;
  classification: Classification;
  checkpoint: string | null;
  reason: string;
  streak: number;
  firstFailureAt: string | null;
  busySince: string | null;
  recovery: Readonly<{ at: string; after: number }> | null;
  wrote: boolean;
}>;

export type TimerLimits = Readonly<{ busyLimitMs: number; passLimitMs: number }>;

// The pass limit (hang guard), the busy limit, and the wait between SIGTERM and SIGKILL.
export const timerDefaults = { passLimitMs: 600_000, busyLimitMs: 600_000, killGraceMs: 10_000 } as const;

const reasonLimit = 300;

// The rules of C-1, in order: a stopped pass, a skipped round, healthy, busy (counted as failed from the busy limit on), failed.
// wrote is the pass's passWrote, whatever its classification.
export function classify(outcome: PassOutcome, previous: TimerRecord | null, limits: TimerLimits, wrote = false): TimerRecord {
  const fold = previous ?? { streak: 0, firstFailureAt: null, busySince: null, recovery: null };
  const base = {
    project: outcome.project,
    startedAt: outcome.startedAt,
    durationMs: Math.max(0, Date.parse(outcome.endedAt) - Date.parse(outcome.startedAt)),
    commit: outcome.commit,
    exitStatus: outcome.kind === "pass" ? outcome.exitStatus : null,
  };
  const record = (fields: Omit<TimerRecord, keyof typeof base | "wrote">): TimerRecord => ({ ...base, ...fields, wrote });
  const failed = (checkpoint: string | null, reason: string, busySince: string | null = null): TimerRecord => record({
    classification: "failed", checkpoint, reason: truncate(reason),
    streak: fold.streak + 1, firstFailureAt: fold.firstFailureAt ?? outcome.startedAt, busySince, recovery: null,
  });

  if (outcome.kind === "skipped") return failed(null, outcome.reason);
  if (outcome.timedOut) return failed(null, `Stopped at the pass limit (${limits.passLimitMs / 1000} s).`);
  const printed = parse(outcome.stdout);
  if (outcome.exitStatus === 0 || outcome.exitStatus === 3) {
    return record({
      classification: "healthy", checkpoint: printed ? position(printed) : null, reason: "",
      streak: 0, firstFailureAt: null, busySince: null,
      recovery: fold.streak > 0 ? { at: outcome.startedAt, after: fold.streak } : fold.recovery,
    });
  }
  if (outcome.exitStatus === null) return failed(null, `Ended by signal ${outcome.signal ?? "unknown"}.`);
  const summary = printed ? failureSummary(printed) : { checkpoint: null, reason: "Unreadable output." };
  if (outcome.exitStatus === 1 && printed && busy(printed)) {
    const busySince = fold.busySince ?? outcome.startedAt;
    if (Date.parse(outcome.startedAt) - Date.parse(busySince) >= limits.busyLimitMs) {
      return failed(summary.checkpoint, summary.reason, busySince);
    }
    return record({
      classification: "busy", checkpoint: summary.checkpoint, reason: truncate(summary.reason),
      streak: fold.streak, firstFailureAt: fold.firstFailureAt, busySince, recovery: fold.recovery,
    });
  }
  return failed(summary.checkpoint, summary.reason);
}

// A busy pass: another Tracker run holds the project lock. Every other ProjectLockFailed is a failure.
function busy(printed: Record<string, unknown>): boolean {
  return printed.phase === "Startup" && printed.checkpoint === "ProjectLockFailed"
    && typeof printed.reason === "string" && printed.reason.endsWith(projectLockBusy);
}

function parse(stdout: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(stdout) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as { phase?: unknown }).phase === "string"
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function position(printed: Record<string, unknown>): string {
  return printed.phase === "Startup" && typeof printed.checkpoint === "string" ? printed.checkpoint : printed.phase as string;
}

// The failure that the pass printed: a startup failure's checkpoint and reason, or for Ready the first issue that the exit status
// counts as failed, with its reason or its failed write's reason, or else the top-level dispatch reason, or else the failure of the
// audit stage, also for Idle.
function failureSummary(printed: Record<string, unknown>): { checkpoint: string | null; reason: string } {
  const checkpoint = position(printed);
  try {
    if (printed.phase === "Startup") return { checkpoint, reason: typeof printed.reason === "string" ? printed.reason : "" };
    const issues = Array.isArray(printed.issues) ? printed.issues as PrintedIssue[] : [];
    const issue = issues.find((item) => item !== null && typeof item === "object" && failedIssue(item));
    if (issue) {
      const detail = issueReason(issue);
      return { checkpoint, reason: `Issue #${issue.issue} ${issue.checkpoint}${detail ? `: ${detail}` : "."}` };
    }
    if (typeof printed.reason === "string") return { checkpoint, reason: printed.reason };
    const audit = printed.audit as AuditReport | undefined;
    if (auditFailed(audit)) {
      if (audit!.reason !== undefined) return { checkpoint, reason: `Audit: ${audit!.reason}` };
      const result = audit!.results.find((item) => item.start === "failed" || item.start === "uncertain");
      if (result) return { checkpoint, reason: `Audit of #${result.issue} ${result.start}: ${result.reason}` };
      const failed = audit!.results.flatMap((item) => (item.outputs ?? []).map((output) => ({ issue: item.issue, output }))).find(({ output }) => output.result === "failed")!;
      return { checkpoint, reason: `Audit of #${failed.issue} ${failed.output.write} failed: ${failed.output.reason}` };
    }
    return { checkpoint, reason: "The output names no failure." };
  } catch {
    return { checkpoint: null, reason: "Unreadable output." };
  }
}

function issueReason(issue: PrintedIssue): string | null {
  if ("reason" in issue && typeof issue.reason === "string") return issue.reason;
  const write = [issue.board, issue.flow].find((item) => item?.result === "failed");
  return typeof write?.reason === "string" ? write.reason : null;
}

function truncate(text: string): string {
  return text.length > reasonLimit ? `${text.slice(0, reasonLimit - 1)}…` : text;
}

// Every project of a round whose code update failed gets the same skipped outcome.
export function skippedOutcomes(projects: readonly string[], commit: string, at: string, reason: string): PassOutcome[] {
  return projects.map((project) => ({ kind: "skipped", project, commit, startedAt: at, endedAt: at, reason }));
}

// The Tracker command of one timer pass: always a real --dispatch pass, never a dry run.
export function passArguments(cli: string, project: string): string[] {
  return [cli, "start", project, "--dispatch"];
}

// The pass limit from YADA_TIMER_PASS_LIMIT_MS: a positive integer of milliseconds. Anything else gives the default.
export function passLimit(value: string | undefined): number {
  return value !== undefined && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : timerDefaults.passLimitMs;
}

// The timer's projects: the names of YADA_TIMER_PROJECTS, separated by commas, or the list of the host file when the variable is unset.
// Each name must be a project name. Without both, the round runs no pass. The shell reads the variable and the file and passes them in.
export type ProjectList = Readonly<{ ok: true; projects: readonly string[] }> | Readonly<{ ok: false; reason: string }>;

export function timerProjectList(value: string | undefined, hostProjects: readonly string[] | null): ProjectList {
  if (value === undefined) {
    return hostProjects === null
      ? { ok: false, reason: `No project list: set timer.projects in ${hostFileName} or YADA_TIMER_PROJECTS.` }
      : { ok: true, projects: [...hostProjects] };
  }
  if (value.trim() === "") return { ok: false, reason: "YADA_TIMER_PROJECTS names no project." };
  const names = value.split(",").map((name) => name.trim());
  const invalid = names.find((name) => !projectNamePattern.test(name));
  if (invalid !== undefined) return { ok: false, reason: `YADA_TIMER_PROJECTS holds "${invalid}", which is not a project name.` };
  return { ok: true, projects: names };
}

// The host file in YADA's root directory (Book chapter 11, "The host file"). Git ignores it. It holds the host's choice of projects,
// not a rule of a project: timer.projects, the projects of the round, and timer.incidentProject, the project whose configuration and
// token the incident issue and the stall alert use.
export const hostFileName = "yada.local.json";

export type TimerHost = Readonly<{ projects: readonly string[] | null; incidentProject: string | null }>;

// The settings of the host file from its text, null without the file, or the description of the first problem.
export function timerHost(text: string | null): TimerHost | string {
  if (text === null) return { projects: null, incidentProject: null };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return `${hostFileName} must be valid JSON.`;
  }
  const isRecord = (item: unknown): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item);
  if (!isRecord(value) || !Object.keys(value).every((key) => key === "timer") || !isRecord(value.timer)
    || !Object.keys(value.timer).every((key) => key === "projects" || key === "incidentProject")) {
    return `${hostFileName} must contain only timer.projects and timer.incidentProject.`;
  }
  const { projects = null, incidentProject = null } = value.timer;
  if (projects !== null && (!Array.isArray(projects) || projects.length === 0 || new Set(projects).size !== projects.length
    || !projects.every((name) => typeof name === "string" && projectNamePattern.test(name)))) {
    return `${hostFileName} needs timer.projects as a non-empty list of different project names.`;
  }
  if (incidentProject !== null && (typeof incidentProject !== "string" || !projectNamePattern.test(incidentProject))) {
    return `${hostFileName} needs timer.incidentProject as a project name.`;
  }
  return { projects: projects as string[] | null, incidentProject: incidentProject as string | null };
}

// How a round gets its code: "managed" checks the installed release (YADA_MANAGED_RELEASE=1), "local" runs the checkout's own
// commit without an update (YADA_TIMER_NO_UPDATE=1), and "update" fast-forwards main to origin/main. Only the value 1 sets a mode,
// and the managed release wins over a local run.
export type RoundMode = "managed" | "local" | "update";

export function roundMode(managedRelease: string | undefined, noUpdate: string | undefined): RoundMode {
  if (managedRelease === "1") return "managed";
  return noUpdate === "1" ? "local" : "update";
}

export const recordPrefix = "yada-timer-record:v1 ";

// The record line. Its keys always come in the same order. It holds no output, environment, or token.
export function recordLine(record: TimerRecord): string {
  const { project, startedAt, durationMs, commit, exitStatus, classification, checkpoint, reason, streak, firstFailureAt, busySince, recovery, wrote } = record;
  return recordPrefix + JSON.stringify({
    project, startedAt, durationMs, commit, exitStatus, classification, checkpoint, reason, streak, firstFailureAt, busySince,
    recovery: recovery && { at: recovery.at, after: recovery.after }, wrote,
  });
}

// The record of a log line, or null for anything malformed. A null record counts as no previous record. A line without wrote,
// from a round before #198, reads as wrote false.
export function parseRecord(line: string): TimerRecord | null {
  if (!line.startsWith(recordPrefix)) return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(line.slice(recordPrefix.length));
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const time = (item: unknown) => typeof item === "string" && !Number.isNaN(Date.parse(item));
  const count = (item: unknown) => typeof item === "number" && Number.isSafeInteger(item) && item >= 0;
  const recovery = value.recovery as { at?: unknown; after?: unknown } | null;
  const valid = typeof value.project === "string" && value.project !== "" && time(value.startedAt) && count(value.durationMs)
    && typeof value.commit === "string" && (value.exitStatus === null || Number.isSafeInteger(value.exitStatus))
    && (value.classification === "healthy" || value.classification === "busy" || value.classification === "failed")
    && (value.checkpoint === null || typeof value.checkpoint === "string") && typeof value.reason === "string"
    && count(value.streak) && (value.firstFailureAt === null || time(value.firstFailureAt)) && (value.busySince === null || time(value.busySince))
    && (recovery === null || (recovery !== undefined && typeof recovery === "object" && time(recovery.at) && count(recovery.after)))
    && (value.wrote === undefined || typeof value.wrote === "boolean");
  if (!valid) return null;
  return {
    project: value.project as string, startedAt: value.startedAt as string, durationMs: value.durationMs as number, commit: value.commit as string,
    exitStatus: value.exitStatus as number | null, classification: value.classification as Classification, checkpoint: value.checkpoint as string | null,
    reason: value.reason as string, streak: value.streak as number, firstFailureAt: value.firstFailureAt as string | null,
    busySince: value.busySince as string | null, recovery: recovery && { at: recovery.at as string, after: recovery.after as number },
    wrote: value.wrote === true,
  };
}

// The newest valid record of each project, from log lines oldest first.
export function latestRecords(lines: readonly string[]): ReadonlyMap<string, TimerRecord> {
  const records = new Map<string, TimerRecord>();
  for (const line of lines) {
    const record = parseRecord(line);
    if (record) records.set(record.project, record);
  }
  return records;
}

// The window of the previous records. It covers the busy limit.
export const recordWindowMs = 900_000;

// The newest valid record of each project that started within windowMs before now, from log lines oldest first.
export function recentRecords(lines: readonly string[], now: string, windowMs: number): ReadonlyMap<string, TimerRecord> {
  const since = Date.parse(now) - windowMs;
  return latestRecords(lines.filter((line) => {
    const record = parseRecord(line);
    return record !== null && Date.parse(record.startedAt) >= since;
  }));
}

export const passHeader = "yada-timer-pass";

// What the round writes to the log for one pass, in one piece: the header, every line of the pass's output (stdout, then
// stderr) behind "| ", so that no output line can pass for a record, and then the record line.
export function passBlock(record: TimerRecord, stdout: string, stderr: string): string {
  const output = [stdout, stderr].filter((text) => text !== "").join(stdout.endsWith("\n") ? "" : "\n");
  const lines = output === "" ? [] : output.replace(/\n$/, "").split("\n").map((line) => `| ${line}`);
  return [`${passHeader} ${record.project} ${record.startedAt}`, ...lines, recordLine(record)].join("\n") + "\n";
}

// The prefix of the round's own log lines.
export const timerLogPrefix = "yada-timer: ";

// The budget of a project's newest pass block: the block's start, and the budget of its GitHub cost line, or null when the block has no
// such line or the line shows "Remaining unknown." (#199 plan C-2).
export type PassBudget = Readonly<{ startedAt: string; budget: GitHubBudget | null }>;

const costPattern = /^\| yada-github: GraphQL cost \d+ in \d+ queries and \d+ writes, \d+ REST requests\. Remaining (\d+) of (\d+) until (\S+)\.$/;
const writesPattern = /^yada-github: GraphQL cost \d+ in \d+ queries and (\d+) writes, \d+ REST requests\. Remaining (?:unknown|\d+ of \d+ until \S+)\.$/;

// Whether a pass wrote to GitHub: the last GitHub cost line of its stderr shows more than 0 writes (#198 plan C-1). The pass
// writes its own cost line last.
export function passWrote(stderr: string): boolean {
  const writes = stderr.split("\n").map((line) => writesPattern.exec(line)?.[1]).filter((value) => value !== undefined).at(-1);
  return writes !== undefined && Number(writes) > 0;
}

// The exit status of a round: chainExitStatus when a healthy pass of the round wrote, so the loop starts the next round at once,
// and otherwise 0 (#198 plan C-2).
export function roundExitStatus(records: readonly TimerRecord[]): number {
  return records.some((record) => record.classification === "healthy" && record.wrote) ? chainExitStatus : 0;
}

// Whether a chained round passes the project (#198 plan C-4): its newest record in the record window is healthy and wrote, or it
// has no pass block, or its newest block started intervalMs or more before now. The budget gate applies after this rule.
export function passesInChain(previous: TimerRecord | null, newest: PassBudget | null, now: string, intervalMs: number): boolean {
  if (previous?.classification === "healthy" && previous.wrote) return true;
  return newest === null || Date.parse(now) - Date.parse(newest.startedAt) >= intervalMs;
}

// The budget of the project's newest pass block, from log lines oldest first, or null without a block. A block is its header and the
// "| " lines after it. The last cost line in it is the pass's own, because the pass writes it last.
export function newestBudget(lines: readonly string[], project: string): PassBudget | null {
  let newest: { startedAt: string; budget: GitHubBudget | null } | null = null;
  let inBlock = false;
  const header = `${passHeader} ${project} `;
  for (const line of lines) {
    if (line.startsWith(header) && !Number.isNaN(Date.parse(line.slice(header.length)))) {
      newest = { startedAt: line.slice(header.length), budget: null };
      inBlock = true;
    } else if (!line.startsWith("| ")) {
      inBlock = false;
    } else if (inBlock) {
      const match = costPattern.exec(line);
      if (match && !Number.isNaN(Date.parse(match[3]!))) newest!.budget = { remaining: Number(match[1]), limit: Number(match[2]), resetAt: match[3]! };
    }
  }
  return newest;
}

// The wait between two passes of a project whose budget is low.
export const slowPassMs = 300_000;

// Whether the project's pass runs in this round, and the line to log, or null when the log already holds it. lines are the previous and
// current day's logs. The pass runs without a budget, at or after its reset, and with at least 25 % of the limit. Under 5 % it waits for
// the reset. Otherwise it runs only slowPassMs or more after the newest block's start.
export function budgetGate(project: string, newest: PassBudget | null, now: string, lines: readonly string[]): Readonly<{ run: boolean; line: string | null }> {
  const budget = newest?.budget;
  if (!newest || !budget || Date.parse(now) >= Date.parse(budget.resetAt) || budget.remaining * 4 >= budget.limit) return { run: true, line: null };
  const points = `${budget.remaining} of ${budget.limit} points remain.`;
  const wait = budget.remaining * 20 < budget.limit;
  const text = wait
    ? `Project ${project} waits for the GitHub GraphQL limit until ${budget.resetAt}: ${points}`
    : `Project ${project} runs one pass every 5 minutes until ${budget.resetAt}: ${points}`;
  const run = !wait && Date.parse(now) - Date.parse(newest.startedAt) >= slowPassMs;
  return { run, line: lines.includes(timerLogPrefix + text) ? null : text };
}
