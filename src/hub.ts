import type { Role, RoleEvent } from "./events.ts";
import type { AgentState, CreationReceipt, TimelineMessage } from "./paseo.ts";
import { followedBlocker } from "./flow.ts";
import { derivedAgentId, derivedMessageId } from "./request.ts";
import { eventKey } from "./role-start.ts";
import { idleGraceMs, isRunning } from "./run-end.ts";
import { blockersWait, waitsFor } from "./split.ts";
import type { BoardItem, DispatchConfiguration } from "./startup.ts";

// Hub mode (Book chapter 21): for a project with dispatch.hub, the --dispatch pass does the Paseo Hub's job. It starts one role agent
// per role event of the admitted issues, at most one per pass, oldest event first, under the project's capacity, and one at a time per
// issue: the agents of an issue share its workspace. A Product or
// Architect event goes instead as one keyed message to the issue's living agent of its role, when it has one. The archive stage
// stops and archives role agents past their run limits. Everything derives from this pass's reads. Nothing is saved.

// The roles whose agent lives until its output is approved: each new event of the role on its issue goes to it as a message.
export const livingRoles: readonly Role[] = ["Product", "Architect"];

// The role events of one admitted issue, in board order, the reason why they cannot be known, or the wait of a held issue: an issue
// whose blockers are open, or an issue without its admission record.
export type HubIssueFacts = Readonly<{ issue: number; events: readonly RoleEvent[] }> | Readonly<{ issue: number; reason: string }> | Readonly<{ issue: number; held: string }>;
// Paseo's answer to the lookup of one key: its creation receipt, an explicit null, or the reason why the lookup failed.
export type HubLookup = CreationReceipt | null | Readonly<{ reason: string }>;
// An agent's timeline: its user messages, or the reason why it cannot be read.
export type HubTimeline = readonly TimelineMessage[] | Readonly<{ reason: string }>;
// The answer to the pass's one start: the creation's answer, a failure of its request, a dry run's plan, the reason why the
// creation could not be built, or the reason why it waits for a later pass: a Documenter's base without a merged pull request. For a message: Paseo's answer, a failure of its request, or a dry run's plan.
export type HubOutcome =
  | Readonly<{ type: "CreationAnswered"; receipt: CreationReceipt | null; error: string | null }>
  | Readonly<{ type: "CreationFailed"; reason: string; sent: boolean }>
  | Readonly<{ type: "CreationPlanned" }>
  | Readonly<{ type: "CreationInvalid"; reason: string }>
  | Readonly<{ type: "CreationWaits"; reason: string }>
  | Readonly<{ type: "MessageAnswered"; accepted: boolean; error: string | null }>
  | Readonly<{ type: "MessageFailed"; reason: string; sent: boolean }>
  | Readonly<{ type: "MessagePlanned" }>;

export type HubFacts = Readonly<{
  projectName: string; repository: string; now: string; capacity: number;
  issues: readonly HubIssueFacts[];
  // The lookup of each event's key. A key without an entry was not looked up.
  lookups: Readonly<Record<string, HubLookup>>;
  // The project's agents, listed by yada.project, or the reason why they cannot be. null when the pass did not list them.
  agents: readonly AgentState[] | Readonly<{ reason: string }> | null;
  // The timeline of each agent that timelineReads names, by agent ID. Absent when the pass read none.
  timelines?: Readonly<Record<string, HubTimeline>>;
  // Why an event cannot start in this pass, by its key: the reason when its brief's text is unknown, or the wait when GitHub refused the
  // push of a kept branch of its issue.
  blocked?: Readonly<Record<string, string | Readonly<{ waits: string }>>>;
  // The kept branch of the earlier agent's work in the worktree of the creation that this pass planned, when its worktree had such
  // work.
  kept?: string;
  // The answer to the start that this pass planned, once it has one.
  outcome?: HubOutcome;
}>;

