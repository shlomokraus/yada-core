import { createHash } from "node:crypto";
import { identityReason } from "./comments.ts";
import type { CardMove, CreatedIssue, IssueComment } from "./github.ts";
import { markerFields, trusted } from "./questions.ts";
import type { BoardItem, BoardMetadata, LinkedIssue, SubIssue } from "./startup.ts";

// Split plans, delivered as native GitHub sub-issues (the owner's design of 2026-10-25): the approved plan's manifest gives the
// tasks, and each task becomes one sub-issue of the parent, delivered as one pull request.

// One task of a split plan's manifest: its task_id, its title or null, its scope, its acceptance criteria, and the task_ids of the
// tasks that must merge before it starts.
export type SplitTask = Readonly<{ id: string; title: string | null; scope: string; acceptanceCriteria: readonly string[]; blockedBy: readonly string[] }>;

// An approved split plan: the parent issue with its admitted title, the plan comment with its URL and its numeric ID, and the tasks in
// plan order. The numeric ID comes from the comment's URL, and every child's marker names it. hub marks the plan of hub mode's flow
// (Book chapter 22) with its revision and its body as created: its tasks are the plan's ST-n subtasks, each with the subtask's text as
// its scope, and its children carry the yada-subtask:v2 marker, which names the parent, the plan, and the subtask. A later revision of
// the plan finds them again by the parent and the subtask.
export type SplitPlan = Readonly<{
  repository: string; parent: number; parentTitle: string; planUrl: string; planId: number; tasks: readonly SplitTask[];
  hub?: Readonly<{ revision: number; body: string }>;
}>;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const firstLine = (body: string) => body.split("\n", 1)[0].replace(/\r$/, "");

// The first line of a child's body: its marker, with the parent's number, the plan comment's ID, and the task_id, in that order.
export function subtaskMarker(parent: number, plan: number, key: string): string {
  return `<!-- yada-subtask:v1 ${JSON.stringify({ parent, plan, key })} -->`;
}

// The first line of the body of a child of hub mode's flow: the parent's number, the plan comment's ID of the description that it holds,
// and the subtask's ST-n. A child is the same child for every revision of the plan. An earlier form named no plan; it still reads as the
// same child.
export function hubSubtaskMarker(parent: number, st: string, plan?: number): string {
  return `<!-- yada-subtask:v2 ${JSON.stringify(plan === undefined ? { parent, st } : { parent, plan, st })} -->`;
}

// The marker of a task's new child: v2 for a plan of hub mode, v1 otherwise.
export function childMarker(plan: SplitPlan, task: SplitTask): string {
  return plan.hub ? hubSubtaskMarker(plan.parent, task.id, plan.planId) : subtaskMarker(plan.parent, plan.planId, task.id);
}

const titleLimit = 256;

// A child's title: the parent's admitted title, the task_id, and the task's title or the first line of its scope. GitHub limits a
// title to 256 characters, so a longer one is cut with an ellipsis.
export function childTitle(plan: SplitPlan, task: SplitTask): string {
  const short = task.title ?? task.scope.trim().split("\n", 1)[0].trim();
  const characters = Array.from(`${plan.parentTitle} / ${task.id}: ${short}`);
  return characters.length <= titleLimit ? characters.join("") : `${characters.slice(0, titleLimit - 1).join("")}…`;
}

// The description of a child of hub mode's flow (Book chapter 13): its marker with the plan, its subtask's text, the plan's link and
// revision, and the plan's full body as created.
export function hubChildBody(plan: SplitPlan, task: SplitTask): string {
  if (!plan.hub) throw new Error(`The plan ${plan.planUrl} is not a plan of hub mode's flow.`);
  return [
    hubSubtaskMarker(plan.parent, task.id, plan.planId), task.scope, "", `Plan: ${plan.planUrl}, revision ${plan.hub.revision} of #${plan.parent}.`, "", plan.hub.body,
  ].join("\n");
}

