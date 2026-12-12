import type { ArchiveState, IdleReport } from "./archive.ts";
import type { CardArchiveState } from "./board.ts";
import type { AuditState } from "./audit-runner.ts";
import type { FlowState } from "./flow-runner.ts";
import { plannedWrites } from "./flow-plan.ts";
import type { HubProject, HubState } from "./hub-runner.ts";
import type { QuestionKind } from "./questions.ts";
import type { Role } from "./request.ts";
import { splitCommentId } from "./split.ts";
import type { IdleState, StartupState } from "./startup.ts";

// The state that a pass prints: a startup failure, Idle with its archives, or Ready with each issue's position, or in hub mode with
// each admitted issue's events. A run without --dispatch prints the Ready of startup.
export type PrintedState = Exclude<StartupState, IdleState> | IdleReport | HubProject;

// One write that a real pass over the same facts makes, named by the identity that the write carries. No body, prompt, note,
// API input, or key.
export type PlannedEffect =
  | Readonly<{ kind: "creation"; issue: number; role: Role; operationId: string; agentId: string; title: string; branch: string; base: string }>
  // The creation that starts a role agent for one role event in hub mode, under its admitted issue.
  | Readonly<{ kind: "role-creation"; issue: number; role: Role; operationId: string; agentId: string; title: string; eventId: string; workspaceId: string }>
  | Readonly<{ kind: "message"; issue: number; agentId: string; messageId: string; operationId: string }>
  | Readonly<{ kind: "decisions"; issue: number; role: Role; operationId: string; judgmentId: string; resultUrl: string; step: "judgment" | "items" }>
  | Readonly<{ kind: "merge"; issue: number; attemptId: string; pullRequestId: string; head: string }>
  // The merge of hub mode's flow, which has no merge attempt.
  | Readonly<{ kind: "merge"; issue: number; pullRequestId: string; head: string }>
  // The flow's empty commit on a pull request's branch, which runs its queued check again (#601).
  | Readonly<{ kind: "rerun"; issue: number; pullRequestId: string; head: string; branch: string }>
  // The flow's retarget of a stacked pull request to the base branch (Book chapter 22, "The stack of a sub-issue").
  | Readonly<{ kind: "retarget"; issue: number; pullRequestId: string; base: string }>
  // The flow's dispatch of the project gate workflow for a pull request's head (Book chapter 22, "The dispatch of a gate").
  | Readonly<{ kind: "dispatch"; issue: number; workflow: string; pullRequest: number; head: string }>
  | Readonly<{ kind: "question"; issue: number; questionId: string; questionKind: QuestionKind; operationId: string }>
  | Readonly<{ kind: "notice"; issue: number; noticeId: string }>
  | Readonly<{ kind: "closure"; issue: number; closureId: string }>
  | Readonly<{ kind: "close"; issue: number; issueId: string }>
  // The writes of the split stage, each named by the parent, the task_id, and the issues that it concerns.
  | Readonly<{ kind: "child"; issue: number; task: string; plan: number }>
  | Readonly<{ kind: "child-link"; issue: number; task: string; child: number }>
  | Readonly<{ kind: "child-item"; issue: number; task: string; child: number }>
  | Readonly<{ kind: "child-status"; issue: number; task: string; child: number; itemId: string }>
  | Readonly<{ kind: "child-dependency"; issue: number; task: string; child: number; blockedBy: number }>
  | Readonly<{ kind: "split-comment"; issue: number; splitId: string }>
  | Readonly<{ kind: "move"; issue: number; itemId: string; from: string; to: string }>
  // A new title or description of a sub-issue of hub mode's flow, without the text, and the removal of a blocked-by relation of a
  // sub-issue, named by the blocking issue's node ID.
  | Readonly<{ kind: "retitle"; issue: number; issueId: string }>
  | Readonly<{ kind: "describe"; issue: number; issueId: string }>
  | Readonly<{ kind: "unblock"; issue: number; issueId: string; blockerId: string }>
  // The writes of hub mode's flow: a comment of an admission record named by its ID with the record's admission time, an approval label, the removal of a stale approval label, a command comment named by its key, a backlog issue of a P2 advisory named by its
  // pull request and the advisory's hash, and a P2 triage comment named by its pull request and head.
  | Readonly<{ kind: "admission"; issue: number; id: string; at: string }>
  | Readonly<{ kind: "label"; issue: number; label: string }>
  | Readonly<{ kind: "unlabel"; issue: number; label: string }>
  | Readonly<{ kind: "command"; issue: number; role: Role; key: string }>
  | Readonly<{ kind: "issue"; issue: number; id: string }>
  | Readonly<{ kind: "triage"; issue: number; pullRequest: number; head: string }>
  // The run of a project hook's command, named by the ID of its run record and the hook's name (Book chapter 22, "Hooks").
  | Readonly<{ kind: "hook"; issue: number; id: string; hook: string }>
  // The writes of the audit stage: the audit folder of a closed issue, and the creation of its Auditor, without its prompt or its
  // environment.
  | Readonly<{ kind: "audit-folder"; issue: number; folder: string }>
  | Readonly<{ kind: "audit-creation"; issue: number; operationId: string; agentId: string; title: string }>
  // The outputs of an Auditor whose run ended: a backlog issue named by its title and its repository, the record line, and the audit comment.
  | Readonly<{ kind: "audit-issue"; issue: number; title: string; repository: string }>
  | Readonly<{ kind: "audit-record"; issue: number }>
  | Readonly<{ kind: "audit-comment"; issue: number }>
  | Readonly<{ kind: "archive"; issue: number; agentId: string; operationId: string; workspaceId: string | null }>
  | Readonly<{ kind: "card-archive"; issue: number; itemId: string }>;

