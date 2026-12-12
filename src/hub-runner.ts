import { admissionWait, recordedAdmission } from "./admission.ts";
import { redact } from "./audit-folder.ts";
import type { Admission } from "./admission.ts";
import type { ArchiveResult } from "./archive.ts";
import type { AuditReport } from "./audit.ts";
import type { CardArchiveReport } from "./board.ts";
import type { FlowReport } from "./flow-runner.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import { branchPulls, roleEvents } from "./events.ts";
import type { BranchPull, Role, RoleEvent, RoleFacts } from "./events.ts";
import { runPosts } from "./comment-runner.ts";
import {
  checkoutCommit, containsCommit, fetchOrigin, fetchPullHead, installWorktreeFile, keepWork, keptBranches, keptCommit, pushBranch, readOriginCommit, readRepositoryRoot,
} from "./git.ts";
import { hookSettings, hookSettingsPath } from "./bash-guard.ts";
import { briefIssue, firstMessage } from "./first-message.ts";
import type { FirstMessage } from "./first-message.ts";
import { readBranchPullRequests, readChangeKeys, readHeadChecks, readIssue, readIssueComments, readIssueFacts, readPullHead } from "./github.ts";
import type { ChangeKey } from "./github.ts";
import { findCommands } from "./host-tools.ts";
import type { GitHubConnection, IssueComment } from "./github.ts";
import type { GitHubAccess } from "./github-app.ts";
import { eventLogins, hasGitHubIdentity } from "./github-login.ts";
import { mergeSettings, queuedCheck, unfinishedCheck, watchedChecks } from "./flow.ts";
import { heldIssue, hubEvents, hubPass, roleMaxRuntime, timelineReads } from "./hub.ts";
import type { HubFacts, HubIssueFacts, HubIssueResult, HubLookup, HubOutcome, HubPass, HubTimeline } from "./hub.ts";
import { issueWorkspace, keptBranch, startCommit, workspaceTitle } from "./issue-workspace.ts";
import { openPaseo, PaseoRequestError, worktreePath } from "./paseo.ts";
import type { PaseoOptions, PaseoSession, WorkspaceState } from "./paseo.ts";
import { startCreation, startPlan } from "./hub-start.ts";
import type { HubCreation, HubMessage, HubStartPlan, MessageFacts, StartFacts } from "./hub-start.ts";
import { cachedRead, cacheText, probedKey, readCache, writeCache } from "./read-cache.ts";
import { hungToolCall, mayHang, permissionWait } from "./run-end.ts";
import type { HungCall } from "./run-end.ts";
import { keptNoticeBody, keptNoticeId, keptPushNoticeBody, keptPushNoticeId } from "./questions.ts";
import { readRolePrompt } from "./role-prompt.ts";
import { roleCreation } from "./role-start.ts";
import type { BoardItem, ProjectConfiguration, ReadyState } from "./startup.ts";

// Runs the hub-mode pass of a project with dispatch.hub (Book chapter 21) under the project lock: reads each admitted issue's role
// events, looks up each event's key, lists the project's agents, and reads the timelines that timelineReads names in one Paseo session,
// and makes or plans the one creation or message that hubPass gives. now is the pass time, host YADA's root directory and the host's
// PATH, on which a creation finds the project's tools, and prompts the directory of the role prompts. A creation first reads its start
// inputs (Book chapter 21) and starts in its issue's workspace, which it creates when Paseo lists none, and a message reads the inputs
// of its context. worktrees is Paseo's worktrees root, which names a workspace's directory in a dry run before Paseo creates it. items
// are the board read's issues with a card: an admitted issue that heldIssue holds gets no read. cache is the project's folder of the
// read cache (Book chapter 21, "The read cache"), which only a send pass uses.