// exists: Paseo has a creation for the event's key. delivered: an agent's timeline has its message. pending: neither, and this pass
// starts none for it, with the reason when it is blocked, or with waits when its creation waits for a later pass. created, sent, planned, failed, and uncertain: the outcome of this pass's start, a creation or a message.
// uncertain also: the lookup or a timeline read failed.
export type HubStartResult = "exists" | "delivered" | "pending" | "created" | "sent" | "planned" | "failed" | "uncertain";
// A message's result names the agent that it went to as agentId, and has its messageId.
export type HubEventResult = Readonly<{
  role: Role; eventId: string; url: string; operationId: string; agentId: string; messageId?: string; start: HubStartResult; reason?: string; waits?: string;
  kept?: string;
}>;
export type HubIssueResult =
  | Readonly<{ issue: number; checkpoint: "Hub"; events: readonly HubEventResult[] }>
  | Readonly<{ issue: number; checkpoint: "StartFailed" | "StartUncertain"; reason: string; events: readonly HubEventResult[] }>
  | Readonly<{ issue: number; checkpoint: "Unknown"; reason: string }>
  | Readonly<{ issue: number; checkpoint: "Held"; reason: string }>;
export type HubAction =
  | Readonly<{ type: "CreateRoleAgent"; issue: number; event: RoleEvent; key: string }>
  | Readonly<{ type: "SendRoleMessage"; issue: number; event: RoleEvent; key: string; agentId: string }>;
// reason is present when the pass failed: Paseo could not be reached, or its agents could not be listed.
export type HubPass = Readonly<{ issues: readonly HubIssueResult[]; actions: readonly HubAction[]; reason?: string }>;

// One event with its admitted issue and its key.
export type HubCandidate = Readonly<{ issue: number; event: RoleEvent; key: string }>;

// The events of every admitted issue, oldest first. Events at the same time keep board order, then the order of their issue's events.
// An event on a pull request that two issues list belongs to the first of them in board order. The same key is one event: the first event of a round stands for the round (Book chapter 19, "The key").
export function hubEvents(issues: readonly HubIssueFacts[], repository: string): readonly HubCandidate[] {
  const seen = new Set<string>();
  const found: HubCandidate[] = [];
  for (const facts of issues) {
    if (!("events" in facts)) continue;
    for (const event of facts.events) {
      const key = eventKey(repository, event);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ issue: facts.issue, event, key });
    }
  }
  return found.sort((a, b) => Date.parse(a.event.createdAt) - Date.parse(b.event.createdAt));
}

