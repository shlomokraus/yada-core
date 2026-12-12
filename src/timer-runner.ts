import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { addComment, closeIssue, createIssue, listIssuesCreatedBy, readIssueComments, readRepositoryId, readViewer, reopenIssue } from "./github.ts";
import type { GitHubConnection } from "./github.ts";
import {
  applyIncidentWrite, incidentCandidate, incidentFileText, incidentReadDue, incidentStep, incidentThreshold, incidentView, incidentViews,
  needsIncidentRead, stallAlertStep, stallBody,
} from "./incident.ts";
import type { IncidentAction, IncidentView } from "./incident.ts";
import { hookFailure } from "./hook-runner.ts";
import { readConfigFile, readProjectFiles } from "./project-files.ts";
import type { HookRunner } from "./hook-runner.ts";
import { step } from "./startup.ts";
import type { HookSettings } from "./startup.ts";
import { dueTimerHooks, stallHookRuns, timerHookEvent, timerHookSettings } from "./timer-hooks.ts";
import type { TimerHookRun } from "./timer-hooks.ts";
import { loopDefaults, recordLogNames } from "./timer-loop.ts";
import {
  budgetGate, classify, hostFileName, newestBudget, passArguments, passBlock, passesInChain, passWrote, recentRecords, recordWindowMs, skippedOutcomes,
  timerHost,
} from "./timer.ts";
import type { PassOutcome, TimerHost, TimerLimits, TimerRecord } from "./timer.ts";

// The timer's shell: the record read, the code update, the passes with their guard, and the incident reads and writes.
// The decisions are in src/timer.ts and src/incident.ts. src/timer-cli.ts wires this module to the host.

export type CommandResult = Readonly<{ status: number | null; stdout: string; stderr: string }>;
export type Log = (line: string) => void;

