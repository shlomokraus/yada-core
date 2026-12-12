import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveAgents } from "./archive-runner.ts";
import { reportArchives } from "./archive.ts";
import { auditsRoot } from "./audit-folder.ts";
import { auditIssues, reportAudits } from "./audit-runner.ts";
import type { AuditState } from "./audit-runner.ts";
import { auditCandidates, auditedIssues, auditWaits } from "./audit.ts";
import { archiveCards, reportCardArchive } from "./board-runner.ts";
import type { CardArchiveState } from "./board.ts";
import { reportCards } from "./board.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import { blockedDecisions, readOnlyGitHub, reportDryRun } from "./dry-run.ts";
import type { HubStages, IdleStages, PrintedState } from "./dry-run.ts";
import { dryRunExitStatus, exitStatus } from "./exit-status.ts";
import { blockersRequest, cacheDirectory, cachedToken } from "./github-app.ts";
import { boundGitHub, costLine, meterGitHub, queryCostLines, readBoard } from "./github.ts";
import type { GitHubConnection } from "./github.ts";
import { hubFlow, reportFlow } from "./flow-runner.ts";
import { runLimits } from "./hub.ts";
import { hubRun, reportActivity, reportHub } from "./hub-runner.ts";
import type { DecisionsConnection } from "./judging-runner.ts";
import { acquireProjectLock } from "./lock.ts";
import { paseoHome } from "./paseo.ts";
import { readProjectFiles } from "./project-files.ts";
import type { PaseoOptions } from "./paseo.ts";
import { deepCards, doneIssues, projectLockBusy, start, step } from "./startup.ts";
import type { BoardItem, ProjectConfiguration, StartupAction, StartupInput } from "./startup.ts";

const github = {
  url: process.env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql",
  token: process.env.GH_TOKEN ?? "",
  fetch,
};

// Only an explicit --dispatch contacts Paseo. The default run reads GitHub and the checkout only.
const paseo = {
  url: process.env.YADA_PASEO_URL ?? "ws://127.0.0.1:6767/ws",
  connectTimeoutMs: 10_000,
  responseTimeoutMs: 10_000,
  createTimeoutMs: 120_000,
};

// Paseo's worktrees root, where Paseo creates a role agent's prepared worktree. It must match the daemon's worktreesRoot.
const worktrees = process.env.YADA_PASEO_WORKTREES ?? join(homedir(), ".paseo", "worktrees");

// The audits root, which holds the records files, and Paseo's state directory, whose agent records hold the system prompts (Book
// chapter 23).
const audits = auditsRoot(process.env, homedir());
const paseoState = paseoHome(process.env, homedir());
// The timer loop's logs, which give an audit folder its pass history (Book chapter 23).
const logs = resolve(".yada", "logs");

// Only a --dispatch pass with dispatch settings calls the Decisions API, at most once per pass.
const decisions = {
  url: process.env.YADA_DECISIONS_URL ?? "https://api.openai.com/v1/decisions",
  fetch,
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

// YADA's root directory: a creation of a project with GitHub Apps puts its bin/ first on the agent's PATH.
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

type Connections = Readonly<{ github: GitHubConnection; paseo: PaseoOptions; decisions: DecisionsConnection }>;

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
const [command, projectName, ...extra] = process.argv.slice(2);
const dryRun = extra.length === 2 && extra[0] === "--dispatch" && extra[1] === "--dry-run";
const dispatch = dryRun || (extra.length === 1 && extra[0] === "--dispatch");
if (command !== "start" || !projectName || projectName.startsWith("--") || (extra.length > 0 && !dispatch)) {
  console.error("Usage: node src/cli.ts start <project> [--dispatch [--dry-run]]");
  process.exitCode = 1;
} else if (dispatch) {
  // Each --dispatch pass, also a dry run and a failed pass, ends with one line of its GitHub cost and budget on stderr (Book chapter 11).
  // Each request of the pass has the request limit, so a request without an answer fails the read and not the whole pass.
  const meter = meterGitHub(boundGitHub(github.fetch), github.url);
  const metered = { ...github, fetch: meter.fetch };
  try {
    if (dryRun) {
      // A dry run makes the reads of a real pass, and its runners plan each write instead of sending it. Allowlist guards at the
      // adapters block any write that still reaches them, record it, and fail the dry run (spec R-2, plan C-3).
      const blocked: string[] = [];
      const block = (write: string) => { blocked.push(write); };
      const { state, stages } = await runStartup(projectName, "plan", {
        github: { ...metered, fetch: readOnlyGitHub(metered.fetch, block) },
        paseo: { ...paseo, readOnly: { blocked: (type) => block(`paseo ${type}`) } },
        decisions: { ...decisions, fetch: blockedDecisions(block) },
      });
      const report = reportDryRun({ state, stages, blocked: blocked[0] ?? null });
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = dryRunExitStatus(report);
    } else {
      const { state } = await runStartup(projectName, "send", { github: metered, paseo, decisions });
      console.log(JSON.stringify(state, null, 2));
      process.exitCode = exitStatus(state);
    }
  } finally {
    // The query costs and the incident line come first: the cost line stays the last line of the pass (Book chapter 11).
    for (const line of queryCostLines(meter.queries())) console.error(line);
    console.error(costLine(meter.cost()));
  }
} else {
  const { state } = await runStartup(projectName, null, { github, paseo, decisions });
  console.log(JSON.stringify(state, null, 2));
  process.exitCode = exitStatus(state);
}
}