// The pure planner. The start candidate is the oldest event without a creation receipt or a delivered message whose issue has no
// running agent and that is not blocked. An event that is blocked stays pending with its reason or its wait and holds back no other event. The pass starts it only when its lookup answered an explicit null, the timelines that might show its
// message were read, the agents were listed, and fewer of them run than the capacity allows. A failed lookup of an older event
// therefore starts nothing. An event of a living role goes as a message to the issue's living agent of its role. While any agent of
// the event's issue runs, such as that living agent, the event stays pending, and the next event in the same order is the candidate. Without a living agent it is created. Given the
// outcome of that start, it gives the pass's final results and no action.
export function hubPass(facts: HubFacts): HubPass {
  const { projectName, repository, now, capacity, lookups, agents, outcome } = facts;
  const events = hubEvents(facts.issues, repository);
  const unlisted = agents !== null && "reason" in agents ? `Cannot dispatch for project "${projectName}": ${agents.reason}` : undefined;
  // An Auditor holds no slot and holds back no event of its issue (Book chapter 23): it runs outside the flow.
  const counted = Array.isArray(agents) ? agents.filter((agent) => agent.labels["yada.role"] !== "Auditor") : [];
  const running = counted.filter((agent) => isRunning(agent, now)).length;
  const deliveries = new Map(events.map((candidate) => [candidate.key, delivery(facts, candidate)]));
  const delivered = (key: string) => { const found = deliveries.get(key); return found && "agentId" in found ? found : null; };
  const living = ({ issue, event }: HubCandidate) => livingRoles.includes(event.role) && Array.isArray(agents) ? livingAgent(agents, repository, issue, event.role) : null;
  // An event whose issue has a running agent stays pending and holds back no other event.
  const busy = (issue: number) => counted.some((agent) => agent.labels["yada.project"] === repository && agent.labels["yada.issue"] === String(issue) && isRunning(agent, now));
  const waits = (candidate: HubCandidate) => lookups[candidate.key] === null && deliveries.get(candidate.key) === null && busy(candidate.issue);
  const unknown = (key: string) => facts.blocked?.[key];
  const candidate = events.find((item) => (lookups[item.key] === undefined || lookups[item.key] === null || "reason" in lookups[item.key]!) && !delivered(item.key) && !waits(item)
    && unknown(item.key) === undefined);
  const target = candidate ? living(candidate) : null;
  const start = candidate && lookups[candidate.key] === null && deliveries.get(candidate.key) === null && Array.isArray(agents) && running < capacity
    ? candidate : null;
  const unsent = (outcome?.type === "CreationFailed" || outcome?.type === "MessageFailed") && !outcome.sent
    ? `Cannot dispatch for project "${projectName}": ${outcome.reason}` : undefined;
  if (outcome && !start) throw new Error("A hub outcome needs the start that the pass planned.");

  const result = ({ event, key }: HubCandidate): HubEventResult => {
    const identity = { role: event.role, eventId: event.id, url: event.url, operationId: key, agentId: derivedAgentId(key) };
    const lookup = lookups[key];
    if (lookup && "reason" in lookup) return { ...identity, start: "uncertain", reason: lookup.reason };
    if (lookup) {
      const problem = receiptProblem(lookup, identity.agentId);
      return { ...identity, start: "exists", ...problem ? { reason: problem.reason } : {} };
    }
    const found = deliveries.get(key);
    if (found && "reason" in found) return { ...identity, start: "uncertain", reason: found.reason };
    const messageId = derivedMessageId(key);
    if (found) return { ...identity, agentId: found.agentId, messageId, start: "delivered" };
    const stop = unknown(key);
    if (stop !== undefined) return typeof stop === "string" ? { ...identity, start: "pending", reason: stop } : { ...identity, start: "pending", waits: stop.waits };
    if (!outcome || start?.key !== key || unsent) return { ...identity, start: "pending" };
    if (outcome.type === "MessagePlanned" || outcome.type === "MessageAnswered" || outcome.type === "MessageFailed") {
      const to = { ...identity, agentId: target!.id, messageId };
      if (outcome.type === "MessagePlanned") return { ...to, start: "planned" };
      if (outcome.type === "MessageFailed") return { ...to, start: "uncertain", reason: outcome.reason };
      if (outcome.accepted) return { ...to, start: "sent" };
      if (outcome.error === "agent_request_outcome_unknown") return { ...to, start: "uncertain", reason: `Paseo did not confirm the message ${messageId} to agent ${to.agentId}.` };
      return { ...to, start: "failed", reason: `Paseo refused the message ${messageId} to agent ${to.agentId}: ${outcome.error}` };
    }
    if (outcome.type === "CreationWaits") return { ...identity, start: "pending", waits: outcome.reason };
    const kept = facts.kept === undefined ? {} : { kept: facts.kept };
    if (outcome.type === "CreationPlanned") return { ...identity, start: "planned", ...kept };
    if (outcome.type === "CreationInvalid") return { ...identity, start: "failed", reason: outcome.reason };
    if (outcome.type === "CreationFailed") return { ...identity, start: "uncertain", reason: outcome.reason, ...kept };
    if (outcome.receipt === null) return { ...identity, start: "uncertain", reason: `Paseo rejected the creation: ${outcome.error}`, ...kept };
    const problem = receiptProblem(outcome.receipt, identity.agentId);
    return problem ? { ...identity, start: problem.failed ? "failed" : "uncertain", reason: problem.reason, ...kept } : { ...identity, start: "created", ...kept };
  };

  const issues = facts.issues.map((issue): HubIssueResult => {
    if ("held" in issue) return { issue: issue.issue, checkpoint: "Held", reason: issue.held };
    if ("reason" in issue) return { issue: issue.issue, checkpoint: "Unknown", reason: issue.reason };
    const own = events.filter((candidate) => candidate.issue === issue.issue).map(result);
    const failed = own.find((event) => event.start === "failed") ?? own.find((event) => event.start === "uncertain");
    if (!failed) return { issue: issue.issue, checkpoint: "Hub", events: own };
    return { issue: issue.issue, checkpoint: failed.start === "failed" ? "StartFailed" : "StartUncertain", reason: failed.reason!, events: own };
  });
  const reason = unlisted ?? unsent;
  const action: HubAction | null = !start || outcome ? null
    : target ? { type: "SendRoleMessage", ...start, agentId: target.id } : { type: "CreateRoleAgent", ...start };
  return { issues, actions: action ? [action] : [], ...reason === undefined ? {} : { reason } };
}