// Runs a command to its end and never throws: a command that cannot start or that times out has status null.
export function runCommand(
  file: string, args: readonly string[], { cwd, env, timeoutMs = 120_000 }: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<CommandResult> {
  return new Promise((done) => {
    execFile(file, args, { cwd, env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) done({ status: 0, stdout, stderr });
      else done({ status: typeof error.code === "number" ? error.code : null, stdout: stdout ?? "", stderr: stderr || error.message });
    });
  });
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

// The lines of the loop's logs in directory: the previous UTC day's file and the current one's. A missing file has no lines. Any other
// failure is logged and gives no lines: the fold then starts again at zero, which can delay an incident but never repeat one, and
// every pass runs.
export async function readLogLines(directory: string, now: string, log: Log): Promise<string[]> {
  const lines: string[] = [];
  for (const name of recordLogNames(now)) {
    const path = join(directory, name);
    try {
      for (const line of (await readFile(path, "utf8")).split("\n")) lines.push(line);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      log(`Cannot read the log ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }
  return lines;
}

export type UpdateResult = Readonly<{ ok: true; commit: string }> | Readonly<{ ok: false; commit: string; reason: string }>;

// Fast-forwards the checkout's main to origin/main. The first failed step ends the update with its reason.
// git runs a git command in the checkout.
export async function updateCheckout(git: (args: readonly string[]) => Promise<CommandResult>): Promise<UpdateResult> {
  const failed = async (reason: string): Promise<UpdateResult> => {
    const head = await git(["rev-parse", "HEAD"]);
    return { ok: false, commit: head.status === 0 ? head.stdout.trim() : "", reason: `Code update failed: ${reason}` };
  };
  const branch = await git(["symbolic-ref", "--short", "-q", "HEAD"]);
  if (branch.status !== 0) return failed("the checkout is not on a branch.");
  if (branch.stdout.trim() !== "main") return failed(`the checkout is on branch ${branch.stdout.trim()}, not main.`);
  const status = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (status.status !== 0) return failed(`git status failed: ${firstLine(status.stderr)}`);
  if (status.stdout.trim() !== "") return failed("the checkout has changes to tracked files.");
  const fetched = await git(["fetch", "--quiet", "origin"]);
  if (fetched.status !== 0) return failed(`git fetch failed: ${firstLine(fetched.stderr)}`);
  const merged = await git(["merge", "--ff-only", "--quiet", "origin/main"]);
  if (merged.status !== 0) return failed(`main cannot fast-forward to origin/main: ${firstLine(merged.stderr)}`);
  const heads = await git(["rev-parse", "HEAD", "origin/main"]);
  const [head, origin] = heads.stdout.trim().split("\n");
  if (heads.status !== 0 || !head) return failed(`git rev-parse failed: ${firstLine(heads.stderr)}`);
  if (head !== origin) return failed("main has commits that origin/main does not have.");
  return { ok: true, commit: head };
}

// The update process: a failed update records a skipped round for every project. A successful one starts a fresh round process,
// so every pass and the round's own rules run the new commit. Returns the exit status.
export async function updateRound(
  git: (args: readonly string[]) => Promise<CommandResult>,
  skipped: (commit: string, reason: string) => Promise<unknown>,
  round: () => Promise<number>,
): Promise<number> {
  const update = await updateCheckout(git);
  if (!update.ok) {
    await skipped(update.commit, update.reason);
    return 0;
  }
  return round();
}

// A root-owned release cannot be updated by the timer. In managed mode, verify the installed checkout without fetching
// or merging. A separate deployment step installs a reviewed main commit and restarts the timer.
export async function managedRound(
  git: (args: readonly string[]) => Promise<CommandResult>,
  skipped: (commit: string, reason: string) => Promise<unknown>,
  round: () => Promise<number>,
): Promise<number> {
  const head = await git(["rev-parse", "HEAD"]);
  const commit = head.status === 0 ? head.stdout.trim() : "";
  const fail = async (reason: string) => { await skipped(commit, `Managed release failed: ${reason}`); return 0; };
  if (!/^[0-9a-f]{40}$/.test(commit)) return fail("the checkout has no commit.");
  const branch = await git(["symbolic-ref", "--short", "-q", "HEAD"]);
  if (branch.status !== 0 || branch.stdout.trim() !== "main") return fail("the checkout is not on main.");
  const status = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (status.status !== 0) return fail(`git status failed: ${firstLine(status.stderr)}`);
  if (status.stdout.trim() !== "") return fail("the checkout has changes to tracked files.");
  return round();
}

// A local run (YADA_TIMER_NO_UPDATE=1) runs the checkout's own commit on any branch: it does not fetch, merge, or compare with
// origin/main, so a branch that must never reach main can run. It skips the round only when HEAD has no commit.
export async function localRound(
  git: (args: readonly string[]) => Promise<CommandResult>,
  skipped: (commit: string, reason: string) => Promise<unknown>,
  round: () => Promise<number>,
): Promise<number> {
  const head = await git(["rev-parse", "HEAD"]);
  const commit = head.status === 0 ? head.stdout.trim() : "";
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    await skipped("", "Local run failed: the checkout has no commit.");
    return 0;
  }
  return round();
}

// The host's choice of the timer's projects and incident project, from the host file in directory: TimerHost without the file, or
// the reason why the file cannot be used. Only the names of the list enter automatic dispatch. The choice does not read a project
// configuration, so a malformed configuration of an enabled project still gives a failed pass and an incident.
export async function readTimerHost(directory: string): Promise<TimerHost | string> {
  // A broken symbolic link at the path is present, so it is a read error, not a host without the file.
  const read = await readConfigFile(join(directory, hostFileName));
  if (read.status === "unreadable") return `Cannot read ${hostFileName}.`;
  return timerHost(read.status === "read" ? read.text : null);
}

export function projectNames(enabledProjects: readonly string[]): string[] {
  return [...new Set(enabledProjects)].sort();
}

export type PassRun = Readonly<{ outcome: PassOutcome; stderr: string }>;

export type RoundServices = Readonly<{
  directory: string;
  enabledProjects: readonly string[];
  limits: TimerLimits;
  now: () => string;
  write: (text: string) => void;
  log: Log;
  // The previous and current day's log lines.
  readLog: () => Promise<readonly string[]>;
  incidents: (records: readonly TimerRecord[]) => Promise<void>;
  // The timer hooks of the round's records (Book chapter 11, "Timer hooks"), with the log lines that the round read at its start.
  hooks?: (records: readonly TimerRecord[], lines: readonly string[]) => Promise<void>;
}>;

// A round whose code update failed: no pass runs, and every project gets a failed record.
export async function skippedRound(services: RoundServices, commit: string, reason: string): Promise<TimerRecord[]> {
  const at = services.now();
  const lines = await services.readLog();
  const previous = recentRecords(lines, at, recordWindowMs);
  const outcomes = skippedOutcomes(projectNames(services.enabledProjects), commit, at, reason);
  const records = outcomes.map((outcome) => classify(outcome, previous.get(outcome.project) ?? null, services.limits));
  services.write(records.map((record) => passBlock(record, "", "")).join(""));
  await alerts(services, records, lines);
  return records;
}

// One pass for each project that the budget gate lets run, concurrently. A chained round first keeps only the projects that
// passesInChain names. Each pass's block goes to the log in one piece when the pass ends. A held project writes no block and no
// record. The incidents follow when every pass has ended. Returns the records in project order.
export async function passRound(services: RoundServices, pass: (project: string) => Promise<PassRun>, chained = false): Promise<TimerRecord[]> {
  const lines = await services.readLog();
  const at = services.now();
  const previous = recentRecords(lines, at, recordWindowMs);
  const projects = projectNames(services.enabledProjects).filter((project) => {
    const newest = newestBudget(lines, project);
    if (chained && !passesInChain(previous.get(project) ?? null, newest, at, loopDefaults.intervalMs)) return false;
    const gate = budgetGate(project, newest, at, lines);
    if (gate.line !== null) services.log(gate.line);
    return gate.run;
  });
  const records = await Promise.all(projects.map(async (project) => {
    const { outcome, stderr } = await pass(project);
    const record = classify(outcome, previous.get(project) ?? null, services.limits, passWrote(stderr));
    services.write(passBlock(record, outcome.kind === "pass" ? outcome.stdout : "", stderr));
    return record;
  }));
  await alerts(services, records, lines);
  return records;
}

// The incident writes and then the timer hooks of the round's records. The hooks run also when the incident work throws.
async function alerts(services: RoundServices, records: readonly TimerRecord[], lines: readonly string[]): Promise<void> {
  try {
    await services.incidents(records);
  } finally {
    await services.hooks?.(records, lines);
  }
}

export type TimerHookServices = Readonly<{
  // YADA's root directory: the hooks run in it, and it holds projects/<project>/config.json.
  directory: string;
  // The effect that runs one hook command, runHookCommand unless a test gives another one.
  run: HookRunner;
  log: Log;
  threshold?: number;
}>;

// The hooks of the project from its configuration, or null after the log line that tells why it has none. A project without a
// configuration file has no hooks and gives no line, so the stall alert of a host without that project logs only its own lines.
async function projectHooks(project: string, services: TimerHookServices): Promise<readonly HookSettings[] | null> {
  const read = await readProjectFiles(join(services.directory, "projects"), project);
  if (read.status === "missing") return null;
  const hooks = read.status === "unreadable" ? read.reason : timerHookSettings(read.contents, project, read.localOverride);
  if (typeof hooks === "string") {
    services.log(`No timer hook for project "${project}": ${hooks}`);
    return null;
  }
  return hooks;
}

// Runs the timer hooks of the round's records (Book chapter 11, "Timer hooks"). Only a project whose record has a timer event reads its
// configuration. Each due run runs one after the other in YADA's root directory. An exit with 0 within the timeout logs the run's record
// line; anything else logs the failure, and the next round runs the hook again. A hook never changes a record or the round's exit status.
export async function runTimerHooks(records: readonly TimerRecord[], lines: readonly string[], services: TimerHookServices): Promise<void> {
  const hooks = new Map<string, readonly HookSettings[]>();
  for (const record of records) {
    if (hooks.has(record.project) || timerHookEvent(record, services.threshold) === null) continue;
    hooks.set(record.project, await projectHooks(record.project, services) ?? []);
  }
  await runEach(dueTimerHooks(records, lines, hooks, services.threshold), services);
}

// Runs the hooks on timer-stalled of each project of the timer's list for one silent round, after the stall alert.
export async function runStallHooks(projects: readonly string[], stall: Stall, services: TimerHookServices): Promise<void> {
  for (const project of projects) {
    const hooks = await projectHooks(project, services);
    if (hooks !== null) await runEach(stallHookRuns(project, hooks, stall), services);
  }
}

async function runEach(runs: readonly TimerHookRun[], services: TimerHookServices): Promise<void> {
  for (const run of runs) {
    let failure: string | null;
    try {
      failure = hookFailure(run.name, run.timeoutSeconds, await services.run({ run: run.run, input: run.input, timeoutSeconds: run.timeoutSeconds, cwd: services.directory }));
    } catch (error) {
      failure = `The hook ${run.name} could not start: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (failure !== null) services.log(`Timer hook ${run.name} failed: ${failure}`);
    else if (run.line !== null) services.log(run.line);
  }
}

export type PassOptions = Readonly<{
  cli: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  commit: string;
  limits: TimerLimits;
  killGraceMs: number;
  now: () => string;
  // A fresh GitHub token for the project's pass.
  token: (project: string) => Promise<string>;
}>;

// The pass of one project: a fresh token of the project, then `node <cli> start <project> --dispatch` with the token only in its environment.
export function timerPass(options: PassOptions): (project: string) => Promise<PassRun> {
  return async (project) => {
    const startedAt = options.now();
    const skipped = (reason: string): PassRun => ({
      outcome: { kind: "skipped", project, commit: options.commit, startedAt, endedAt: options.now(), reason }, stderr: "",
    });
    let token: string;
    try {
      token = await options.token(project);
    } catch {
      return skipped("Cannot get a GitHub token.");
    }
    const run = await guardedRun({
      file: process.execPath, args: passArguments(options.cli, project), cwd: options.cwd,
      env: { ...options.env, GH_TOKEN: token }, limitMs: options.limits.passLimitMs, killGraceMs: options.killGraceMs,
    });
    if ("error" in run) return skipped(`Cannot start the pass: ${run.error}`);
    return {
      outcome: {
        kind: "pass", project, commit: options.commit, startedAt, endedAt: options.now(),
        exitStatus: run.exitStatus, signal: run.signal, timedOut: run.timedOut, stdout: run.stdout,
      },
      stderr: run.stderr,
    };
  };
}

export type GuardedResult =
  | Readonly<{ exitStatus: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string }>
  | Readonly<{ error: string }>;

// Runs a child in its own process group with the hang guard: at limitMs the group gets SIGTERM, and SIGKILL killGraceMs later,
// so the child's own children stop too. The operating system releases the child's project lock either way. The result comes
// when the child's output closes, at most killGraceMs after the child exits, because a child's child can keep the output open.
// It also comes killGraceMs after the SIGKILL when the child has not exited by then, so a pass always ends.
export function guardedRun(options: Readonly<{
  file: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; limitMs: number; killGraceMs: number;
}>): Promise<GuardedResult> {
  return new Promise((done) => {
    const child = spawn(options.file, options.args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let exit: Readonly<{ code: number | null; signal: string | null }> | null = null;
    let kill: NodeJS.Timeout | undefined;
    let wait: NodeJS.Timeout | undefined;
    const signal = (name: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, name);
      } catch {
        // The group has already ended.
      }
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const end = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ exitStatus: exit?.code ?? null, signal: exit?.signal ?? null, timedOut, stdout, stderr });
    };
    const guard = setTimeout(() => {
      timedOut = true;
      signal("SIGTERM");
      kill = setTimeout(() => {
        signal("SIGKILL");
        if (exit === null) wait = setTimeout(end, options.killGraceMs);
      }, options.killGraceMs);
    }, options.limitMs);
    const finish = (result: GuardedResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      clearTimeout(wait);
      // A stopped pass's group gets its SIGKILL even when the pass itself ended at SIGTERM.
      if (!timedOut) clearTimeout(kill);
      done(result);
    };
    child.on("error", (error) => finish({ error: error.message }));
    child.on("exit", (code, signalName) => {
      exit = { code, signal: signalName };
      clearTimeout(wait);
      wait = setTimeout(end, options.killGraceMs);
    });
    child.on("close", (code, signalName) => {
      exit ??= { code, signal: signalName };
      end();
    });
  });
}

