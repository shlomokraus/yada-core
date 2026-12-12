import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { worktreeSlug } from "./worktree-slug.ts";

// A small client for the Paseo daemon's WebSocket session protocol. It implements only the creation lookup, keyed agent
// creation, agent reads and listings, a keyed message to an agent, the timeline reads, the workspace listing, a keyed workspace
// creation and its title, and the archive of an agent and of a workspace, and requires the daemon's creationLifecycle feature.
// readStoredSystemPrompt reads one file of Paseo's agent storage instead.
export type PaseoOptions = Readonly<{
  url: string;
  connectTimeoutMs: number;
  responseTimeoutMs: number;
  // A creation answers after the worktree, the agent, and its first prompt start, and a message after its run starts,
  // so both get their own bound.
  createTimeoutMs: number;
  // The bound of a read of every timeline entry, which can be long. defaultTimelineTimeoutMs when absent.
  timelineTimeoutMs?: number;
  // Present in a dry run. The session then sends only the handshake and the reads below, and gives every other request's type
  // to blocked instead of sending it.
  readOnly?: Readonly<{ blocked: (type: string) => void }>;
}>;

// The semantic fields of one agent creation. A replay must supply the same values.
export type AgentCreation = Readonly<{
  idempotencyKey: string;
  agentId: string;
  clientMessageId: string;
  provider: string;
  model: string | null;
  modeId: string | null;
  // Present only when the role sets an effort level.
  thinkingOptionId?: string;
  cwd: string;
  // Absent for a role agent: its whole prompt is the initial prompt.
  systemPrompt?: string;
  initialPrompt: string;
  // The new branch and its base commit of the agent's Paseo worktree, which Paseo creates from the repository at cwd.
  newBranch?: string;
  base?: string;
  // The existing workspace that the agent starts in, instead of a new one. Paseo then runs the agent in the workspace's directory.
  workspaceId?: string;
  labels: Readonly<Record<string, string>>;
  // The agent's name in Paseo. Without it Paseo derives a title from the first line of the initial prompt.
  title: string;
  // The agent's MCP servers and its preapproved tools, present only for a role agent: see hubMcpConfig.
  mcpServers?: Readonly<Record<string, Readonly<{ type: "stdio"; command: string; args: readonly string[] }>>>;
  toolPolicy?: Readonly<{ preapproved: readonly Readonly<{ kind: "mcp"; server: string; tool: string }>[] }>;
  // Environment variables of the agent's process, present only when the project gives some.
  env?: Readonly<Record<string, string>>;
}>;

export type CreationPhase = "accepted" | "workspace_ready" | "agent_ready" | "prompt_started" | "completed" | "failed";

// The part of the daemon's creation receipt that the Tracker uses.
export type CreationReceipt = Readonly<{
  idempotencyKey: string;
  phase: CreationPhase;
  agentId: string | null;
  error: string | null;
  outcomeUnknown: boolean;
}>;

// The daemon's answer to a creation: its receipt, or only an error when it rejected the request.
export type CreationAnswer = Readonly<{ receipt: CreationReceipt | null; error: string | null }>;

export type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed";

// The part of the daemon's agent snapshot that the Tracker uses. activeTurnId is null when no turn is open;
// pendingPermissions counts the permission requests that wait for an answer. permission is present only with 1 or more of them: the
// tool name and the raw shell command of the first one (detail.command, else input.command), or "unknown tool" and null when the entry
// is malformed (#686).
export type AgentState = Readonly<{
  id: string;
  labels: Readonly<Record<string, string>>;
  status: AgentStatus;
  activeTurnId: string | null;
  pendingPermissions: number;
  permission?: Readonly<{ tool: string; command: string | null }>;
  lastError: string | null;
  // Paseo's time of the agent's last recorded activity, and of its creation, or null when the daemon omits a valid one.
  updatedAt: string;
  createdAt: string | null;
  // Paseo's time of the agent's newest user message: its first prompt or a later message. Present only when the daemon gives a valid one.
  lastUserMessageAt?: string;
  // When the agent was archived, or null. workspaceId is the Paseo workspace that the agent belongs to, or null without one.
  archivedAt: string | null;
  workspaceId: string | null;
  // The agent's configured model and effort level, and the token use of its last turn. Each is present only when the daemon gives a
  // valid one. Paseo replaces lastUsage at each turn and keeps it only while the agent is loaded.
  model?: string;
  thinkingOptionId?: string;
  lastUsage?: AgentUsage;
}>;

