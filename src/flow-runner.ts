import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { admissionWait, recordedAdmission } from "./admission.ts";
import type { Admission } from "./admission.ts";
import type { BoardResult, CardPosition, ProjectionState } from "./board.ts";
import { runColumns } from "./board-runner.ts";
import type { CloseState } from "./close.ts";
import { runCloses } from "./close-runner.ts";
import { runPosts } from "./comment-runner.ts";
import { identityReason } from "./comments.ts";
import type { Post, PostingState, PostResult, Thread } from "./comments.ts";
import { callDecisions, DecisionsError } from "./decisions.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import { plannedWrites } from "./flow-plan.ts";
import { branchPulls, roleEvents } from "./events.ts";
import type { RoleEvent } from "./events.ts";
import { approvedRoles, blockerProgress, flowCards, flowStep, followedBlocker, mergeSettings, planLabel, runState, specLabel, stackStop, watchedChecks } from "./flow.ts";
import type { BlockerProgress, ChangedFiles, FlowFacts, FlowStep, MergeSettings, Route, RunState } from "./flow.ts";
import { loadGates } from "./gate-runner.ts";
import { changedFiles, fetchOrigin } from "./git.ts";
import {
  addComment, addLabel, closePullRequest, createLabeledIssue, dispatchWorkflow, listIssuesCreatedBy, mergePullRequest, pushEmptyCommit, readIssue, retargetPullRequest, readIssueComments, readIssueState, readLabelEvents,
  readReviewThreads, readSubtaskPullRequests, readSubIssues, readViewer, readWorkflowRuns, removeBlockedBy, removeLabel, updateIssueBody, updateIssueTitle,
} from "./github.ts";
import type { CreatedIssue, GitHubConnection, IssueComment, IssueState, LabelEvent, ReviewThread, SubtaskPull, WorkflowRun } from "./github.ts";
import { eventLogins, hasGitHubIdentity } from "./github-login.ts";
import { hookFailure, runHookCommand } from "./hook-runner.ts";
import type { HookRunner } from "./hook-runner.ts";
import type { HubProject, HubReads, HubState } from "./hub-runner.ts";
import { waits } from "./judging.ts";
import type { DecisionsConnection } from "./judging-runner.ts";
import { judgmentBody, normalizeAnswers } from "./judgment.ts";
import { askingComment, questionId } from "./questions.ts";
import type { QuestionKind } from "./questions.ts";
import { cachedPulls, probedKey, pullsText, readCache, writeCache } from "./read-cache.ts";
import { derivedAgentId, ownedBody } from "./request.ts";
import { eventKey } from "./role-start.ts";
import type { HungCall } from "./run-end.ts";
import { splitCommentId } from "./split.ts";
import type { SplitEntry, SplitState, SplitWrite } from "./split.ts";
import { runSplits } from "./split-runner.ts";
import { declaredGates } from "./startup.ts";
import type { BoardItem, ProjectConfiguration, ReadyState } from "./startup.ts";

// Runs the flow of hub mode (Book chapter 22) under the project lock, after the hub pass: takes each admitted issue's comments from the
// hub pass's read and its label events from the board read, or reads them when they are unknown, takes its admission from the hub pass
// or from its record in those comments, reads the subtask pull requests, issue states, and issues of YADA that a delivery needs, and
// the sub-issue descriptions that a brief needs, takes flowStep's one write for each, and makes it. A label, the one Decisions API call
// of the pass, a backlog issue of the P2 triage, and a merge are made here. Then the comment stage posts the comments of admission records, the commands, questions, judgment comments, P2 triage comments, and closure comments, each after a fresh comment read, the
// close stage closes sub-issues and issues as completed, the split stage makes the sub-issues, and the board stage moves the cards. A dry
// run plans every write.

// What the flow did for one issue. write is null when the issue has no write in this pass, with the reason. id is the ID of a comment of
// the admission record, the command's key, the
// label, the question's ID, the judgment's ID, the split comment's ID, the merged pull request's URL or the URL of the pull request that got an empty commit, the closed, retitled, or described
// issue as #n, the sub-issue that a removed blocked-by relation blocked as #n,
// the closure comment's ID, the retired sub-issue's notice ID while its close awaits the notice, a blocker notice's ID, a backlog issue's #<pull request>/p2-<hash>,
// or the head of a P2 triage comment, or the URL of the pull request whose head got a dispatch of the project gate workflow, or the ID of a hook's run record. result is absent for an issue that waits. queued is a judgment that waits for a later pass, because
// the pass makes one Decisions API call. pending is a merge that GitHub already has in progress. writes are the split stage's writes. failed makes the command exit with status 1.
export type FlowReport = Readonly<{
  write: "admission" | "command" | "label" | "question" | "judgment" | "children" | "merge" | "close" | "closure" | "notice" | "retitle" | "describe" | "unblock" | "issue"
    | "triage" | "rerun" | "dispatch" | "retarget" | "hook" | null;
  id?: string;
  kind?: QuestionKind;
  result?: "posted" | "exists" | "added" | "removed" | "planned" | "queued" | "failed" | "done" | "merged" | "pending" | "closed" | "skipped" | "created";
  url?: string | null;
  reason?: string;
  writes?: readonly SplitWrite[];
}>;
// step is the issue's flow step, or null when its facts could not be read.
export type FlowIssue = Readonly<{ issue: number; step: FlowStep | null; report: FlowReport }>;
// A card move of the board stage: the card's issue, an admitted issue or one of its sub-issues, the card, and its result.
export type FlowMove = Readonly<{ issue: number; itemId: string; board: BoardResult }>;
// approved names each admitted issue's roles whose approval counts, for the archive of their living agents (Book chapter 21). hung names
// each agent whose tool call hung once the failed question of its run exists or this pass posted or planned it, for its archive. stopped
// names the agent of each stacked sub-issue's newest Worker run that waits, runs, or idles once its closed-stack question exists or this
// pass posted or planned it, for its archive (#698 C-3).
export type FlowState = Readonly<{
  now: string; issues: readonly FlowIssue[]; posting: PostingState | null; closing?: CloseState | null; splitting?: SplitState | null;
  moves?: readonly FlowMove[]; approved?: readonly Readonly<{ issue: number; role: "Product" | "Architect" }>[]; hung?: readonly string[];
  stopped?: readonly string[];
}>;

