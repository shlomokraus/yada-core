import { branchName } from "./dispatch.ts";
import type { RetiredAgent } from "./dispatch.ts";
import { worktreeSlug } from "./worktree-slug.ts";
import type { AgentState, WorkspaceState } from "./paseo.ts";
import { derivedAgentId } from "./request.ts";
import type { Role } from "./request.ts";
import { idlePast, livingRoles, overRuntime, overTurn } from "./hub.ts";
import { auditWorkspaceId, issueWorkspaceId } from "./issue-workspace.ts";
import type { RunLimit } from "./hub.ts";
import type { AuditReport } from "./audit.ts";
import type { CardArchiveReport } from "./board.ts";
import type { HubProject } from "./hub-runner.ts";
import { isRunning } from "./run-end.ts";
import type { IdleState, StackSettings } from "./startup.ts";

// The archive stage: after a --dispatch pass, YADA archives each retired agent in Paseo and then its own Paseo worktree, so that
// Paseo and the disk keep only agents that may still run. It is housekeeping: its outcome changes no issue's position or exit status.
// Everything derives from this pass: the retired agents of the dispatch pass's chain walk, the issues whose card is in Done, and the
// stage's own Paseo reads. Nothing is saved, and every write is checked against these reads first.

// At most this many agents are archived in one pass. The others wait for a later pass.
export const archiveLimit = 10;

const roles: readonly Role[] = ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"];

// A YADA agent that the stage may archive: retired, or of a Done issue, with YADA's labels and derived ID, and not running. In hub mode
// also a role agent past its run limits, whose tool call hung, or whose closed stack stopped it, and a living Product or Architect agent whose output's approval counts.
// operationId is its yada.key label, whose derived agent ID is the agent's. archived tells whether Paseo already archived it.
// workspaceId is the agent's Paseo workspace, or null. role, its yada.role label, is present only for a role agent, and whileRunning
// only for a role agent that ran past its maxRuntime, whose tool call hung, or that stopped names: the stage archives it also while it runs.
export type ArchiveCandidate = Readonly<{
  issue: number; agentId: string; operationId: string; archived: boolean; workspaceId: string | null; role?: string; whileRunning?: true;
}>;
// One archive of a pass: the agent, and the worktree workspace archived with it, or null when the agent has no worktree that YADA
// may archive. result is archived when every due write was confirmed, failed with the reason, or planned in a dry run. stack is the
// stack stop before the archive's first write: stopped, failed with its reason, or planned in a dry run. It is absent when the stage
// stopped no stack: the project has no stack settings, the workspace is no issue's Paseo-owned worktree, another agent in it runs, or
// the worktree has no marker.
export type ArchiveResult = Readonly<{
  issue: number; agentId: string; operationId: string; workspaceId: string | null;
  result: "archived" | "failed" | "planned"; reason?: string; stack?: Readonly<{ result: "stopped" | "failed" | "planned"; reason?: string }>;
}>;
// A due archive: the result's identity, whether the agent itself still needs its archive, the directory whose stack the stage stops
// first, or null, and the stop's result once it has one.
type Due = Omit<ArchiveResult, "result" | "reason"> & Readonly<{ archived: boolean; directory: string | null }>;
type Listed<T> = readonly T[] | Readonly<{ reason: string }> | null;

type Facts = Readonly<{
  // The repository, which yada.project names, and dispatch.checkout, the main repository of every worktree that YADA creates.
  repository: string; checkout: string;
  // The dispatch pass's time. It decides whether an agent's running status is stale.
  now: string;
  retired: readonly RetiredAgent[];
  // The issues whose card is in Done, in board order.
  done: readonly number[];
  // Present only in hub mode: the run limits of each role's agents (Book chapter 21).
  limits?: Readonly<Record<string, RunLimit>>;
  // Present only in hub mode when the flow gives it: each admitted issue's living roles whose output's approval counts.
  approved?: readonly Readonly<{ issue: number; role: string }>[];
  // Present only in hub mode with the Auditor role: the closed issues whose workspace waits for their audit (Book chapter 23).
  audited?: readonly number[];
  // Present only in hub mode when the flow gives it: the role agents whose tool call hung and whose run's question exists (Book chapter 7).
  hung?: readonly string[];
  // Present only in hub mode when the flow gives it: the Worker agents of stacked sub-issues whose closed-stack question exists (#698 C-3).
  stopped?: readonly string[];
  // Present only when the project sets dispatch.stack: the stack of an issue's workspace stops before the stage archives in it.
  stack?: StackSettings;
}>;
export type ArchiveState = Facts & (
  | Readonly<{ checkpoint: "List" }>
  // workspaces and active wait for the active workspaces and the unarchived agents of any label.
  | Readonly<{ checkpoint: "Inspect"; candidates: readonly ArchiveCandidate[]; workspaces: Listed<WorkspaceState>; active: Listed<AgentState> }>
  // The first queued archive waits for its stack stop, its agent's archive, or its worktree's.
  | Readonly<{ checkpoint: "Stack" | "Agent" | "Workspace"; queue: readonly Due[]; results: readonly ArchiveResult[] }>
  | Readonly<{ checkpoint: "Done"; results: readonly ArchiveResult[]; reason: string | null }>
);
export type ArchiveAction =
  | Readonly<{ type: "ListProjectAgents"; labels: Readonly<Record<string, string>> }>
  | Readonly<{ type: "ListWorkspaces" }>
  | Readonly<{ type: "ListActiveAgents" }>
  | Readonly<{ type: "ArchiveAgent"; agentId: string }>
  | Readonly<{ type: "ArchiveWorkspace"; workspaceId: string }>
  | Readonly<{ type: "StopStack"; directory: string }>;
