import { createHash } from "node:crypto";
import { eventContext } from "./event-context.ts";
import type { FirstMessage } from "./first-message.ts";
import type { EventName } from "./event-context.ts";
import type { EventKind, Role, RoleEvent } from "./events.ts";
import { roleEnvironment } from "./agent-environment.ts";
import { hubMcpConfig } from "./hub-mcp-config.ts";
import { agentTitle } from "./issue-workspace.ts";
import type { AgentCreation, AgentMessage } from "./paseo.ts";
import { derivedAgentId, derivedMessageId } from "./request.ts";
import { roleAgent, type RoleChoice, type ProjectConfiguration } from "./startup.ts";

// The start of a role agent for one role event (Book chapter 18): the Paseo creation that the Paseo Hub made, with the rendered role
// prompt as the system prompt and the task as the first user turn, in the Paseo workspace of its issue, whose worktree the pass put on
// the commit that the step needs, and with the hub tool. For a living Product or Architect agent, hub mode sends the event as one keyed message to that agent instead (Book
// chapter 21).

// The event starts its role's agent. projectName names the project in the agent's title. issue is the admitted issue that the event
// belongs to, also for an event on one of its pull requests. prompt is the role's rendered prompt (readRolePrompt), root YADA's root
// directory, and path the host's PATH. base is the fetched origin/<baseBranch> commit, workspace the issue's Paseo workspace with the
// directory of its worktree, and first the context of the first message (firstMessage), which the runner read for this start.
export type RoleStart = Readonly<{
  choice?: RoleChoice; projectName: string; configuration: ProjectConfiguration; issue: number; event: RoleEvent; prompt: string; root: string; path: string; base: string;
  workspace: Readonly<{ id: string; directory: string }>; first: FirstMessage;
}>;

// The Hub's event name of each kind: a comment on a pull request is an issue comment, as on GitHub.
const eventNames: Readonly<Record<EventKind, EventName>> = {
  issue_comment_created: "issue_comment",
  pull_request_comment_created: "issue_comment",
  pull_request_created: "pull_request",
  pull_request_review: "pull_request_review",
};

// One event starts one agent of a role: the same repository, role, and event node ID always give the same key.
export function roleKey(repository: string, role: Role, eventId: string): string {
  return createHash("sha256").update(JSON.stringify(["yada.role.v1", repository, role, eventId])).digest("hex");
}

// The start key of an event: the key of its round's first event (Book chapter 19, "The key"), so that the events of one round start one
// agent.
export function eventKey(repository: string, event: RoleEvent): string {
  return roleKey(repository, event.role, event.keyId ?? event.id);
}

// The system prompt is the role's prompt alone, and the first message the task alone: the event context, the worktree and its base
// commit, and the context. Every field derives from the input. The base commit can change between passes, so a later pass can build another creation for the
// same event: its key stays, and Paseo refuses the changed repeat as a key conflict.
export function roleCreation(input: RoleStart): AgentCreation | Error {
  const { projectName, configuration, issue, event, prompt, root, path, base, workspace, first } = input;
  const { role } = event;
  const settings = roleSettings(configuration, role, root, path, input.choice, issue);
  if (settings instanceof Error) return settings;
  if (!/^[0-9a-f]{40}$/.test(base)) return new Error(`The base commit ${JSON.stringify(base)} is not a 40-hex commit.`);
  const { repository } = configuration.github;
  const context = roleContext(repository, event, first.itemText);
  const key = eventKey(repository, event);
  const { env, ...agent } = settings;
  return {
    idempotencyKey: key,
    agentId: derivedAgentId(key),
    clientMessageId: derivedMessageId(key),
    ...agent,
    cwd: workspace.directory,
    systemPrompt: prompt,
    initialPrompt: `GitHub event context:\n${context}\n\nWorktree: ${workspace.directory}\nBase commit: ${base}\n\n${first.context}`,
    workspaceId: workspace.id,
    labels: { "yada.project": repository, "yada.issue": String(issue), "yada.key": key, "yada.role": role },
    title: agentTitle(projectName, issue, role),
    ...env === undefined ? {} : { env },
  };
}

// The settings of a role's agent that come only from the role and the project, for the hub-mode start and for an agent started by hand
// (Book chapter 17): the provider, model, modeId, and thinkingOptionId of the role, the hub tool, and with dispatch.githubApps the
// environment of the role's GitHub app, or with dispatch.githubLogin the environment of the login (roleEnvironment). root is YADA's root
// directory, and path the host's PATH.
export type RoleSettings = Pick<AgentCreation, "provider" | "model" | "modeId" | "thinkingOptionId" | "mcpServers" | "toolPolicy" | "env">;

export function roleSettings(configuration: ProjectConfiguration, role: Role, root: string, path: string, choice?: RoleChoice, issue?: number): RoleSettings | Error {
  const { dispatch } = configuration;
  if (dispatch === null) return new Error("The project has no dispatch settings.");
  const configured = dispatch.roles[role];
  if (configured === undefined) return new Error(`The project configures no ${role} agent.`);
  const agent = roleAgent(configured, choice, issue !== undefined && dispatch.codexFullAccessIssues?.includes(issue));
  const env = roleEnvironment(dispatch, [configuration.github.repository], role, agent, root, path);
  return {
    provider: agent.provider,
    model: agent.model,
    modeId: agent.modeId,
    ...agent.thinkingOptionId === undefined ? {} : { thinkingOptionId: agent.thinkingOptionId },
    ...hubMcpConfig(root),
    ...env === undefined ? {} : { env },
  };
}

// The event context of a role event, as the Hub gave it to the role's prompt. Without itemText the item's title and body are null: the
// brief names that text.
export function roleContext(repository: string, event: RoleEvent, itemText = true): string {
  const { type, number, title, body, url, author } = event.item;
  return eventContext({
    eventName: eventNames[event.kind], repository, item: { type, number, title: itemText ? title : null, body: itemText ? body : null, url, author }, deliveryId: event.id,
    receivedAt: event.createdAt,
  });
}

// The first line of the message that gives a living agent a new event of its role. The event context and the context follow.
const roleMessageLead = "A new GitHub event for you on this issue. Handle it with the same instructions as your system prompt, starting again from step 1.";

// The keyed message of a role event to agentId, a living agent of its role on the same issue, with first the context of its command
// and its brief (firstMessage with message true). The message ID derives from the event's key, so a repeat matches Paseo's message
// receipt, and the event context on its own line finds the message after the IDs are lost.
export function roleMessage(repository: string, event: RoleEvent, agentId: string, first: FirstMessage): AgentMessage {
  const key = eventKey(repository, event);
  return {
    agentId, messageId: derivedMessageId(key),
    text: `${roleMessageLead}\n\nGitHub event context:\n${roleContext(repository, event, first.itemText)}\n\n${first.context}`,
  };
}
