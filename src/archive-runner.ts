import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { startArchive, stepArchive } from "./archive.ts";
import type { ArchiveAction, ArchiveInput, ArchiveState } from "./archive.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import type { RetiredAgent } from "./dispatch.ts";
import type { RunLimit } from "./hub.ts";
import { openPaseo } from "./paseo.ts";
import type { PaseoOptions, PaseoSession } from "./paseo.ts";
import type { StackSettings } from "./startup.ts";

// Runs the archive stage under the project lock, as the last stage of a --dispatch pass, with its own Paseo session. The session
// opens only when the stage has something to read and lives for the stage only. In a dry run, each archive is planned instead of
// sent, and the read-only session would block it anyway. limits, the run limits of each role's agents, and approved, the living roles
// whose approval counts for each admitted issue, are given only in hub mode, and audited, the closed issues whose workspace waits for
// the end of their Auditor, only with the Auditor role. hung, the agents whose tool call hung, comes from the flow, and stack from
// dispatch.stack.
export async function archiveAgents(
  facts: Readonly<{
    repository: string; checkout: string; now: string; retired: readonly RetiredAgent[]; done: readonly number[]; limits?: Readonly<Record<string, RunLimit>>;
    approved?: readonly Readonly<{ issue: number; role: string }>[]; audited?: readonly number[]; hung?: readonly string[]; stack?: StackSettings;
  }>,
  paseo: PaseoOptions, mode: WriteMode = "send",
): Promise<ArchiveState> {
  let session: Promise<PaseoSession> | null = null;
  const connect = () => session ??= openPaseo(paseo);
  let { state, actions } = startArchive(facts);
  try {
    while (actions.length > 0) {
      const [action, ...rest] = actions;
      const next = stepArchive(state, await perform(action, state));
      state = next.state;
      actions = [...rest, ...next.actions];
    }
    return state;
  } finally {
    if (session) await session.then((open) => open.close(), () => {});
  }

  async function perform(action: ArchiveAction, current: ArchiveState): Promise<ArchiveInput> {
    const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
    // The queued archive whose write this is. A dry run plans it by its agent.
    const planned = (): ArchiveInput => ({ type: "ArchivePlanned", agentId: current.checkpoint === "Agent" || current.checkpoint === "Workspace" ? current.queue[0].agentId : "" });
    switch (action.type) {
      case "ListProjectAgents":
        try {
          return { type: "ProjectAgentsListed", agents: await (await connect()).listAgents(action.labels) };
        } catch (error) {
          return { type: "ProjectAgentsListFailed", reason: reason(error) };
        }
      case "ListWorkspaces":
        try {
          return { type: "WorkspacesListed", workspaces: await (await connect()).listWorkspaces() };
        } catch (error) {
          return { type: "WorkspacesListFailed", reason: reason(error) };
        }
      case "ListActiveAgents":
        try {
          return { type: "ActiveAgentsListed", agents: await (await connect()).listActiveAgents() };
        } catch (error) {
          return { type: "ActiveAgentsListFailed", reason: reason(error) };
        }
      case "ArchiveAgent":
        if (mode === "plan") return planned();
        try {
          return { type: "AgentArchiveAnswered", agentId: action.agentId, ...await (await connect()).archiveAgent(action.agentId) };
        } catch (error) {
          return { type: "AgentArchiveFailed", agentId: action.agentId, reason: reason(error) };
        }
      case "StopStack":
        return stopStack(action.directory, current.stack!, mode);
      case "ArchiveWorkspace":
        if (mode === "plan") return planned();
        try {
          return { type: "WorkspaceArchiveAnswered", workspaceId: action.workspaceId, ...await (await connect()).archiveWorkspace(action.workspaceId) };
        } catch (error) {
          return { type: "WorkspaceArchiveFailed", workspaceId: action.workspaceId, reason: reason(error) };
        }
    }
  }
}

// The bound of one stop command.
export const stackStopTimeoutMs = 120_000;

// Stops the stack of a worktree: absent without the marker file, planned in a dry run, or the stop command run in the directory, with
// the first line of its error output when it fails, cannot start, or runs past stackStopTimeoutMs.
export async function stopStack(directory: string, stack: StackSettings, mode: WriteMode): Promise<ArchiveInput> {
  try {
    await access(join(directory, stack.marker));
  } catch {
    return { type: "StackStopped", directory, result: "absent" };
  }
  if (mode === "plan") return { type: "StackStopped", directory, result: "planned" };
  const [command, ...args] = stack.stop;
  return new Promise((settled) => {
    execFile(command, args, { cwd: directory, timeout: stackStopTimeoutMs, killSignal: "SIGKILL" }, (error, _stdout, stderr) => {
      if (error === null) return settled({ type: "StackStopped", directory, result: "stopped" });
      const detail = String(stderr).trim().split("\n")[0] || error.message;
      settled({ type: "StackStopFailed", directory, reason: `The stack stop ${stack.stop.join(" ")} in ${directory} failed: ${detail}` });
    });
  });
}