export type ArchiveInput =
  | Readonly<{ type: "ProjectAgentsListed"; agents: readonly AgentState[] }>
  | Readonly<{ type: "ProjectAgentsListFailed"; reason: string }>
  | Readonly<{ type: "WorkspacesListed"; workspaces: readonly WorkspaceState[] }>
  | Readonly<{ type: "WorkspacesListFailed"; reason: string }>
  | Readonly<{ type: "ActiveAgentsListed"; agents: readonly AgentState[] }>
  | Readonly<{ type: "ActiveAgentsListFailed"; reason: string }>
  | Readonly<{ type: "AgentArchiveAnswered"; agentId: string; archivedAt: string | null; error: string | null }>
  | Readonly<{ type: "AgentArchiveFailed"; agentId: string; reason: string }>
  | Readonly<{ type: "WorkspaceArchiveAnswered"; workspaceId: string; archivedAt: string | null; error: string | null }>
  | Readonly<{ type: "WorkspaceArchiveFailed"; workspaceId: string; reason: string }>
  // A dry run gives this instead of performing the queued archive's write.
  | Readonly<{ type: "ArchivePlanned"; agentId: string }>
  // absent: the worktree has no marker. planned: a dry run found the marker and did not run the stop command.
  | Readonly<{ type: "StackStopped"; directory: string; result: "stopped" | "absent" | "planned" }>
  | Readonly<{ type: "StackStopFailed"; directory: string; reason: string }>;
type Transition = Readonly<{ state: ArchiveState; actions: readonly ArchiveAction[] }>;

// Without retired agents, Done issues, or run limits there is nothing to archive, and the stage reads nothing.
export function startArchive(facts: Facts): Transition {
  if (facts.retired.length === 0 && facts.done.length === 0 && facts.limits === undefined) return { state: { ...facts, checkpoint: "Done", results: [], reason: null }, actions: [] };
  return { state: { ...facts, checkpoint: "List" }, actions: [{ type: "ListProjectAgents", labels: { "yada.project": facts.repository } }] };
}

