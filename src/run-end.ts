import type { AgentState, TimelineEntry } from "./paseo.ts";

// One question of a blocked result receipt.
export type RoleQuestion = Readonly<{ id: string; question: string }>;

// A running or initializing status without an open turn is trusted for this long after Paseo's last recorded activity.
// Paseo updates the time on every timeline event, so only a status left over from a crash grows this stale.
export const staleRunMs = 15 * 60_000;

// A tool call hung when it is the run's last tool call and has no result this long after its timeline entry (issue #294).
export const hungToolMs = 15 * 60_000;
// The end of a run that YADA found hung, with the time that its wait started. A hung tool call gives its command on one line, at most 200
// characters, and the time of its entry. A pending permission (#686) gives the tool, its command on one line or null, and the agent's
// updatedAt. The permission field tells the two forms apart.
export type HungCall =
  | Readonly<{ command: string; startedAt: string }>
  | Readonly<{ permission: string; command: string | null; startedAt: string }>;

// Whether the pass reads the agent's timeline for a hung tool call: an unarchived agent with an open turn, no pending permission, and no
// Paseo activity for hungToolMs. Paseo updates updatedAt on every timeline event, and a tool call without a result makes none.
export function mayHang(agent: AgentState, now: string): boolean {
  return agent.archivedAt === null && agent.activeTurnId !== null && agent.pendingPermissions === 0
    && Date.parse(now) - Date.parse(agent.updatedAt) >= hungToolMs;
}

// The wait of an unarchived agent whose permission request has no answer and no Paseo activity for hungToolMs, or null (#686). Paseo
// gives no request time, so the wait starts at the agent's updatedAt. The tool and the command come from the first pending permission.
export function permissionWait(agent: AgentState, now: string): HungCall | null {
  if (agent.archivedAt !== null || agent.pendingPermissions === 0 || Date.parse(now) - Date.parse(agent.updatedAt) < hungToolMs) return null;
  const permission = agent.permission ?? { tool: "unknown tool", command: null };
  return { permission: permission.tool, command: permission.command === null ? null : oneLine(permission.command), startedAt: agent.updatedAt };
}

// The run's last tool call when its status is still running at least hungToolMs after its entry, or null. Its command is the shell
// command, or the tool's name without one.
export function hungToolCall(entries: readonly TimelineEntry[], now: string): HungCall | null {
  const last = entries.filter((entry) => entry.item.type === "tool_call").at(-1);
  if (!last || last.item.status !== "running" || Date.parse(now) - Date.parse(last.timestamp) < hungToolMs) return null;
  const detail = last.item.detail as Record<string, unknown> | null | undefined;
  const shown = typeof detail?.command === "string" ? detail.command : typeof last.item.name === "string" ? last.item.name : "unknown tool";
  return { command: oneLine(shown), startedAt: last.timestamp };
}

// A command on one line: each run of whitespace as one space, each backtick as a quote, and at most 200 characters.
function oneLine(shown: string): string {
  const command = shown.replace(/\s+/g, " ").trim().replaceAll("`", "'");
  return command.length > 200 ? `${command.slice(0, 199)}…` : command;
}

// An agent runs while a turn is open, a permission waits for an answer, or Paseo reports it running or initializing
// with recent activity (FLOW §10). An error or closed status ends the run at once. So does an idle status, unless the agent is in
// its idle grace and the issue has no result receipt for its operation (inIdleGrace): the dispatch pass decides that from the comments.
export function isRunning(agent: AgentState, now: string): boolean {
  if (agent.activeTurnId !== null || agent.pendingPermissions > 0) return true;
  const active = agent.status === "running" || agent.status === "initializing";
  return active && Date.parse(now) - Date.parse(agent.updatedAt) < staleRunMs;
}

// An idle agent may still resume on its own: Claude Code ends a turn while a background job that it started runs, and starts the
// next turn when the job finishes (issue #25). Without its result receipt it counts as running for this long after Paseo's last
// recorded activity. The role prompts keep each background job below it (#493).
export const idleGraceMs = 45 * 60_000;

// Whether an agent is idle within its grace: status idle, no open turn or pending permission, and updatedAt less than idleGraceMs
// before now. Its operation still runs while the issue has no result receipt for it. An error or closed status has no grace.
export function inIdleGrace(agent: AgentState, now: string): boolean {
  return agent.status === "idle" && agent.activeTurnId === null && agent.pendingPermissions === 0
    && Date.parse(now) - Date.parse(agent.updatedAt) < idleGraceMs;
}

