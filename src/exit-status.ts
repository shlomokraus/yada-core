import type { IdleReport } from "./archive.ts";
import type { AuditReport } from "./audit.ts";
import { auditFailed } from "./audit.ts";
import type { BoardResult, CardArchiveReport } from "./board.ts";
import type { HubProject } from "./hub-runner.ts";
import type { IdleState, StartupState } from "./startup.ts";

type Printed = Exclude<StartupState, IdleState> | IdleReport | HubProject;
// One issue of a hub-mode pass as the pass prints it: its hub result, its flow's report, and its card move when one was due.
export type PrintedIssue = HubProject["issues"][number] & Readonly<{ board?: BoardResult }>;

// The command's exit status from the printed state alone. 1: something failed. 0: nothing failed. Idle is 0, whatever its archive
// field holds, and so is the Ready of a run without --dispatch. A failed audit stage (Book chapter 23) is 1, also in an Idle pass, and
// so is a failed card archive (Book chapter 8). A reason of the card archive stage, a failed Paseo listing, is not.
export function exitStatus(state: Printed): 0 | 1 {
  if (state.phase === "Startup") return 1;
  if (auditFailed((state as { audit?: AuditReport }).audit)) return 1;
  if ((state as { cardArchive?: CardArchiveReport }).cardArchive?.results.some((result) => result.result === "failed")) return 1;
  if (state.phase === "Idle") return 0;
  // An issue of a hub-mode pass fails by its checkpoint, StartFailed, StartUncertain, or Unknown, or by a failed flow write or read, or
  // by a failed card move.
  const issues = state.issues as readonly PrintedIssue[];
  return (state as HubProject).reason !== undefined || issues.some(failedIssue) ? 1 : 0;
}

const failedCheckpoints = new Set(["StartFailed", "StartUncertain", "Unknown"]);

// An issue that makes a pass exit with status 1. The timer reuses it for a failed pass's summary.
export function failedIssue(issue: PrintedIssue): boolean {
  return failedCheckpoints.has(issue.checkpoint) || issue.flow?.result === "failed" || issue.board?.result === "failed";
}

// The exit status of a dry run tells only whether the dry run itself completed (spec R-10). 1: a startup failure, or a top-level
// reason such as a dispatch failure or a blocked write. 0 otherwise. Positions and planned effects do not change it.
export function dryRunExitStatus(state: Printed): 0 | 1 {
  return state.phase === "Startup" || ("reason" in state && state.reason !== undefined) ? 1 : 0;
}
