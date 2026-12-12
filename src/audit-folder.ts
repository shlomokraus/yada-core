import { join } from "node:path";
import { roleEvents } from "./events.ts";
import type { EventLogins, EventPullRequest, Role, RoleEvent, RoleFacts } from "./events.ts";
import type { CreatedIssue } from "./github.ts";
import type { AgentState, TimelineEntry } from "./paseo.ts";
import { markerFields } from "./questions.ts";
import { derivedAgentId, derivedMessageId } from "./request.ts";
import { eventKey } from "./role-start.ts";
import { parseRecord, passHeader } from "./timer.ts";

// The audit folder of one closed issue (Book chapter 23): every fact that the Auditor reads, as files. auditFolder only builds the
// contents from facts that the caller read. It reads and writes nothing.

// One issue of the audit: the closed issue or one of its sub-issues, with GitHub's state, and its role facts: the issue, its comments
// with their bodies as created, and its pull requests with their comments and reviews.
export type AuditIssue = Readonly<{ state: "OPEN" | "CLOSED"; stateReason: string | null; closedAt: string | null; facts: RoleFacts }>;
// One agent of the issue or of a sub-issue: its Paseo state, the system prompt that Paseo stored for it, or null, and every entry of
// its timeline.
export type AuditAgent = Readonly<{ state: AgentState; systemPrompt: string | null; entries: readonly TimelineEntry[] }>;
// repository is the project's repository, head YADA's HEAD commit, and admittedAt the issue's admission, or null when unknown.
// issues holds the closed issue first, then its sub-issues. diffs holds the diff of each pull request by its number. created holds
// the issues that YADA's login created, by repository: the audited one, then YADA's when it is another one. backlog.json takes the
// open fixes of earlier audits from them. prompts holds each file of YADA's prompts/ directory, by its path inside that directory. project is the project's name in the timer log, and log holds the
// lines of the timer logs of the issue's days, oldest first, or none without a log file.
export type AuditFacts = Readonly<{
  repository: string;
  head: string;
  admittedAt: string | null;
  logins: EventLogins;
  issues: readonly AuditIssue[];
  agents: readonly AuditAgent[];
  diffs: Readonly<Record<number, string>>;
  created: readonly Readonly<{ repository: string; issues: readonly CreatedIssue[] }>[];
  prompts: readonly Readonly<{ path: string; text: string }>[];
  project: string;
  log: readonly string[];
}>;
// One file of the folder: its path inside the folder and its text.
export type AuditFile = Readonly<{ path: string; text: string }>;

// One command or other role event and the start of its agent: the agent's first timeline entry, or for a message to a living agent,
// the entry of that message. agentId, startedAt, and delayMs are null when no agent of the audit has the event.
export type AuditStep = Readonly<{
  issue: number; role: Role; command: string; at: string; agentId: string | null; startedAt: string | null; delayMs: number | null;
}>;

// The root of the audits' records files: YADA_AUDITS, or else .local/state/yada/audits in the home directory.
export function auditsRoot(env: Readonly<Record<string, string | undefined>>, home: string): string {
  return env.YADA_AUDITS || join(home, ".local", "state", "yada", "audits");
}

// The folder of an issue's audit: .yada-audit in the worktree of the issue's workspace. Its own .gitignore makes git ignore it.
export function auditFolderPath(worktree: string): string {
  return join(worktree, ".yada-audit");
}

const redacted = "[redacted]";
// The usual forms of a GitHub token, and a PEM private key, also inside a JSON string where its line breaks are \n.
const secrets: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

// The text with each GitHub token and each private key replaced by [redacted].
export function redact(text: string): string {
  return secrets.reduce((result, pattern) => result.replace(pattern, redacted), text);
}

// The role events of the audit's issues, once each, oldest first. Events before the admission do not count. The second value holds the
// reason of each issue whose events are unknown, because a comment that could start a role has no known body as created.
function commands(facts: AuditFacts): [RoleEvent[], string[]] {
  const since = facts.admittedAt ?? new Date(0).toISOString();
  const found: RoleEvent[] = [];
  const unknown: string[] = [];
  for (const issue of facts.issues) {
    const events = roleEvents(issue.facts, facts.logins, since);
    if (typeof events === "string") unknown.push(events);
    else for (const event of events) if (!found.some((other) => other.id === event.id)) found.push(event);
  }
  return [stable(found, (event) => event.createdAt), unknown];
}