// The identity of a start: HubCreation and HubMessage in src/hub-start.ts.
// The final state of the pass: its time, its results, and the creation that it built for its start, or null. message is present only
// when its start is a message.
export type HubState = HubPass & Readonly<{ now: string; creation: HubCreation | null; message?: HubMessage }>;
// The printed state of a hub-mode pass.
export type HubProject = Readonly<{
  phase: "Ready"; projectName: string; issues: readonly (HubIssueResult & Readonly<{ flow?: FlowReport }>)[]; reason?: string;
  audit?: AuditReport; archive?: Readonly<{ results: readonly ArchiveResult[]; reason?: string }>; cardArchive?: CardArchiveReport;
  activityMissing?: readonly ActivityMissing[];
}>;

export type HubInput = Readonly<{
  projectName: string; configuration: ProjectConfiguration; ready: ReadyState; now: string; host: GitHubAccess;
  paseo: PaseoOptions; github: GitHubConnection; mode: WriteMode; prompts?: URL; worktrees: string; items?: readonly BoardItem[]; cache?: string;
}>;
// What the pass read, for the flow (Book chapter 22): the role facts of each issue whose read succeeded, its comments from the same read
// (null when GitHub did not show each editor), the admission of each issue with a record (#330 C-3), the lookup of each event's key, the
// project's agents, the change key of each probed issue that has one, and the pass's branch list (Book chapter 19, "The branch list"),
// or the reason why it cannot be read. lookups is empty and agents null when the pass contacted no Paseo. keys is empty without a
// probe, and branches is empty when the pass reads no issue. hung names each
// listed role agent whose last tool call hung or whose permission request waited, by its agent ID (Book chapter 7, "A hung tool call").
// permissionWait decides a pending permission first, with no timeline read. Otherwise the pass reads the timeline of each agent that
// mayHang gives. A timeline that cannot be read names no hung call. activity names that agent instead: its activity evidence is
// missing, so the pass cannot tell a working tool call from a hung one (Book chapter 24).
export type HubReads = Readonly<{
  facts: Readonly<Record<number, RoleFacts>>; comments: Readonly<Record<number, readonly IssueComment[] | null>>; admissions?: Readonly<Record<number, Admission>>;
  lookups: HubFacts["lookups"]; agents: HubFacts["agents"];
  keys: Readonly<Record<number, ChangeKey>>; branches?: readonly BranchPull[] | string; hung: Readonly<Record<string, HungCall>>;
  activity?: Readonly<Record<string, ActivityMissing>>;
}>;
// An agent that may hang and whose timeline entries the pass could not read: its issue and role from its labels, its last activity
// time, and the read's reason.
export type ActivityMissing = Readonly<{ issue: number; role: string; agentId: string; since: string; reason: string }>;

// What the pass knows when it plans: the facts for hubPass, and the reads of the issues.
type HubKnown = Readonly<{ facts: HubFacts; read: Readonly<Record<number, RoleFacts>>; admissions: Readonly<Record<number, Admission>> }>;
// What the executor of a start gives: the outcome for hubPass, with the kept branch that it made, and whether the pass requested the
// creation or the message, or planned it in a dry run (named). A write of the workspace's preparation that fails comes before the
// request: the state then names no creation, as before. Or the refusal of a push, after which the pass plans again without the event.
type HubExecuted = Readonly<{ outcome: HubOutcome; kept?: string; named: boolean }> | Readonly<{ refusal: Readonly<{ branch: string; reason: string }> }>;

export async function hubDispatch(input: HubInput): Promise<HubState> {
  return (await hubRun(input)).state;
}

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

