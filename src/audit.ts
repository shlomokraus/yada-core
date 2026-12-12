import { createHash } from "node:crypto";
import { join } from "node:path";
import { auditFolderPath } from "./audit-folder.ts";
import type { AuditStep } from "./audit-folder.ts";
import { signature } from "./flow.ts";
import { roleEnvironment } from "./agent-environment.ts";
import type { CreatedIssue, IssueComment } from "./github.ts";
import { agentTitle } from "./issue-workspace.ts";
import type { AgentCreation } from "./paseo.ts";
import { trusted } from "./questions.ts";
import { derivedAgentId, derivedMessageId } from "./request.ts";
import type { BoardItem, ProjectConfiguration } from "./startup.ts";

// The start of the Auditor (Book chapter 23): in hub mode, one read-only agent for each issue that YADA closed as completed, which
// reads only its audit folder. These are the pure decisions. src/audit-runner.ts makes the reads and the writes.

// A candidate closed at most this long before the pass (#110 D-5).
export const auditWindowMs = 7 * 24 * 3_600_000;

// One issue gets one audit: the same repository and issue always give the same key, and so the same agent ID (#110 C-1).
export function auditKey(repository: string, issue: number): string {
  return createHash("sha256").update(JSON.stringify(["yada.audit.v1", repository, issue])).digest("hex");
}

// The board items that can be audit candidates (#110 C-7), oldest close first, equal closes in board order: the issue is no sub-issue,
// the card is in Done, GitHub shows the issue CLOSED with the state reason COMPLETED, and its close is at or after since and at most
// auditWindowMs before now. A sub-issue gets no closure comment, and the audit of its parent covers it.
// The closure comment, the last condition, needs a read of the issue's comments (closedByYada in src/questions.ts).
export function auditCandidates(items: readonly BoardItem[], since: string, now: string): BoardItem[] {
  return items.filter((item) => item.parent === null && item.status === "Done" && item.state === "CLOSED" && item.stateReason === "COMPLETED" && item.closedAt !== null
    && Date.parse(item.closedAt) >= Date.parse(since) && Date.parse(now) - Date.parse(item.closedAt) <= auditWindowMs)
    .map((item, index) => ({ item, index })).sort((a, b) => Date.parse(a.item.closedAt!) - Date.parse(b.item.closedAt!) || a.index - b.index)
    .map(({ item }) => item);
}

// The Auditor of issue N: prompt is the rendered Auditor prompt (readRolePrompt), workspace the issue's Paseo workspace with its
// worktree's directory, closedAt the issue's close, root YADA's root directory, and path the host's PATH.
export type AuditStart = Readonly<{
  projectName: string; configuration: ProjectConfiguration; issue: number; closedAt: string; workspace: Readonly<{ id: string; directory: string }>;
  prompt: string; root: string; path: string;
}>;

// The Auditor's creation (#135): in the issue's workspace, so Paseo shows it in the issue's entry, without a worktree and without an MCP
// server. Its cwd is the workspace's worktree, and its first message names the audit folder in it, the brief, and the check command of
// the report in YADA's root (src/audit-check-cli.ts). Its token is the one of the role's github setting.
export function auditCreation(input: AuditStart): AgentCreation | Error {
  const { projectName, configuration, issue, closedAt, workspace, prompt, root, path } = input;
  const folder = auditFolderPath(workspace.directory);
  const agent = configuration.dispatch?.roles.Auditor;
  if (agent === undefined) return new Error("The project configures no Auditor agent.");
  const { repository } = configuration.github;
  const key = auditKey(repository, issue);
  // In login mode the guard also permits YADA's repository, which gets the fixes of YADA (#197 C-2).
  const yada = configuration.dispatch!.audit?.yadaRepository;
  const env = roleEnvironment(configuration.dispatch!, yada === undefined || yada === repository ? [repository] : [repository, yada], "Auditor", agent, root, path);
  return {
    idempotencyKey: key,
    agentId: derivedAgentId(key),
    clientMessageId: derivedMessageId(key),
    provider: agent.provider,
    model: agent.model,
    modeId: agent.modeId,
    ...agent.thinkingOptionId === undefined ? {} : { thinkingOptionId: agent.thinkingOptionId },
    cwd: workspace.directory,
    systemPrompt: prompt,
    initialPrompt: `Audit folder: ${folder}\nBrief: audit the process of issue #${issue} of ${repository}, closed as completed at ${closedAt}. `
      + `Write your report to ${folder}/report.json.\nCheck command: node ${join(root, "src", "audit-check-cli.ts")} ${folder}/report.json`,
    workspaceId: workspace.id,
    labels: { "yada.project": repository, "yada.issue": String(issue), "yada.key": key, "yada.role": "Auditor" },
    title: agentTitle(projectName, issue, "Auditor"),
    ...env === undefined ? {} : { env },
  };
}

