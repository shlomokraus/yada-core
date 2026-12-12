import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { costLine, meterGitHub } from "./github.ts";
import { runHookCommand } from "./hook-runner.ts";
import type { GitHubConnection } from "./github.ts";
import { cacheDirectory, cachedToken, projectRequest } from "./github-app.ts";
import { loginToken, projectLogin } from "./github-login.ts";
import { acquireProjectLock } from "./lock.ts";
import { readProjectFiles } from "./project-files.ts";
import { passLimit, roundExitStatus, roundMode, timerDefaults, timerLogPrefix, timerProjectList } from "./timer.ts";
import {
  incidentTarget, localRound, managedRound, passRound, readLogLines, reconcileIncidents, runCommand, runStallHooks, runTimerHooks, sendStallAlert,
  projectNames, readTimerHost, skippedRound, timerPass, updateRound,
} from "./timer-runner.ts";
import type { CommandResult, RoundServices } from "./timer-runner.ts";

// The timer's round. The loop (src/timer-loop-cli.ts) runs `node src/timer-cli.ts` in the canonical checkout about every 60 seconds.
// Without arguments it is the update process: it takes the round lock, fast-forwards main to origin/main (or, with
// YADA_TIMER_NO_UPDATE=1, keeps the checkout's own commit), and then runs
// `node src/timer-cli.ts round`, a fresh process at the new commit, while it keeps the lock. Everything goes to stdout, which the loop appends to the day's log.
// The argument chain makes the round a chained round: `node src/timer-cli.ts chain` runs `node src/timer-cli.ts round chain`. The round
// exits with status 20 when a healthy pass wrote, and the update process passes that status on to the loop.
// `node src/timer-cli.ts alert <round> <since> <silent ms>` is the loop's stall alert to the owner for a round without a log line.

const directory = process.cwd();
const self = fileURLToPath(import.meta.url);
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const now = () => new Date().toISOString();
const write = (text: string) => { process.stdout.write(text); };
const log = (line: string) => { process.stdout.write(`${timerLogPrefix}${line}\n`); };
const limits = { busyLimitMs: timerDefaults.busyLimitMs, passLimitMs: passLimit(process.env.YADA_TIMER_PASS_LIMIT_MS) };

const git = (args: readonly string[]): Promise<CommandResult> =>
  runCommand("git", ["-C", directory, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 120_000 });

// YADA's own token of the project (Book chapter 17): of its author app when it configures dispatch.githubApps, from the token cache that
// src/token-cli.ts also uses, of its login from the host's gh when it configures dispatch.githubLogin, or else from the host's gh
// wrapper. It stays in memory and in a pass's environment only.
async function token(project: string): Promise<string> {
  const read = await readProjectFiles(join(directory, "projects"), project);
  // An unreadable policy, an orphan local override, or a present configuration that does not load gets no token, so its pass is
  // skipped before any credential lookup. Only a missing project keeps the host's gh, and its pass reports the missing file.
  if (read.status === "unreadable") throw new Error(read.reason);
  const contents = read.status === "read" ? read.contents : null;
  const localOverride = read.status === "read" ? read.localOverride : undefined;
  const request = contents === null ? null : projectRequest(project, contents, localOverride);
  if (request instanceof Error) throw request;
  if (request !== null) {
    const cache = cacheDirectory(process.env);
    if (cache instanceof Error) throw cache;
    return cachedToken({ directory: cache, fetch, now: Date.now, protectedRoots: [directory] }, request);
  }
  const login = contents === null ? null : projectLogin(project, contents, localOverride);
  if (login instanceof Error) throw login;
  if (login !== null) return loginToken(login, process.env, join(directory, "bin"));
  const result = await runCommand("gh", ["auth", "token"], { timeoutMs: 30_000 });
  const value = result.stdout.trim();
  if (result.status !== 0 || value === "") throw new Error("Cannot get a GitHub token.");
  return value;
}

// The host file: the timer's projects and its incident project (Book chapter 11, "The host file"), or the reason why it cannot be used.
const host = await readTimerHost(directory);
const incidentProject = typeof host === "string" ? null : host.incidentProject;