// The pass, and what it read: read, decide, execute. The reads give the facts (readIssues, readAgents). hubPass, the pure planner,
// decides the start, readStartFacts reads the facts of its start, and startPlan (src/hub-start.ts) plans it from them alone.
// executeStart makes its writes, or in a dry run plans them. start is the planned start, or null.
export async function hubRun(input: HubInput): Promise<Readonly<{ state: HubState; reads: HubReads; start: HubStartPlan | null }>> {
  const { configuration, now, paseo } = input;
  const dispatch = configuration.dispatch;
  if (!dispatch?.hub || !hasGitHubIdentity(dispatch)) throw new Error("Hub mode needs dispatch.hub and dispatch.githubApps or dispatch.githubLogin.");
  const issueReads = await readIssues(input);
  const { facts, events } = issueReads;
  const hung: Record<string, HungCall> = {};
  const activity: Record<string, ActivityMissing> = {};
  const reads = (shown: HubFacts): HubReads => ({
    facts: issueReads.read, comments: issueReads.comments, admissions: issueReads.admissions, lookups: shown.lookups, agents: shown.agents,
    keys: issueReads.keys, branches: issueReads.branches, hung, activity,
  });
  // The released state: a message's identity once the pass built it, and a creation's once the pass requested or planned it.
  const done = (state: HubPass, shown: HubFacts, start: HubStartPlan | null = null, named = false) => ({
    state: {
      ...state, now, creation: start?.type === "creation" && named ? start.identity : null, ...start?.type === "message" ? { message: start.identity } : {},
    },
    reads: reads(shown), start,
  });
  // Without an event the pass has nothing to look up, and contacts no Paseo.
  if (events.length === 0) return done(hubPass(facts), facts);

  let session: PaseoSession;
  try {
    session = await openPaseo(paseo);
  } catch (error) {
    const unreachable = { ...facts, agents: { reason: reasonOf(error) } };
    return done(hubPass(unreachable), unreachable);
  }
  try {
    let known: HubFacts = { ...facts, ...await readAgents(session, facts, events, now, hung, activity) };
    const issueFacts: HubKnown = { facts: known, read: issueReads.read, admissions: issueReads.admissions };
    const blocked: Record<string, string | Readonly<{ waits: string }>> = {};
    for (;;) {
      const read = await readStartFacts(input, session, { ...issueFacts, facts: known }, blocked);
      known = read.known;
      if ("state" in read) return done(read.state, known);
      // Decide: the pure start plan of the facts.
      const start = startPlan(read.facts);
      if (start.type === "invalid") return done(hubPass({ ...known, outcome: { type: "CreationInvalid", reason: start.reason } }), known);
      const executed = await executeStart(input, session, start, issueReads.keys);
      // A refused push holds only this event: it waits with the reason, the kept branch stays local, and the pass plans again without it.
      if ("refusal" in executed) {
        blocked[start.key] = { waits: `YADA cannot push the kept branch ${executed.refusal.branch}: ${executed.refusal.reason}` };
        known = { ...known, blocked };
        continue;
      }
      const state = hubPass({ ...known, ...executed.kept === undefined ? {} : { kept: executed.kept }, outcome: executed.outcome });
      return done(state, known, start, executed.named);
    }
  } finally {
    session.close();
  }
}