// The token use of one turn, as Paseo 0.9.2 gives it. A field is present only when the provider reports it.
export type AgentUsage = Readonly<Partial<Record<typeof usageFields[number], number>>>;
const usageFields = ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd", "contextWindowMaxTokens", "contextWindowUsedTokens"] as const;

// An active Paseo workspace from fetch_workspaces_response. directory is the workspace's directory, slug the basename of a Paseo-owned
// worktree's root, and worktreeRoot, paseoOwned, and mainRepoRoot come from its checkout. A value that the daemon omits is null.
export type WorkspaceState = Readonly<{
  id: string;
  kind: string;
  directory: string | null;
  slug: string | null;
  worktreeRoot: string | null;
  paseoOwned: boolean;
  mainRepoRoot: string | null;
}>;

// One keyed workspace creation: a new Paseo worktree of the repository at cwd on the new branch branchName off refName, in the
// directory worktreeSlug below Paseo's worktrees root, with the caller's workspace ID.
export type WorkspaceCreation = Readonly<{
  idempotencyKey: string; workspaceId: string; cwd: string; refName: string; branchName: string; worktreeSlug: string;
}>;
// The daemon's answer to a workspace creation: the created workspace, or null with the daemon's error.
export type WorkspaceAnswer = Readonly<{ workspace: WorkspaceState | null; error: string | null }>;
// The daemon's answer to a workspace title: whether it set the title, or its error.
export type TitleAnswer = Readonly<{ accepted: boolean; error: string | null }>;

// The daemon's answer to an archive: the archive time, or the daemon's error.
export type ArchiveAnswer = Readonly<{ archivedAt: string | null; error: string | null }>;

// One message to an existing agent. messageId keys Paseo's receipt of the send.
export type AgentMessage = Readonly<{ agentId: string; messageId: string; text: string }>;
// The daemon's answer to a message: accepted only after the agent's run started.
export type MessageAnswer = Readonly<{ accepted: boolean; error: string | null }>;
// A user message of an agent's timeline. An ID is null when the timeline does not keep it.
export type TimelineMessage = Readonly<{ text: string; messageId: string | null; clientMessageId: string | null }>;
// One entry of an agent's timeline: Paseo's time of the entry and its item, such as a user message, an assistant message, or a tool
// call with its input and output, as the daemon gives it.
export type TimelineEntry = Readonly<{ timestamp: string; item: Readonly<Record<string, unknown>> }>;

// The bound of a read of every timeline entry when the options give none.
export const defaultTimelineTimeoutMs = 60_000;

export type PaseoSession = Readonly<{
  serverId: string;
  readCreation: (idempotencyKey: string) => Promise<CreationReceipt | null>;
  // null means that the daemon answered that it has no such agent.
  readAgent: (agentId: string) => Promise<AgentState | null>;
  listAgents: (labels: Readonly<Record<string, string>>) => Promise<AgentState[]>;
  // Every agent that is not archived, of any label.
  listActiveAgents: () => Promise<AgentState[]>;
  // Every workspace that is not archived.
  listWorkspaces: () => Promise<WorkspaceState[]>;
  archiveAgent: (agentId: string) => Promise<ArchiveAnswer>;
  archiveWorkspace: (workspaceId: string) => Promise<ArchiveAnswer>;
  createWorkspace: (creation: WorkspaceCreation) => Promise<WorkspaceAnswer>;
  setWorkspaceTitle: (workspaceId: string, title: string) => Promise<TitleAnswer>;
  createAgent: (creation: AgentCreation) => Promise<CreationAnswer>;
  sendAgentMessage: (message: AgentMessage) => Promise<MessageAnswer>;
  // Every user message of the agent's timeline, in order.
  readAgentTimeline: (agentId: string) => Promise<TimelineMessage[]>;
  // Every entry of the agent's timeline, in order, within the timeline bound.
  readTimelineEntries: (agentId: string) => Promise<TimelineEntry[]>;
  close: () => void;
}>;

// sent is true when the request may have reached the daemon. Its outcome is then unknown.
export class PaseoRequestError extends Error {
  sent: boolean;
  constructor(message: string, sent: boolean) {
    super(message);
    this.sent = sent;
  }
}

type Message = Record<string, unknown>;
type Pending = Readonly<{ accept: (message: Message) => void; fail: (reason: string) => void }>;