// The YADA source. The key file must not be inside it.
const sourceRoot = fileURLToPath(new URL("..", import.meta.url));

// items are the board read's issues with a card, for the sub-issues, their cards, and their states, and order is the board read's card
// order. cache is the project's folder of the read cache (Book chapter 21, "The read cache"), whose pulls files only a send pass uses.
// hooks runs the command of a project hook, runHookCommand unless a test gives another effect. projects is the folder of the packs,
// projects/ of the YADA source unless a test gives another one: the pass loads the declared gates of the project from its pack there
// (Book chapter 22, "Gates").
export async function hubFlow(input: Readonly<{
  configuration: ProjectConfiguration; ready: ReadyState; hub: HubState; reads: HubReads; github: GitHubConnection;
  decisions: DecisionsConnection; mode: WriteMode; items?: readonly BoardItem[]; order?: readonly string[]; cache?: string; hooks?: HookRunner;
  projects?: string;
}>): Promise<FlowState> {
  const { configuration, ready, hub, reads, github, decisions, mode } = input;
  const items = input.items ?? [];
  const order = input.order ?? [];
  const dispatch = configuration.dispatch;
  if (!dispatch?.hub || !hasGitHubIdentity(dispatch) || !dispatch.approvalRule) {
    throw new Error("The flow needs dispatch.hub, dispatch.githubApps or dispatch.githubLogin, and dispatch.approvalRule.");
  }
  const { repository } = configuration.github;
  const { now } = hub;
  const logins = eventLogins(configuration);
  const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
  // The merge settings that the hub pass uses too.
  // The declared gates of the project, each one loaded from its pack once per pass by the one loader (Book chapter 22, "Gates"). A module
  // that does not load gives a gate that fails closed.
  const settings = mergeSettings(dispatch, ready.projectName);
  const gates = await loadGates(input.projects ?? join(sourceRoot, "projects"), ready.projectName, declaredGates(dispatch), dispatch.humanMerge === true);
  const merge: MergeSettings = { ...settings, ...gates.length > 0 ? { gates } : {} };
  const runHook = input.hooks ?? runHookCommand;
  // The checks whose queued run the flow watches (#601): each required check from a named app, other than Paseo review.
  const watched = watchedChecks(merge);

  // Each issue's subtask pull requests and state, read at most once per pass for every issue that asks for them. A failed read fails
  // each issue that asks for it in this pass. The pull requests come from the issue's pulls file when the hub pass's probe gave its key,
  // the file has the same key, is under 60 minutes old, and holds no open pull request. Otherwise a fresh read writes the file with the
  // key. Each read takes the issue's branch-matched pull requests from the hub pass's branch list, and one that the key does not hold
  // gives a fresh read without a file. A branch list that cannot be read fails each read. The state comes from the board read when it
  // lists the issue. A dry run uses no file.
  const cache = mode === "send" ? input.cache : undefined;
  const pullReads = new Map<number, Promise<SubtaskPull[]>>();
  const stateReads = new Map<number, Promise<IssueState>>();
  const pullsOf = (issue: number) => {
    let found = pullReads.get(issue);
    if (found === undefined) {
      found = (async () => {
        const branches = reads.branches ?? [];
        if (typeof branches === "string") throw new Error(branches);
        const branched = branchPulls(branches, issue);
        const key = probedKey(reads.keys?.[issue] ?? null, branched);
        if (cache === undefined || key === null) return readSubtaskPullRequests(github, repository, issue, branched, watched);
        const hit = cachedPulls(await readCache(cache, issue, "pulls").catch(() => null), issue, key, now);
        if (hit) return hit;
        const fresh = await readSubtaskPullRequests(github, repository, issue, branched, watched);
        await writeCache(cache, issue, pullsText(issue, key, now, fresh), "pulls").catch(() => {});
        return fresh;
      })();
      pullReads.set(issue, found);
    }
    return found;
  };
  const stateOf = (issue: number) => {
    let found = stateReads.get(issue);
    if (found === undefined) {
      const card = items.find((item) => item.issue === issue);
      found = card ? Promise.resolve({ id: card.issueId, state: card.state, stateReason: card.stateReason }) : readIssueState(github, repository, issue);
      stateReads.set(issue, found);
    }
    return found;
  };

  // The changes of origin/<baseBranch> since each base commit that a drift check asks for (Book chapter 22, "The drift check"), after one
  // fetch of origin/<baseBranch> in dispatch.checkout per pass. A failed fetch fails the reads of each issue that asks for changes.
  let fetched: Promise<void> | undefined;
  const changeReads = new Map<string, Promise<ChangedFiles>>();
  const changesSince = (base: string) => {
    let found = changeReads.get(base);
    if (found === undefined) {
      fetched ??= fetchOrigin(dispatch.checkout, dispatch.baseBranch);
      found = fetched.then(() => changedFiles(dispatch.checkout, base, dispatch.baseBranch));
      changeReads.set(base, found);
    }
    return found;
  };

  // The runs of a workflow that a gate declared, which the agent login started in the last 30 days, read at most once per pass
  // for every issue whose step asks for them (Book chapter 22, "Gates"). A failed read gives its reason, and those issues wait.
  const workflowReads = new Map<string, Promise<readonly WorkflowRun[] | Readonly<{ reason: string }>>>();
  const workflowRunsOf = (workflow: string) => {
    let found = workflowReads.get(workflow);
    if (found === undefined) {
      const since = new Date(Date.parse(now) - 30 * 24 * 60 * 60_000).toISOString().slice(0, 10);
      found = readWorkflowRuns(github, repository, workflow, dispatch.agentLogin, since).catch((error: unknown) => ({ reason: reason(error) }));
      workflowReads.set(workflow, found);
    }
    return found;
  };

  // Each admitted issue's admission (#330 C-3): the hub pass's, or else from its record in the comments of the hub pass's read.
  const admissionOf = (issue: number, parent: number | null, comments: readonly IssueComment[] | null | undefined): Admission | null =>
    reads.admissions?.[issue] ?? (comments ? recordedAdmission(comments, dispatch.agentLogin, { repository, issue, parent }, ready.projectName) : null);
  // The state of each event's run. This pass created the event's agent or sent its message, or a timeline shows its message to a living
  // agent. A pending event with a reason did not start: its brief's text is unknown. An event that joins a round has the run and the
  // result of its round's first event (Book chapter 19, "The key"). The run of an agent whose tool call hung has ended, and hung gives
  // that agent with its key: a living agent's newest event is its run.
  const runsOf = (issue: number, events: readonly RoleEvent[]) => {
    const shown = hub.issues.find((result) => result.issue === issue);
    const started = new Map(shown && "events" in shown ? shown.events.map((event) => [event.eventId, event]) : []);
    const runs: Record<string, RunState> = {};
    const agentIds: Record<string, string> = {};
    const hungRuns = new Map<string, Readonly<{ key: string; call: HungCall }>>();
    for (const event of events) {
      const key = eventKey(repository, event);
      const start = started.get(event.keyId ?? event.id);
      const created = start?.start === "created" || start?.start === "sent";
      if (start?.start === "pending" && start.reason !== undefined) {
        runs[event.id] = { failed: start.reason };
        continue;
      }
      const delivered = start?.start === "delivered" ? start.agentId : undefined;
      agentIds[event.id] = delivered ?? derivedAgentId(key);
      const call = created ? undefined : reads.hung?.[delivered ?? derivedAgentId(key)];
      if (call !== undefined) hungRuns.set(delivered ?? derivedAgentId(key), { key, call });
      runs[event.id] = call !== undefined ? "ended" : runState(reads.lookups[key], reads.agents, derivedAgentId(key), now, created, delivered);
    }
    return { runs, hungRuns, agentIds };
  };
  // Each admitted issue's admission time, role events, the state of each event's run, and role facts, before the step of any issue: for
  // the first @worker that a parent posts on its sub-issue, and for the readiness of a sub-issue's blocker (#698 R-2). An issue without
  // its record has none.
  const admittedFacts: Record<number, NonNullable<FlowFacts["admitted"]>[number]> = {};
  for (const admitted of ready.issues) {
    const known = reads.facts[admitted.issue];
    const found = admissionOf(admitted.issue, admitted.parent, reads.comments[admitted.issue]);
    const events = known && found ? roleEvents(known, logins, found.admittedAt) : null;
    if (found && events !== null && typeof events !== "string") {
      admittedFacts[admitted.issue] = { admittedAt: found.admittedAt, events, runs: runsOf(admitted.issue, events).runs, facts: known };
    }
  }

  // Each issue's facts and its step. A failed read leaves the issue without a write. Each admitted issue comes after the admitted issues
  // that block it, so that the progress of each open, followed blocker is settled before the step of each issue that it blocks (#697
  // C-5). The reports keep the board's order.
  const issues: { issue: number; facts: FlowFacts | null; step: FlowStep | null; report: FlowReport | null }[] = [];
  const hung = new Map<number, readonly Readonly<{ agentId: string; key: string }>[]>();
  const agents = new Map<number, Readonly<Record<string, string>>>();
  const followed = (issue: number) => (items.find((item) => item.issue === issue)?.blockedBy ?? []).filter((blocker) => followedBlocker(blocker, items));
  const blocking = new Set(ready.issues.flatMap((admitted) => followed(admitted.issue).map((blocker) => blocker.number)));
  const progress = new Map<number, BlockerProgress>();
  for (const admitted of settleOrder(ready.issues, followed)) {
    const known = reads.facts[admitted.issue];
    const shown = hub.issues.find((result) => result.issue === admitted.issue);
    // The hub pass reports why it has no role facts of the issue, such as a held issue's wait.
    if (!known) {
      issues.push({ issue: admitted.issue, facts: null, step: null, report: { write: null, reason: (shown as { reason: string }).reason } });
      continue;
    }
    // The comments of the hub pass's read, and the label events and current labels of the board read. The flow reads them only when
    // they are unknown, or when the board read misses the event that added a gate label of the issue: GitHub can give a large board
    // read old label events with current labels (#488). Unknown current labels approve nothing.
    let comments: readonly IssueComment[];
    let labels: readonly LabelEvent[];
    let issueLabels: readonly string[] | null;
    const item = items.find((candidate) => candidate.issue === admitted.issue);
    try {
      comments = reads.comments[admitted.issue] ?? await readIssueComments(github, repository, admitted.issue);
      if (item?.labelChanges && item.labels !== null && !missesGateEvent(item.labelChanges, item.labels)) ({ labelChanges: labels, labels: issueLabels } = item);
      else ({ events: labels, labels: issueLabels } = await readLabelEvents(github, repository, admitted.issue));
    } catch (error) {
      issues.push({ issue: admitted.issue, facts: null, step: null, report: { write: null, result: "failed", reason: reason(error) } });
      continue;
    }
    // The admission comes from the record. An issue without one has the pass time and no events: its step is the record's next comment.
    const found = admissionOf(admitted.issue, admitted.parent, comments);
    const events = found === null ? [] : roleEvents(known, logins, found.admittedAt);
    if (typeof events === "string") {
      issues.push({ issue: admitted.issue, facts: null, step: null, report: { write: null, reason: events } });
      continue;
    }
    const { runs, hungRuns, agentIds } = runsOf(admitted.issue, events);
    hung.set(admitted.issue, [...hungRuns].map(([agentId, { key }]) => ({ agentId, key })));
    agents.set(admitted.issue, agentIds);
    // The route of the record's labels: Product runs when it is the first step, and the Architect unless the issue skips it.
    const route: Route = found === null ? { reason: admissionWait(admitted.issue) } : found.reason !== undefined ? { reason: found.reason }
      : { product: found.step === "Product", architect: found.step === "Architect" || (found.step === "Product" && !found.skipsArchitect) };
    // The progress of each followed blocker that this pass settled.
    const blockers = Object.fromEntries(followed(admitted.issue).flatMap((blocker) => {
      const known = progress.get(blocker.number);
      return known ? [[blocker.number, known]] : [];
    }));
    let facts: FlowFacts = {
      project: ready.projectName, repository, issue: admitted.issue, admittedAt: found?.admittedAt ?? now, route, owner: configuration.owner, logins, agentLogin: dispatch.agentLogin,
      ...configuration.answerLogin === undefined ? {} : { answerLogin: configuration.answerLogin }, rule: dispatch.approvalRule,
      facts: known, events, runs, comments, labels, issueLabels, now, items, merge, admitted: admittedFacts,
      ...hungRuns.size === 0 ? {} : { hung: Object.fromEntries([...hungRuns.values()].map(({ key, call }) => [key, call])) },
      ...Object.keys(blockers).length === 0 ? {} : { blockers }, baseBranch: dispatch.baseBranch,
    };
    let step = flowStep(facts);
    // A delivery first asks for the subtask pull requests and the issue states that it needs, a P2 triage for the issues that YADA
    // created, a command's brief for a sub-issue's newest description by YADA, and two or more
    // due starts for the board's card order, which comes from the board read. Each read is made once. A failed read leaves the issue
    // without a write.
    const pulls: Record<number, SubtaskPull[]> = {};
    const states: Record<number, IssueState> = {};
    let filed: CreatedIssue[] | undefined;
    let cards: readonly string[] | undefined;
    const owned: Record<number, NonNullable<FlowFacts["owned"]>[number]> = {};
    const cardReads: Record<number, Pick<BoardItem, "subIssues">> = {};
    const changes: Record<string, ChangedFiles> = {};
    const runsRead: Record<string, readonly WorkflowRun[] | Readonly<{ reason: string }>> = {};
    const threads: Record<number, readonly ReviewThread[] | Readonly<{ reason: string }>> = {};
    let failed: string | null = null;
    while ("reads" in step) {
      const { reads: due } = step;
      const missing = {
        pulls: due.pulls.filter((issue) => !pulls[issue]), states: due.states.filter((issue) => !states[issue]), issues: due.issues && !filed,
        order: due.order && !cards, owned: (due.owned ?? []).filter((issue) => !owned[issue]),
        cards: (due.cards ?? []).filter((issue) => !(issue in cardReads)), changes: (due.changes ?? []).filter((base) => !(base in changes)),
        workflowRuns: (due.workflowRuns ?? []).filter((workflow) => !(workflow in runsRead)), threads: (due.threads ?? []).filter((pr) => !(pr in threads)),
      };
      if (missing.pulls.length === 0 && missing.states.length === 0 && !missing.issues && !missing.order && missing.owned.length === 0
        && missing.cards.length === 0 && missing.changes.length === 0 && missing.workflowRuns.length === 0 && missing.threads.length === 0) {
        throw new Error(`The flow of issue ${admitted.issue} asked for its reads twice.`);
      }
      try {
        for (const issue of missing.pulls) pulls[issue] = await pullsOf(issue);
        for (const issue of missing.states) states[issue] = await stateOf(issue);
        // The issues of the author app, which the configuration check makes the agent login with [bot].
        if (missing.issues) filed = await listIssuesCreatedBy(github, repository, logins.author);
        if (missing.order) cards = order;
        for (const issue of missing.owned) owned[issue] = ownedBody(await readIssue(github, repository, issue), dispatch.agentLogin);
        // The sub-issues of a predecessor's issue that the board read gives without them or without a card (#391).
        for (const issue of missing.cards) cardReads[issue] = { subIssues: await readSubIssues(github, repository, issue) };
        for (const base of missing.changes) changes[base] = await changesSince(base);
        for (const workflow of missing.workflowRuns) runsRead[workflow] = await workflowRunsOf(workflow);
        // The review threads of a pull request that a gate declared (Book chapter 22, "Gates"). A failed read gives its
        // reason, and the issue waits.
        for (const pr of missing.threads) threads[pr] = await readReviewThreads(github, repository, pr).catch((error: unknown) => ({ reason: reason(error) }));
      } catch (error) {
        failed = reason(error);
        break;
      }
      facts = {
        ...facts, pulls, states, ...filed ? { filed } : {}, ...cards ? { order: cards } : {}, ...Object.keys(owned).length > 0 ? { owned } : {},
        ...Object.keys(cardReads).length > 0 ? { cards: cardReads } : {}, ...Object.keys(changes).length > 0 ? { changes } : {},
        ...Object.keys(runsRead).length > 0 ? { workflowRuns: runsRead } : {}, ...Object.keys(threads).length > 0 ? { threads } : {},
      };
      step = flowStep(facts);
    }
    if (failed !== null) {
      issues.push({ issue: admitted.issue, facts: null, step: null, report: { write: null, result: "failed", reason: failed } });
      continue;
    }
    // The issue's progress as a blocker, after the pull request reads that it needs. A failed read leaves it without progress.
    if (blocking.has(admitted.issue)) {
      const read = { ...pulls };
      try {
        let found = blockerProgress(facts);
        while ("reads" in found) {
          const missing = found.reads.pulls.filter((issue) => !read[issue]);
          if (missing.length === 0) throw new Error(`The progress of issue ${admitted.issue} asked for its reads twice.`);
          for (const issue of missing) read[issue] = await pullsOf(issue);
          found = blockerProgress({ ...facts, pulls: read });
        }
        progress.set(admitted.issue, found);
      } catch {
        // No progress: the issues that it blocks wait for it.
      }
    }
    issues.push({ issue: admitted.issue, facts, step, report: "waits" in step ? { write: null, reason: step.waits } : null });
  }
  const position = new Map(ready.issues.map((admitted, index) => [admitted.issue, index]));
  issues.sort((a, b) => position.get(a.issue)! - position.get(b.issue)!);

  // The label writes and the one Decisions API call, after a check that GH_TOKEN acts as the agent login. Their records count only
  // under that login.
  let identity: string | null | undefined;
  const identify = async () => {
    if (identity === undefined) {
      try {
        identity = identityReason(await readViewer(github), dispatch.agentLogin);
      } catch (error) {
        identity = reason(error);
      }
    }
    return identity;
  };
  const options = {
    url: decisions.url, keyFile: dispatch.decisionsKeyFile, protectedRoots: [dispatch.checkout, sourceRoot, process.cwd()],
    fetch: decisions.fetch, sleep: decisions.sleep,
  };
  const subjects = new Map(ready.issues.map((issue) => [issue.issue, issue.issueId]));
  const posts: Post[] = [];
  // A post on the issue, or with on, on one of its pull requests or sub-issues.
  const post = (issue: number, field: Post["field"], id: string, body: string, kind?: QuestionKind, on?: Readonly<{ thread: Thread; id: string }>) =>
    posts.push({
      issue, subjectId: on?.id ?? subjects.get(issue)!, field, id, body, url: null, ...kind === undefined ? {} : { kind },
      ...on === undefined ? {} : { thread: on.thread },
    });
  // The issues to close, with the admitted issue whose write each one is, and the parents whose sub-issues the split stage makes. A
  // retired sub-issue closes as not planned once its notice is posted or exists.
  const closes: { issue: number; issueId: string; owner: number; reason?: "NOT_PLANNED" }[] = [];
  const retired: { issue: number; issueId: string; owner: number }[] = [];
  // The pull requests of runs on an earlier scope, which close once their notice is posted or exists, with the admitted issue whose
  // write each one is.
  const withdrawn: { url: string; id: string; owner: number }[] = [];
  const splits: SplitEntry[] = [];
  let called = false;
  // Execute: the writes of the plan in its order (src/flow-plan.ts), which the dry run lists in the same order. The posts keep the order
  // of the issues.
  const plan = plannedWrites(issues.map((entry) => ({ entry, action: entry.step && "action" in entry.step ? entry.step.action : null })));
  for (const { entry, action: planned } of plan) {
    let action: typeof planned | null = planned;
    if (action?.type === "Judge") {
      if (called) {
        entry.report = { write: "judgment", id: action.id, result: "queued", reason: waits };
        continue;
      }
      called = true;
      const denied = await identify();
      if (denied !== null) {
        entry.report = { write: "judgment", id: action.id, result: "failed", reason: denied };
        continue;
      }
      if (mode === "plan") {
        entry.report = { write: "judgment", id: action.id, result: "planned" };
        continue;
      }
      let failure: { reason: string; permanent: boolean };
      try {
        const answers = normalizeAnswers(await callDecisions(options, action.body), action.subject.questions);
        if (answers !== null) {
          // The P2 triage's judgment goes on its pull request.
          const on = action.pullRequest && { thread: { kind: "pullRequest" as const, number: action.pullRequest.number }, id: action.pullRequest.id };
          post(entry.issue, "judgment", action.id, judgmentBody({ ...action.subject, answers, ...action.title === undefined ? {} : { title: action.title } }), undefined, on);
          continue;
        }
        failure = { reason: "The Decisions API answer has no answers list.", permanent: false };
      } catch (error) {
        failure = { reason: reason(error), permanent: error instanceof DecisionsError && error.permanent };
      }
      // A failure past the deadline, or a permanent one, asks the owner with the judgment unavailable. Otherwise a later pass calls again.
      const judged = action.id;
      entry.step = flowStep({ ...entry.facts!, judging: failure });
      action = "action" in entry.step ? entry.step.action : null;
      if (action === null) {
        entry.report = { write: "judgment", id: judged, result: "failed", reason: failure.reason };
        continue;
      }
    }
    if (action?.type === "Label") {
      const denied = await identify();
      if (denied !== null) entry.report = { write: "label", id: action.label, result: "failed", reason: denied };
      else if (mode === "plan") entry.report = { write: "label", id: action.label, result: "planned" };
      else {
        try {
          await addLabel(github, repository, subjects.get(entry.issue)!, action.label);
          entry.report = { write: "label", id: action.label, result: "added" };
        } catch (error) {
          entry.report = { write: "label", id: action.label, result: "failed", reason: reason(error) };
        }
      }
    } else if (action?.type === "Unlabel") {
      // The removal of the stale agent:approved before a drift run.
      const denied = await identify();
      if (denied !== null) entry.report = { write: "label", id: action.label, result: "failed", reason: denied };
      else if (mode === "plan") entry.report = { write: "label", id: action.label, result: "planned" };
      else {
        try {
          await removeLabel(github, repository, subjects.get(entry.issue)!, action.label);
          entry.report = { write: "label", id: action.label, result: "removed" };
        } catch (error) {
          entry.report = { write: "label", id: action.label, result: "failed", reason: reason(error) };
        }
      }
    } else if (action?.type === "Merge") {
      // The merge of the exact head that this pass read. GitHub merges only at expectedHeadOid.
      const { pullRequest } = action;
      const denied = await identify();
      if (denied !== null) entry.report = { write: "merge", id: pullRequest.url, result: "failed", reason: denied };
      else if (mode === "plan") entry.report = { write: "merge", id: pullRequest.url, result: "planned" };
      else {
        const merged = await mergePullRequest(github, {
          pullRequestId: pullRequest.id, expectedHeadOid: pullRequest.head, ...pullRequest.method ? { method: pullRequest.method } : {},
        });
        // GitHub completes a merge that is already in progress. The next pass reads the pull request again.
        entry.report = merged.outcome === "merged" ? { write: "merge", id: pullRequest.url, result: "merged" }
          : merged.outcome === "refused" && /^merge already in progress\.?$/i.test(merged.message.trim())
            ? { write: "merge", id: pullRequest.url, result: "pending", reason: "merge in progress" } : {
          write: "merge", id: pullRequest.url, result: "failed",
          reason: merged.outcome === "refused"
            ? `GitHub refused to merge PR ${pullRequest.url} at head ${pullRequest.head}: ${merged.message.replace(/\s*[\r\n]+\s*/g, " ")}` : merged.reason,
        };
      }
    } else if (action?.type === "Rerun") {
      // The empty commit on the head that this pass read. GitHub moves the branch only as a fast-forward from that head.
      const { pullRequest, message } = action;
      const denied = await identify();
      if (denied !== null) entry.report = { write: "rerun", id: pullRequest.url, result: "failed", reason: denied };
      else if (mode === "plan") entry.report = { write: "rerun", id: pullRequest.url, result: "planned" };
      else {
        try {
          await pushEmptyCommit(github, repository, { branch: pullRequest.branch, head: pullRequest.head, message });
          entry.report = { write: "rerun", id: pullRequest.url, result: "done" };
        } catch (error) {
          entry.report = { write: "rerun", id: pullRequest.url, result: "failed", reason: reason(error) };
        }
      }
    } else if (action?.type === "Retarget") {
      // The base branch of a stacked pull request after the merge of the pull request under it.
      const { pullRequest, base } = action;
      const denied = await identify();
      if (denied !== null) entry.report = { write: "retarget", id: pullRequest.url, result: "failed", reason: denied };
      else if (mode === "plan") entry.report = { write: "retarget", id: pullRequest.url, result: "planned" };
      else {
        try {
          await retargetPullRequest(github, repository, { pullRequestId: pullRequest.id, number: pullRequest.number, base });
          entry.report = { write: "retarget", id: pullRequest.url, result: "done" };
        } catch (error) {
          entry.report = { write: "retarget", id: pullRequest.url, result: "failed", reason: reason(error) };
        }
      }
    } else if (action?.type === "Dispatch") {
      // The dispatch of a gate's workflow for the head that this pass read (Book chapter 22, "Gates"). The next pass finds its
      // run in the runs that its gate reads.
      const { pullRequest } = action;
      const denied = await identify();
      if (denied !== null) entry.report = { write: "dispatch", id: pullRequest.url, result: "failed", reason: denied };
      else if (mode === "plan") entry.report = { write: "dispatch", id: pullRequest.url, result: "planned" };
      else {
        try {
          // The record first: without it no dispatch. A stop after the record leaves a record without a run, which the flow waits for
          // and then asks the owner about, instead of a second dispatch.
          try {
            await addComment(github, subjects.get(entry.issue)!, action.record.body);
          } catch (error) {
            throw new Error(`The record ${action.record.id} of the dispatch could not be posted: ${reason(error)}`);
          }
          await dispatchWorkflow(github, repository, action.workflow, action.ref, action.inputs);
          entry.report = { write: "dispatch", id: pullRequest.url, result: "done" };
        } catch (error) {
          entry.report = { write: "dispatch", id: pullRequest.url, result: "failed", reason: reason(error) };
        }
      }
    } else if (action?.type === "File") {
      // A backlog issue of a P2 advisory. This pass's issue read found no issue with its marker.
      const denied = await identify();
      if (denied !== null) entry.report = { write: "issue", id: action.id, result: "failed", reason: denied };
      else if (mode === "plan") entry.report = { write: "issue", id: action.id, result: "planned" };
      else {
        try {
          const created = await createLabeledIssue(github, repository, action.title, action.body, action.labels);
          entry.report = { write: "issue", id: action.id, result: "created", url: created.url };
        } catch (error) {
          entry.report = { write: "issue", id: action.id, result: "failed", reason: reason(error) };
        }
      }
    } else if (action?.type === "Hook") {
      // The command of a project hook, one after the other in the pass, in YADA's root directory. Its exit with 0 within its timeout
      // posts the run record. Anything else fails the pass and leaves no record, so the next pass runs it again (Book chapter 22, "Hooks").
      if (mode === "plan") entry.report = { write: "hook", id: action.id, result: "planned" };
      else {
        const failure = await runHook({ run: action.run, input: action.input, timeoutSeconds: action.timeoutSeconds, cwd: sourceRoot })
          .then((exit) => hookFailure(action.hook, action.timeoutSeconds, exit), (error: unknown) => `The hook ${action.hook} could not start: ${reason(error)}`);
        if (failure === null) post(entry.issue, "hook", action.id, action.body);
        else entry.report = { write: "hook", id: action.id, result: "failed", reason: failure };
      }
    } else if (action?.type === "Triage") {
      post(entry.issue, "triage", action.head, action.body, undefined, { thread: { kind: "pullRequest", number: action.pullRequest.number }, id: action.pullRequest.id });
    } else if (action?.type === "Retitle" || action?.type === "Describe" || action?.type === "Unblock") {
      // A sub-issue's new title, its new description, or the removal of one of its blocked-by relations.
      const write = action.type === "Retitle" ? "retitle" : action.type === "Describe" ? "describe" : "unblock";
      if (mode === "plan") entry.report = { write, id: `#${action.issue}`, result: "planned" };
      else {
        try {
          if (action.type === "Retitle") await updateIssueTitle(github, action.issueId, action.title);
          else if (action.type === "Describe") await updateIssueBody(github, action.issueId, action.body);
          else await removeBlockedBy(github, action.issueId, action.blockerId);
          entry.report = { write, id: `#${action.issue}`, result: "done" };
        } catch (error) {
          entry.report = { write, id: `#${action.issue}`, result: "failed", reason: reason(error) };
        }
      }
    } else if (action?.type === "Retire") {
      post(entry.issue, "notice", action.id, action.body, undefined, { thread: { kind: "issue", number: action.issue }, id: action.issueId });
      retired.push({ issue: action.issue, issueId: action.issueId, owner: entry.issue });
    } else if (action?.type === "Withdraw") {
      post(entry.issue, "notice", action.id, action.body, undefined, { thread: { kind: "pullRequest", number: action.pullRequest.number }, id: action.pullRequest.id });
      withdrawn.push({ url: action.pullRequest.url, id: action.pullRequest.id, owner: entry.issue });
    } else if (action?.type === "Command") {
      // @review goes on its pull request, and a sub-issue's first @worker on the sub-issue.
      const on = action.pullRequest ? { thread: { kind: "pullRequest" as const, number: action.pullRequest.number }, id: action.pullRequest.id }
        : action.issue && { thread: { kind: "issue" as const, number: action.issue.number }, id: action.issue.id };
      post(entry.issue, "command", action.key, action.body, undefined, on);
    }
    else if (action?.type === "Admission") post(entry.issue, "admission", action.id, action.body);
    else if (action?.type === "Question") post(entry.issue, "question", action.id, action.body, action.kind);
    else if (action?.type === "Closure") post(entry.issue, "closure", action.id, action.body);
    else if (action?.type === "Notice") post(entry.issue, "notice", action.id, action.body);
    else if (action?.type === "Close") closes.push({ issue: action.issue, issueId: action.issueId, owner: entry.issue });
    else if (action?.type === "Split") splits.push({ issue: entry.issue, issueId: subjects.get(entry.issue)!, split: { plan: action.plan }, children: action.children });
  }

  const place = new Map(issues.map(({ issue }, index) => [issue, index]));
  posts.sort((a, b) => place.get(a.issue)! - place.get(b.issue)!);
  const posting = posts.length === 0 ? null : await runPosts(dispatch.agentLogin, repository, posts, github, mode, cache === undefined ? undefined : { folder: cache, keys: reads.keys ?? {} });
  const posted = new Map(posting?.results.map(({ issue, field, result }) => [issue, { field, result }]) ?? []);
  for (const entry of issues) {
    const shown = posted.get(entry.issue);
    if (shown) entry.report = postReport(shown.field, shown.result);
  }
  for (const due of retired) {
    const shown = posted.get(due.owner)?.result.result;
    if (shown === "posted" || shown === "exists") closes.push({ ...due, reason: "NOT_PLANNED" });
  }
  for (const due of withdrawn) {
    const shown = posted.get(due.owner)?.result.result;
    if (shown !== "posted" && shown !== "exists") continue;
    const entry = issues.find((item) => item.issue === due.owner)!;
    try {
      await closePullRequest(github, due.id);
      entry.report = { write: "close", id: due.url, result: "closed" };
    } catch (error) {
      entry.report = { write: "close", id: due.url, result: "failed", reason: reason(error) };
    }
  }
  // The closes of sub-issues and issues, each after a fresh read of its state.
  const closing = closes.length === 0 ? null
    : await runCloses(repository, closes.map(({ issue, issueId, reason: why }) => ({ issue, issueId, ...why ? { reason: why } : {} })), github, mode);
  for (const { issue, close } of closing?.results ?? []) {
    const entry = issues.find((item) => item.issue === closes.find((due) => due.issue === issue)!.owner)!;
    entry.report = { write: "close", id: `#${issue}`, result: close.result, ...close.reason === undefined ? {} : { reason: close.reason } };
  }
  // The sub-issues of the plans that need them, with their links, cards, and relations, and the split comment.
  const splitting = splits.length === 0 ? null : await runSplits(ready.board, items, repository, dispatch.agentLogin, splits, github, mode);
  for (const { issue, split } of splitting?.results ?? []) {
    const entry = issues.find((item) => item.issue === issue)!;
    const plan = splits.find((due) => due.issue === issue)!.split.plan;
    const failed = split.writes.find((write) => write.result === "failed");
    const result = split.checkpoint === "Unknown" || failed ? "failed" : split.writes.some((write) => write.result === "planned") ? "planned" : "done";
    const why = split.reason ?? failed?.reason;
    entry.report = {
      write: "children", id: splitCommentId(plan.repository, plan.parent, plan.planId), result, ...why === undefined ? {} : { reason: why },
      ...split.writes.length > 0 ? { writes: split.writes } : {},
    };
  }

  // The cards: each admitted issue's own card, and the cards of its sub-issues that start or are closed as completed. A card moves once
  // per pass: a sub-issue's own flow and its parent's can both name it.
  const admitted = new Map(ready.issues.map((issue) => [issue.issue, issue]));
  const named = new Set<number>();
  const positions: CardPosition[] = issues.flatMap(({ facts, step }) => facts === null || step === null ? [] : flowCards(facts, step).flatMap(({ issue, column }) => {
    if (named.has(issue)) return [];
    named.add(issue);
    const own = admitted.get(issue);
    const card = own ? { itemId: own.itemId, status: own.status }
      : items.filter((item) => item.issue === issue).map((item) => ({ itemId: item.itemId, status: item.status ?? "" }))[0];
    return card ? [{ issue, column, ...card }] : [];
  }));
  const projection: ProjectionState | null = positions.length === 0 ? null
    : await runColumns(ready.board, positions, repository, github, mode, configuration.github.excludedProjectIds);
  const moves = (projection?.results ?? []).map(({ issue, board }) => ({ issue, itemId: positions.find((position) => position.issue === issue)!.itemId, board }));

  const approved = issues.flatMap(({ issue, facts }) => facts === null ? [] : approvedRoles(facts).map((role) => ({ issue, role })));
  const asked = (facts: FlowFacts, report: FlowReport | null, key: string) => {
    const id = questionId(key, "failed");
    return askingComment(facts.comments, dispatch.agentLogin, "question", id) !== null
      || (report?.write === "question" && report.id === id && (report.result === "posted" || report.result === "exists" || report.result === "planned"));
  };
  const ended = issues.flatMap(({ issue, facts, report }) => facts === null ? [] : (hung.get(issue) ?? []).filter(({ key }) => asked(facts, report, key)).map(({ agentId }) => agentId));
  const stopped = issues.flatMap(({ issue, facts, report }) => {
    const stop = facts === null ? null : stackStop(facts);
    const agentId = stop === null ? undefined : agents.get(issue)?.[stop.event.id];
    return stop !== null && agentId !== undefined && asked(facts!, report, stop.operationId) ? [agentId] : [];
  });
  return {
    now, posting, closing, splitting, moves, approved, hung: ended, stopped,
    issues: issues.map(({ issue, step, report }) => ({ issue, step, report: report! })),
  };
}