// Read: each admitted issue's role facts, comments, admission, and role events, the change keys of a send pass's read cache, and the
// branch list. A failed read fails only its issue: its events are unknown, and no event of it is started. A held issue gets no read.
async function readIssues(input: HubInput) {
  const { projectName, configuration, ready, now, github, mode } = input;
  const dispatch = configuration.dispatch!;
  const { repository } = configuration.github;
  const logins = eventLogins(configuration);
  const issues: HubIssueFacts[] = [];
  const read: Record<number, RoleFacts> = {};
  const comments: Record<number, readonly IssueComment[] | null> = {};
  const admissions: Record<number, Admission> = {};
  const held = new Map(ready.issues.map(({ issue }) => {
    const card = input.items?.find((item) => item.issue === issue);
    return [issue, card ? heldIssue(card, input.items!) : null];
  }));
  // A send pass with a cache folder probes the change keys of the issues that it reads and of their sub-issues in the board read, for
  // the flow's delivery reads, in one request per 100 issues, before their reads. A failed probe leaves every key unknown: each issue
  // gets a fresh read, and no file is written.
  const cache = mode === "send" ? input.cache : undefined;
  const probed = new Map<number, string>();
  for (const { issue, issueId } of ready.issues.filter(({ issue }) => held.get(issue) === null)) probed.set(issue, issueId);
  for (const parent of [...probed.keys()]) {
    for (const sub of input.items?.find((item) => item.issue === parent)?.subIssues ?? []) if (!probed.has(sub.number)) probed.set(sub.number, sub.id);
    for (const item of input.items ?? []) if (item.parent === parent && !probed.has(item.issue)) probed.set(item.issue, item.issueId);
  }
  const keys = cache === undefined ? new Map<number, ChangeKey | null>()
    : await readChangeKeys(github, repository, [...probed].map(([issue, issueId]) => ({ issue, issueId }))).catch(() => new Map<number, ChangeKey | null>());
  const flowKeys = Object.fromEntries([...keys].filter(([, key]) => key !== null)) as Record<number, ChangeKey>;
  // The branch list, read once for every issue that the pass reads. A list that cannot be read fails the read of each such issue.
  const branches: readonly BranchPull[] | string = probed.size === 0 ? []
    : await readBranchPullRequests(github, repository).catch((error: unknown) => reasonOf(error));
  // The issue's read from its file for an equal key and a read under 60 minutes old. Otherwise a fresh read, whose file holds the key
  // of this pass's probe, so that a change between the probe and the read changes the next key. A file that cannot be read or written
  // is a miss. A branch-matched pull request that the key does not hold gives a fresh read without a file.
  const readFacts = async (issue: number) => {
    if (typeof branches === "string") throw new Error(branches);
    const branched = branchPulls(branches, issue);
    const key = probedKey(keys.get(issue) ?? null, branched);
    if (cache === undefined || key === null) return readIssueFacts(github, repository, issue, branched);
    const hit = cachedRead(await readCache(cache, issue).catch(() => null), issue, key, now);
    if (hit) return hit;
    const fresh = await readIssueFacts(github, repository, issue, branched);
    await writeCache(cache, issue, cacheText(issue, key, now, fresh)).catch(() => {});
    return fresh;
  };
  for (const admitted of ready.issues) {
    const wait = held.get(admitted.issue)!;
    if (wait !== null) {
      issues.push({ issue: admitted.issue, held: wait });
      continue;
    }
    try {
      const { facts, comments: shown } = await readFacts(admitted.issue);
      read[admitted.issue] = facts;
      // The admission comes from YADA's record in the issue's comments, read again when the role facts do not show each editor. Without
      // a record, the issue is held and starts nothing: the flow writes the record in this pass.
      const trusted = shown ?? await readIssueComments(github, repository, admitted.issue);
      comments[admitted.issue] = trusted;
      const found = recordedAdmission(trusted, dispatch.agentLogin, { repository, issue: admitted.issue, parent: admitted.parent }, projectName);
      if (found === null) {
        issues.push({ issue: admitted.issue, held: admissionWait(admitted.issue) });
        continue;
      }
      admissions[admitted.issue] = found;
      const events = roleEvents(facts, logins, found.admittedAt);
      issues.push(typeof events === "string" ? { issue: admitted.issue, reason: events } : { issue: admitted.issue, events });
    } catch (error) {
      issues.push({ issue: admitted.issue, reason: reasonOf(error) });
    }
  }
  const facts: HubFacts = { projectName, repository, now, capacity: dispatch.capacity ?? 1, issues, lookups: {}, agents: null };
  return { facts, events: hubEvents(issues, repository), read, comments, admissions, keys: flowKeys, branches };
}