export type IncidentTarget = Readonly<{ repository: string; owner: string; agentLogin: string }>;

// The reason of the incident target with YADA_TIMER_NO_INCIDENTS=1 (Book chapter 11, "A local run"): the round and the alert then log
// this reason and make no GitHub request.
export const noIncidentsReason = "YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.";

// The incident target from the incident project of the host file, the contents of its projects/<project>/config.json, and its local
// override, checked by the Tracker's own configuration rules, or the reason why the round makes no incident write.
// noIncidents is the value of YADA_TIMER_NO_INCIDENTS: only "1" turns the incident writes and the stall alert off.
export function incidentTarget(project: string | null, contents: string | null, noIncidents?: string, localOverride?: string | null): IncidentTarget | string {
  if (noIncidents === "1") return noIncidentsReason;
  if (project === null) return `${hostFileName} names no timer.incidentProject.`;
  if (contents === null) return `Cannot read configuration for project "${project}".`;
  const input = { type: "ProjectConfigRead" as const, contents, ...localOverride === undefined ? {} : { localOverride } };
  const loaded = step({ phase: "Startup", checkpoint: "LoadProject", projectName: project }, input).state;
  if (loaded.phase !== "Startup" || loaded.checkpoint !== "ProjectLoaded") {
    return "reason" in loaded ? loaded.reason : `Cannot load project "${project}".`;
  }
  const { configuration } = loaded;
  if (configuration.dispatch === null) return `Configuration for project "${project}" needs dispatch.agentLogin for incidents.`;
  return { repository: configuration.github.repository, owner: configuration.owner, agentLogin: configuration.dispatch.agentLogin };
}

