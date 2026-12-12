import { failingText, incidentThreshold, recoveredText, stallText } from "./incident.ts";
import { timerHookRunId } from "./questions.ts";
import { step } from "./startup.ts";
import type { HookSettings } from "./startup.ts";
import { timerLogPrefix } from "./timer.ts";
import type { TimerRecord } from "./timer.ts";

// The pure rules of the timer hooks (Book chapter 11, "Timer hooks"): the hooks of a project on timer-failing, timer-recovered, and
// timer-stalled, their due runs, their input, and their run records. The shell in src/timer-runner.ts runs them.

export type TimerHookEvent = "timer-failing" | "timer-recovered" | "timer-stalled";

// A healthy record carries its recovery until the next failure. The recovery counts for timer-recovered for less than this time after
// recovery.at, so a recovery that the logs of two days no longer show as run does not run again.
export const recoveryHookWindowMs = 60 * 60 * 1000;

// The text after the timer's log prefix that starts a run record.
export const hookRunPrefix = "yada-hook-run:v1 ";

// One due run: the hook's name, command, and timeout, the run's ID and the record line that the round logs after an exit with 0 (both null
// for timer-stalled, which has no record), and the input text for the command's standard input.
export type TimerHookRun = Readonly<{
  name: string; run: readonly string[]; timeoutSeconds: number; id: string | null; input: string; line: string | null;
}>;

// The project's hooks from the contents of projects/<project>/config.json and its local override, checked by the startup rules, or the reason why the timer has
// none. A project without dispatch or without dispatch.hooks has no hooks.
export function timerHookSettings(contents: string | null, project: string, localOverride?: string | null): readonly HookSettings[] | string {
  if (contents === null) return `Cannot read configuration for project "${project}".`;
  const loaded = step({ phase: "Startup", checkpoint: "LoadProject", projectName: project }, { type: "ProjectConfigRead", contents, ...localOverride === undefined ? {} : { localOverride } }).state;
  if (loaded.phase !== "Startup" || loaded.checkpoint !== "ProjectLoaded") {
    return "reason" in loaded ? loaded.reason : `Cannot load project "${project}".`;
  }
  return loaded.configuration.dispatch?.hooks ?? [];
}

// The timer event of a record, or null: timer-failing for a failed streak at the threshold, and timer-recovered for a healthy record
// whose recovery ended a streak at the threshold less than 1 hour before the record's start.
export function timerHookEvent(record: TimerRecord, threshold = incidentThreshold): "timer-failing" | "timer-recovered" | null {
  if (record.classification === "failed" && record.streak >= threshold) return "timer-failing";
  if (record.classification !== "healthy" || record.recovery === null || record.recovery.after < threshold) return null;
  const age = Date.parse(record.startedAt) - Date.parse(record.recovery.at);
  return age >= 0 && age < recoveryHookWindowMs ? "timer-recovered" : null;
}

// The record line of a run, as the round logs it after the timer's log prefix.
export function timerHookLine(id: string, hook: string, on: TimerHookEvent, project: string): string {
  return hookRunPrefix + JSON.stringify({ id, hook, on, project });
}

// The due runs of a round: for each record, in the order of the records, each hook of its project on the record's event, in list order,
// whose record line is not among lines, the log lines that the round read at its start. hooks has the hooks of each project.
export function dueTimerHooks(
  records: readonly TimerRecord[], lines: readonly string[], hooks: ReadonlyMap<string, readonly HookSettings[]>, threshold = incidentThreshold,
): TimerHookRun[] {
  const logged = new Set(lines);
  const runs: TimerHookRun[] = [];
  for (const record of records) {
    const event = timerHookEvent(record, threshold);
    if (event === null) continue;
    const key = event === "timer-failing" ? record.firstFailureAt ?? record.startedAt : record.recovery!.at;
    const text = event === "timer-failing" ? failingText(record) : recoveredText(record.project, record.recovery!);
    for (const hook of hooks.get(record.project) ?? []) {
      if (hook.on !== event) continue;
      const id = timerHookRunId(hook.name, event, record.project, key);
      const line = timerHookLine(id, hook.name, event, record.project);
      if (logged.has(timerLogPrefix + line)) continue;
      const input = JSON.stringify({
        version: 1, id, hook: hook.name, event, project: record.project, text,
        record: {
          startedAt: record.startedAt, commit: record.commit, exitStatus: record.exitStatus, checkpoint: record.checkpoint, reason: record.reason,
          streak: record.streak, firstFailureAt: record.firstFailureAt,
        },
        recovery: event === "timer-recovered" ? { at: record.recovery!.at, after: record.recovery!.after } : null,
      });
      runs.push({ name: hook.name, run: hook.run, timeoutSeconds: hook.timeoutSeconds, id, input, line });
    }
  }
  return runs;
}

// The runs of the project's hooks on timer-stalled for one silent round, in list order. They have no record: the loop calls the alert
// one time per silent round.
export function stallHookRuns(project: string, hooks: readonly HookSettings[], stall: Readonly<{ round: number; since: string; silentMs: number }>): TimerHookRun[] {
  const event = "timer-stalled";
  const text = stallText(stall.round, stall.since, stall.silentMs);
  return hooks.filter((hook) => hook.on === event).map((hook) => ({
    name: hook.name, run: hook.run, timeoutSeconds: hook.timeoutSeconds, id: null, line: null,
    input: JSON.stringify({ version: 1, hook: hook.name, event, project, text, round: stall.round, since: stall.since, silentMs: stall.silentMs }),
  }));
}
