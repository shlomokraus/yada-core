import type { Role, RoleEvent } from "./events.ts";
import type { FirstMessage } from "./first-message.ts";
import type { AgentCreation, AgentMessage, WorkspaceCreation } from "./paseo.ts";
import { roleCreation, roleMessage } from "./role-start.ts";
import type { RoleStart } from "./role-start.ts";

// The start plan of the hub pass (Book chapter 21, "Read, decide, execute"): the planned start from the facts that the shell read for
// the action of hubPass. It is pure: the same facts give the same plan, with no read of Paseo, GitHub, git, a file, the clock, or the
// environment.

// The identity of the creation of a start, with its issue's workspace. It holds no prompt and no environment.
export type HubCreation = Readonly<{ issue: number; role: Role; operationId: string; agentId: string; title: string; eventId: string; workspaceId: string }>;
// The identity of the message of a start. It holds no text.
export type HubMessage = Readonly<{ issue: number; role: Role; operationId: string; agentId: string; messageId: string; eventId: string }>;

// The facts of a message to a living agent: its event, key, agent, and the context of its first message. guard is null without login
// mode. In login mode it is the issue's workspace with the directory of its listed worktree, null when Paseo lists none, or the failure
// of the listing.
export type MessageFacts = Readonly<{
  type: "message"; repository: string; issue: number; event: RoleEvent; key: string; agentId: string; first: FirstMessage;
  guard: Readonly<{ workspaceId: string; directory: string | null; failure?: string }> | null;
}>;
// The facts of a creation: the inputs of roleCreation without the worktree's directory, the issue's workspace with its title, and the
// facts of the worktree. directory is the listed worktree, or the one that Paseo makes for a new workspace (listed false). keep is the
// commit of the earlier agent's work in a listed worktree, and kept its kept branch. branches are the kept branches of the issue to push.
// head is the head of the event's pull request for the Reviewer and the Fixer, and null otherwise.
export type CreationFacts = Omit<RoleStart, "workspace"> & Readonly<{
  type: "creation"; key: string; workspace: WorkspaceCreation; title: string; listed: boolean; directory: string; keep: string | null; kept?: string;
  branches: readonly string[]; head: Readonly<{ commit: string; branch: string | null }> | null;
}>;
export type StartFacts = MessageFacts | CreationFacts;

// The planned start. A message: its identity and the message, and in login mode the worktree of the Bash guard, or the reason why the
// guard cannot be installed (refused), which sends nothing in each mode. A creation: its identity, its workspace with its title, the
// worktree's facts, the commit and the branch that the worktree starts on (checkout), and the inputs of its creation (start).
export type HubStartPlan =
  | Readonly<{ type: "message"; key: string; identity: HubMessage; message: AgentMessage; guard?: string; refused?: string }>
  | Readonly<{
    type: "creation"; key: string; identity: HubCreation; workspace: WorkspaceCreation; title: string; listed: boolean; directory: string;
    keep: string | null; kept?: string; branches: readonly string[]; checkout: Readonly<{ commit: string; branch?: string }>; start: Omit<RoleStart, "workspace">;
  }>
  // A creation that cannot be built, with the reason.
  | Readonly<{ type: "invalid"; key: string; reason: string }>;

export function startPlan(facts: StartFacts): HubStartPlan {
  const { issue, event, key } = facts;
  if (facts.type === "message") {
    const message = roleMessage(facts.repository, event, facts.agentId, facts.first);
    const identity = { issue, role: event.role, operationId: key, agentId: message.agentId, messageId: message.messageId, eventId: event.id };
    const { guard } = facts;
    if (guard === null) return { type: "message", key, identity, message };
    if (guard.directory !== null && guard.failure === undefined) return { type: "message", key, identity, message, guard: guard.directory };
    const refused = guard.failure
      ?? `Paseo lists no worktree of the workspace ${guard.workspaceId} of issue #${issue}, so YADA cannot install the Bash guard for agent ${message.agentId}.`;
    return { type: "message", key, identity, message, refused };
  }
  const { type: _, key: __, workspace, title, listed, directory, keep, kept, branches, head, ...start } = facts;
  const built = roleCreation({ ...start, workspace: { id: workspace.workspaceId, directory } });
  if (built instanceof Error) return { type: "invalid", key, reason: built.message };
  return {
    type: "creation", key, workspace, title, listed, directory, keep, ...kept === undefined ? {} : { kept }, branches, start,
    checkout: head === null ? { commit: start.base } : { commit: head.commit, ...head.branch === null ? {} : { branch: head.branch } },
    identity: { issue, role: event.role, operationId: key, agentId: built.agentId, title: built.title, eventId: event.id, workspaceId: workspace.workspaceId },
  };
}

// The creation of a planned start in the worktree's directory, which Paseo gives for a new workspace.
export function startCreation(plan: Extract<HubStartPlan, { type: "creation" }>, directory: string): AgentCreation {
  return roleCreation({ ...plan.start, workspace: { id: plan.workspace.workspaceId, directory } }) as AgentCreation;
}