const writesPerProject = 3;

// The incident file at path, and the round's time, which is the file's readAt after a read.
export type IncidentFile = Readonly<{ path: string; now: string }>;

// Reads the incident issues once per round when a record can call for a write that the incident file does not show as made,
// checks the token's login, and makes each project's due writes, at most three, applying the table again after each confirmed
// write. Then it writes the file with the view of each read project after its last confirmed write. A failed read or write is
// logged; the project's view then calls for a read in the next round.
export async function reconcileIncidents(
  records: readonly TimerRecord[], target: IncidentTarget | string, connect: () => Promise<GitHubConnection>, log: Log,
  file: IncidentFile, threshold = incidentThreshold,
): Promise<void> {
  const due = records.filter((record) => needsIncidentRead(record, threshold));
  if (due.length === 0) return;
  if (typeof target === "string") {
    log(`No incident write: ${target}`);
    return;
  }
  const stored = incidentViews(await readFile(file.path, "utf8").catch(() => null), file.now);
  if (!due.some((record) => incidentReadDue(record, stored, target.owner, threshold))) return;
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  let connection: GitHubConnection;
  let issues;
  try {
    connection = await connect();
    // A GitHub App token reports its login with [bot], and the issue filter needs that form.
    const viewer = await readViewer(connection);
    if (viewer !== target.agentLogin && viewer !== `${target.agentLogin}[bot]`) {
      log(`No incident write: GH_TOKEN acts as ${viewer}, not dispatch.agentLogin ${target.agentLogin}.`);
      return;
    }
    issues = await listIssuesCreatedBy(connection, target.repository, viewer);
  } catch (error) {
    log(`No incident write: ${message(error)}`);
    return;
  }
  let repositoryId: string | null = null;
  const views = new Map<string, IncidentView>();
  for (const record of due) {
    const project = record.project;
    let view: IncidentView;
    try {
      const candidate = incidentCandidate(issues, project, target.agentLogin);
      const comments = candidate ? await readIssueComments(connection, target.repository, candidate.number) : [];
      view = incidentView(issues, comments, project, target.agentLogin);
    } catch (error) {
      log(`Incident read for project ${project} failed: ${message(error)}`);
      continue;
    }
    for (let writes = 0; writes < writesPerProject; writes += 1) {
      const action = incidentStep(record, view, target.owner, threshold);
      if (!action) break;
      try {
        const created = await perform(action);
        view = applyIncidentWrite(view, action, created);
        log(`Incident ${describe(action)} for project ${project}: done, issue #${view.issue?.number}.`);
      } catch (error) {
        log(`Incident ${describe(action)} for project ${project} failed: ${message(error)}`);
        break;
      }
    }
    views.set(project, view);
  }
  try {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(`${file.path}.tmp`, incidentFileText(file.now, views));
    await rename(`${file.path}.tmp`, file.path);
  } catch (error) {
    log(`Cannot write the incident file ${file.path}: ${message(error)}`);
  }

  async function perform(action: IncidentAction): Promise<{ id: string; number: number } | null> {
    switch (action.type) {
      case "CreateIssue":
        repositoryId ??= await readRepositoryId(connection, (target as IncidentTarget).repository);
        return createIssue(connection, repositoryId, action.title, action.body);
      case "ReopenIssue":
        await reopenIssue(connection, action.id);
        return null;
      case "AddComment":
        await addComment(connection, action.id, action.body);
        return null;
      case "CloseIssue":
        await closeIssue(connection, action.id);
        return null;
    }
  }
}