// One write of the Auditor's outputs in this pass: a backlog issue, the record line, or the audit comment. url is the new issue's or
// comment's, title and repository a planned issue's, and reason a failed write's.
export type AuditWrite = Readonly<{
  write: "issue" | "record" | "comment"; result: "created" | "written" | "posted" | "planned" | "failed"; url?: string; title?: string; repository?: string;
  reason?: string;
}>;

// One candidate's start: exists when Paseo has a creation for its key, with the receipt's problem as reason when it has one. skipped
// when Paseo lists no workspace of the issue: the issue gets no Auditor, and an ended Auditor no outputs. created, planned, failed, and
// uncertain are the outcome of this pass's start. folder is the audit folder in the issue's workspace, or null when Paseo lists no
// workspace of the issue. outputs holds this pass's writes of an Auditor whose run ended.
export type AuditResult = Readonly<{
  issue: number; operationId: string; agentId: string; folder: string | null; start: "exists" | "skipped" | "created" | "planned" | "failed" | "uncertain" | "faulted";
  reason?: string; outputs?: readonly AuditWrite[];
}>;
// The printed field of the audit stage: its results, and its reason when a read or a write failed.
export type AuditReport = Readonly<{ results: readonly AuditResult[]; reason?: string }>;

// The stage failed: a read or a write failed, or the start failed or is uncertain. A faulted candidate is no failure of the pass (#636).
export function auditFailed(report: AuditReport | undefined): boolean {
  return report !== undefined && (report.reason !== undefined || report.results.some((result) => result.start === "failed" || result.start === "uncertain"
    || (result.outputs ?? []).some((output) => output.result === "failed")));
}

// The report of the Auditor (#110 C-3), as the Auditor prompt gives it. A fix's target is yada for a fix of YADA's prompts, Book or
// code, and project otherwise. A fix without a target, from a report of an earlier prompt, is a project fix (#197 C-1, D-3).
export type AuditFix = Readonly<{ title: string; body: string; kind: "bug" | "enhancement"; target?: "project" | "yada" }>;
export type AuditFindings = Readonly<{
  version: 1;
  summary: string;
  agents: readonly Readonly<{
    agentId: string; brief: "done" | "drifted"; drift: string;
    time: readonly Readonly<{ what: string; ms: number; evidence: string }>[]; wasted: readonly Readonly<{ call: string; reason: string }>[];
  }>[];
  promptFaults: readonly Readonly<{ kind: "duplicate" | "contradiction" | "mixed"; file: string; line: number; text: string }>[];
  bottlenecks: readonly Readonly<{ title: string; evidence: string; fix: AuditFix }>[];
}>;

// The most bottlenecks, and so backlog issues, of one audit (#110 question 4).
export const auditBottleneckLimit = 5;
export const auditSummaryLimit = 600;

type Check = (value: unknown) => boolean;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text: Check = (value) => typeof value === "string";
const filled: Check = (value) => typeof value === "string" && value.trim() !== "";
const oneOf = (...values: string[]): Check => (value) => values.includes(value as string);
const list = (item: Check): Check => (value) => Array.isArray(value) && value.every(item);
const shape = (fields: Readonly<Record<string, Check>>): Check => (value) => isObject(value) && Object.entries(fields).every(([name, check]) => check(value[name]));
const agentItem = shape({
  agentId: filled, brief: oneOf("done", "drifted"), drift: text,
  time: list(shape({ what: text, ms: (value) => Number.isFinite(value) && (value as number) >= 0, evidence: text })), wasted: list(shape({ call: text, reason: text })),
});
const faultItem = shape({ kind: oneOf("duplicate", "contradiction", "mixed"), file: filled, line: (value) => Number.isSafeInteger(value) && (value as number) > 0, text });
const bottleneckItem = shape({
  title: filled, evidence: text,
  fix: shape({ title: filled, body: filled, kind: oneOf("bug", "enhancement"), target: (value) => value === undefined || oneOf("project", "yada")(value) }),
});