// The daemon pages its agent history by at most 200 agents. The listing stops after this many pages.
const historyPageLimit = 200;
const historyPages = 50;

// The only requests that a read-only session sends: the creation lookup without a subscription, the agent read, the agent
// listing, the timeline read, and the workspace listing without a subscription. Any other type, also one that the adapter gains
// later, is blocked.
const reads = new Set([
  "creation.subscribe.request", "fetch_agent_request", "fetch_agent_history_request", "fetch_agent_timeline_request", "fetch_workspaces_request",
]);

export function isPaseoRead(body: Readonly<Record<string, unknown>>): boolean {
  if (typeof body.type !== "string" || !reads.has(body.type)) return false;
  if (body.type === "creation.subscribe.request") return body.subscribe === false;
  if (body.type === "fetch_workspaces_request") return body.subscribe === undefined && body.sync === undefined;
  return true;
}

const timelineAnswer = "fetch_agent_timeline_response";
const phases = new Set(["accepted", "workspace_ready", "agent_ready", "prompt_started", "completed", "failed"]);
const statuses = new Set(["initializing", "idle", "running", "error", "closed"]);

export function agentCreateMessage(creation: AgentCreation, requestId: string) {
  const config = {
    provider: creation.provider,
    cwd: creation.cwd,
    ...(creation.systemPrompt === undefined ? {} : { systemPrompt: creation.systemPrompt }),
    title: creation.title,
    // The daemon rejects null here. An omitted value selects the provider's default.
    ...(creation.model === null ? {} : { model: creation.model }),
    ...(creation.modeId === null ? {} : { modeId: creation.modeId }),
    ...(creation.thinkingOptionId === undefined ? {} : { thinkingOptionId: creation.thinkingOptionId }),
    ...(creation.mcpServers === undefined ? {} : { mcpServers: creation.mcpServers }),
    ...(creation.toolPolicy === undefined ? {} : { toolPolicy: creation.toolPolicy }),
  };
  return {
    type: "agent.create.request",
    requestId,
    idempotencyKey: creation.idempotencyKey,
    agentId: creation.agentId,
    config,
    initialPrompt: creation.initialPrompt,
    clientMessageId: creation.clientMessageId,
    ...(creation.workspaceId === undefined ? {} : { workspaceId: creation.workspaceId }),
    // Without a worktree the daemon places the agent in a new workspace for cwd.
    ...(creation.newBranch === undefined ? {} : { worktree: { mode: "branch-off", newBranch: creation.newBranch, base: creation.base } }),
    labels: creation.labels,
    ...(creation.env === undefined ? {} : { env: creation.env }),
  };
}

// activeTurnBehavior is omitted, so Paseo's default interrupt is in its receipt's fingerprint.
export function agentMessageRequest(message: AgentMessage, requestId: string) {
  return { type: "send_agent_message_request", requestId, agentId: message.agentId, text: message.text, messageId: message.messageId };
}

// limit 0 with direction tail asks for every row of the timeline in one page.
export function agentTimelineRequest(agentId: string, requestId: string) {
  return { type: "fetch_agent_timeline_request", requestId, agentId, direction: "tail", limit: 0 };
}

export function archiveAgentRequest(agentId: string, requestId: string) {
  return { type: "archive_agent_request", requestId, agentId };
}

export function archiveWorkspaceRequest(workspaceId: string, requestId: string) {
  return { type: "archive_workspace_request", requestId, workspaceId };
}

// A branch-off worktree workspace without an agent, a title, or a first agent's context: Paseo then names nothing after a prompt.
export function workspaceCreateRequest(creation: WorkspaceCreation, requestId: string) {
  const { idempotencyKey, workspaceId, cwd, refName, branchName, worktreeSlug } = creation;
  return {
    type: "workspace.create.request", requestId, idempotencyKey, workspaceId,
    source: { kind: "worktree", cwd, action: "branch-off", refName, branchName, worktreeSlug },
  };
}

export function workspaceTitleRequest(workspaceId: string, title: string, requestId: string) {
  return { type: "workspace.title.set.request", requestId, workspaceId, title };
}

const page = (cursor: string | null) => cursor === null ? { limit: historyPageLimit } : { limit: historyPageLimit, cursor };

// The active workspaces, one page from cursor, or the first page for null. No filter and no subscription.
export function workspacesRequest(requestId: string, cursor: string | null) {
  return { type: "fetch_workspaces_request", requestId, page: page(cursor) };
}