export function stepArchive(state: ArchiveState, input: ArchiveInput): Transition {
  const { repository, checkout, now, retired, done, limits, approved, audited, hung, stopped, stack } = state;
  const facts: Facts = {
    repository, checkout, now, retired, done, ...limits === undefined ? {} : { limits }, ...approved === undefined ? {} : { approved },
    ...audited === undefined ? {} : { audited }, ...hung === undefined ? {} : { hung }, ...stopped === undefined ? {} : { stopped },
    ...stack === undefined ? {} : { stack },
  };
  const reject = (): never => { throw new Error(`Archive cannot accept ${input.type} at ${state.checkpoint}.`); };
  const stop = (reason: string): Transition => ({ state: { ...facts, checkpoint: "Done", results: [], reason: `Cannot archive retired agents: ${reason}` }, actions: [] });

  if (state.checkpoint === "List") {
    if (input.type === "ProjectAgentsListFailed") return stop(input.reason);
    if (input.type !== "ProjectAgentsListed") return reject();
    const candidates = select(facts, input.agents);
    if (candidates.length === 0) return { state: { ...facts, checkpoint: "Done", results: [], reason: null }, actions: [] };
    return {
      state: { ...facts, checkpoint: "Inspect", candidates, workspaces: null, active: null },
      actions: [{ type: "ListWorkspaces" }, { type: "ListActiveAgents" }],
    };
  }

  if (state.checkpoint === "Inspect") {
    let { workspaces, active } = state;
    if ((input.type === "WorkspacesListed" || input.type === "WorkspacesListFailed") && workspaces === null) {
      workspaces = input.type === "WorkspacesListed" ? input.workspaces : { reason: input.reason };
    } else if ((input.type === "ActiveAgentsListed" || input.type === "ActiveAgentsListFailed") && active === null) {
      active = input.type === "ActiveAgentsListed" ? input.agents : { reason: input.reason };
    } else return reject();
    if (workspaces === null || active === null) return { state: { ...state, workspaces, active }, actions: [] };
    if ("reason" in workspaces) return stop(workspaces.reason);
    if ("reason" in active) return stop(active.reason);
    return next(facts, due(facts, state.candidates, workspaces, active), []);
  }

  if (state.checkpoint === "Stack") {
    const [item, ...rest] = state.queue;
    if ((input.type !== "StackStopped" && input.type !== "StackStopFailed") || input.directory !== item.directory) return reject();
    // A failed stop is recorded, and the archive goes on: a stopped run must not keep its slot for a stack.
    const stopped = input.type === "StackStopFailed" ? { result: "failed" as const, reason: input.reason }
      : input.result === "absent" ? undefined : { result: input.result };
    return next(facts, [{ ...item, directory: null, ...stopped === undefined ? {} : { stack: stopped } }, ...rest], state.results);
  }

  if (state.checkpoint === "Agent" || state.checkpoint === "Workspace") {
    const [item, ...rest] = state.queue;
    const settle = (result: ArchiveResult["result"], reason?: string) => {
      const { archived: _, directory: __, stack: stopped, ...identity } = item;
      return next(facts, rest, [...state.results, { ...identity, result, ...reason === undefined ? {} : { reason }, ...stopped === undefined ? {} : { stack: stopped } }]);
    };
    if (input.type === "ArchivePlanned" && input.agentId === item.agentId) return settle("planned");
    if (state.checkpoint === "Agent") {
      if ((input.type !== "AgentArchiveAnswered" && input.type !== "AgentArchiveFailed") || input.agentId !== item.agentId) return reject();
      if (input.type === "AgentArchiveFailed") return settle("failed", input.reason);
      if (input.error !== null || input.archivedAt === null) return settle("failed", `Paseo did not archive agent ${item.agentId}: ${input.error}`);
      // The agent is archived. Its own worktree follows, when it has one that YADA may archive.
      if (item.workspaceId === null) return settle("archived");
      return next(facts, [{ ...item, archived: true }, ...rest], state.results);
    }
    if ((input.type !== "WorkspaceArchiveAnswered" && input.type !== "WorkspaceArchiveFailed") || input.workspaceId !== item.workspaceId) return reject();
    if (input.type === "WorkspaceArchiveFailed") return settle("failed", input.reason);
    if (input.error !== null || input.archivedAt === null) {
      return settle("failed", `Paseo did not archive workspace ${item.workspaceId} of agent ${item.agentId}: ${input.error}`);
    }
    return settle("archived");
  }

  return reject();
}

// The next queued archive: its stack stop first when it has one, then its agent's archive while Paseo has not archived the agent,
// otherwise its worktree's.
function next(facts: Facts, queue: readonly Due[], results: readonly ArchiveResult[]): Transition {
  const [item] = queue;
  if (!item) return { state: { ...facts, checkpoint: "Done", results, reason: null }, actions: [] };
  if (item.directory !== null) return { state: { ...facts, checkpoint: "Stack", queue, results }, actions: [{ type: "StopStack", directory: item.directory }] };
  if (!item.archived) return { state: { ...facts, checkpoint: "Agent", queue, results }, actions: [{ type: "ArchiveAgent", agentId: item.agentId }] };
  return { state: { ...facts, checkpoint: "Workspace", queue, results }, actions: [{ type: "ArchiveWorkspace", workspaceId: item.workspaceId! }] };
}