// The report in report.json's text, with the first auditBottleneckLimit bottlenecks, or the reason why it is not a valid report. The
// reason names the first field that is not valid.
export function auditReport(json: string): AuditFindings | Error {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return new Error("report.json is not valid JSON");
  }
  if (!isObject(value)) return new Error("report.json is not a JSON object");
  if (value.version !== 1) return new Error("report.json has no version 1");
  if (!filled(value.summary) || (value.summary as string).length > auditSummaryLimit) {
    return new Error(`report.json has no valid summary of ${auditSummaryLimit} characters or less`);
  }
  for (const [name, item] of [["agents", agentItem], ["promptFaults", faultItem], ["bottlenecks", bottleneckItem]] as const) {
    const items = value[name];
    if (!Array.isArray(items)) return new Error(`report.json has no valid ${name}`);
    const index = items.findIndex((entry) => !item(entry));
    if (index >= 0) return new Error(`report.json has no valid ${name}[${index}]`);
  }
  const report = value as unknown as AuditFindings;
  return {
    version: 1, summary: report.summary, agents: report.agents, promptFaults: report.promptFaults, bottlenecks: report.bottlenecks.slice(0, auditBottleneckLimit),
  };
}

// The copy of a report.json that is not valid, in the audits root (#295): the stage writes it before the failure comment, and so
// before the archive of the workspace. Its name comes from the repository and the issue, so a repeated pass writes the same file.
export function keptReportPath(audits: string, repository: string, issue: number): string {
  return join(audits, `${repository.replaceAll("/", "-")}-${issue}-invalid.json`);
}

// The facts of the next output of an audit (Book chapter 23, "The outputs"). The audit folder gives admittedAt, steps, and roles, the
// role of each agent of the folder by its ID. report is the Auditor's report, or the reason why its run gave no valid report.
// yadaRepository gets the yada fixes. created holds the issues that YADA's login created, by their repository: the audited one and
// YADA's. recorded tells if the records file has the issue's line. kept is the copy of a report.json that is not valid (keptReportPath).
export type AuditOutputFacts = Readonly<{
  repository: string; yadaRepository: string; issue: number; agentLogin: string; admittedAt: string | null; closedAt: string; steps: readonly AuditStep[];
  roles: Readonly<Record<string, string>>; report: AuditFindings | Error; created: Readonly<Record<string, readonly CreatedIssue[]>>; recorded: boolean;
  kept?: string;
}>;
// The record line of one audit (#110 C-4): the steps, the wasted calls per role, the finding counts, the fixes as owner/name#number
// (#197 C-7), and the failure.
export type AuditRecord = Readonly<{
  issue: number; agentId: string; admittedAt: string | null; closedAt: string; durationMs: number | null; steps: readonly AuditStep[];
  wasted: Readonly<Record<string, number>>; findings: Readonly<{ drifted: number; promptFaults: number; bottlenecks: number }> | null;
  fixes: readonly string[]; failure: string | null;
}>;
export type AuditOutput =
  | Readonly<{ type: "File"; repository: string; fix: string; title: string; body: string; labels: readonly string[] }>
  | Readonly<{ type: "Record"; record: AuditRecord }>
  | Readonly<{ type: "Comment"; body: string }>;