// Every agent that is not archived, without a label filter, one page from cursor.
export function activeAgentsRequest(requestId: string, cursor: string | null) {
  return { type: "fetch_agent_history_request", requestId, filter: { includeArchived: false }, page: page(cursor) };
}

// The directory of the worktree that Paseo 0.9.2 creates for newBranch from the repository at repoRoot, the real path of its main
// repository (computeWorktreePath in server/dist/server/utils/worktree.js): below root, Paseo's worktrees root, the project hash and
// then the branch's slug. The project hash is the first 8 bytes of the SHA-256 of repoRoot in base 36, padded to 13 and cut to 8
// characters. Paseo adds a suffix only when that directory already exists.
export function worktreePath(root: string, repoRoot: string, newBranch: string): string {
  const digest = createHash("sha256").update(repoRoot).digest();
  let value = 0n;
  for (let index = 0; index < 8; index += 1) value = (value << 8n) | BigInt(digest[index]);
  return join(root, value.toString(36).padStart(13, "0").slice(0, 8), worktreeSlug(newBranch));
}

// Resolves after the daemon's server_info confirms creationLifecycle. Rejects with the reason otherwise.
export function openPaseo(options: PaseoOptions): Promise<PaseoSession> {
  const pending = new Map<string, Pending>();
  let failure: string | null = null;
  let serverId = "";
  // Set while connecting. It settles the connection with null on success or with the failure reason.
  let connecting: ((reason: string | null) => void) | null = null;
  let socket: WebSocket;
  try {
    socket = new WebSocket(options.url);
  } catch (error) {
    return Promise.reject(new Error(`Cannot connect to Paseo at ${options.url}: ${message(error)}`));
  }

  // After any failure the session closes: a late answer must not be taken for a new one.
  function fail(reason: string) {
    if (failure !== null) return;
    failure = reason;
    socket.close();
    for (const request of pending.values()) request.fail(reason);
    pending.clear();
    connecting?.(reason);
  }

  // Sends one session request and waits for the answer with the same requestId, or an rpc_error.
  function request(build: (requestId: string) => Message, answer: string, timeoutMs: number): Promise<Message> {
    if (failure !== null) return Promise.reject(new PaseoRequestError(failure, false));
    const requestId = randomUUID();
    const body = build(requestId);
    if (options.readOnly && !isPaseoRead(body)) {
      options.readOnly.blocked(String(body.type));
      return Promise.reject(new PaseoRequestError(`A read-only Paseo session does not send ${body.type}.`, false));
    }
    return new Promise((accept, reject) => {
      const timer = setTimeout(() => fail(`Paseo did not answer ${body.type} within ${timeoutMs} ms.`), timeoutMs);
      pending.set(requestId, {
        accept: (message) => {
          const payload = message.payload as Message;
          const rejection = message.type === "rpc_error" && typeof payload.error === "string";
          if (message.type !== answer && !rejection) return fail(`Paseo sent a malformed ${answer}.`);
          clearTimeout(timer);
          pending.delete(requestId);
          accept(message);
        },
        fail: (reason) => {
          clearTimeout(timer);
          reject(new PaseoRequestError(reason, true));
        },
      });
      socket.send(JSON.stringify({ type: "session", message: body }));
    });
  }

  // A malformed answer fails the session, so the caller sees the same reason as any later request.
  function malformed(answer: string): never {
    fail(`Paseo sent a malformed ${answer}.`);
    throw new PaseoRequestError(failure!, true);
  }

  function receiptFor(value: unknown, idempotencyKey: string, answer: string): CreationReceipt {
    if (!isObject(value) || !isReceipt(value)) return malformed(answer);
    if (value.kind !== "agent" || value.idempotencyKey !== idempotencyKey) {
      fail("Paseo answered with the receipt of another operation.");
      throw new PaseoRequestError(failure!, true);
    }
    return {
      idempotencyKey: value.idempotencyKey,
      phase: value.phase as CreationPhase,
      agentId: value.agentId as string | null,
      error: value.error as string | null,
      outcomeUnknown: value.outcomeUnknown === true,
    };
  }

  // Reads every page of a paged listing: the first page, then each nextCursor while hasMore. More than 50 pages fail.
  async function pages<T>(build: (requestId: string, cursor: string | null) => Message, answer: string, item: (entry: unknown) => T | null, what: string): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    const type = answer.replace(/_response$/, "_request");
    for (let count = 0; count < historyPages; count++) {
      const after = cursor;
      const response = await request((requestId) => build(requestId, after), answer, options.responseTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") throw new PaseoRequestError(`Paseo rejected ${type}: ${payload.error}`, true);
      const pageInfo = isObject(payload.pageInfo) ? payload.pageInfo : {};
      const entries = Array.isArray(payload.entries) ? payload.entries : null;
      const more = pageInfo.hasMore;
      if (!entries || typeof more !== "boolean" || (more && (typeof pageInfo.nextCursor !== "string" || pageInfo.nextCursor === ""))) return malformed(answer);
      for (const entry of entries) {
        const value = item(entry);
        if (value === null) return malformed(answer);
        items.push(value);
      }
      if (!more) return items;
      cursor = pageInfo.nextCursor as string;
    }
    throw new PaseoRequestError(`Paseo listed more than ${historyPages * historyPageLimit} ${what}.`, true);
  }

  // The rows of the agent's whole timeline. A read error, also for an agent that Paseo does not have, is a failure. Only a page
  // without older rows is complete.
  async function timelineRows(agentId: string, timeoutMs: number): Promise<unknown[]> {
    const response = await request((requestId) => agentTimelineRequest(agentId, requestId), timelineAnswer, timeoutMs);
    const payload = response.payload as Message;
    if (response.type === "rpc_error") throw new PaseoRequestError(`Paseo rejected fetch_agent_timeline_request: ${payload.error}`, true);
    if (!(payload.error === null || typeof payload.error === "string")) return malformed(timelineAnswer);
    if (typeof payload.error === "string") throw new PaseoRequestError(`Paseo timeline read failed: ${payload.error}`, true);
    if (payload.agentId !== agentId) {
      fail("Paseo answered for another agent.");
      throw new PaseoRequestError(failure!, true);
    }
    if (payload.hasOlder !== false || !Array.isArray(payload.entries)) throw new PaseoRequestError(`Paseo sent an incomplete timeline of agent ${agentId}.`, true);
    return payload.entries;
  }

  const session: PaseoSession = {
    get serverId() { return serverId; },
    async readCreation(idempotencyKey) {
      const answer = "creation.subscribe.response";
      const response = await request(
        (requestId) => ({ type: "creation.subscribe.request", requestId, kind: "agent", idempotencyKey, subscribe: false }),
        answer, options.responseTimeoutMs,
      );
      const payload = response.payload as Message;
      if (response.type === "rpc_error") throw new PaseoRequestError(`Paseo rejected creation.subscribe.request: ${payload.error}`, true);
      if (!(payload.error === null || typeof payload.error === "string") || !("snapshot" in payload)) return malformed(answer);
      if (typeof payload.error === "string") throw new PaseoRequestError(`Paseo creation lookup failed: ${payload.error}`, true);
      return payload.snapshot === null ? null : receiptFor(payload.snapshot, idempotencyKey, answer);
    },
    // fetch_agent_request also resolves an ID prefix or a title, so the answer must name the same agent.
    async readAgent(agentId) {
      const answer = "fetch_agent_response";
      const response = await request((requestId) => ({ type: "fetch_agent_request", requestId, agentId }), answer, options.responseTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") throw new PaseoRequestError(`Paseo rejected fetch_agent_request: ${payload.error}`, true);
      // Paseo 0.9.2 answers an unknown agent with "Agent not found: <id>", and 0.15.3 with no agent and no error.
      if (payload.agent === null && (payload.error === null || payload.error === `Agent not found: ${agentId}`)) return null;
      if (payload.agent === null && typeof payload.error === "string") throw new PaseoRequestError(`Paseo agent lookup failed: ${payload.error}`, true);
      const agent = payload.error === null ? agentState(payload.agent) : null;
      if (!agent) return malformed(answer);
      if (agent.id !== agentId) {
        fail("Paseo answered with another agent.");
        throw new PaseoRequestError(failure!, true);
      }
      return agent;
    },
    // fetch_agent_history_request reads all stored and live agents with these labels, archived agents included.
    listAgents(labels) {
      return pages((requestId, cursor) => ({ type: "fetch_agent_history_request", requestId, filter: { labels, includeArchived: true }, page: page(cursor) }),
        "fetch_agent_history_response", (entry) => isObject(entry) ? agentState(entry.agent) : null, "agents with these labels");
    },
    listActiveAgents() {
      return pages(activeAgentsRequest, "fetch_agent_history_response", (entry) => isObject(entry) ? agentState(entry.agent) : null, "agents that are not archived");
    },
    listWorkspaces() {
      return pages(workspacesRequest, "fetch_workspaces_response", workspaceState, "workspaces");
    },
    // Paseo answers an agent that was already archived with its earlier archive time, and any failure as an rpc_error.
    async archiveAgent(agentId) {
      const answer = "agent_archived";
      const response = await request((requestId) => archiveAgentRequest(agentId, requestId), answer, options.createTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") return { archivedAt: null, error: payload.error as string };
      if (typeof payload.archivedAt !== "string") return malformed(answer);
      if (payload.agentId !== agentId) {
        fail("Paseo answered for another agent.");
        throw new PaseoRequestError(failure!, true);
      }
      return { archivedAt: payload.archivedAt, error: null };
    },
    async archiveWorkspace(workspaceId) {
      const answer = "archive_workspace_response";
      const response = await request((requestId) => archiveWorkspaceRequest(workspaceId, requestId), answer, options.createTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") return { archivedAt: null, error: payload.error as string };
      const { archivedAt, error } = payload;
      const valid = (typeof archivedAt === "string" && error === null) || (archivedAt === null && typeof error === "string");
      if (!valid) return malformed(answer);
      if (payload.workspaceId !== workspaceId) {
        fail("Paseo answered for another workspace.");
        throw new PaseoRequestError(failure!, true);
      }
      return { archivedAt: archivedAt as string | null, error: error as string | null };
    },
    // The answer names the created workspace, which must be the requested one, or null with the daemon's error.
    async createWorkspace(creation) {
      const answer = "workspace.create.response";
      const response = await request((requestId) => workspaceCreateRequest(creation, requestId), answer, options.createTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") return { workspace: null, error: payload.error as string };
      if (!(payload.error === null || typeof payload.error === "string")) return malformed(answer);
      if (payload.workspace === null || payload.workspace === undefined) {
        if (typeof payload.error !== "string") return malformed(answer);
        return { workspace: null, error: payload.error };
      }
      const workspace = workspaceState(payload.workspace);
      if (workspace === null) return malformed(answer);
      if (workspace.id !== creation.workspaceId) {
        fail("Paseo answered for another workspace.");
        throw new PaseoRequestError(failure!, true);
      }
      return { workspace, error: null };
    },
    async setWorkspaceTitle(workspaceId, title) {
      const answer = "workspace.title.set.response";
      const response = await request((requestId) => workspaceTitleRequest(workspaceId, title, requestId), answer, options.responseTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") return { accepted: false, error: payload.error as string };
      if (typeof payload.accepted !== "boolean" || !(payload.error === null || typeof payload.error === "string")) return malformed(answer);
      if (payload.workspaceId !== workspaceId) {
        fail("Paseo answered for another workspace.");
        throw new PaseoRequestError(failure!, true);
      }
      return { accepted: payload.accepted, error: payload.error };
    },
    async createAgent(creation) {
      const answer = "agent.create.response";
      const response = await request((requestId) => agentCreateMessage(creation, requestId), answer, options.createTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") return { receipt: null, error: payload.error as string };
      const error = payload.error;
      if (!(error === null || typeof error === "string")) return malformed(answer);
      if (payload.creation === undefined) {
        if (typeof error !== "string") return malformed(answer);
        return { receipt: null, error };
      }
      return { receipt: receiptFor(payload.creation, creation.idempotencyKey, answer), error };
    },
    // send_agent_message_request also resolves an ID prefix or a title, so the answer must name the same agent.
    async sendAgentMessage(message) {
      const answer = "send_agent_message_response";
      const response = await request((requestId) => agentMessageRequest(message, requestId), answer, options.createTimeoutMs);
      const payload = response.payload as Message;
      if (response.type === "rpc_error") return { accepted: false, error: payload.error as string };
      if (typeof payload.accepted !== "boolean" || !(payload.error === null || typeof payload.error === "string")) return malformed(answer);
      if (payload.agentId !== message.agentId) {
        fail("Paseo answered for another agent.");
        throw new PaseoRequestError(failure!, true);
      }
      return { accepted: payload.accepted, error: payload.error };
    },
    async readAgentTimeline(agentId) {
      const messages: TimelineMessage[] = [];
      for (const entry of await timelineRows(agentId, options.responseTimeoutMs)) {
        const item = isObject(entry) ? entry.item : null;
        if (!isObject(item) || typeof item.type !== "string") return malformed(timelineAnswer);
        if (item.type !== "user_message") continue;
        const id = (value: unknown) => value === undefined ? null : typeof value === "string" ? value : undefined;
        const messageId = id(item.messageId);
        const clientMessageId = id(item.clientMessageId);
        if (typeof item.text !== "string" || messageId === undefined || clientMessageId === undefined) return malformed(timelineAnswer);
        messages.push({ text: item.text, messageId, clientMessageId });
      }
      return messages;
    },
    async readTimelineEntries(agentId) {
      const entries: TimelineEntry[] = [];
      for (const entry of await timelineRows(agentId, options.timelineTimeoutMs ?? defaultTimelineTimeoutMs)) {
        const item = isObject(entry) ? entry.item : null;
        const timestamp = isObject(entry) ? entry.timestamp : null;
        if (!isObject(item) || typeof item.type !== "string" || typeof timestamp !== "string" || Number.isNaN(Date.parse(timestamp))) return malformed(timelineAnswer);
        entries.push({ timestamp, item });
      }
      return entries;
    },
    close: () => fail("The Paseo session is closed."),
  };

  return new Promise((connected, rejected) => {
    const timer = setTimeout(() => fail(`Paseo did not complete the handshake within ${options.connectTimeoutMs} ms.`), options.connectTimeoutMs);
    connecting = (reason) => {
      connecting = null;
      clearTimeout(timer);
      if (reason === null) connected(session);
      else rejected(new Error(reason));
    };
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        type: "hello", clientId: `yada-${randomUUID()}`, clientType: "cli", protocolVersion: 1,
        // all_providers keeps agents of every provider in listings.
        capabilities: { explicit_event_subscriptions: true, all_providers: true },
      }));
    });
    socket.addEventListener("error", (event) => {
      const detail = (event as Event & { message?: string }).message || "connection failed";
      fail(connecting ? `Cannot connect to Paseo at ${options.url}: ${detail}` : "Paseo closed the connection.");
    });
    socket.addEventListener("close", () => fail(connecting ? "Paseo closed the connection before the handshake." : "Paseo closed the connection."));
    socket.addEventListener("message", (event) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isObject(parsed) || parsed.type !== "session" || !isObject(parsed.message)) return;
      const message = parsed.message;
      const payload = isObject(message.payload) ? message.payload : {};
      if (connecting) {
        if (message.type !== "status" || payload.status !== "server_info") return;
        if (typeof payload.serverId !== "string" || payload.serverId === "" || !isObject(payload.features)) {
          fail("Paseo sent a malformed server_info.");
        } else if (payload.features.creationLifecycle !== true) {
          fail(`Paseo daemon ${payload.serverId} does not support creationLifecycle.`);
        } else {
          serverId = payload.serverId;
          connecting(null);
        }
        return;
      }
      if (typeof payload.requestId === "string") pending.get(payload.requestId)?.accept(message);
    });
  });
}