// The times that the dispatch pass, the judging stage, and the archive stage used. null when that stage did not run.
export type DryRunTimes = Readonly<{ dispatch: string | null; judging: string | null; archive: string | null }>;

// The final state of the stages of an Idle --dispatch pass of a project with dispatch settings: the archive stage, and in hub mode the
// audit stage.
export type IdleStages = Readonly<{ audit?: AuditState; archiving: ArchiveState; cardArchive?: CardArchiveState }>;
// The final states of a hub-mode pass (Book chapters 21, 22, and 23): the hub pass, its flow, the audit stage, and the archive stage,
// null when it did not run.
export type HubStages = Readonly<{ hub: HubState; flow?: FlowState; audit?: AuditState; archiving: ArchiveState | null; cardArchive?: CardArchiveState }>;

export type DryRunReport = Readonly<{ dryRun: true; times: DryRunTimes }> & PrintedState & Readonly<{ effects: readonly PlannedEffect[] }>;

// The output of a dry run, derived from the final states alone, so the same states give the same bytes (spec R-8, R-12).
// state is what a real pass would print. Planned results leave the issues and become effects, in the order in which a real
// pass writes: the start (a creation or a message), the Decisions API call, the merge, the questions, notices, and closure
// comments, the closes, the writes of the split stage, the card moves, then the archives of retired agents. An Idle pass plans only
// archives. A hub-mode pass plans its role creation or message, then its flow's Decisions API call, labels, backlog issues, merges,
// questions, commands, triage and closure comments, closes, sub-issues, and card moves, then its audit folder and Auditor, then its
// archives and then its card archives. An Idle pass of hub mode plans its audit folder and Auditor before its archives and card archives.
// blocked names a write that a guard stopped. It becomes the top-level reason.
export function reportDryRun(input: Readonly<{ state: PrintedState; stages: HubStages | IdleStages | null; blocked: string | null }>): DryRunReport {
  const { stages } = input;
  const hub = stages !== null && "hub" in stages ? stages.hub : null;
  const times = { dispatch: hub?.now ?? null, judging: null, archive: stages?.archiving?.now ?? null };
  // A hub-mode pass's planned card move leaves its issue too. Its flow field keeps its planned write.
  const state = input.state.phase === "Ready"
    ? { ...input.state, issues: (input.state as HubProject).issues.map(withoutPlannedMove) } : input.state;
  const archived = (state.phase === "Ready" || state.phase === "Idle") && (state as HubProject | IdleReport).archive ? withoutPlannedArchives(state as HubProject | IdleReport) : state;
  const unplanned = "cardArchive" in archived && archived.cardArchive ? withoutPlannedCards(archived as IdleReport | HubProject) : archived;
  const printed = input.blocked === null ? unplanned : { ...unplanned, reason: `The dry run blocked a write: ${input.blocked}.` };
  const flow = stages !== null && "hub" in stages ? stages.flow ?? null : null;
  const audit = stages !== null && "audit" in stages ? stages.audit ?? null : null;
  const cards = stages !== null && "cardArchive" in stages ? stages.cardArchive ?? null : null;
  const planned = [...hubEffects(hub), ...flowEffects(flow), ...auditEffects(audit), ...archiveEffects(stages?.archiving ?? null), ...cardArchiveEffects(cards)];
  return { dryRun: true, times, ...printed, effects: planned } as DryRunReport;
}