// The next output of an audit whose Auditor run ended, in this order: a backlog issue for the first fix that has none, then the record
// line, then the comment. A yada fix goes to YADA's repository with yada-lesson, and a project fix to the audited repository (#197).
// In another repository than the audited one, the fix's marker also names the audited repository (#197 C-5, D-5). A run without a valid report gives only the record and the comment. The caller asks only while the issue has
// no audit comment (auditCommented).
export function auditOutput(facts: AuditOutputFacts): AuditOutput {
  const { issue, report, steps } = facts;
  const agentId = derivedAgentId(auditKey(facts.repository, issue));
  const durationMs = facts.admittedAt === null ? null : Date.parse(facts.closedAt) - Date.parse(facts.admittedAt);
  const marker = `<!-- yada-audit:v1 ${JSON.stringify({ issue })} -->`;
  if (report instanceof Error) {
    const failure = report.message;
    if (!facts.recorded) {
      return { type: "Record", record: { issue, agentId, admittedAt: facts.admittedAt, closedAt: facts.closedAt, durationMs, steps, wasted: {}, findings: null, fixes: [], failure } };
    }
    const copy = facts.kept === undefined ? "" : ` YADA kept the report in ${facts.kept}.`;
    return { type: "Comment", body: `${signature}\n\nAudit of #${issue}: the Auditor run ${agentId} ended without a valid report: ${failure.replace(/\.$/, "")}.${copy}\n\n${marker}` };
  }
  const authors = [facts.agentLogin, `${facts.agentLogin}[bot]`];
  const fixes: string[] = [];
  for (const { title, evidence, fix } of report.bottlenecks) {
    const yada = fix.target === "yada";
    const repository = yada ? facts.yadaRepository : facts.repository;
    const hash = createHash("sha256").update(JSON.stringify([fix.title, fix.body, fix.kind])).digest("hex").slice(0, 16);
    const fixMarker = `<!-- yada-audit-fix:v1 ${JSON.stringify(repository === facts.repository ? { issue, fix: hash } : { repository: facts.repository, issue, fix: hash })} -->`;
    const filed = (facts.created[repository] ?? []).find((candidate) => candidate.author !== null && authors.includes(candidate.author)
      && candidate.body.split(/\r?\n/).some((line) => line.trim() === fixMarker));
    if (filed) {
      const reference = `${repository}#${filed.number}`;
      if (!fixes.includes(reference)) fixes.push(reference);
      continue;
    }
    const heading = line(fix.title);
    return {
      type: "File", repository, fix: hash, title: `[agent-audit] ${heading.length <= 120 ? heading : `${heading.slice(0, 119)}…`}`,
      labels: ["agent:backlog", fix.kind, ...yada ? ["yada-lesson"] : []],
      body: [
        signature, "", "## Observed behavior", "", line(title), "", clean(evidence), "", "## Expected behavior", "", clean(fix.body), "",
        "## Found in", "", `The audit of ${facts.repository}#${issue} by the Auditor run ${agentId}.`, "", fixMarker,
      ].join("\n"),
    };
  }
  const wasted = wastedCalls(report, facts.roles);
  if (!facts.recorded) {
    const findings = { drifted: report.agents.filter((agent) => agent.brief === "drifted").length, promptFaults: report.promptFaults.length, bottlenecks: report.bottlenecks.length };
    return { type: "Record", record: { issue, agentId, admittedAt: facts.admittedAt, closedAt: facts.closedAt, durationMs, steps, wasted, findings, fixes, failure: null } };
  }
  const longest = steps.reduce<AuditStep | null>((found, step) => step.delayMs !== null && (found === null || step.delayMs > found.delayMs!) ? step : found, null);
  const calls = Object.entries(wasted).map(([role, count]) => `${role} ${count}`);
  return {
    type: "Comment",
    body: [
      signature, "", `Audit of #${issue} by the Auditor: ${line(report.summary)}`, "",
      `- Time from admission to close: ${durationMs === null ? "unknown" : duration(durationMs)}, in ${steps.length} ${steps.length === 1 ? "step" : "steps"}.`,
      `- Longest delay from a command to its agent's start: ${longest === null ? "unknown" : `${longest.role}, ${longest.command}, ${duration(longest.delayMs!)}`}.`,
      `- Wasted tool calls: ${calls.length === 0 ? "None" : calls.join(", ")}.`,
      `- Fixes for the backlog: ${fixes.length === 0 ? "None" : fixes.join(", ")}.`, "", marker,
    ].join("\n"),
  };
}