// The tool and the raw command of a pending permission. A malformed entry gives "unknown tool" and null, and never rejects the snapshot.
function permissionOf(entry: unknown): Readonly<{ tool: string; command: string | null }> {
  if (!isObject(entry)) return { tool: "unknown tool", command: null };
  const command = [entry.detail, entry.input].map((part) => isObject(part) ? part.command : undefined).find((value) => typeof value === "string");
  return { tool: typeof entry.name === "string" ? entry.name : "unknown tool", command: (command as string | undefined) ?? null };
}

// A stored agent that the daemon has not loaded has no activeTurn field: no turn is open.
function agentState(value: unknown): AgentState | null {
  if (!isObject(value) || typeof value.id !== "string" || !isObject(value.labels)
    || !Object.values(value.labels).every((label) => typeof label === "string")
    || typeof value.status !== "string" || !statuses.has(value.status)
    || !Array.isArray(value.pendingPermissions)
    || !(value.lastError === undefined || typeof value.lastError === "string")
    || typeof value.updatedAt !== "string" || Number.isNaN(Date.parse(value.updatedAt))
    || !(value.archivedAt === undefined || value.archivedAt === null || typeof value.archivedAt === "string")
    || !(value.workspaceId === undefined || typeof value.workspaceId === "string")) return null;
  const turn = value.activeTurn;
  if (!(turn === undefined || turn === null || (isObject(turn) && typeof turn.turnId === "string"))) return null;
  return {
    id: value.id,
    labels: value.labels as Record<string, string>,
    status: value.status as AgentStatus,
    activeTurnId: isObject(turn) ? turn.turnId as string : null,
    pendingPermissions: value.pendingPermissions.length,
    ...value.pendingPermissions.length > 0 ? { permission: permissionOf(value.pendingPermissions[0]) } : {},
    lastError: (value.lastError as string | undefined) ?? null,
    updatedAt: value.updatedAt,
    createdAt: typeof value.createdAt === "string" && !Number.isNaN(Date.parse(value.createdAt)) ? value.createdAt : null,
    ...typeof value.lastUserMessageAt === "string" && !Number.isNaN(Date.parse(value.lastUserMessageAt)) ? { lastUserMessageAt: value.lastUserMessageAt } : {},
    archivedAt: (value.archivedAt as string | null | undefined) ?? null,
    workspaceId: (value.workspaceId as string | undefined) ?? null,
    ...typeof value.model === "string" ? { model: value.model } : {},
    ...typeof value.thinkingOptionId === "string" ? { thinkingOptionId: value.thinkingOptionId } : {},
    ...usage(value.lastUsage),
  };
}