// Read: the lookup of each event's key, the project's agents, the hung calls and missing activity of each listed role agent, and the
// timelines that timelineReads names. hung and activity get each agent's entry. A pending permission comes first, and needs no
// timeline read (#686). Otherwise the pass reads the timeline of each agent that mayHang gives.
async function readAgents(
  session: PaseoSession, facts: HubFacts, events: ReturnType<typeof hubEvents>, now: string, hung: Record<string, HungCall>, activity: Record<string, ActivityMissing>,
): Promise<Pick<HubFacts, "lookups" | "agents" | "timelines">> {
  const { repository } = facts;
  const lookups: Record<string, HubLookup> = {};
  for (const { key } of events) lookups[key] = await session.readCreation(key).catch((error: unknown) => ({ reason: reasonOf(error) }));
  const agents = await session.listAgents({ "yada.project": repository }).catch((error: unknown) => ({ reason: reasonOf(error) }));
  if (Array.isArray(agents)) {
    for (const agent of agents.filter((item) => item.labels["yada.role"] !== undefined)) {
      const wait = permissionWait(agent, now);
      if (wait !== null) hung[agent.id] = wait;
      else if (mayHang(agent, now)) {
        let call: HungCall | null;
        try { call = hungToolCall(await session.readTimelineEntries(agent.id), now); }
        catch (error) {
          call = null;
          activity[agent.id] = { issue: Number(agent.labels["yada.issue"]), role: agent.labels["yada.role"]!, agentId: agent.id, since: agent.updatedAt, reason: reasonOf(error) };
        }
        if (call !== null) hung[agent.id] = call;
      }
    }
  }
  const timelines: Record<string, HubTimeline> = {};
  for (const agentId of timelineReads({ ...facts, lookups, agents })) {
    timelines[agentId] = await session.readAgentTimeline(agentId).catch((error: unknown) => ({ reason: reasonOf(error) }));
  }
  return { lookups, agents, timelines };
}

// Read the facts of the start: hubPass plans the start, and this shell reads the facts of its action, the same in a dry run and in a
// send pass. The context of the first message comes first. A read that fails sends nothing: the event stays pending for a later pass.
// An event whose brief's text is unknown stays pending with that reason, and a Reviewer whose head has a queued check without a run
// waits for it (#601): the pass plans again without it. A message in login mode reads the workspace listing for the worktree of the
// Bash guard. A creation then reads its prompt, the workspace listing, its start inputs (Book chapter 21), the head of its pull request,
// the earlier agent's work in a listed workspace, and the kept branches of its issue. A Documenter whose base lacks a merged pull
// request of its issue waits for a later pass. A creation that cannot be built reads no start input. state is the final state of a pass
// without a start.
async function readStartFacts(
  input: HubInput, session: PaseoSession, known: HubKnown, blocked: Record<string, string | Readonly<{ waits: string }>>,
): Promise<Readonly<{ known: HubFacts; state: HubPass }> | Readonly<{ known: HubFacts; facts: StartFacts }>> {
  const { projectName, configuration, ready } = input;
  const dispatch = configuration.dispatch!;
  const { repository } = configuration.github;
  const { read, admissions } = known;
  let facts: HubFacts = { ...known.facts, ...Object.keys(blocked).length === 0 ? {} : { blocked: { ...blocked } } };
  let planned = hubPass(facts);
  let first: FirstMessage | null = null;
  let head: Readonly<{ commit: string; branch: string | null }> | null = null;
  while (planned.actions.length > 0 && first === null) {
    const { issue, event, key, type } = planned.actions[0];
    let built: Awaited<ReturnType<typeof firstInputs>>;
    try {
      built = await firstInputs(input, read[issue], event, admissions[issue], type === "SendRoleMessage");
    } catch (error) {
      const outcome: HubOutcome = type === "SendRoleMessage" ? { type: "MessageFailed", reason: reasonOf(error), sent: false }
        : { type: "CreationFailed", reason: reasonOf(error), sent: false };
      return { known: facts, state: hubPass({ ...facts, outcome }) };
    }
    if (built.first instanceof Error || built.waits !== undefined) {
      blocked[key] = built.first instanceof Error ? built.first.message : { waits: built.waits! };
      facts = { ...facts, blocked: { ...blocked } };
      planned = hubPass(facts);
    } else {
      first = built.first as FirstMessage;
      head = built.head;
    }
  }
  const [action] = planned.actions;
  if (!action || first === null) return { known: facts, state: planned };
  const { issue, event, key } = action;
  if (action.type === "SendRoleMessage") {
    let guard: MessageFacts["guard"] = null;
    if (dispatch.githubLogin) {
      const workspaceId = issueWorkspace(configuration, issue).workspaceId;
      try {
        guard = { workspaceId, directory: (await session.listWorkspaces()).find((item) => item.id === workspaceId)?.directory ?? null };
      } catch (error) {
        guard = { workspaceId, directory: null, failure: reasonOf(error) };
      }
    }
    return { known: facts, facts: { type: "message", repository, issue, event, key, agentId: action.agentId, first, guard } };
  }
  const failed = (outcome: HubOutcome, kept?: string) => ({ known: facts, state: hubPass({ ...facts, ...kept === undefined ? {} : { kept }, outcome }) });
  const prompt = await readRolePrompt(projectName, event.role, roleMaxRuntime(dispatch, event.role), input.prompts);
  const workspace = issueWorkspace(configuration, issue);
  let listed: WorkspaceState | null;
  try {
    listed = (await session.listWorkspaces()).find((item) => item.id === workspace.workspaceId) ?? null;
  } catch (error) {
    return failed({ type: "CreationFailed", reason: reasonOf(error), sent: false });
  }
  if (prompt instanceof Error) return failed({ type: "CreationInvalid", reason: prompt.message });
  const choice = ready.issues.find((item) => item.issue === issue)?.agents?.[event.role];
  const start = {
    ...choice === undefined ? {} : { choice }, projectName, configuration, issue, event, prompt, root: input.host.root, path: input.host.path, first,
  };
  // A creation that cannot be built reads no start input.
  const invalid = roleCreation({ ...start, base: "0".repeat(40), workspace: { id: workspace.workspaceId, directory: listed?.directory ?? "" } });
  if (invalid instanceof Error) return failed({ type: "CreationInvalid", reason: invalid.message });
  let found: Awaited<ReturnType<typeof startInputs>>;
  try {
    found = await startInputs(input, read[issue], event);
  } catch (error) {
    return failed({ type: "CreationFailed", reason: reasonOf(error), sent: false });
  }
  if ("waits" in found) return failed({ type: "CreationWaits", reason: found.waits });
  const commit = startCommit(event);
  let kept: string | undefined;
  let keep: string | null = null;
  let directory: string;
  let branches: string[];
  try {
    if (commit.kind === "head") await fetchPullHead(dispatch.checkout, commit.pullRequest);
    if (listed !== null) {
      if (listed.directory === null) throw new Error(`Paseo lists the workspace ${listed.id} of issue #${issue} without a directory.`);
      directory = listed.directory;
      keep = await keptCommit(directory, issue, head?.branch ?? undefined);
      if (keep !== null) kept = keptBranch(issue, keep);
    } else {
      directory = worktreePath(input.worktrees, await readRepositoryRoot(dispatch.checkout), workspace.branchName);
    }
    branches = [...new Set([...await keptBranches(dispatch.checkout, issue), ...kept === undefined ? [] : [kept]])];
  } catch (error) {
    return failed({ type: "CreationFailed", reason: reasonOf(error), sent: false }, kept);
  }
  return {
    known: facts,
    facts: {
      type: "creation", key, ...start, base: found.base, workspace, title: workspaceTitle(projectName, read[issue].issue), listed: listed !== null, directory, keep,
      ...kept === undefined ? {} : { kept }, branches, head: commit.kind === "head" ? head : null,
    },
  };
}