// The wasted calls of the report's agents by the role of each agent of the folder, most first, then by role. An agent that the folder
// does not have does not count.
function wastedCalls(report: AuditFindings, roles: Readonly<Record<string, string>>): Record<string, number> {
  const counts = new Map<string, number>();
  for (const agent of report.agents) {
    const role = Object.hasOwn(roles, agent.agentId) ? roles[agent.agentId] : undefined;
    if (role !== undefined && agent.wasted.length > 0) counts.set(role, (counts.get(role) ?? 0) + agent.wasted.length);
  }
  return Object.fromEntries([...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0)));
}

// The report's text without an HTML comment marker, which could hide text or forge a marker of YADA (#110 C-4), and without spaces at
// its ends. line also makes it one line.
function clean(value: string): string {
  let result = value;
  for (let previous = ""; previous !== result;) {
    previous = result;
    result = result.replaceAll("<!--", "").replaceAll("-->", "");
  }
  return result.trim();
}
const line = (value: string) => clean(value).replace(/\s+/g, " ");

// A duration in hours, minutes, and seconds, without the parts that are 0: 2 h 5 s, 2 min 5 s, or 0 s.
function duration(ms: number): string {
  const seconds = Math.floor(Math.max(ms, 0) / 1000);
  const parts = [[Math.floor(seconds / 3600), "h"], [Math.floor(seconds / 60) % 60, "min"], [seconds % 60, "s"]] as const;
  const shown = parts.filter(([count]) => count > 0).map(([count, unit]) => `${count} ${unit}`);
  return shown.length === 0 ? "0 s" : shown.join(" ");
}

// The issue has its audit comment: a comment that the agent login wrote, edited by nobody else, whose last line is the issue's audit
// marker.
export function auditCommented(comments: readonly IssueComment[], agentLogin: string, issue: number): boolean {
  const marker = `<!-- yada-audit:v1 ${JSON.stringify({ issue })} -->`;
  return comments.some((comment) => trusted(comment, agentLogin) && comment.body.trimEnd().split("\n").at(-1)!.trim() === marker);
}

// The issues of the records file's text that have a record line. A line that is not a record does not count.
export function recordedIssues(records: string): Set<number> {
  const issues = new Set<number>();
  for (const entry of records.split("\n")) {
    try {
      const value = JSON.parse(entry) as unknown;
      if (isObject(value) && Number.isSafeInteger(value.issue)) issues.add(value.issue as number);
    } catch {
      // A line that a stopped write left, or an empty line.
    }
  }
  return issues;
}

// The records file's text with the record's line after the others.
export function recordsText(records: string, record: AuditRecord): string {
  return `${records === "" || records.endsWith("\n") ? records : `${records}\n`}${JSON.stringify(record)}\n`;
}

// The issues whose workspace waits for their audit (Book chapter 23): the candidates of the pass, without those that the audit stage
// found with the audit comment. A candidate without YADA's closure comment waits for it. The audit comment is the last output, so the workspace keeps
// the audit folder until the outputs are made from it. unaudited is that stage's list, or null when the stage did not run. A candidate
// that the stage did not reach in this pass waits too.
export function auditedIssues(items: readonly BoardItem[], since: string, now: string, stage: Readonly<{ unaudited: readonly number[] }> | null): number[] {
  return auditCandidates(items, since, now).map((item) => item.issue).filter((issue) => !stage?.unaudited.includes(issue));
}

// The issues whose card waits for their audit (Book chapter 8): the candidates of the pass, without those that the audit stage found
// with the audit comment or without YADA's closure comment. A candidate that the stage did not reach in this pass waits only when its
// comments show neither. stage is the audit stage's state, or null when it did not run: then every candidate waits.
export function auditWaits(
  items: readonly BoardItem[], since: string, now: string, stage: Readonly<{ unaudited: readonly number[]; unclosed: readonly number[] }> | null,
): number[] {
  return auditCandidates(items, since, now).map((item) => item.issue).filter((issue) => !stage?.unaudited.includes(issue) && !stage?.unclosed.includes(issue));
}