// Runs GitHub work as the author app of the host's incident project on the incident target. With YADA_TIMER_NO_INCIDENTS=1, or without
// an incident project, the target is a reason, so the work only logs it and gets no token. The work logs its GitHub cost like a pass,
// only when it sent a request.
async function asIncidentProject(work: (target: ReturnType<typeof incidentTarget>, connect: () => Promise<GitHubConnection>) => Promise<void>): Promise<void> {
  const read = incidentProject === null ? { status: "missing" as const } : await readProjectFiles(join(directory, "projects"), incidentProject);
  const url = process.env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql";
  const meter = meterGitHub(fetch, url);
  const noIncidents = process.env.YADA_TIMER_NO_INCIDENTS;
  // An unreadable policy or an orphan local override of the incident project is the reason, after YADA_TIMER_NO_INCIDENTS=1.
  const target = read.status === "unreadable" && noIncidents !== "1" && incidentProject !== null ? read.reason
    : incidentTarget(incidentProject, read.status === "read" ? read.contents : null, noIncidents, read.status === "read" ? read.localOverride : undefined);
  await work(target, async () => ({ url, token: await token(incidentProject!), fetch: meter.fetch }));
  const cost = meter.cost();
  if (cost.queries + cost.writes + cost.rest > 0) log(costLine(cost));
}

// The round's projects: YADA_TIMER_PROJECTS, or the host file's list when it is unset. A host file that cannot be used runs no pass.
const projectList = typeof host === "string" ? { ok: false as const, reason: host }
  : timerProjectList(process.env.YADA_TIMER_PROJECTS, host.projects);
const enabledProjects = projectList.ok ? projectList.projects : [];

// The timer hooks of the projects (Book chapter 11, "Timer hooks") run in YADA's root directory, also with YADA_TIMER_NO_INCIDENTS=1.
const hookServices = { directory, run: runHookCommand, log };

const services: RoundServices = {
  directory, enabledProjects, limits, now, write, log,
  readLog: () => readLogLines(resolve(".yada", "logs"), now(), log),
  incidents: (records) => asIncidentProject((target, connect) =>
    reconcileIncidents(records, target, connect, log, { path: join(directory, ".yada", "cache", "incidents.json"), now: now() })),
  hooks: (records, lines) => runTimerHooks(records, lines, hookServices),
};

const usage = "Usage: node src/timer-cli.ts [round] [chain] | alert <round> <since> <silent ms>";

const args = process.argv.slice(2);
const chained = args.at(-1) === "chain";
const command = chained ? args.slice(0, -1) : args;
const positive = (value: string) => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
const isoTime = (value: string) => !Number.isNaN(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
if (args[0] !== "alert" && !projectList.ok && (command.length === 0 || (command.length === 1 && command[0] === "round"))) {
  // A wrong project list runs no pass and writes no record.
  log(`Cannot run the round: ${projectList.reason}`);
  process.exitCode = 1;
} else if (args[0] === "alert") {
  const [, round = "", since = "", silentMs = ""] = args;
  if (args.length !== 4 || !positive(round) || !isoTime(since) || !positive(silentMs)) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    const stall = { round: Number(round), since, silentMs: Number(silentMs) };
    try {
      await asIncidentProject((target, connect) => sendStallAlert(target, connect, stall, log));
    } finally {
      await runStallHooks(projectNames(enabledProjects), stall, hookServices);
    }
  }
} else if (command.length === 0) {
  process.exitCode = await update(chained);
} else if (command.length === 1 && command[0] === "round") {
  const head = await git(["rev-parse", "HEAD"]);
  const records = await passRound(services, timerPass({
    cli, cwd: directory, env: process.env, commit: head.status === 0 ? head.stdout.trim() : "", limits,
    killGraceMs: timerDefaults.killGraceMs, now, token,
  }), chained);
  process.exitCode = roundExitStatus(records);
} else {
  console.error(usage);
  process.exitCode = 1;
}

async function update(chained: boolean): Promise<number> {
  let lock;
  // A project name cannot contain a dot, so no project's lock file can be the round lock.
  try {
    lock = await acquireProjectLock(join(resolve(".yada", "locks"), "timer.round.lock"));
  } catch (error) {
    log(`Cannot take the round lock: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (!lock) {
    log("The previous round still runs.");
    return 0;
  }
  try {
    const mode = roundMode(process.env.YADA_MANAGED_RELEASE, process.env.YADA_TIMER_NO_UPDATE);
    const execute = mode === "managed" ? managedRound : mode === "local" ? localRound : updateRound;
    return await execute(git, (commit, reason) => skippedRound(services, commit, reason), () => round(chained));
  } finally {
    await lock.close();
  }
}

// The round runs as a child of the update process, which holds the round lock until it ends.
function round(chained: boolean): Promise<number> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [self, "round", ...chained ? ["chain"] : []], { cwd: directory, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", (error) => { log(`Cannot start the round: ${error.message}`); done(1); });
    child.on("close", (code) => done(code ?? 1));
  });
}