// A child's body: its marker, the links to the parent and to the plan comment, the task's scope, its acceptance criteria, and the
// tasks that it is blocked by. A child of hub mode's flow gets its description.
export function childBody(plan: SplitPlan, task: SplitTask): string {
  if (plan.hub) return hubChildBody(plan, task);
  return [
    subtaskMarker(plan.parent, plan.planId, task.id),
    `Task ${task.id} of the approved split plan of #${plan.parent}.`,
    "",
    `- Parent: https://github.com/${plan.repository}/issues/${plan.parent}`,
    `- Plan: ${plan.planUrl}`,
    "",
    "## Scope",
    "",
    task.scope.trim(),
    "",
    "## Acceptance criteria",
    "",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    "",
    "## Blocked by",
    "",
    ...task.blockedBy.length > 0 ? task.blockedBy.map((key) => `- ${key}`) : ["None."],
  ].join("\n");
}

// The logins that a child's author can show: the agent login, or the same login with [bot].
const authors = (login: string) => [login, `${login}[bot]`];

// The parent and the subtask of an issue that hub mode's flow created as a child: its author is the agent login and its body's first
// line is exactly a v2 marker, with or without the plan comment's ID of its earlier form. null for any other issue.
export function hubChildOf(body: string, author: string | null, login: string): Readonly<{ parent: number; st: string }> | null {
  if (author === null || !authors(login).includes(author)) return null;
  const fields = markerFields(body, "yada-subtask:v2");
  if (fields === null) return null;
  const { parent, plan, st } = fields;
  if (!Number.isSafeInteger(parent) || typeof st !== "string" || !(plan === undefined || Number.isSafeInteger(plan))) return null;
  return firstLine(body) === hubSubtaskMarker(parent as number, st, plan as number | undefined) ? { parent: parent as number, st } : null;
}

// An issue that can be a task's child: its node ID, number, author, and the first line of its body.
type Candidate = Readonly<{ id: string; number: number; author: string | null; firstLine: string }>;

// The task's child among the candidates: the issue that the agent login created with the task's exact marker, never matched by
// title. With several, the lowest number wins.
// A child of hub mode is found by its parent and its subtask, whatever plan revision created it.
export function childOf<C extends Candidate>(candidates: readonly C[], plan: SplitPlan, task: SplitTask, login: string): C | null {
  const marker = childMarker(plan, task);
  const matches = (issue: C) => {
    if (!plan.hub) return issue.author !== null && authors(login).includes(issue.author) && issue.firstLine === marker;
    const child = hubChildOf(issue.firstLine, issue.author, login);
    return child?.parent === plan.parent && child.st === task.id;
  };
  return candidates.filter(matches).sort((one, two) => one.number - two.number)[0] ?? null;
}

// Each task's child among the parent's native sub-issues, in plan order, or null when it has none. null when the board read does
// not show every sub-issue of the parent.
export type ChildLink = Readonly<{ task: string; child: SubIssue | null }>;
export function linkedChildren(plan: SplitPlan, subIssues: readonly SubIssue[] | null, login: string): readonly ChildLink[] | null {
  if (subIssues === null) return null;
  return plan.tasks.map((task) => ({ task: task.id, child: childOf(subIssues, plan, task, login) }));
}

// One split comment per plan of a parent.
export function splitCommentId(repository: string, parent: number, plan: number): string {
  return `s-${digest(["yada.split.v1", repository, parent, plan])}`;
}