// The candidates from the listing of the project's agents (A-1, A-2, A-4): first the retired agents of the chain walk, then every agent
// of each Done issue, in board order and in the listing's order, then in hub mode each role agent that is archived, ran past its
// maxRuntime, whose tool call hung, that stopped names, or is idle past its idleTimeout, in the listing's order. A living Product or Architect agent is never archived for
// idling: instead once its role is approved for its issue, and its maxRuntime counts only its current turn. Each carries YADA's labels: yada.project the repository,
// yada.issue its issue, and yada.key a key whose derived agent ID is the agent's ID. An agent without them, such as the lead's
// session, is never a candidate, and neither is an agent that runs, unless it is a role agent past its maxRuntime, whose tool call
// hung, or that stopped names. An Auditor's issue is
// always in Done, so only its own run limits make it a candidate.
function select(facts: Facts, agents: readonly AgentState[]): ArchiveCandidate[] {
  const candidates: ArchiveCandidate[] = [];
  const add = (agent: AgentState, issue: number, over = false) => {
    const key = agent.labels["yada.key"];
    const own = agent.labels["yada.project"] === facts.repository && agent.labels["yada.issue"] === String(issue)
      && key !== undefined && agent.id === derivedAgentId(key);
    if (!own || (isRunning(agent, facts.now) && !over) || candidates.some((candidate) => candidate.agentId === agent.id)) return;
    const role = agent.labels["yada.role"];
    candidates.push({
      issue, agentId: agent.id, operationId: key, archived: agent.archivedAt !== null, workspaceId: agent.workspaceId,
      ...role === undefined ? {} : { role }, ...over ? { whileRunning: true as const } : {},
    });
  };
  for (const { issue, agentId } of facts.retired) {
    const agent = agents.find((item) => item.id === agentId);
    if (agent) add(agent, issue);
  }
  for (const issue of facts.done) {
    for (const agent of agents) if (agent.labels["yada.issue"] === String(issue) && agent.labels["yada.role"] !== "Auditor") add(agent, issue);
  }
  for (const agent of facts.limits === undefined ? [] : agents) {
    const role = agent.labels["yada.role"];
    const limit = facts.limits![role];
    if (limit === undefined) continue;
    const issue = Number(agent.labels["yada.issue"]);
    const living = (livingRoles as readonly string[]).includes(role);
    const over = agent.archivedAt === null
      && ((facts.hung ?? []).includes(agent.id) || (facts.stopped ?? []).includes(agent.id) || (living ? overTurn(agent, limit, facts.now) : overRuntime(agent, limit, facts.now)));
    const done = living
      ? (facts.approved ?? []).some((approved) => approved.issue === issue && approved.role === role)
      : idlePast(agent, limit, facts.now);
    if (agent.archivedAt !== null || over || done) add(agent, issue, over);
  }
  return candidates;
}

// The due archives, at most archiveLimit: a candidate that Paseo has not archived, and an archived one whose own worktree is still
// active. The fresh listing of unarchived agents decides last: a candidate that runs there is skipped, and one missing there is
// already archived. A workspace is archived with its first candidate only: an issue's workspace holds several. With stack settings,
// each due archive in an issue's workspace stops its stack first (stackDirectory).
function due(facts: Facts, candidates: readonly ArchiveCandidate[], workspaces: readonly WorkspaceState[], active: readonly AgentState[]): Due[] {
  const queued = new Set<string>();
  return candidates.flatMap((candidate): Due[] => {
    const fresh = active.find((agent) => agent.id === candidate.agentId);
    if (fresh && isRunning(fresh, facts.now) && !candidate.whileRunning) return [];
    const archived = candidate.archived || !fresh;
    const own = ownWorktree(facts, candidate, workspaces, active);
    const workspaceId = own !== null && queued.has(own) ? null : own;
    if (archived && workspaceId === null) return [];
    if (workspaceId !== null) queued.add(workspaceId);
    const { issue, agentId, operationId } = candidate;
    return [{ issue, agentId, operationId, workspaceId, archived, directory: stackDirectory(facts, candidate, workspaces, active) }];
  }).slice(0, archiveLimit);
}

// The directory whose stack the stage stops before the candidate's archive, or null: with stack settings, the directory of the
// candidate's workspace when it is an issue's or an audit's Paseo-owned worktree of dispatch.checkout and no other unarchived agent in it
// runs. The checkout itself and its records, the owner's own stack among them, are never stopped. The runner reads the marker.
function stackDirectory(facts: Facts, candidate: ArchiveCandidate, workspaces: readonly WorkspaceState[], active: readonly AgentState[]): string | null {
  if (facts.stack === undefined || candidate.workspaceId === null) return null;
  if (![issueWorkspaceId(facts.repository, candidate.issue), auditWorkspaceId(facts.repository, candidate.issue)].includes(candidate.workspaceId)) return null;
  const workspace = workspaces.find((item) => item.id === candidate.workspaceId);
  if (!workspace || workspace.kind !== "worktree" || !workspace.paseoOwned || workspace.mainRepoRoot !== facts.checkout) return null;
  if (workspace.directory === null || workspace.directory === facts.checkout) return null;
  const runs = active.some((agent) => agent.workspaceId === workspace.id && agent.id !== candidate.agentId && isRunning(agent, facts.now));
  return runs ? null : workspace.directory;
}

