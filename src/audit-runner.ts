import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { admissionRecord } from "./admission.ts";
import type { IdleReport } from "./archive.ts";
import { auditCandidates, auditCommented, auditCreation, auditKey, auditOutput, auditReport, keptReportPath, recordedIssues, recordsText } from "./audit.ts";
import { auditFolder, auditFolderPath } from "./audit-folder.ts";
import type { AuditAgent, AuditFacts, AuditFile, AuditIssue, AuditStep } from "./audit-folder.ts";
import type { AuditFindings, AuditResult, AuditWrite } from "./audit.ts";
import { identityReason } from "./comments.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import type { EventPullRequest } from "./events.ts";
import { readHead, readRepositoryRoot } from "./git.ts";
import { addComment, createLabeledIssue, listIssuesCreatedBy, readIssueComments, readIssuesComments, readPullRequestDiff, readRoleFacts, readViewer } from "./github.ts";
import type { CreatedIssue, GitHubConnection, IssueComment } from "./github.ts";
import type { GitHubAccess } from "./github-app.ts";
import { eventLogins } from "./github-login.ts";
import { receiptProblem, roleMaxRuntime } from "./hub.ts";
import { auditWorkspace, auditWorkspaceId, issueWorkspaceId } from "./issue-workspace.ts";
import type { HubProject } from "./hub-runner.ts";
import { openPaseo, PaseoRequestError, readStoredSystemPrompt, worktreePath } from "./paseo.ts";
import type { PaseoOptions, PaseoSession, WorkspaceState } from "./paseo.ts";
import { closedByYada } from "./questions.ts";
import { derivedAgentId } from "./request.ts";
import { readRolePrompt } from "./role-prompt.ts";
import { isRunning } from "./run-end.ts";
import type { BoardItem, ProjectConfiguration } from "./startup.ts";
import { logFileName, loopDefaults } from "./timer-loop.ts";

// The audit stage of hub mode (Book chapter 23), under the project lock, after the flow and before the archive stage, with its own
// Paseo session, which opens only when a candidate has YADA's closure comment and no audit comment. For each candidate, oldest close
// first, it reads the issue's comments, finds the issue's workspace, or else its audit workspace, in Paseo's listing of the active
// workspaces, and looks up the issue's audit key. The first candidate that Paseo answers with an explicit null gets its audit folder in
// that workspace's worktree and then its Auditor in that workspace, and the stage ends. Without a listed workspace, the stage first
// creates the issue's audit workspace. The first candidate whose Auditor run ended gets its next outputs from that folder, and the stage
// ends. An ended Auditor without a listed workspace gets no outputs. The stage ignores the project's capacity. A failed read of the
// facts of a candidate's folder gives that candidate a faulted result with its reason, and the stage continues with the next candidate.
// Any other failed read or write ends the stage with its reason. A failed candidate waits for a later pass. A dry run makes the same reads and plans the folder and the
// creation, or the outputs.

// The identity of the creation that the stage built, without its prompt or its environment.
export type AuditCreationIdentity = Readonly<{ issue: number; operationId: string; agentId: string; title: string; folder: string }>;
// unaudited lists the candidates that the stage found with the audit comment. Their workspaces wait for no audit. A candidate without
// YADA's closure comment is not in it: GitHub can close an issue at the merge, before YADA's closure comment. unclosed lists the
// candidates without the audit comment and without YADA's closure comment. The stage classifies every candidate from its one comment
// read, before its loop, so both lists hold also the candidates that the loop does not reach. A failed read leaves both empty.
export type AuditState = Readonly<{
  now: string; results: readonly AuditResult[]; creation: AuditCreationIdentity | null; unaudited: readonly number[]; unclosed: readonly number[];
  reason?: string;
}>;