// The parent's comment once every child exists with its links: its marker, then each task with its child and its blockers.
export function splitCommentBody(plan: SplitPlan, children: Readonly<Record<string, Readonly<{ number: number }>>>): string {
  const blockers = (task: SplitTask) => task.blockedBy.length === 0 ? ""
    : `, blocked by ${task.blockedBy.map((key) => `${key} (#${children[key].number})`).join(", ")}`;
  return [
    `<!-- yada-split:v1 ${JSON.stringify({ id: splitCommentId(plan.repository, plan.parent, plan.planId), plan: plan.planId })} -->`,
    `YADA created the sub-issues of the approved plan ${plan.planUrl}:`,
    "",
    ...plan.tasks.map((task) => `- ${task.id}: #${children[task.id].number}${blockers(task)}`),
  ].join("\n");
}

// The parent's split comment: the earliest by the agent login, last edited by nobody else, whose marker has the comment's ID.
export function splitComment(comments: readonly IssueComment[], login: string, plan: SplitPlan): IssueComment | null {
  const id = splitCommentId(plan.repository, plan.parent, plan.planId);
  return comments.find((comment) => trusted(comment, login) && markerFields(comment.body, "yada-split:v1")?.id === id) ?? null;
}

// How YADA names a linked issue: #<n> in the project's repository, and <owner>/<name>#<n> in another one (#335).
export const issueRef = (issue: LinkedIssue) => `${issue.repository ?? ""}#${issue.number}`;

// The issues that a child still waits for, by issueRef: the blockers that GitHub does not show closed as completed, in GitHub's order.
// The child is ready when there is none. null when the board read does not show every blocker.
export function waitsFor(blockedBy: readonly LinkedIssue[] | null): readonly string[] | null {
  if (blockedBy === null) return null;
  return blockedBy.filter((blocker) => blocker.state !== "CLOSED" || blocker.stateReason !== "COMPLETED").map(issueRef);
}

// The wait for the blockers that waitsFor gives, as the start gate and a held issue state it: `It waits for #<n>, <owner>/<name>#<m>.`
export const blockersWait = (refs: readonly string[]) => `It waits for ${refs.join(", ")}.`;

// The split stage. After the close stage and before the card moves, it makes each Split parent's children and their links, in board
// order: the token's login, the issues that it created when a task's child is not among the parent's sub-issues, at most one
// creation per pass, and for each child its sub-issue link, its card in Planned, and its blocked-by relations, each checked against
// the board read first. Once all of them exist, the parent's split comment, after a fresh comment read.

// A Split parent: its number, its node ID, its plan, from its approval or from hub mode's flow, and each task's child among its
// sub-issues, or null when the board read does not show them all.
export type SplitEntry = Readonly<{ issue: number; issueId: string; split: Readonly<{ plan: SplitPlan }>; children: readonly ChildLink[] | null }>;
// One write of the stage. child is the child that it concerns, blockedBy the child that blocks it, and itemId the card whose Status
// it sets. planned means that a dry run would have made the write here. reason is present for failed.
export type SplitWrite = Readonly<{
  write: "child" | "link" | "dependency" | "item" | "status" | "comment";
  task?: string; child?: number; blockedBy?: number; itemId?: string; url?: string;
  result: "done" | "exists" | "failed" | "planned"; reason?: string;
}>;
// A child of the parent's output: its task, its issue number or null, and its state when GitHub shows one.
export type ChildResult = Readonly<{ task: string; issue: number | null; state?: "OPEN" | "CLOSED"; stateReason?: string }>;
// What the stage did for one parent. Children: every child exists with its links, and the split comment exists. Split: some child or
// link is missing, waits for another, or awaits a planned write. Unknown: a read failed, or GitHub shows something that YADA does
// not repair.
export type SplitResult = Readonly<{
  checkpoint: "Split" | "Children" | "Unknown"; reason?: string; children: readonly ChildResult[]; writes: readonly SplitWrite[];
}>;

// A child as this pass knows it: linked when it is a sub-issue of the parent, its blockers' numbers or null when this pass does not
// know them, and its card on the board or null.
type ChildView = Readonly<{
  id: string; number: number; linked: boolean; blockedBy: readonly number[] | null; card: Readonly<{ itemId: string; status: string | null }> | null;
  state: "OPEN" | "CLOSED"; stateReason: string | null;
}>;
// The current parent's view: its children by task, the tasks whose next writes await a planned write, the writes, and whether a write
// was planned.
type View = Readonly<{ children: Readonly<Record<string, ChildView>>; waiting: readonly string[]; writes: readonly SplitWrite[]; planned: boolean }>;
// The board read's facts of an issue with a card: its card and its blockers.
type CardFacts = Readonly<{ itemId: string; status: string | null; blockedBy: readonly number[] | null }>;

export type SplitState = Readonly<{
  checkpoint: "Identify" | "List" | "Repository" | "Create" | "Link" | "Add" | "Place" | "Depend" | "Check" | "Comment" | "Done";
  login: string;
  board: BoardMetadata;
  cards: Readonly<Record<number, CardFacts>>;
  // The parents not yet finished, in board order. The first is the current one.
  queue: readonly SplitEntry[];
  // The token's login once read, and the issues that it created once a pass needs them.
  viewer: string | null;
  listing: readonly CreatedIssue[] | null;
  repositoryId: string | null;
  // True once this pass made, planned, or tried a creation. A pass creates at most one child.
  created: boolean;
  view: View;
  // The task whose write is in progress, and for a dependency the task of the blocker.
  current: Readonly<{ task: string; blocker?: string }> | null;
  results: readonly Readonly<{ issue: number; split: SplitResult }>[];
}>;
export type SplitAction =
  | Readonly<{ type: "ReadViewer" }>
  | Readonly<{ type: "ListChildren"; login: string }>
  | Readonly<{ type: "ReadRepositoryId" }>
  | Readonly<{ type: "CreateChild"; issue: number; task: string; title: string; body: string }>
  | Readonly<{ type: "AddSubIssue"; issue: number; task: string; parentId: string; childId: string }>
  | Readonly<{ type: "AddItem"; issue: number; task: string; projectId: string; childId: string }>
  | Readonly<{ type: "SetStatus"; issue: number; task: string; move: CardMove }>
  | Readonly<{ type: "AddBlockedBy"; issue: number; task: string; childId: string; blockingId: string }>
  | Readonly<{ type: "ReadComments"; issue: number }>
  | Readonly<{ type: "AddComment"; issue: number; subjectId: string; body: string }>;
export type SplitInput =
  | Readonly<{ type: "ViewerRead"; login: string }>
  | Readonly<{ type: "ViewerReadFailed"; reason: string }>
  | Readonly<{ type: "ChildrenListed"; issues: readonly CreatedIssue[] }>
  | Readonly<{ type: "ChildrenListFailed"; reason: string }>
  | Readonly<{ type: "RepositoryRead"; id: string }>
  | Readonly<{ type: "RepositoryReadFailed"; reason: string }>
  | Readonly<{ type: "CommentsRead"; issue: number; comments: readonly IssueComment[] }>
  | Readonly<{ type: "CommentsReadFailed"; issue: number; reason: string }>
  // The answer of a write: done with the new child, card, or comment when it makes one, or failed. A dry run gives WritePlanned.
  | Readonly<{ type: "Written"; issue: number; child?: Readonly<{ id: string; number: number }>; itemId?: string; url?: string }>
  | Readonly<{ type: "WriteFailed"; issue: number; reason: string }>
  | Readonly<{ type: "WritePlanned"; issue: number }>;
type Transition = Readonly<{ state: SplitState; actions: readonly SplitAction[] }>;

const emptyView: View = { children: {}, waiting: [], writes: [], planned: false };

// login is the configured agent login. board is the board of the read with its Status field, and items every repository issue with a
// card on it.
export function projectSplits(input: Readonly<{ login: string; board: BoardMetadata; items: readonly BoardItem[]; entries: readonly SplitEntry[] }>): Transition {
  const cards = Object.fromEntries(input.items.map((item) => [item.issue, {
    itemId: item.itemId, status: item.status, blockedBy: item.blockedBy === null ? null : item.blockedBy.map((blocker) => blocker.number),
  }]));
  const state: SplitState = {
    checkpoint: "Done", login: input.login, board: input.board, cards, queue: input.entries, viewer: null, listing: null, repositoryId: null,
    created: false, view: emptyView, current: null, results: [],
  };
  if (input.entries.length === 0) return { state, actions: [] };
  return { state: { ...state, checkpoint: "Identify" }, actions: [{ type: "ReadViewer" }] };
}

export function stepSplits(state: SplitState, input: SplitInput): Transition {
  const [entry] = state.queue;
  const reject = (): never => { throw new Error(`The split stage cannot accept ${input.type} at ${state.checkpoint}.`); };
  if (!entry || ("issue" in input && input.issue !== entry.issue)) return reject();
  // A failure of the login or of the listing ends every parent that is not finished as Unknown.
  const everyUnknown = (reason: string): Transition => ({
    state: {
      ...state, checkpoint: "Done", queue: [],
      results: [...state.results, ...state.queue.map((parent) => ({ issue: parent.issue, split: { checkpoint: "Unknown" as const, reason, children: [], writes: [] } }))],
    },
    actions: [],
  });
  const { view } = state;
  const record = (write: SplitWrite, changes: Partial<View> = {}): View => ({ ...view, ...changes, writes: [...view.writes, write] });
  const task = state.current?.task;
  const child = task === undefined ? undefined : view.children[task];
  const update = (changes: Partial<ChildView>): Readonly<Record<string, ChildView>> => ({ ...view.children, [task!]: { ...child!, ...changes } });

  switch (state.checkpoint) {
    case "Identify":
      if (input.type === "ViewerReadFailed") return everyUnknown(input.reason);
      if (input.type === "ViewerRead") {
        const reason = identityReason(input.login, state.login);
        if (reason !== null) return everyUnknown(reason);
        return begin({ ...state, viewer: input.login });
      }
      return reject();
    case "List":
      if (input.type === "ChildrenListFailed") return everyUnknown(input.reason);
      if (input.type === "ChildrenListed") return begin({ ...state, listing: input.issues });
      return reject();
    case "Repository":
      if (input.type === "RepositoryReadFailed") return finish(state, "Unknown", input.reason);
      if (input.type === "RepositoryRead") return advance({ ...state, repositoryId: input.id });
      return reject();
    case "Create": {
      const write = { write: "child" as const, task };
      if (input.type === "Written" && input.child) {
        // A child that this pass created is known exactly: no parent, no blockers, and no card.
        const fresh: ChildView = { ...input.child, linked: false, blockedBy: [], card: null, state: "OPEN", stateReason: null };
        return advance({ ...state, view: record({ ...write, child: input.child.number, result: "done" }, { children: { ...view.children, [task!]: fresh } }) });
      }
      if (input.type === "WriteFailed") return finish({ ...state, view: record({ ...write, result: "failed", reason: input.reason }) }, "Split");
      if (input.type === "WritePlanned") return advance({ ...state, view: record({ ...write, result: "planned" }, { waiting: [...view.waiting, task!], planned: true }) });
      return reject();
    }
    case "Link":
    case "Add":
    case "Place":
    case "Depend": {
      if (!child) return reject();
      const blocker = state.current?.blocker === undefined ? undefined : view.children[state.current.blocker];
      const write: SplitWrite = {
        Link: { write: "link" as const, task, child: child.number },
        Add: { write: "item" as const, task, child: child.number },
        Place: { write: "status" as const, task, child: child.number, itemId: child.card?.itemId },
        Depend: { write: "dependency" as const, task, child: child.number, blockedBy: blocker?.number },
      }[state.checkpoint];
      if (input.type === "WriteFailed") return finish({ ...state, view: record({ ...write, result: "failed", reason: input.reason }) }, "Split");
      if (input.type !== "Written" && input.type !== "WritePlanned") return reject();
      const planned = input.type === "WritePlanned";
      // A planned write changes what the dry run checks next as if it were made, except that a planned card has no item ID yet.
      if (state.checkpoint === "Add" && planned) {
        return advance({ ...state, view: record({ ...write, result: "planned" }, { waiting: [...view.waiting, task!], planned: true }) });
      }
      const after: Partial<ChildView> = state.checkpoint === "Link" ? { linked: true }
        : state.checkpoint === "Add" ? { card: { itemId: input.type === "Written" ? input.itemId! : "", status: null } }
        : state.checkpoint === "Place" ? { card: { ...child.card!, status: "Planned" } }
        : { blockedBy: [...child.blockedBy ?? [], blocker!.number] };
      return advance({ ...state, view: record({ ...write, result: planned ? "planned" : "done" }, { children: update(after), ...planned ? { planned: true } : {} }) });
    }
    case "Check":
      if (input.type === "CommentsReadFailed") return finish(state, "Unknown", input.reason);
      if (input.type === "CommentsRead") {
        const found = splitComment(input.comments, state.login, entry.split.plan);
        if (found) return finish({ ...state, view: record({ write: "comment", url: found.url, result: "exists" }) }, "Children");
        return {
          state: { ...state, checkpoint: "Comment" },
          actions: [{ type: "AddComment", issue: entry.issue, subjectId: entry.issueId, body: splitCommentBody(entry.split.plan, view.children) }],
        };
      }
      return reject();
    case "Comment":
      if (input.type === "Written") return finish({ ...state, view: record({ write: "comment", url: input.url, result: "done" }) }, "Children");
      if (input.type === "WriteFailed") return finish({ ...state, view: record({ write: "comment", result: "failed", reason: input.reason }) }, "Split");
      if (input.type === "WritePlanned") return finish({ ...state, view: record({ write: "comment", result: "planned" }, { planned: true }) }, "Split");
      return reject();
    case "Done":
      return reject();
  }
}

// Starts the first parent in the queue with its children from the board read, and from the issues that the token's login created
// for a task without a child among its sub-issues, or ends the stage.
function begin(state: SplitState): Transition {
  const [entry] = state.queue;
  if (!entry) return { state: { ...state, checkpoint: "Done", current: null, view: emptyView }, actions: [] };
  const fresh = { ...state, view: emptyView, current: null };
  if (entry.children === null) return finish(fresh, "Unknown", `Issue #${entry.issue} has more sub-issues than the board read shows.`);
  const { plan } = entry.split;
  const children: Record<string, ChildView> = {};
  const facts = (number: number) => state.cards[number];
  for (const { task, child } of entry.children) {
    if (child === null) continue;
    const card = facts(child.number);
    children[task] = {
      id: child.id, number: child.number, linked: true, blockedBy: card ? card.blockedBy : null, card: card ? { itemId: card.itemId, status: card.status } : null,
      state: child.state, stateReason: child.stateReason,
    };
  }
  const unlinked = plan.tasks.filter((task) => !children[task.id]);
  if (unlinked.length > 0) {
    if (state.listing === null) return { state: { ...fresh, checkpoint: "List" }, actions: [{ type: "ListChildren", login: state.viewer! }] };
    for (const task of unlinked) {
      const listed = childOf(state.listing.map((issue) => ({ ...issue, firstLine: firstLine(issue.body) })), plan, task, state.login);
      if (listed === null) continue;
      if (listed.parent !== null && listed.parent !== entry.issue) {
        return finish(fresh, "Unknown", `Issue #${listed.number} of task ${task.id} is a sub-issue of #${listed.parent}, not of #${entry.issue}.`);
      }
      const card = facts(listed.number);
      children[task.id] = {
        id: listed.id, number: listed.number, linked: listed.parent === entry.issue, blockedBy: card ? card.blockedBy : null,
        card: card ? { itemId: card.itemId, status: card.status } : null, state: listed.state, stateReason: null,
      };
    }
  }
  return advance({ ...fresh, view: { ...emptyView, children } });
}

// Ends the current parent with its result, and starts the next one.
function finish(state: SplitState, checkpoint: SplitResult["checkpoint"], reason?: string): Transition {
  const [entry, ...rest] = state.queue;
  const children = entry.split.plan.tasks.map((task): ChildResult => {
    const child = state.view.children[task.id];
    if (!child) return { task: task.id, issue: null };
    return { task: task.id, issue: child.number, state: child.state, ...child.state === "CLOSED" && child.stateReason ? { stateReason: child.stateReason } : {} };
  });
  const split: SplitResult = { checkpoint, ...reason === undefined ? {} : { reason }, children, writes: state.view.writes };
  return begin({ ...state, queue: rest, results: [...state.results, { issue: entry.issue, split }] });
}

// The next write of the current parent (FLOW §5): the first missing child, created only on explicit absence and once per pass; then
// for each child in plan order its sub-issue link, its card, its Status Planned, and its blocked-by relations to the children that
// exist, when this pass knows its blockers; then, once all of them exist, the split comment.
function advance(state: SplitState): Transition {
  const [entry] = state.queue;
  const { view } = state;
  const { plan } = entry.split;
  const at = (checkpoint: SplitState["checkpoint"], current: SplitState["current"], action: SplitAction): Transition => ({
    state: { ...state, checkpoint, current }, actions: [action],
  });
  const missing = plan.tasks.find((task) => !view.children[task.id] && !view.waiting.includes(task.id));
  if (missing && !state.created) {
    if (state.repositoryId === null) return at("Repository", null, { type: "ReadRepositoryId" });
    return {
      state: { ...state, checkpoint: "Create", current: { task: missing.id }, created: true },
      actions: [{ type: "CreateChild", issue: entry.issue, task: missing.id, title: childTitle(plan, missing), body: childBody(plan, missing) }],
    };
  }
  const plannedOption = state.board.status?.options.find((option) => option.name === "Planned");
  for (const task of plan.tasks) {
    const child = view.children[task.id];
    if (!child || view.waiting.includes(task.id)) continue;
    const current = { task: task.id };
    if (!child.linked) return at("Link", current, { type: "AddSubIssue", issue: entry.issue, task: task.id, parentId: entry.issueId, childId: child.id });
    if (child.card === null) return at("Add", current, { type: "AddItem", issue: entry.issue, task: task.id, projectId: state.board.projectId, childId: child.id });
    if (child.card.status === null) {
      if (!state.board.status || !plannedOption) return finish(state, "Unknown", 'The board has no Status option "Planned".');
      const move = { projectId: state.board.projectId, itemId: child.card.itemId, fieldId: state.board.status.fieldId, optionId: plannedOption.id };
      return at("Place", current, { type: "SetStatus", issue: entry.issue, task: task.id, move });
    }
    if (child.blockedBy === null) continue;
    for (const key of task.blockedBy) {
      const blocker = view.children[key];
      if (!blocker || view.waiting.includes(key) || child.blockedBy.includes(blocker.number)) continue;
      return at("Depend", { task: task.id, blocker: key }, { type: "AddBlockedBy", issue: entry.issue, task: task.id, childId: child.id, blockingId: blocker.id });
    }
  }
  // Every child exists with its links once nothing waits or was planned, and every child's blockers are known and complete.
  const complete = !view.planned && plan.tasks.every((task) => {
    const child = view.children[task.id];
    return child && child.linked && child.card?.status != null && child.blockedBy !== null
      && task.blockedBy.every((key) => view.children[key] && child.blockedBy!.includes(view.children[key].number));
  });
  if (!complete) return finish(state, "Split");
  return at("Check", null, { type: "ReadComments", issue: entry.issue });
}