// A held issue (Book chapter 21, "The pass"): a top-level card in Planned whose board read shows every blocker, at least one of them
// open and not followed, and none closed with another reason than completed. YADA follows an open blocker as followedBlocker says, unless
// its own card is held: the flow's start gate then reads its progress (#697 C-4). A cycle of blocked cards stays held. Its wait, the start
// gate's (Book chapter 22), or null for any other card. The board read alone decides, so the pass reads nothing more for a held issue.
export function heldIssue(item: BoardItem, items: readonly BoardItem[] = []): string | null {
  return held(item, items, new Set()) ? blockersWait(waitsFor(item.blockedBy)!) : null;
}

function held(item: BoardItem, items: readonly BoardItem[], visiting: ReadonlySet<number>): boolean {
  const { blockedBy } = item;
  if (item.parent !== null || item.status !== "Planned" || blockedBy === null || !blockedBy.some((blocker) => blocker.state === "OPEN")) return false;
  if (blockedBy.some((blocker) => blocker.state === "CLOSED" && blocker.stateReason !== "COMPLETED")) return false;
  if (visiting.has(item.issue)) return true;
  const path = new Set([...visiting, item.issue]);
  return blockedBy.some((blocker) => {
    if (blocker.state !== "OPEN") return false;
    if (!followedBlocker(blocker, items)) return true;
    return held(items.find((candidate) => candidate.issue === blocker.number)!, items, path);
  });
}

// The listed agents of the project, the issue, and the role, archived ones included, in the listing's order.
function roleAgents(agents: readonly AgentState[], repository: string, issue: number, role: Role): AgentState[] {
  return agents.filter((agent) => agent.labels["yada.project"] === repository && agent.labels["yada.issue"] === String(issue) && agent.labels["yada.role"] === role);
}

// The issue's living agent of the role: the newest of its agents that is not archived and not in error or closed, by creation time.
// An agent without a creation time counts as the oldest, and agents created at the same time keep the listing's order. null without one.
export function livingAgent(agents: readonly AgentState[], repository: string, issue: number, role: Role): AgentState | null {
  const created = (agent: AgentState) => agent.createdAt === null ? -Infinity : Date.parse(agent.createdAt);
  return roleAgents(agents, repository, issue, role)
    .filter((agent) => agent.archivedAt === null && agent.status !== "error" && agent.status !== "closed")
    .reduce<AgentState | null>((newest, agent) => newest === null || created(agent) > created(newest) ? agent : newest, null);
}

// The agents whose timelines the pass reads before it plans: for each event of a living role whose lookup answered an explicit null,
// every listed agent of its issue and role, archived ones too, once each, in the order of the events and the listing.
export function timelineReads(facts: HubFacts): readonly string[] {
  if (!Array.isArray(facts.agents)) return [];
  const ids: string[] = [];
  for (const { issue, event, key } of hubEvents(facts.issues, facts.repository)) {
    if (!livingRoles.includes(event.role) || facts.lookups[key] !== null) continue;
    for (const agent of roleAgents(facts.agents, facts.repository, issue, event.role)) if (!ids.includes(agent.id)) ids.push(agent.id);
  }
  return ids;
}

// Where the event's message went: the agent of its issue and role whose timeline has a user message with the event's message ID as
// messageId or clientMessageId, or with a line, without a trailing carriage return, that is an event context of the event: a JSON
// object whose github.delivery_id is the event's node ID. The context's item may have changed since, with the issue's title or body.
// The reason of a timeline that was not read, when no read timeline has it. null when no timeline has it, and for an event that
// cannot be a message.
function delivery(facts: HubFacts, { issue, event, key }: HubCandidate): Readonly<{ agentId: string }> | Readonly<{ reason: string }> | null {
  if (!livingRoles.includes(event.role) || facts.lookups[key] !== null || !Array.isArray(facts.agents)) return null;
  const messageId = derivedMessageId(key);
  const context = (line: string) => {
    if (!line.startsWith("{")) return false;
    try {
      return JSON.parse(line)?.github?.delivery_id === event.id;
    } catch {
      return false;
    }
  };
  let unread: string | null = null;
  for (const agent of roleAgents(facts.agents, facts.repository, issue, event.role)) {
    const timeline = facts.timelines?.[agent.id] ?? { reason: `YADA did not read the timeline of agent ${agent.id}.` };
    if (!Array.isArray(timeline)) {
      unread ??= (timeline as Readonly<{ reason: string }>).reason;
      continue;
    }
    const has = (message: TimelineMessage) => message.messageId === messageId || message.clientMessageId === messageId || message.text.split(/\r?\n/).some(context);
    if (timeline.some(has)) return { agentId: agent.id };
  }
  return unread === null ? null : { reason: unread };
}