// items is the pass's board read, audits the audits root, which holds the records file, and paseoHome Paseo's state directory, whose
// agent records hold the system prompts. prompts is YADA's prompts directory, which gives the Auditor's prompt and the folder's copy of
// prompts/. worktrees is Paseo's worktrees root, which names the directory of an audit workspace in a dry run before Paseo creates it.
// logs is the timer loop's log directory, which gives the folder's passes.txt.
export type AuditInput = Readonly<{
  projectName: string; configuration: ProjectConfiguration; items: readonly BoardItem[]; now: string; host: GitHubAccess; paseo: PaseoOptions;
  github: GitHubConnection; mode: WriteMode; audits: string; logs: string; paseoHome: string; prompts?: URL; worktrees: string;
}>;

export async function auditIssues(input: AuditInput): Promise<AuditState> {
  const { projectName, configuration, items, now, host, mode } = input;
  const dispatch = configuration.dispatch;
  const results: AuditResult[] = [];
  const unaudited: number[] = [];
  const unclosed: number[] = [];
  if (!dispatch?.roles.Auditor || !dispatch.audit) return { now, results, creation: null, unaudited, unclosed };
  const { repository } = configuration.github;
  const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
  let session: Promise<PaseoSession> | null = null;
  const connect = () => session ??= openPaseo(input.paseo);
  let workspaces: readonly WorkspaceState[] | null = null;
  const candidates = auditCandidates(items, dispatch.audit.since, now);
  // The candidates' comments, in one read per 100. A failed read fails the stage at the first candidate.
  let read: Map<number, IssueComment[]> | Error = new Map();
  if (candidates.length > 0) {
    try {
      read = await readIssuesComments(input.github, repository, candidates);
    } catch (error) {
      read = error instanceof Error ? error : new Error(String(error));
    }
  }
  // An issue with its audit comment is done, and its workspace waits no longer. An issue without YADA's closure comment waits for it.
  if (!(read instanceof Error)) {
    for (const { issue } of candidates) {
      const comments = read.get(issue)!;
      if (auditCommented(comments, dispatch.agentLogin, issue)) unaudited.push(issue);
      else if (!closedByYada(comments, dispatch.agentLogin)) unclosed.push(issue);
    }
  }
  try {
    for (const item of candidates) {
      const { issue } = item;
      const key = auditKey(repository, issue);
      const agentId = derivedAgentId(key);
      const end = (result?: AuditResult, problem?: unknown): AuditState => ({
        now, results: result ? [...results, result] : results, creation: null, unaudited, unclosed,
        ...problem === undefined ? {} : { reason: `Cannot audit issue #${issue}: ${reason(problem)}` },
      });
      if (read instanceof Error) return end(undefined, read);
      if (unaudited.includes(issue) || unclosed.includes(issue)) continue;
      const comments = read.get(issue)!;
      let open: PaseoSession;
      let lookup: Awaited<ReturnType<PaseoSession["readCreation"]>>;
      let workspace: WorkspaceState | undefined;
      try {
        open = await connect();
        workspaces ??= await open.listWorkspaces();
        const listed = (id: string) => workspaces!.find((entry) => entry.id === id && entry.directory !== null);
        workspace = listed(issueWorkspaceId(repository, issue)) ?? listed(auditWorkspaceId(repository, issue));
        lookup = await open.readCreation(key);
      } catch (error) {
        return end({ issue, operationId: key, agentId, folder: null, start: "uncertain", reason: reason(error) });
      }
      const folder = workspace ? auditFolderPath(workspace.directory!) : null;
      const identity = { issue, operationId: key, agentId, folder };
      if (lookup !== null) {
        const problem = receiptProblem(lookup, agentId);
        const exists: AuditResult = { ...identity, start: "exists", ...problem ? { reason: problem.reason } : {} };
        // A failed creation ends the run without a report. Otherwise the run ends when the Auditor is archived, gone, or no longer runs.
        // The outputs need the folder in the issue's workspace.
        let report: () => Promise<ReadReport>;
        if (problem?.failed) report = async () => ({ report: new Error(problem.reason) });
        else if (problem) {
          results.push(exists);
          continue;
        } else {
          let ended: boolean;
          try {
            const agent = (await open.listAgents({ "yada.key": key })).find((candidate) => candidate.id === agentId);
            ended = agent === undefined || agent.archivedAt !== null || !isRunning(agent, now);
          } catch (error) {
            return end(exists, error);
          }
          if (!ended) {
            results.push(exists);
            continue;
          }
          report = () => readReport(folder!);
        }
        if (folder === null) {
          results.push({ ...exists, start: "skipped", reason: `Paseo lists no workspace of issue #${issue}.` });
          continue;
        }
        const outputs = await auditOutputs(input, item, folder, report);
        return { now, results: [...results, { ...exists, ...outputs.writes.length > 0 ? { outputs: outputs.writes } : {} }], creation: null, unaudited, unclosed, ...outputs.reason === undefined
          ? {} : { reason: `Cannot audit issue #${issue}: ${outputs.reason}` } };
      }
      // The creation is built first, so that a creation that cannot be built writes no workspace and no folder.
      const prompt = await readRolePrompt(projectName, "Auditor", roleMaxRuntime(dispatch, "Auditor"), input.prompts);
      const build = (place: Readonly<{ id: string; directory: string }>) => prompt instanceof Error ? prompt : auditCreation({
        projectName, configuration, issue, closedAt: item.closedAt!, workspace: place, prompt, root: host.root, path: host.path,
      });
      const own = auditWorkspace(configuration, issue);
      const invalid = build(workspace ? { id: workspace.id, directory: workspace.directory! } : { id: own.workspaceId, directory: "" });
      if (invalid instanceof Error) return end({ ...identity, start: "failed", reason: invalid.message });
      // Paseo archived the issue's workspace before its audit: the audit gets its own workspace, with a keyed creation that a later pass
      // finds in the listing, or repeats. A dry run uses the directory that Paseo would give it.
      let place: Readonly<{ id: string; directory: string }>;
      try {
        if (workspace) place = { id: workspace.id, directory: workspace.directory! };
        else if (mode === "plan") place = { id: own.workspaceId, directory: worktreePath(input.worktrees, await readRepositoryRoot(dispatch.checkout), own.branchName) };
        else {
          const created = await open.createWorkspace(own);
          if (created.workspace?.directory == null) throw new Error(`Paseo did not create the audit workspace ${own.workspaceId} of issue #${issue}: ${created.error}`);
          place = { id: own.workspaceId, directory: created.workspace.directory };
        }
      } catch (error) {
        return end(undefined, error);
      }
      const creation = build(place) as Exclude<ReturnType<typeof build>, Error>;
      const placed = { ...identity, folder: auditFolderPath(place.directory) };
      // A failed read of the issue's facts is the fault of this issue (#636): its faulted result has the reason, and the next candidate
      // follows. The fault does not fail the pass.
      let files: AuditFile[];
      try {
        files = auditFolder(await auditFacts(input, open, item, admissionRecord(comments, dispatch.agentLogin)?.at ?? null));
      } catch (error) {
        results.push({ ...placed, start: "faulted", reason: reason(error) });
        continue;
      }
      const made: AuditCreationIdentity = { issue, operationId: key, agentId, title: creation.title, folder: placed.folder };
      if (mode === "plan") return { now, results: [...results, { ...placed, start: "planned" }], creation: made, unaudited, unclosed };
      try {
        await writeFolder(placed.folder, files);
      } catch (error) {
        return end(undefined, error);
      }
      const started = (result: AuditResult): AuditState => ({ now, results: [...results, result], creation: made, unaudited, unclosed });
      try {
        const { receipt, error } = await open.createAgent(creation);
        if (receipt === null) return started({ ...placed, start: "uncertain", reason: `Paseo rejected the creation: ${error}` });
        const problem = receiptProblem(receipt, agentId);
        return started(problem ? { ...placed, start: problem.failed ? "failed" : "uncertain", reason: problem.reason } : { ...placed, start: "created" });
      } catch (error) {
        const unsent = error instanceof PaseoRequestError && !error.sent;
        return started({ ...placed, start: "uncertain", reason: unsent ? `Paseo did not get the creation: ${reason(error)}` : reason(error) });
      }
    }
    return { now, results, creation: null, unaudited, unclosed };
  } finally {
    if (session) await (session as Promise<PaseoSession>).then((open) => open.close(), () => {});
  }
}