// The candidate's workspace when YADA may archive it (A-3): an active Paseo-owned worktree of dispatch.checkout, whose directory is
// its worktree root, whose name is the slug of the branch that YADA derives for the candidate's issue and key, and that holds no other
// unarchived agent. Paseo archives every agent of an archived workspace, so a workspace that holds anyone else's agent stays. The
// canonical checkout, another repository, and any other path are never archived. null otherwise.
// A role agent's own workspace is its prepared worktree by the same rule, and Paseo removes its directory (Book chapter 21). A role
// agent created without a worktree has the record that Paseo created for it in the checkout instead. YADA may archive that record
// when it is an active local_checkout of dispatch.checkout that Paseo does not own and that holds no other unarchived agent. Paseo
// never removes the directory of such a workspace.
// An agent in its issue's workspace (Book chapter 21) is archived alone while the issue is open, because the issue's later agents use
// the workspace. Once the issue's card is in Done, YADA may archive the workspace, an active Paseo-owned worktree of dispatch.checkout,
// when every other unarchived agent in it is an agent of the same project and issue that does not run. Paseo then archives those
// agents and removes the worktree.
// The Auditor of a closed issue runs in the issue's workspace and writes its report into the audit folder there (Book chapter 23).
// While audited names the issue, the workspace stays: its Auditor runs, or the audit's outputs still need the folder. The audit
// workspace that the audit stage creates for an issue without its workspace follows the same rules.
function ownWorktree(facts: Facts, candidate: ArchiveCandidate, workspaces: readonly WorkspaceState[], active: readonly AgentState[]): string | null {
  const workspace = workspaces.find((item) => item.id === candidate.workspaceId);
  const alone = (id: string) => !active.some((agent) => agent.workspaceId === id && agent.id !== candidate.agentId);
  const issueWorkspaces = [issueWorkspaceId(facts.repository, candidate.issue), auditWorkspaceId(facts.repository, candidate.issue)];
  if (candidate.workspaceId !== null && issueWorkspaces.includes(candidate.workspaceId)) {
    if (!workspace || !facts.done.includes(candidate.issue)) return null;
    if (facts.audited?.includes(candidate.issue)) return null;
    if (workspace.kind !== "worktree" || !workspace.paseoOwned || workspace.mainRepoRoot !== facts.checkout) return null;
    const ours = active.filter((agent) => agent.workspaceId === workspace.id && agent.id !== candidate.agentId).every((agent) =>
      agent.labels["yada.project"] === facts.repository && agent.labels["yada.issue"] === String(candidate.issue) && !isRunning(agent, facts.now));
    return ours ? workspace.id : null;
  }
  if (candidate.role !== undefined && workspace?.kind !== "worktree") {
    const record = workspace?.kind === "local_checkout" && !workspace.paseoOwned && workspace.directory === facts.checkout;
    return record && alone(workspace.id) ? workspace.id : null;
  }
  if (!workspace || workspace.kind !== "worktree" || !workspace.paseoOwned || workspace.mainRepoRoot !== facts.checkout) return null;
  if (workspace.worktreeRoot === null || workspace.worktreeRoot === facts.checkout || workspace.directory !== workspace.worktreeRoot) return null;
  if (!roles.some((role) => workspace.slug === worktreeSlug(branchName(candidate.issue, role, candidate.operationId)))) return null;
  if (!alone(workspace.id)) return null;
  return workspace.id;
}

// The printed Idle state of a --dispatch pass: Idle, and the archive stage's results and its reason, when it has either.
// audit is the field of the audit stage of hub mode (Book chapter 23).
// cardArchive is the field of the card archive stage of hub mode (Book chapter 8).
export type IdleReport = IdleState & Readonly<{ audit?: AuditReport; archive?: HubProject["archive"]; cardArchive?: CardArchiveReport }>;

// The printed state with the stage's results and its reason, when it has either. A stage that did not run adds nothing.
export function reportArchives<T extends HubProject | IdleReport>(project: T, state: ArchiveState | null): T {
  if (state === null || state.checkpoint !== "Done" || (state.results.length === 0 && state.reason === null)) return project;
  return { ...project, archive: { results: state.results, ...state.reason === null ? {} : { reason: state.reason } } };
}
