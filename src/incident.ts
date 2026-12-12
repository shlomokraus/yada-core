import type { IssueComment } from "./github.ts";
import type { TimerRecord } from "./timer.ts";

// The pure incident rules: the incident issue's markers and wording, its view from GitHub's issues and comments, and the next
// write that a project's newest record calls for. The issue and its newest marker are the only record of what was posted.

export const incidentThreshold = 10;

// One issue as the incident read returns it. author is the login without the [bot] suffix, as GraphQL reports it.
export type IncidentIssue = Readonly<{ id: string; number: number; state: "OPEN" | "CLOSED"; body: string; author: string | null }>;

export type IncidentView = Readonly<{
  issue: Readonly<{ id: string; number: number; open: boolean; phase: "failing" | "recovered" }> | null;
}>;

export type IncidentAction =
  | Readonly<{ type: "CreateIssue"; title: string; body: string }>
  | Readonly<{ type: "ReopenIssue"; id: string }>
  | Readonly<{ type: "AddComment"; id: string; kind: "failing" | "recovery"; body: string }>
  | Readonly<{ type: "CloseIssue"; id: string }>;

export function incidentMarker(project: string): string {
  return `<!-- yada-incident:v1 ${JSON.stringify({ project })} -->`;
}

export function recoveredMarker(project: string): string {
  return `<!-- yada-incident-recovered:v1 ${JSON.stringify({ project })} -->`;
}

export function incidentTitle(project: string): string {
  return `Tracker incident: project ${project}`;
}

// The two sentences of a failing streak: the streak, and the last result. The incident issue and the timer hooks share them.
function failingSentences(record: TimerRecord): [string, string] {
  const status = record.exitStatus === null ? "none" : String(record.exitStatus);
  const reason = /[.!?]$/.test(record.reason) ? record.reason : `${record.reason}.`;
  return [
    `The YADA timer has failed ${record.streak} passes in a row for project "${record.project}" since ${record.firstFailureAt ?? record.startedAt}.`,
    `Last result: exit status ${status}, ${record.checkpoint ?? "no pass"}: ${reason}`,
  ];
}

// The text of a failing streak in plain words, as the timer hooks get it (Book chapter 11, "Timer hooks").
export function failingText(record: TimerRecord): string {
  return failingSentences(record).join(" ");
}

// The body of a new incident issue, and the comment of a reopened one.
export function failingBody(record: TimerRecord, owner: string): string {
  const [streak, result] = failingSentences(record);
  return [
    incidentMarker(record.project),
    `@${owner} ${streak}`,
    result,
    "The timer log on the host has every pass. YADA will comment and close this issue when a pass succeeds again.",
  ].join("\n");
}

// The text of a recovery after a streak: the recovery comment and the timer hooks share it.
export function recoveredText(project: string, recovery: Readonly<{ at: string; after: number }>): string {
  return `The YADA timer recovered for project "${project}" at ${recovery.at} after ${recovery.after} failed passes.`;
}

// The recovery comment. A healthy record without recovery data, after the record window lost the streak, names only the time.
export function recoveryBody(record: TimerRecord): string {
  const text = record.recovery
    ? recoveredText(record.project, record.recovery)
    : `The YADA timer recovered for project "${record.project}" at ${record.startedAt}.`;
  return `${recoveredMarker(record.project)}\n${text}`;
}

const firstLine = (body: string) => body.split("\n", 1)[0].replace(/\r$/, "");

// The project's incident issue: by login, with the failing marker as the first line of its body. The lowest number wins.
export function incidentCandidate(issues: readonly IncidentIssue[], project: string, login: string): IncidentIssue | null {
  const marker = incidentMarker(project);
  return issues
    .filter((issue) => issue.author === login && firstLine(issue.body) === marker)
    .reduce<IncidentIssue | null>((lowest, issue) => lowest === null || issue.number < lowest.number ? issue : lowest, null);
}

// comments are the candidate's comments in GitHub's order. The phase is the newest marker by login: the body counts as failing.
export function incidentView(issues: readonly IncidentIssue[], comments: readonly IssueComment[], project: string, login: string): IncidentView {
  const issue = incidentCandidate(issues, project, login);
  if (!issue) return { issue: null };
  let phase: "failing" | "recovered" = "failing";
  for (const comment of comments) {
    if (comment.author !== login) continue;
    const line = firstLine(comment.body);
    if (line === incidentMarker(project)) phase = "failing";
    else if (line === recoveredMarker(project)) phase = "recovered";
  }
  return { issue: { id: issue.id, number: issue.number, open: issue.state === "OPEN", phase } };
}

// Whether the record can call for an incident write, so the round must read the incident issue.
export function needsIncidentRead(record: TimerRecord, threshold = incidentThreshold): boolean {
  return record.classification === "healthy" || (record.classification === "failed" && record.streak >= threshold);
}

// The incident file, .yada/cache/incidents.json: the view of each project that the last incident read read, after its last
// confirmed write. It counts from its readAt for less than incidentFileAge, so a change that YADA did not make, such as a manual
// reopen, shows within that time. A missing or malformed file does not count, so the file is safe to remove.
export type IncidentViews = ReadonlyMap<string, IncidentView>;

// The maximum age of the file's read, in milliseconds.
export const incidentFileAge = 60 * 60 * 1000;