// The admitted issues in the order of the pass: each one after the admitted issues among its followed blockers, and otherwise in the
// board's order. A cycle keeps the board's order for its first issue.
function settleOrder<T extends Readonly<{ issue: number }>>(admitted: readonly T[], followed: (issue: number) => readonly Readonly<{ number: number }>[]): T[] {
  const byIssue = new Map(admitted.map((entry) => [entry.issue, entry]));
  const ordered: T[] = [];
  const placed = new Set<number>();
  const visiting = new Set<number>();
  const visit = (issue: number) => {
    if (placed.has(issue) || visiting.has(issue)) return;
    visiting.add(issue);
    for (const blocker of followed(issue)) if (byIssue.has(blocker.number)) visit(blocker.number);
    visiting.delete(issue);
    placed.add(issue);
    ordered.push(byIssue.get(issue)!);
  };
  for (const entry of admitted) visit(entry.issue);
  return ordered;
}

// Whether the issue has a gate label now whose newest event in events did not add it (#488).
function missesGateEvent(events: readonly LabelEvent[], current: readonly string[]): boolean {
  return [specLabel, planLabel].some((label) => current.includes(label) && !events.filter((event) => event.label === label).at(-1)?.added);
}

function postReport(field: Post["field"], result: PostResult): FlowReport {
  const write = field === "admission" || field === "command" || field === "question" || field === "judgment" || field === "closure" || field === "notice" || field === "triage"
    || field === "hook" ? field : null;
  return {
    write, id: result.id, ...result.kind === undefined ? {} : { kind: result.kind }, result: result.result, url: result.url,
    ...result.reason === undefined ? {} : { reason: result.reason },
  };
}

// Adds each issue's flow report, and the move of its own card when the board stage handled one, to the printed state of the hub pass.
export function reportFlow(project: HubProject, state: FlowState): HubProject {
  const reports = new Map(state.issues.map(({ issue, report }) => [issue, report]));
  const boards = new Map((state.moves ?? []).map(({ issue, board }) => [issue, board]));
  return {
    ...project,
    issues: project.issues.map((issue) => {
      const shown = reports.has(issue.issue) ? { ...issue, flow: reports.get(issue.issue)! } : issue;
      return boards.has(issue.issue) ? { ...shown, board: boards.get(issue.issue)! } : shown;
    }),
  };
}