// The token use when every field that the daemon gives is a known one with a finite number, and at least one is given.
function usage(value: unknown): { lastUsage?: AgentUsage } {
  if (!isObject(value)) return {};
  const entries = Object.entries(value);
  if (entries.length === 0 || !entries.every(([field, count]) => (usageFields as readonly string[]).includes(field) && Number.isFinite(count))) return {};
  return { lastUsage: Object.fromEntries(entries) as AgentUsage };
}

// The directory of Paseo's state: YADA_PASEO_HOME, or else .paseo in the home directory.
export function paseoHome(env: Readonly<Record<string, string | undefined>>, home: string): string {
  return env.YADA_PASEO_HOME || join(home, ".paseo");
}

// The system prompt that Paseo 0.9.2 stored for the agent: config.systemPrompt of <paseoHome>/agents/<project directory>/<agentId>.json
// (agent-storage.js). The daemon sends no config on the wire. null when no record or no prompt exists. A missing agents directory, or
// a record that is not JSON, is a failure.
export async function readStoredSystemPrompt(home: string, agentId: string): Promise<string | null> {
  const root = join(home, "agents");
  const directories = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  for (const directory of directories) {
    let text: string;
    try {
      text = await readFile(join(root, directory, `${agentId}.json`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const record = JSON.parse(text) as unknown;
    const prompt = isObject(record) && isObject(record.config) ? record.config.systemPrompt : undefined;
    if (typeof prompt === "string" && prompt !== "") return prompt;
  }
  return null;
}

// A workspace descriptor. Its checkout is in project.checkout, which a workspace without a project record lacks.
function workspaceState(value: unknown): WorkspaceState | null {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.workspaceKind !== "string") return null;
  const text = (field: unknown) => field === undefined || field === null ? null : typeof field === "string" ? field : undefined;
  const directory = text(value.workspaceDirectory);
  const slug = text(value.worktreeSlug);
  const checkout = isObject(value.project) && isObject(value.project.checkout) ? value.project.checkout : {};
  const worktreeRoot = text(checkout.worktreeRoot);
  const mainRepoRoot = text(checkout.mainRepoRoot);
  const owned = checkout.isPaseoOwnedWorktree;
  if (directory === undefined || slug === undefined || worktreeRoot === undefined || mainRepoRoot === undefined || !(owned === undefined || typeof owned === "boolean")) return null;
  return { id: value.id, kind: value.workspaceKind, directory, slug, worktreeRoot, paseoOwned: owned === true, mainRepoRoot };
}

function isReceipt(value: Message): boolean {
  return (value.kind === "agent" || value.kind === "workspace")
    && typeof value.idempotencyKey === "string"
    && typeof value.phase === "string" && phases.has(value.phase)
    && (value.agentId === null || typeof value.agentId === "string")
    && (value.error === null || typeof value.error === "string")
    && (value.outcomeUnknown === undefined || typeof value.outcomeUnknown === "boolean");
}

function isObject(value: unknown): value is Message {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