// The Auditor's report in the folder, or the reason why the folder has no valid report, with the text of a report.json that is not
// valid. A failed read other than a missing file rejects, so that the outputs wait for a later pass.
type ReadReport = Readonly<{ report: AuditFindings | Error; invalid?: string }>;
async function readReport(folder: string): Promise<ReadReport> {
  let text: string;
  try {
    text = await readFile(join(folder, "report.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { report: new Error("the Auditor wrote no report.json") };
    throw error;
  }
  const report = auditReport(text);
  return report instanceof Error ? { report, invalid: text } : { report };
}

// The text of a file, or "" when it does not exist.
async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

// The next outputs of the audit of the board item's issue, whose Auditor run ended (Book chapter 23, "The outputs"). It reads the
// report, the admission and the steps of the audit folder, the role of each agent of the folder, the issues that the author app's login
// created in each repository of createdIssues, and the records file. It copies a report.json that is not valid to the audits root
// (keptReportPath), so that the archive of the workspace does not remove it (#295). Then it makes one write: a backlog issue in the
// repository of its fix, or the record line and then the comment, after a fresh read of the issue's comments. A dry run plans the same
// writes and copies nothing. reason is a failed read's or a failed copy's.
async function auditOutputs(input: AuditInput, item: BoardItem, folder: string, report: () => Promise<ReadReport>): Promise<{ writes: AuditWrite[]; reason?: string }> {
  const { configuration, github, mode, projectName } = input;
  const dispatch = configuration.dispatch!;
  const { repository } = configuration.github;
  const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
  const records = join(input.audits, `${projectName}.jsonl`);
  const writes: AuditWrite[] = [];
  let facts: Parameters<typeof auditOutput>[0];
  let invalid: string | undefined;
  try {
    const audit = JSON.parse(await readFile(join(folder, "audit.json"), "utf8")) as { issue: { admittedAt: string | null; closedAt?: unknown } };
    const { steps } = JSON.parse(await readFile(join(folder, "timeline.json"), "utf8")) as { steps: AuditStep[] };
    const roles: Record<string, string> = {};
    const agents = join(folder, "agents");
    for (const id of (await readdir(agents, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name)) {
      const { role } = JSON.parse(await readFile(join(agents, id, "agent.json"), "utf8")) as { role: unknown };
      if (typeof role === "string") roles[id] = role;
    }
    const read = await report();
    invalid = read.invalid;
    facts = {
      repository, yadaRepository: dispatch.audit!.yadaRepository, issue: item.issue, agentLogin: dispatch.agentLogin, admittedAt: audit.issue.admittedAt,
      closedAt: item.closedAt!, steps, roles, report: read.report,
      // Each fix issue of the outputs is created after the close that the folder records, so the issues changed since then hold it
      // (#405). The stage writes the folder once, so this time does not move when the issue is closed again (#412 review). A folder
      // without it takes the admission, and one without both reads every issue.
      created: Object.fromEntries((await createdIssues(input, typeof audit.issue.closedAt === "string" ? audit.issue.closedAt : audit.issue.admittedAt ?? undefined))
        .map((entry) => [entry.repository, entry.issues])),
      recorded: recordedIssues(await readOptional(records)).has(item.issue),
      ...invalid === undefined ? {} : { kept: keptReportPath(input.audits, repository, item.issue) },
    };
  } catch (error) {
    return { writes, reason: reason(error) };
  }
  if (facts.kept !== undefined && mode !== "plan") {
    try {
      await mkdir(input.audits, { recursive: true, mode: 0o700 });
      const temporary = `${facts.kept}.tmp`;
      await writeFile(temporary, invalid!, { mode: 0o600 });
      await rename(temporary, facts.kept);
    } catch (error) {
      return { writes, reason: reason(error) };
    }
  }
  let identity: string | null | undefined;
  const denied = async () => {
    if (identity === undefined) {
      try {
        identity = identityReason(await readViewer(github), dispatch.agentLogin);
      } catch (error) {
        identity = reason(error);
      }
    }
    return identity;
  };
  for (let output = auditOutput(facts); ; output = auditOutput({ ...facts, recorded: true })) {
    if (output.type === "Record") {
      if (mode !== "plan") {
        try {
          const existing = await readOptional(records);
          await mkdir(input.audits, { recursive: true, mode: 0o700 });
          const temporary = `${records}.tmp`;
          await writeFile(temporary, recordsText(existing, output.record), { mode: 0o600 });
          await rename(temporary, records);
        } catch (error) {
          return { writes: [...writes, { write: "record", result: "failed", reason: reason(error) }] };
        }
      }
      writes.push({ write: "record", result: mode === "plan" ? "planned" : "written" });
      continue;
    }
    const write = output.type === "File" ? "issue" : "comment";
    const refused = await denied();
    if (refused !== null) return { writes: [...writes, { write, result: "failed", reason: refused }] };
    if (output.type === "File") {
      if (mode === "plan") return { writes: [...writes, { write, result: "planned", title: output.title, repository: output.repository }] };
      try {
        const created = await createLabeledIssue(github, output.repository, output.title, output.body, output.labels);
        return { writes: [...writes, { write, result: "created", url: created.url }] };
      } catch (error) {
        return { writes: [...writes, { write, result: "failed", reason: reason(error) }] };
      }
    }
    try {
      if (auditCommented(await readIssueComments(github, repository, item.issue), dispatch.agentLogin, item.issue)) return { writes };
    } catch (error) {
      return { writes, reason: reason(error) };
    }
    if (mode === "plan") return { writes: [...writes, { write, result: "planned" }] };
    try {
      const posted = await addComment(github, item.issueId, output.body);
      return { writes: [...writes, { write, result: "posted", url: posted.url }] };
    } catch (error) {
      return { writes: [...writes, { write, result: "failed", reason: reason(error) }] };
    }
  }
}

// The facts of the audit folder of the board item's issue (Book chapter 23), read in this order: YADA's HEAD, the role facts of the
// issue and of each sub-issue, the project's agents of those issues with each one's stored system prompt and timeline, the diff of
// each pull request, the issues that YADA's login created in each repository of createdIssues, and YADA's prompts. A sub-issue's state comes from its card, or else from
// the parent's read without a close time. admittedAt is the time of the issue's admission record, or null without one.
async function auditFacts(input: AuditInput, session: PaseoSession, item: BoardItem, admittedAt: string | null): Promise<AuditFacts> {
  const { configuration, items, github, paseoHome } = input;
  const { repository } = configuration.github;
  const logins = eventLogins(configuration);
  const head = await readHead(input.host.root);
  if (item.subIssues === null) throw new Error(`GitHub has more sub-issues of #${item.issue} than the board read shows.`);
  const issues: AuditIssue[] = [{ state: item.state, stateReason: item.stateReason, closedAt: item.closedAt, facts: await readRoleFacts(github, repository, item.issue) }];
  for (const sub of item.subIssues) {
    const card = items.find((other) => other.issue === sub.number);
    const facts = await readRoleFacts(github, repository, sub.number);
    issues.push(card ? { state: card.state, stateReason: card.stateReason, closedAt: card.closedAt, facts } : { state: sub.state, stateReason: sub.stateReason, closedAt: null, facts });
  }
  const numbers = issues.map((issue) => String(issue.facts.issue.number));
  const agents: AuditAgent[] = [];
  for (const state of await session.listAgents({ "yada.project": repository })) {
    if (!numbers.includes(state.labels["yada.issue"]) || state.labels["yada.role"] === "Auditor") continue;
    agents.push({ state, systemPrompt: await readStoredSystemPrompt(paseoHome, state.id), entries: await session.readTimelineEntries(state.id) });
  }
  const pullRequests = new Map<number, EventPullRequest>();
  for (const issue of issues) for (const pr of issue.facts.pullRequests) pullRequests.set(pr.number, pr);
  const diffs: Record<number, string> = {};
  for (const number of [...pullRequests.keys()].sort((a, b) => a - b)) diffs[number] = await readPullRequestDiff(github, repository, number);
  const created = await createdIssues(input);
  const log = await readPassLog(input.logs, admittedAt ?? item.closedAt!, item.closedAt!);
  return { repository, head, admittedAt, logins, issues, agents, diffs, created, prompts: await promptFiles(input.prompts), project: input.projectName, log };
}

// The issues that the author app's login created in the audited repository, then in YADA's repository when it is another one (#197
// C-9): one read of each.
// With since, only the issues updated at or after that time (#405).
async function createdIssues(input: AuditInput, since?: string): Promise<{ repository: string; issues: CreatedIssue[] }[]> {
  const dispatch = input.configuration.dispatch!;
  const login = dispatch.githubApps?.author.login ?? dispatch.agentLogin;
  const repositories = [...new Set([input.configuration.github.repository, dispatch.audit!.yadaRepository])];
  const created: { repository: string; issues: CreatedIssue[] }[] = [];
  for (const repository of repositories) created.push({ repository, issues: await listIssuesCreatedBy(input.github, repository, login, since) });
  return created;
}

const dayMs = 86_400_000;

// The lines of the timer logs in directory from the UTC day of from to the UTC day of to, oldest first. The loop keeps its logs for
// keepLogDays days, so it reads at most the keepLogDays + 1 days up to to. A missing file has no lines. Any other failed read rejects.
export async function readPassLog(directory: string, from: string, to: string): Promise<string[]> {
  const last = Date.parse(to.slice(0, 10));
  let lines: string[] = [];
  for (let day = Math.max(Date.parse(from.slice(0, 10)), last - loopDefaults.keepLogDays * dayMs); day <= last; day += dayMs) {
    try {
      lines = lines.concat((await readFile(join(directory, logFileName(new Date(day).toISOString())), "utf8")).split("\n"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return lines;
}

// Each file of YADA's prompts directory, by its path inside it, sorted by path.
async function promptFiles(directory: URL = new URL("../prompts/", import.meta.url)): Promise<{ path: string; text: string }[]> {
  const root = fileURLToPath(directory).replace(/\/$/, "");
  const entries = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  const paths = entries.map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1)).sort();
  return Promise.all(paths.map(async (path) => ({ path, text: await readFile(join(root, path), "utf8") })));
}

// Writes the files into a temporary sibling with mode 700 and renames it into place, so the folder is never partly written. A folder
// that an earlier pass left before its creation is replaced. The first file is a .gitignore that ignores every file of its folder, also
// itself, so the worktree's git status stays clean, also with a temporary sibling that a stopped pass left.
async function writeFolder(folder: string, files: readonly AuditFile[]): Promise<void> {
  const temporary = join(dirname(folder), `${basename(folder)}.tmp`);
  await rm(temporary, { recursive: true, force: true });
  await mkdir(temporary, { mode: 0o700 });
  await chmod(temporary, 0o700);
  await writeFile(join(temporary, ".gitignore"), "*\n", { mode: 0o600 });
  for (const file of files) {
    const path = join(temporary, file.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, file.text, { mode: 0o600 });
  }
  await rm(folder, { recursive: true, force: true });
  await rename(temporary, folder);
}

// The printed state with the stage's results and reason, when it has either. A stage that did not run adds nothing.
export function reportAudits<T extends HubProject | IdleReport>(project: T, state: AuditState | null): T {
  if (state === null || (state.results.length === 0 && state.reason === undefined)) return project;
  return { ...project, audit: { results: state.results, ...state.reason === undefined ? {} : { reason: state.reason } } };
}