export function incidentFileText(readAt: string, views: IncidentViews): string {
  return JSON.stringify({ version: 1, readAt, views: Object.fromEntries(views) });
}

const wellFormedView = (view: any) => view !== null && typeof view === "object" && (view.issue === null || (
  typeof view.issue === "object" && typeof view.issue.id === "string" && Number.isInteger(view.issue.number)
  && typeof view.issue.open === "boolean" && (view.issue.phase === "failing" || view.issue.phase === "recovered")
));

// The views in the file's text at now, or null: no file, a malformed file, or a readAt that is in the future or not under
// incidentFileAge old.
export function incidentViews(text: string | null, now: string): IncidentViews | null {
  if (text === null) return null;
  let file: any;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (file === null || typeof file !== "object" || file.version !== 1 || typeof file.readAt !== "string") return null;
  const age = Date.parse(now) - Date.parse(file.readAt);
  if (!(age >= 0 && age < incidentFileAge)) return null;
  if (file.views === null || typeof file.views !== "object" || Array.isArray(file.views)) return null;
  const entries = Object.entries(file.views);
  if (!entries.every(([, view]) => wellFormedView(view))) return null;
  return new Map(entries.map(([project, view]: [string, any]) => [project, { issue: view.issue && {
    id: view.issue.id, number: view.issue.number, open: view.issue.open, phase: view.issue.phase,
  } }]));
}

// Whether the record calls for an incident read: it can call for a write, and the counted views have no view of its project or
// one that gives a write.
export function incidentReadDue(record: TimerRecord, views: IncidentViews | null, owner: string, threshold = incidentThreshold): boolean {
  if (!needsIncidentRead(record, threshold)) return false;
  const view = views?.get(record.project);
  return view === undefined || incidentStep(record, view, owner, threshold) !== null;
}

// The next incident write for the project's newest record, or null. The shell applies it again after each confirmed write.
// A reopen comes before its comment, and the recovery comment before the close, so a stop between two writes leaves a view
// that this table completes without a second post. A failing incident that the owner closed stays closed.
export function incidentStep(record: TimerRecord, view: IncidentView, owner: string, threshold = incidentThreshold): IncidentAction | null {
  const issue = view.issue;
  if (record.classification === "failed" && record.streak >= threshold) {
    if (!issue) return { type: "CreateIssue", title: incidentTitle(record.project), body: failingBody(record, owner) };
    if (issue.phase === "failing") return null;
    return issue.open ? { type: "AddComment", id: issue.id, kind: "failing", body: failingBody(record, owner) } : { type: "ReopenIssue", id: issue.id };
  }
  if (record.classification === "healthy" && issue) {
    if (issue.phase === "failing") return { type: "AddComment", id: issue.id, kind: "recovery", body: recoveryBody(record) };
    if (issue.open) return { type: "CloseIssue", id: issue.id };
  }
  return null;
}

// The view after GitHub confirmed the write. created is the new issue of a CreateIssue.
export function applyIncidentWrite(view: IncidentView, action: IncidentAction, created: Readonly<{ id: string; number: number }> | null = null): IncidentView {
  if (action.type === "CreateIssue") {
    if (!created) throw new Error("A created incident issue needs its ID and number.");
    return { issue: { id: created.id, number: created.number, open: true, phase: "failing" } };
  }
  if (!view.issue) throw new Error(`An incident write ${action.type} needs an incident issue.`);
  switch (action.type) {
    case "ReopenIssue": return { issue: { ...view.issue, open: true } };
    case "CloseIssue": return { issue: { ...view.issue, open: false } };
    case "AddComment": return { issue: { ...view.issue, phase: action.kind === "failing" ? "failing" : "recovered" } };
  }
}

// The stall alert: the loop's alert when a round writes no log line for the silence limit. It comments on the lowest open issue by
// login whose body starts with the stall marker, or else opens one. The owner closes it. Each alert mentions the owner.
export const stallMarker = "<!-- yada-timer-stall:v1 -->";
export const stallTitle = "Timer stall";

export type StallAction = Readonly<{ type: "CreateIssue"; title: string; body: string }> | Readonly<{ type: "AddComment"; id: string; body: string }>;

// The text of a stall: the stall alert and the timer hooks share it.
export function stallText(round: number, since: string, silentMs: number): string {
  return `Round ${round} of the YADA timer has written no log line for ${Math.floor(silentMs / 1000)} s, since ${since}. A pass or the round can hang.`;
}

export function stallBody(owner: string, round: number, since: string, silentMs: number): string {
  return [
    stallMarker,
    `@${owner} ${stallText(round, since, silentMs)}`,
    "The loop stops the round at the round limit. Check the timer log on the host and `npm run timer:status`. Close this issue when the timer runs again.",
  ].join("\n");
}

export function stallAlertStep(issues: readonly IncidentIssue[], login: string, body: string): StallAction {
  const open = issues
    .filter((issue) => issue.author === login && issue.state === "OPEN" && firstLine(issue.body) === stallMarker)
    .reduce<IncidentIssue | null>((lowest, issue) => lowest === null || issue.number < lowest.number ? issue : lowest, null);
  return open ? { type: "AddComment", id: open.id, body } : { type: "CreateIssue", title: stallTitle, body };
}