// The planned start of a hub-mode pass: the creation's identity, without its prompt or its environment, or the message's, without its
// text.
function hubEffects(hub: HubState | null): PlannedEffect[] {
  const planned = hub?.issues.some((issue) => "events" in issue && issue.events.some((event) => event.start === "planned"));
  if (!planned) return [];
  if (hub?.message) {
    const { issue, agentId, messageId, operationId } = hub.message;
    return [{ kind: "message", issue, agentId, messageId, operationId }];
  }
  if (!hub?.creation) return [];
  const { issue, role, operationId, agentId, title, eventId, workspaceId } = hub.creation;
  return [{ kind: "role-creation", issue, role, operationId, agentId, title, eventId, workspaceId }];
}

// The planned writes of the flow, in a real pass's order: the stages of plannedWrites (src/flow-plan.ts). First the immediate writes in
// the order of the issues: the Decisions API call, the labels, the new titles, the backlog issues, the hooks, the merges, the empty
// commits, the retargets, and the dispatches. Then the comment posts, the closes, and the writes of the split stage, and then the card
// moves. A write whose need depends on the result of another write, such as a judgment comment, is not planned.
function flowEffects(flow: FlowState | null): PlannedEffect[] {
  const children: PlannedEffect[] = [];
  const planned = plannedWrites((flow?.issues ?? []).map((entry) => ({ entry, action: entry.step && "action" in entry.step ? entry.step.action : null })));
  const list = planned.flatMap(({ entry: { issue, report }, action }): PlannedEffect[] => {
    if (action === null) return [];
    if (action.type === "Split") {
      const { plan } = action;
      for (const write of report.writes ?? []) {
        if (write.result !== "planned") continue;
        const task = write.task!;
        if (write.write === "child") children.push({ kind: "child", issue, task, plan: plan.planId });
        else if (write.write === "link") children.push({ kind: "child-link", issue, task, child: write.child! });
        else if (write.write === "item") children.push({ kind: "child-item", issue, task, child: write.child! });
        else if (write.write === "status") children.push({ kind: "child-status", issue, task, child: write.child!, itemId: write.itemId! });
        else if (write.write === "dependency") children.push({ kind: "child-dependency", issue, task, child: write.child!, blockedBy: write.blockedBy! });
        else children.push({ kind: "split-comment", issue, splitId: splitCommentId(plan.repository, plan.parent, plan.planId) });
      }
      return [];
    }
    if (report.result !== "planned") return [];
    if (action.type === "Judge") {
      const { subject } = action;
      return [{ kind: "decisions", issue, role: subject.point, operationId: subject.operationId, judgmentId: action.id, resultUrl: subject.resultUrl, step: "judgment" }];
    }
    if (action.type === "Label") return [{ kind: "label", issue, label: action.label }];
    if (action.type === "Unlabel") return [{ kind: "unlabel", issue, label: action.label }];
    if (action.type === "Merge") return [{ kind: "merge", issue, pullRequestId: action.pullRequest.id, head: action.pullRequest.head }];
    if (action.type === "Rerun") return [{ kind: "rerun", issue, pullRequestId: action.pullRequest.id, head: action.pullRequest.head, branch: action.pullRequest.branch }];
    if (action.type === "Retarget") return [{ kind: "retarget", issue, pullRequestId: action.pullRequest.id, base: action.base }];
    if (action.type === "Dispatch") return [{ kind: "dispatch", issue, workflow: action.workflow, pullRequest: action.pullRequest.number, head: action.pullRequest.head }];
    if (action.type === "Question") return [{ kind: "question", issue, questionId: action.id, questionKind: action.kind, operationId: action.operationId }];
    if (action.type === "Admission") return [{ kind: "admission", issue, id: action.id, at: action.at }];
    if (action.type === "Command") return [{ kind: "command", issue, role: action.role, key: action.key }];
    if (action.type === "Closure") return [{ kind: "closure", issue, closureId: action.id }];
    if (action.type === "Retire" || action.type === "Notice" || action.type === "Withdraw") return [{ kind: "notice", issue, noticeId: action.id }];
    if (action.type === "Retitle") return [{ kind: "retitle", issue: action.issue, issueId: action.issueId }];
    if (action.type === "Describe") return [{ kind: "describe", issue: action.issue, issueId: action.issueId }];
    if (action.type === "Unblock") return [{ kind: "unblock", issue: action.issue, issueId: action.issueId, blockerId: action.blockerId }];
    if (action.type === "File") return [{ kind: "issue", issue, id: action.id }];
    if (action.type === "Hook") return [{ kind: "hook", issue, id: action.id, hook: action.hook }];
    if (action.type === "Triage") return [{ kind: "triage", issue, pullRequest: action.pullRequest.number, head: action.head }];
    return [{ kind: "close", issue: action.issue, issueId: action.issueId }];
  });
  const moves: PlannedEffect[] = (flow?.moves ?? []).flatMap(({ issue, itemId, board }) =>
    board.result === "planned" ? [{ kind: "move" as const, issue, itemId, from: board.from, to: board.to }] : []);
  return [...list, ...children, ...moves];
}