// The steps of the audit, one per role event in the order of the events (Book chapter 23). The agent of an event is the agent with
// the ID that its key derives, or the agent whose timeline has a user message with the event's message ID as messageId or
// clientMessageId, or with a line that is the event's context: a JSON object whose github.delivery_id is the event's node ID. An event
// that joins a round has the key and the context of its round's first event (Book chapter 19, "The key").
export function auditSteps(repository: string, events: readonly RoleEvent[], agents: readonly AuditAgent[]): AuditStep[] {
  return events.map((event) => {
    const key = eventKey(repository, event);
    const created = agents.find((agent) => agent.state.id === derivedAgentId(key));
    const messageId = derivedMessageId(key);
    const sent = (entry: TimelineEntry) => entry.item.type === "user_message"
      && (entry.item.messageId === messageId || entry.item.clientMessageId === messageId
        || (typeof entry.item.text === "string" && entry.item.text.split(/\r?\n/).some((line) => deliveryId(line) === (event.keyId ?? event.id))));
    const start = created
      ? { agentId: created.state.id, entry: created.entries[0] }
      : agents.flatMap((agent) => agent.entries.filter(sent).map((entry) => ({ agentId: agent.state.id, entry })))[0];
    const startedAt = start?.entry?.timestamp ?? null;
    return {
      issue: event.issue, role: event.role, command: event.url, at: event.createdAt, agentId: start?.agentId ?? null, startedAt,
      delayMs: startedAt === null ? null : Date.parse(startedAt) - Date.parse(event.createdAt),
    };
  });
}

function deliveryId(line: string): unknown {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line)?.github?.delivery_id;
  } catch {
    return undefined;
  }
}

// One timed event of timeline.json. Its other fields depend on its kind.
type Event = Readonly<{ at: string; kind: string } & Record<string, unknown>>;

// The timed events of the issue and its sub-issues, oldest first: the admission, each command, each agent's creation, first and last
// timeline entry, and archive, each question and its first answer, each merge, and each close.
function events(facts: AuditFacts, found: readonly RoleEvent[], steps: readonly AuditStep[], pullRequests: readonly EventPullRequest[]): Event[] {
  const list: Event[] = [];
  const [closed] = facts.issues;
  if (facts.admittedAt !== null) list.push({ at: facts.admittedAt, kind: "admission", issue: closed.facts.issue.number });
  found.forEach((event, index) => list.push({ at: event.createdAt, kind: "command", issue: event.issue, role: event.role, url: event.url, agentId: steps[index].agentId }));
  for (const { state, entries } of facts.agents) {
    const agent = { agentId: state.id, role: state.labels["yada.role"] ?? null, issue: Number(state.labels["yada.issue"]) || null };
    if (state.createdAt !== null) list.push({ at: state.createdAt, kind: "agent created", ...agent });
    if (entries.length > 0) {
      list.push({ at: entries[0].timestamp, kind: "agent first entry", ...agent });
      list.push({ at: entries.at(-1)!.timestamp, kind: "agent last entry", ...agent });
    }
    if (state.archivedAt !== null) list.push({ at: state.archivedAt, kind: "agent archived", ...agent });
  }
  for (const issue of facts.issues) {
    const { number } = issue.facts.issue;
    for (const comment of issue.facts.comments) {
      const fields = comment.author === facts.logins.author && comment.body !== null ? markerFields(comment.body, "yada-question:v1") : null;
      if (typeof fields?.id !== "string") continue;
      const id = fields.id;
      list.push({ at: comment.createdAt, kind: "question", issue: number, id, url: comment.url });
      const answer = issue.facts.comments.find((other) => Date.parse(other.createdAt) > Date.parse(comment.createdAt) && other.body !== null
        && new RegExp(`^yada ${escape(id)} \\S+$`).test(other.body.split("\n", 1)[0].trim()));
      if (answer) {
        const word = answer.body!.split("\n", 1)[0].trim().split(" ")[2];
        list.push({ at: answer.createdAt, kind: "answer", issue: number, id, answer: word, author: answer.author, url: answer.url });
      }
    }
    if (issue.closedAt !== null) list.push({ at: issue.closedAt, kind: "close", issue: number, stateReason: issue.stateReason });
  }
  for (const pr of pullRequests) if (pr.merged) list.push({ at: pr.merged.at, kind: "merge", pullRequest: pr.number, url: pr.url, commit: pr.merged.commit });
  return stable(list, (event) => event.at);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The items sorted by their time, oldest first. Equal times keep their order.
function stable<T>(items: readonly T[], time: (item: T) => string): T[] {
  return items.map((item, index) => ({ item, index })).sort((a, b) => Date.parse(time(a.item)) - Date.parse(time(b.item)) || a.index - b.index).map(({ item }) => item);
}

// One issue of a pass's printed output: its checkpoint, the reason of its flow or of its hold, and the flow's write, each "none" when the
// output has none.
type PassIssue = Readonly<{ issue: number; checkpoint: string; reason: string; write: string }>;

// The issues of a pass's printed output: the JSON object from its first line "{" to the next line "}". Output without that object gives
// none.
function passIssues(output: readonly string[]): PassIssue[] {
  const start = output.indexOf("{");
  const end = output.indexOf("}", start);
  if (start < 0 || end < 0) return [];
  let printed: unknown;
  try {
    printed = JSON.parse(output.slice(start, end + 1).join("\n"));
  } catch {
    return [];
  }
  const issues = (printed as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues)) return [];
  const text = (value: unknown) => value === null || value === undefined || value === "" ? "none" : typeof value === "string" ? value : JSON.stringify(value);
  return issues.filter((entry) => typeof entry?.issue === "number").map((entry) => ({
    issue: entry.issue, checkpoint: text(entry.checkpoint),
    reason: text(typeof entry.flow?.reason === "string" ? entry.flow.reason : entry.reason), write: text(entry.flow?.write),
  }));
}