// What a creation receipt shows, as for an operation (Book chapter 6): nothing for a completed creation of the derived agent.
export function receiptProblem(receipt: CreationReceipt, agentId: string): Readonly<{ failed: boolean; reason: string }> | null {
  if (receipt.agentId !== null && receipt.agentId !== agentId) return { failed: false, reason: `Paseo receipt names agent ${receipt.agentId}, not ${agentId}.` };
  if (receipt.phase === "completed") return null;
  if (receipt.phase !== "failed") return { failed: false, reason: `Paseo creation is still at ${receipt.phase}.` };
  if (receipt.outcomeUnknown) return { failed: false, reason: `Paseo creation outcome is unknown: ${receipt.error}` };
  return { failed: true, reason: `Paseo creation failed: ${receipt.error}` };
}

// The run limits of each role's agents, in milliseconds: the role's idleTimeout and maxRuntime, or the Paseo Hub's defaults. The
// Auditor has them only when the project sets the role.
export type RunLimit = Readonly<{ idleMs: number; runMs: number }>;
export const hubDefaults = { idleTimeout: "5m", maxRuntime: "1h" } as const;
const roles: readonly Role[] = ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"];
const units: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000 };

export function runLimits(dispatch: DispatchConfiguration): Readonly<Record<Role, RunLimit> & { Auditor?: RunLimit }> {
  const ms = (duration: string) => Number(duration.slice(0, -1)) * units[duration.slice(-1)];
  const roleSettings = dispatch.roles as Partial<Record<Role | "Auditor", { idleTimeout?: string; maxRuntime?: string }>>;
  const limited: readonly (Role | "Auditor")[] = dispatch.roles.Auditor === undefined ? roles : [...roles, "Auditor"];
  return Object.fromEntries(limited.map((role) => {
    const agent = roleSettings[role];
    return [role, { idleMs: ms(agent?.idleTimeout ?? hubDefaults.idleTimeout), runMs: ms(roleMaxRuntime(dispatch, role)) }];
  })) as Record<Role, RunLimit> & { Auditor?: RunLimit };
}

// A role's maxRuntime as the project's configuration writes it, or the Hub's default. The role's rendered prompt names it (#317).
export function roleMaxRuntime(dispatch: DispatchConfiguration, role: Role | "Auditor"): string {
  return (dispatch.roles as Partial<Record<Role | "Auditor", { maxRuntime?: string }>>)[role]?.maxRuntime ?? hubDefaults.maxRuntime;
}

// An agent ran past its maxRuntime when more than runMs passed since Paseo created it. Without a creation time it never did.
export function overRuntime(agent: AgentState, limit: RunLimit, now: string): boolean {
  return agent.createdAt !== null && Date.parse(now) - Date.parse(agent.createdAt) > limit.runMs;
}

// A living agent's current turn ran past its maxRuntime when the agent runs, by the rule of capacity, and more than runMs passed since
// the turn began: at its newest user message, or at its creation without one. Without either time it never did.
export function overTurn(agent: AgentState, limit: RunLimit, now: string): boolean {
  const began = agent.lastUserMessageAt ?? agent.createdAt;
  return began !== null && isRunning(agent, now) && Date.parse(now) - Date.parse(began) > limit.runMs;
}

// An agent is idle past its idleTimeout when it does not run, by the rule of capacity, and its last activity is at least idleMs ago,
// and at least idleGraceMs ago: an idle agent may still resume when its background job ends (#493).
export function idlePast(agent: AgentState, limit: RunLimit, now: string): boolean {
  return !isRunning(agent, now) && Date.parse(now) - Date.parse(agent.updatedAt) >= Math.max(limit.idleMs, idleGraceMs);
}