// Execute: the writes of the planned start, or in a dry run their plan. A message: a refused guard sends nothing in each mode. In login
// mode the living agent's next turn also runs with the Bash guard, so a send pass writes it into the issue's worktree first, also when
// an earlier start wrote it, so a removed or changed hook comes back (Book chapter 17, "The Bash guard"). A creation: the issue's
// workspace, the listed one or a new one with its derived ID and key, its title, the earlier agent's work kept on its kept branch, the
// push of each kept branch of the issue with its notice on the issue, and the worktree on the commit that the step needs, with the Bash
// guard in login mode, then the creation's request. When GitHub refuses a push, the pass posts the refusal notice instead of the links,
// keeps the worktree where it is, and gives the refusal. Any other failed write fails the start before its request, and the event stays
// pending: a later pass finds the workspace, keeps the same work on the same branch, pushes again, finds the notice, or repeats its
// keyed creation. A dry run writes none of them and plans the notices.
async function executeStart(
  input: HubInput, session: PaseoSession, start: Exclude<HubStartPlan, { type: "invalid" }>, keys: Readonly<Record<number, ChangeKey>>,
): Promise<HubExecuted> {
  const { configuration, ready, host, github, mode } = input;
  const dispatch = configuration.dispatch!;
  const { repository } = configuration.github;
  const issue = start.identity.issue;
  const guard = (at: string) => installWorktreeFile(at, hookSettingsPath, `${JSON.stringify(hookSettings(host.root, process.execPath), null, 2)}\n`);
  if (start.type === "message") {
    if (start.refused !== undefined) return { outcome: { type: "MessageFailed", reason: start.refused, sent: false }, named: true };
    if (mode === "plan") return { outcome: { type: "MessagePlanned" }, named: true };
    if (start.guard !== undefined) {
      try {
        await guard(start.guard);
      } catch (error) {
        return { outcome: { type: "MessageFailed", reason: reasonOf(error), sent: false }, named: true };
      }
    }
    try {
      const { accepted, error } = await session.sendAgentMessage(start.message);
      return { outcome: { type: "MessageAnswered", accepted, error }, named: true };
    } catch (error) {
      return { outcome: { type: "MessageFailed", reason: reasonOf(error), sent: !(error instanceof PaseoRequestError) || error.sent }, named: true };
    }
  }
  const { workspace, keep, kept, branches } = start;
  let directory = start.directory;
  const outcome = (result: HubOutcome, named: boolean): HubExecuted => ({ outcome: result, ...kept === undefined ? {} : { kept }, named });
  let refusal: Readonly<{ branch: string; reason: string }> | null = null;
  try {
    if (mode === "send") {
      if (!start.listed) {
        const created = await session.createWorkspace(workspace);
        if (created.workspace?.directory == null) throw new Error(`Paseo did not create the workspace ${workspace.workspaceId} of issue #${issue}: ${created.error}`);
        directory = created.workspace.directory;
      }
      const titled = await session.setWorkspaceTitle(workspace.workspaceId, start.title);
      if (!titled.accepted) throw new Error(`Paseo did not set the title of the workspace ${workspace.workspaceId}: ${titled.error}`);
      if (keep !== null) await keepWork(directory, keep, kept!);
      for (const branch of branches) {
        try {
          await pushBranch(dispatch.checkout, branch);
        } catch (error) {
          refusal = { branch, reason: redact(reasonOf(error)) };
          break;
        }
      }
    }
    const subjectId = ready.issues.find((item) => item.issue === issue)!.issueId;
    const notices = refusal === null
      ? branches.map((branch) => ({ id: keptNoticeId(repository, issue, branch), body: keptNoticeBody({ repository, issue, branch }) }))
      : [{ id: keptPushNoticeId(repository, issue, refusal.branch), body: keptPushNoticeBody({ repository, issue, owner: configuration.owner, ...refusal }) }];
    if (notices.length > 0) {
      const posts = notices.map((notice) => ({ issue, subjectId, field: "notice" as const, ...notice, url: null }));
      const cache = mode === "send" ? input.cache : undefined;
      const posting = await runPosts(dispatch.agentLogin, repository, posts, github, mode, cache === undefined ? undefined : { folder: cache, keys });
      const refused = posting.results.find(({ result }) => result.result === "failed");
      if (refused) throw new Error(`YADA did not post the notice of a kept branch on issue #${issue}: ${refused.result.reason}`);
    }
    if (mode === "send" && refusal === null) {
      await checkoutCommit(directory, start.checkout.commit, start.checkout.branch);
      // In login mode the agent's Claude Code gets the Bash guard as its local settings (Book chapter 17, "The Bash guard").
      if (dispatch.githubLogin) await guard(directory);
    }
  } catch (error) {
    return outcome({ type: "CreationFailed", reason: reasonOf(error), sent: false }, false);
  }
  if (refusal !== null) return { refusal };
  if (mode === "plan") return outcome({ type: "CreationPlanned" }, true);
  try {
    const { receipt, error } = await session.createAgent(startCreation(start, directory));
    return outcome({ type: "CreationAnswered", receipt, error }, true);
  } catch (error) {
    // Only the adapter can tell whether the request left. Anything else might have sent it.
    return outcome({ type: "CreationFailed", reason: reasonOf(error), sent: !(error instanceof PaseoRequestError) || error.sent }, true);
  }
}