// The text of passes.txt (Book chapter 23): from the timer log's lines, oldest first, one line for each pass of the project where the
// checkpoint, the reason, or the write of one of the issues changed, and one line for each failed pass of the project, with its reason.
export function passHistory(lines: readonly string[], project: string, issues: readonly number[]): string {
  const history: string[] = [];
  const last = new Map<number, string>();
  const header = `${passHeader} ${project} `;
  let block: { at: string; output: string[] } | null = null;
  const end = () => {
    for (const entry of block === null ? [] : passIssues(block.output)) {
      if (!issues.includes(entry.issue)) continue;
      const state = `${entry.checkpoint} | reason: ${entry.reason} | write: ${entry.write}`;
      if (last.get(entry.issue) === state) continue;
      last.set(entry.issue, state);
      history.push(`${block!.at} #${entry.issue} ${state}`);
    }
    block = null;
  };
  for (const line of lines) {
    if (line.startsWith("| ")) {
      block?.output.push(line.slice(2));
      continue;
    }
    end();
    if (line.startsWith(header) && !Number.isNaN(Date.parse(line.slice(header.length)))) block = { at: line.slice(header.length), output: [] };
    const record = parseRecord(line);
    if (record?.project === project && record.classification === "failed") {
      history.push(`${record.startedAt} failed pass | checkpoint: ${record.checkpoint ?? "none"} | reason: ${record.reason}`);
    }
  }
  end();
  return history.map((line) => `${line}\n`).join("");
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

// The files of the audit folder (Book chapter 23), sorted by path, with each secret redacted.
export function auditFolder(facts: AuditFacts): AuditFile[] {
  const [closed, ...subIssues] = facts.issues;
  const pullRequests: EventPullRequest[] = [];
  for (const issue of facts.issues) for (const pr of issue.facts.pullRequests) if (!pullRequests.some((other) => other.number === pr.number)) pullRequests.push(pr);
  pullRequests.sort((a, b) => a.number - b.number);
  const [found, unknown] = commands(facts);
  const steps = auditSteps(facts.repository, found, facts.agents);
  const issueOf = (issue: AuditIssue) => ({
    number: issue.facts.issue.number, url: issue.facts.issue.url, title: issue.facts.issue.title, author: issue.facts.issue.author,
    state: issue.state, stateReason: issue.stateReason, closedAt: issue.closedAt,
  });
  const files: AuditFile[] = [
    {
      path: "audit.json",
      text: json({ repository: facts.repository, issue: { ...issueOf(closed), admittedAt: facts.admittedAt }, subIssues: subIssues.map(issueOf), yada: { head: facts.head } }),
    },
    { path: "timeline.json", text: json({ events: events(facts, found, steps, pullRequests), steps, unknown }) },
    { path: "passes.txt", text: passHistory(facts.log, facts.project, facts.issues.map((issue) => issue.facts.issue.number)) },
    {
      path: "github/backlog.json",
      text: json(facts.created.flatMap(({ repository, issues }) => issues.filter((issue) => issue.state === "OPEN" && issue.body.includes("<!-- yada-audit-fix:v1 "))
        .map(({ number, body }) => ({ repository, number, body })))),
    },
  ];
  for (const issue of facts.issues) {
    files.push({ path: `github/issues/${issue.facts.issue.number}.json`, text: json({ ...issueOf(issue), body: issue.facts.issue.body, comments: issue.facts.comments }) });
  }
  for (const pr of pullRequests) {
    files.push({ path: `github/pull-requests/${pr.number}.json`, text: json(pr) });
    files.push({ path: `github/pull-requests/${pr.number}.diff`, text: facts.diffs[pr.number] ?? `Unknown: YADA read no diff of pull request #${pr.number}.\n` });
  }
  for (const { state, systemPrompt, entries } of facts.agents) {
    const folder = `agents/${state.id}`;
    const agent = {
      agentId: state.id, role: state.labels["yada.role"] ?? null, issue: Number(state.labels["yada.issue"]) || null, labels: state.labels,
      model: state.model ?? null, effort: state.thinkingOptionId ?? null, lastUsage: state.lastUsage ?? null, createdAt: state.createdAt, archivedAt: state.archivedAt,
    };
    const messages = entries.filter((entry) => entry.item.type === "user_message")
      .map(({ timestamp, item }) => ({ at: timestamp, text: item.text, messageId: item.messageId ?? null, clientMessageId: item.clientMessageId ?? null }));
    files.push({ path: `${folder}/agent.json`, text: json(agent) });
    files.push({ path: `${folder}/system-prompt.md`, text: systemPrompt ?? `Unknown: Paseo keeps no system prompt for agent ${state.id}.\n` });
    files.push({ path: `${folder}/messages.json`, text: json(messages) });
    files.push({ path: `${folder}/timeline.json`, text: json(entries) });
  }
  for (const prompt of facts.prompts) files.push({ path: `prompts/${prompt.path}`, text: prompt.text });
  return files.map(({ path, text }) => ({ path, text: redact(text) })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