export type Stall = Readonly<{ round: number; since: string; silentMs: number }>;

// The loop's stall alert to the owner: it checks the token's login, reads the issues that this login created, and comments on the
// open stall issue or opens one. Each alert is one write; a failed read or write is logged, and the next silent round alerts again.
export async function sendStallAlert(target: IncidentTarget | string, connect: () => Promise<GitHubConnection>, stall: Stall, log: Log): Promise<void> {
  if (typeof target === "string") {
    log(`No stall alert: ${target}`);
    return;
  }
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  try {
    const connection = await connect();
    const viewer = await readViewer(connection);
    if (viewer !== target.agentLogin && viewer !== `${target.agentLogin}[bot]`) {
      log(`No stall alert: GH_TOKEN acts as ${viewer}, not dispatch.agentLogin ${target.agentLogin}.`);
      return;
    }
    const issues = await listIssuesCreatedBy(connection, target.repository, viewer);
    const action = stallAlertStep(issues, target.agentLogin, stallBody(target.owner, stall.round, stall.since, stall.silentMs));
    if (action.type === "CreateIssue") {
      const created = await createIssue(connection, await readRepositoryId(connection, target.repository), action.title, action.body);
      log(`Stall alert: issue opened, #${created.number}.`);
    } else {
      await addComment(connection, action.id, action.body);
      log(`Stall alert: comment added, #${issues.find((issue) => issue.id === action.id)?.number}.`);
    }
  } catch (error) {
    log(`Stall alert failed: ${message(error)}`);
  }
}

function describe(action: IncidentAction): string {
  switch (action.type) {
    case "CreateIssue": return "open";
    case "ReopenIssue": return "reopen";
    case "AddComment": return `${action.kind} comment`;
    case "CloseIssue": return "close";
  }
}