// mode is null for a default run, send for a --dispatch pass, and plan for a dry run. stages holds the final state of each
// stage after startup reached Ready with --dispatch, or of the archive stage of an Idle --dispatch pass. Only a dry run uses it.
async function runStartup(
  projectName: string, mode: WriteMode | null, { github, paseo, decisions }: Connections,
): Promise<Readonly<{ state: PrintedState; stages: HubStages | IdleStages | null }>> {
  let { state, actions } = start(projectName);
  let configuration: ProjectConfiguration | undefined;
  // Every repository issue with a card on the board, as the board read gave it: the native relations of the admitted issues, and the
  // cards of the children of a split plan.
  let items: readonly BoardItem[] = [];
  // The board's card order, as the board read gave it.
  let order: readonly string[] = [];
  // The board's project, as the board read gave it: the card archive stage archives its cards.
  let projectId = "";
  let releaseLock = async () => {};
  try {
    while (actions.length > 0) {
      const [action, ...rest] = actions;
      const next = step(state, await perform(action));
      state = next.state;
      if (state.phase === "Startup" && state.checkpoint === "ProjectLoaded") configuration = state.configuration;
      actions = [...rest, ...next.actions];
    }
    // An Idle --dispatch pass of a project with dispatch settings still archives the agents of the issues in Done, under the held
    // project lock. It has no chain to walk, so no agent is retired by its chain. Without a Done issue the stage reads nothing.
    // In hub mode the stage also archives the role agents past their run limits, and the audit stage comes first: the last close often
    // leaves no admitted issue. The card archive stage of hub mode follows the archive stage.
    const host = { root, path: process.env.PATH ?? "" };
    if (state.phase === "Idle" && mode !== null && configuration?.dispatch) {
      const now = new Date().toISOString();
      const audit = configuration.dispatch.hub
        ? await auditIssues({ projectName, configuration, items, now, host, paseo, github, mode, audits, logs, paseoHome: paseoState, worktrees }) : null;
      const archiving = await archiveAgents({
        repository: configuration.github.repository, checkout: configuration.dispatch.checkout, now, retired: [], done: doneIssues(items),
        ...configuration.dispatch.hub ? { limits: runLimits(configuration.dispatch), ...auditing(configuration, items, now, audit) } : {},
        ...configuration.dispatch.hub && configuration.dispatch.stack !== undefined ? { stack: configuration.dispatch.stack } : {},
      }, paseo, mode);
      const cardArchive = configuration.dispatch.hub ? await archiveDone(configuration, items, now, audit) : null;
      return {
        state: reportCardArchive(reportArchives(reportAudits(configuration.dispatch.hub ? reportCards(state, items, []) : state, audit), archiving), cardArchive),
        stages: { ...audit ? { audit } : {}, archiving, ...cardArchive ? { cardArchive } : {} },
      };
    }
    if (state.phase !== "Ready") return { state, stages: null };
    if (!configuration) throw new Error("Ready requires the loaded project configuration.");
    const ready = state;
    // A --dispatch pass in hub mode starts one role agent per role event, or sends it to the issue's living agent of its role, then makes
    // each admitted issue's flow write, then starts the Auditor of one closed issue, and then archives the role agents past their run
    // limits and the living agents whose output is approved, and then archives the cards that YADA needs no more (Book chapters 8, 21, 22,
    // and 23).
    if (mode !== null && configuration.dispatch?.hub) {
      const cache = join(resolve(".yada", "cache"), projectName);
      const { state: hub, reads } = await hubRun({ projectName, configuration, ready, now: new Date().toISOString(), host, paseo, github, mode, worktrees, items, cache });
      const flow = await hubFlow({ configuration, ready, hub, reads, github, decisions, mode, items, order, cache });
      const audit = await auditIssues({ projectName, configuration, items, now: hub.now, host, paseo, github, mode, audits, logs, paseoHome: paseoState, worktrees });
      const archiving = hub.reason !== undefined ? null : await archiveAgents({
        repository: configuration.github.repository, checkout: configuration.dispatch.checkout, now: hub.now, retired: [], done: ready.done,
        limits: runLimits(configuration.dispatch), approved: flow.approved ?? [], hung: flow.hung ?? [], stopped: flow.stopped ?? [], ...auditing(configuration, items, hub.now, audit),
        ...configuration.dispatch.stack === undefined ? {} : { stack: configuration.dispatch.stack },
      }, paseo, mode);
      const cardArchive = archiving === null ? null : await archiveDone(configuration, items, hub.now, audit);
      return {
        state: reportCardArchive(reportArchives(reportAudits(reportCards(reportFlow(reportActivity(reportHub(ready, hub), reads), flow), items, flow.moves ?? []), audit), archiving), cardArchive),
        stages: { hub, flow, audit, archiving, ...cardArchive ? { cardArchive } : {} },
      };
    }
    // YADA has one pass after startup: hub mode (Book chapter 21). A run without --dispatch ends at Ready and prints the startup state.
    // A --dispatch pass of a project that does not set dispatch.hub fails.
    if (mode === null) return { state: ready, stages: null };
    const reason = `Project "${projectName}" does not set dispatch.hub. YADA runs only in hub mode.`;
    return { state: { phase: "Startup", checkpoint: "ProjectLoadFailed", projectName, reason }, stages: null };
  } finally {
    await releaseLock();
  }

  // The closed issues whose workspace waits for the end of their Auditor, which the archive stage needs only with the Auditor role.
  function auditing(configuration: ProjectConfiguration, items: readonly BoardItem[], now: string, audit: AuditState | null) {
    const { roles, audit: settings } = configuration.dispatch!;
    return roles.Auditor && settings ? { audited: auditedIssues(items, settings.since, now, audit) } : {};
  }

  // The card archive stage of hub mode (Book chapter 8), after the archive stage. Without the Auditor role or audit settings, no audit
  // waits.
  function archiveDone(configuration: ProjectConfiguration, items: readonly BoardItem[], now: string, audit: AuditState | null): Promise<CardArchiveState> {
    const { roles, audit: settings, checkout } = configuration.dispatch!;
    const { repository, excludedProjectIds } = configuration.github;
    const waits = roles.Auditor && settings ? auditWaits(items, settings.since, now, audit) : [];
    const { doneCardHours } = configuration.dispatch!;
    const keep = doneCardHours === undefined ? {} : { keepMs: doneCardHours * 3_600_000, now };
    return archiveCards({ repository, checkout, projectId, items, waits, ...keep }, paseo, github, mode!, excludedProjectIds);
  }

  async function perform(action: StartupAction): Promise<StartupInput> {
    switch (action.type) {
      case "AcquireProjectLock":
        try {
          const lock = await acquireProjectLock(join(resolve(".yada", "locks"), `${action.projectName}.lock`));
          if (!lock) {
            return { type: "ProjectLockFailed", reason: projectLockBusy };
          }
          releaseLock = () => lock.close();
          return { type: "ProjectLockAcquired" };
        } catch (error) {
          return { type: "ProjectLockFailed", reason: error instanceof Error ? error.message : String(error) };
        }
      case "ReadProjectConfig": {
        const read = await readProjectFiles(resolve("projects"), action.projectName);
        if (read.status === "missing") return { type: "ProjectConfigReadFailed" };
        if (read.status === "unreadable") return { type: "ProjectConfigReadFailed", reason: read.reason };
        return { type: "ProjectConfigRead", contents: read.contents, ...read.localOverride === undefined ? {} : { localOverride: read.localOverride } };
      }
      case "ReadBoard":
        try {
          // Only the admitted cards, their children, and the audit candidates get their deep facts (#391).
          const audit = configuration?.dispatch?.audit;
          const now = new Date().toISOString();
          const deep = (cards: readonly BoardItem[]) => deepCards(cards, audit ? auditCandidates(cards, audit.since, now).map((item) => item.issue) : []);
          // A project with github.blockerRepositories reads the blockers with a token for these repositories too (#335).
          const request = configuration ? blockersRequest(configuration) : null;
          let blockers: GitHubConnection | undefined;
          if (request) {
            const directory = cacheDirectory(process.env);
            if (directory instanceof Error) throw directory;
            blockers = { ...github, token: await cachedToken({ directory, fetch, now: Date.now, protectedRoots: [root, process.cwd()] }, request) };
          }
          const read = await readBoard(github, action.repository, action.project, action.excludedProjectIds, deep, blockers, action.boardOwner);
          items = read.items;
          order = read.order;
          projectId = read.board.projectId;
          return { type: "BoardRead", ...read };
        } catch (error) {
          return { type: "BoardReadFailed", reason: error instanceof Error ? error.message : String(error) };
        }
    }
  }
}