// A hub-mode issue without its planned card move.
function withoutPlannedMove<T extends object>(issue: T): T {
  const { board, ...rest } = issue as T & { board?: { result: string } };
  return (board?.result === "planned" ? rest : issue) as T;
}

// The archive results without planned ones. The field leaves the report when nothing remains and the stage has no reason.
function withoutPlannedArchives<T extends HubProject | IdleReport>(state: T): T {
  const { archive, ...rest } = state;
  const results = archive!.results.filter((result) => result.result !== "planned");
  if (results.length === 0 && archive!.reason === undefined) return rest as T;
  return { ...rest, archive: { ...archive!, results } } as T;
}

// A planned card archive leaves the printed results. The field stays while it has another result or a reason.
function withoutPlannedCards<T extends IdleReport | HubProject>(state: T): T {
  const { cardArchive, ...rest } = state;
  const results = cardArchive!.results.filter((result) => result.result !== "planned");
  if (results.length === 0 && cardArchive!.reason === undefined) return rest as T;
  return { ...rest, cardArchive: { ...cardArchive!, results } } as T;
}

// The planned folder and creation of the audit stage, or the planned outputs of an ended Auditor.
function auditEffects(audit: AuditState | null): PlannedEffect[] {
  const outputs = (audit?.results ?? []).flatMap((result) => (result.outputs ?? []).filter((output) => output.result === "planned").map((output): PlannedEffect =>
    output.write === "issue" ? { kind: "audit-issue", issue: result.issue, title: output.title!, repository: output.repository! } : { kind: `audit-${output.write}`, issue: result.issue }));
  if (!audit?.creation || !audit.results.some((result) => result.start === "planned")) return outputs;
  const { issue, operationId, agentId, title, folder } = audit.creation;
  return [...outputs, { kind: "audit-folder", issue, folder }, { kind: "audit-creation", issue, operationId, agentId, title }];
}

// Each planned archive of the archive stage, in the stage's order.
function archiveEffects(archiving: ArchiveState | null): PlannedEffect[] {
  const archived = archiving?.checkpoint === "Done" ? archiving.results : [];
  return archived.flatMap(({ issue, agentId, operationId, workspaceId, result }): PlannedEffect[] =>
    result === "planned" ? [{ kind: "archive", issue, agentId, operationId, workspaceId }] : []);
}

function cardArchiveEffects(state: CardArchiveState | null): PlannedEffect[] {
  const results = state?.checkpoint === "Done" ? state.results : [];
  return results.flatMap(({ issue, itemId, result }): PlannedEffect[] => result === "planned" ? [{ kind: "card-archive", issue, itemId }] : []);
}

// A fetch for GitHub that sends only GraphQL queries and REST reads. Every other request, every mutation included, goes to blocked and is not
// sent. The allowlist also blocks a write path that a later change adds without the dry run's plan mode (plan C-3).
export function readOnlyGitHub(send: typeof fetch, blocked: (write: string) => void): typeof fetch {
  return ((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (isGraphQLRead(init?.body) || isRestRead(init)) return send(url, init);
    blocked("github mutation");
    return Promise.reject(new Error("The dry run does not send a GitHub mutation."));
  }) as typeof fetch;
}

// A REST read: a GET without a body.
function isRestRead(init: RequestInit | undefined): boolean {
  return init?.method === "GET" && (init.body === undefined || init.body === null);
}

// A GraphQL read: a JSON body whose only operation starts with query and that names no mutation or subscription.
function isGraphQLRead(body: unknown): boolean {
  if (typeof body !== "string") return false;
  let request: unknown;
  try {
    request = JSON.parse(body);
  } catch {
    return false;
  }
  if (request === null || typeof request !== "object" || "operationName" in request) return false;
  const query = (request as { query?: unknown }).query;
  return typeof query === "string" && /^\s*query\b/.test(query) && !/\b(?:mutation|subscription)\b/.test(query);
}

// A fetch for the Decisions API that never sends. A dry run never calls the API, so reaching it is a bug that this stops.
export function blockedDecisions(blocked: (write: string) => void): typeof fetch {
  return (() => {
    blocked("decisions request");
    return Promise.reject(new Error("The dry run does not call the Decisions API."));
  }) as typeof fetch;
}