// The start inputs of a creation after its first message's context, read in this order: the folder of each listed tool on the host's
// PATH, origin/<baseBranch> fetched right now and its commit, and for a Documenter whether that base contains each merged pull request
// of its issue. A missing tool fails, and a Documenter's base without a merged pull request waits.
async function startInputs(input: HubInput, facts: RoleFacts, event: RoleEvent) {
  const { checkout, baseBranch, tools } = input.configuration.dispatch!;
  await findCommands(tools ?? [], input.host.path);
  await fetchOrigin(checkout, baseBranch);
  const base = await readOriginCommit(checkout, baseBranch);
  if (event.role === "Documenter") {
    for (const pr of facts.pullRequests) {
      if (pr.merged?.base === baseBranch && !await containsCommit(checkout, pr.merged.commit, base)) {
        return { waits: `The base commit ${base} does not contain the merged PR ${pr.url} yet.` };
      }
    }
  }
  return { base };
}

// The context of a first message or a message (Book chapter 18) from the issue's role facts and admission of this pass, read in this
// order: the history of the sub-issue whose description the brief names, when it needs one, and the head of the event's pull request for the Reviewer and the
// Fixer's first message: its commit, which their creation also puts the worktree on, and its branch, on which the worktree starts. For a
// Reviewer of a head on a branch of the repository, and a project that watches a check, also the head's checks: waits gives the cause
// while a watched check is queued without a run (#601), or otherwise has no result on the head (#606). A head that GitHub shows DIRTY
// gets no check run, so its Reviewer starts without the hold, and its conflict gate hands the pull request to the Fixer (#743).
async function firstInputs(input: HubInput, facts: RoleFacts, event: RoleEvent, admitted: Admission, message: boolean) {
  const { configuration, github } = input;
  const { repository } = configuration.github;
  const dispatch = configuration.dispatch!;
  const logins = eventLogins(configuration);
  const needed = briefIssue({ event, facts, logins, message });
  const history = needed === null ? null : await readIssue(github, repository, needed);
  const head = !message && event.item.type === "pull_request" && (event.role === "Reviewer" || event.role === "Fixer")
    ? await readPullHead(github, repository, event.item.number) : null;
  const first = firstMessage({ event, facts, logins, agentLogin: dispatch.agentLogin, record: admitted.record, history, head: head?.commit ?? null, message });
  // The merge settings that the flow uses too.
  const merge = mergeSettings(dispatch, input.projectName);
  const watched = watchedChecks(merge);
  if (first instanceof Error || head === null || head.branch === null || event.role !== "Reviewer" || Object.keys(watched).length === 0
    || head.mergeState === "DIRTY") return { first, head };
  const read = await readHeadChecks(github, repository, head.commit, watched);
  const queued = queuedCheck({ ...read, branch: head.branch }, merge);
  if (queued !== null) return { first, head, waits: `${queued.name} for head ${head.commit} is queued since ${queued.since}.` };
  const unfinished = unfinishedCheck(read.checks, merge);
  return { first, head, ...unfinished === null ? {} : { waits: `${unfinished} for head ${head.commit} has no result yet.` } };
}

// The printed state of the pass: Ready with each admitted issue's events, and the pass's failure reason when it has one. The flow adds
// each issue's flow field (Book chapter 22).
export function reportHub(ready: ReadyState, state: HubState): HubProject {
  return { phase: "Ready", projectName: ready.projectName, issues: state.issues, ...state.reason === undefined ? {} : { reason: state.reason } };
}

// The printed state with each agent whose activity evidence is missing, in agent ID order, when the pass found one.
export function reportActivity(project: HubProject, reads: Pick<HubReads, "activity">): HubProject {
  const missing = Object.values(reads.activity ?? {}).sort((a, b) => a.agentId.localeCompare(b.agentId));
  return missing.length === 0 ? project : { ...project, activityMissing: missing };
}
