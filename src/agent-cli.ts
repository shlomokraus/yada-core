import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentCommand, briefText, manualFirstMessage, manualStart, promptOutput } from "./agent.ts";
import type { AgentCommand } from "./agent.ts";
import { checkoutCommit, fetchOrigin, readCommit } from "./git.ts";
import { findCommands } from "./host-tools.ts";
import { hubDefaults, receiptProblem, roleMaxRuntime } from "./hub.ts";
import { openPaseo, PaseoRequestError } from "./paseo.ts";
import type { PaseoOptions } from "./paseo.ts";
import { readProjectFiles } from "./project-files.ts";
import { readRolePrompt } from "./role-prompt.ts";
import { step } from "./startup.ts";
import type { ProjectConfiguration } from "./startup.ts";

// The agent CLI (Book chapter 17): `prompt <project> <role> [--brief <file>]` prints the prompt that YADA gives the role in the project,
// and with a brief also the first message of an agent started by hand. `run <project> <role> --brief <file> [--base <ref>]
// [--branch <name>]` starts one such agent in Paseo the way hub mode starts a role agent and prints its ID. Errors go to stderr as one
// line, with exit status 1.

// The YADA source: its prompts, its project configurations, and the root of the agent's hub tool and bin/gh.
const source = fileURLToPath(new URL("..", import.meta.url));

// The Paseo connection, as the timer's (src/cli.ts).
const paseo: PaseoOptions = {
  url: process.env.YADA_PASEO_URL ?? "ws://127.0.0.1:6767/ws",
  connectTimeoutMs: 10_000,
  responseTimeoutMs: 10_000,
  createTimeoutMs: 120_000,
};

// prompts is the directory of the role prompts, projects that of the project configurations, root YADA's root directory, path the
// host's PATH, and runId the source of each run's ID. A test gives its own.
export type AgentCliOptions = Readonly<{ prompts?: URL; projects?: string; root?: string; path?: string; paseo?: PaseoOptions; runId?: () => string }>;

// The projects with prompts: the directories of projects/ with a prompts/values.json.
async function promptProjects(prompts: URL): Promise<string[]> {
  const entries = await readdir(new URL("../projects/", prompts), { withFileTypes: true }).catch(() => []);
  const listed = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async ({ name }) =>
    (await stat(new URL(`../projects/${name}/prompts/values.json`, prompts)).then((file) => file.isFile(), () => false)) ? name : null));
  return listed.filter((name) => name !== null);
}

// The project's configuration from projects/<project>/config.json and its local override, checked by the startup rules as the
// Tracker checks it. null for a missing project, with neither config.json nor config.local.json. An unreadable config.json, a
// local override without config.json, and a configuration that does not load are an Error.
async function loadProject(projectName: string, projects: string): Promise<ProjectConfiguration | null | Error> {
  const read = await readProjectFiles(projects, projectName);
  if (read.status === "missing") return null;
  if (read.status === "unreadable") return new Error(read.reason);
  const input = { type: "ProjectConfigRead" as const, contents: read.contents, ...read.localOverride === undefined ? {} : { localOverride: read.localOverride } };
  const loaded = step({ phase: "Startup", checkpoint: "LoadProject", projectName }, input).state;
  if (loaded.phase !== "Startup" || loaded.checkpoint !== "ProjectLoaded") return new Error("reason" in loaded ? loaded.reason : "The configuration did not load.");
  return loaded.configuration;
}

// The role's maxRuntime as the Hub gives it: of the loaded configuration's dispatch, or the Hub's default for a project with prompts
// and without a configuration file or a dispatch. A present configuration that does not load is an error, as for a run.
async function maxRuntime(project: string, role: AgentCommand["role"], projects: string): Promise<string | Error> {
  const configuration = await loadProject(project, projects);
  if (configuration instanceof Error) return configuration;
  return configuration?.dispatch ? roleMaxRuntime(configuration.dispatch, role) : hubDefaults.maxRuntime;
}

// The output of the command line args, or its error.
export async function agentCli(args: readonly string[], options: AgentCliOptions = {}): Promise<string | Error> {
  const prompts = options.prompts ?? new URL("../prompts/", import.meta.url);
  const command = agentCommand(args, await promptProjects(prompts));
  if (command instanceof Error) return command;
  const brief = command.brief === null ? null : briefText(command.brief, await readFile(command.brief, "utf8").catch(() => null));
  if (brief instanceof Error) return brief;
  if (command.command === "run") return run(command, brief!, prompts, options);
  const projects = options.projects ?? join(source, "projects");
  const runtime = await maxRuntime(command.project, command.role, projects);
  if (runtime instanceof Error) return runtime;
  const prompt = await readRolePrompt(command.project, command.role, runtime, prompts);
  if (prompt instanceof Error) return prompt;
  return promptOutput(prompt, brief === null ? null : manualFirstMessage({ brief }));
}

// The run: each read before the first write, the configuration, the prompt, the creations with a placeholder directory, the project's
// tools on the host's PATH, origin/<baseBranch> fetched right now, and the commit of --base or of origin/<baseBranch>. Then one Paseo
// session creates the workspace, puts its worktree on the branch at that commit, and creates the agent in it.
async function run(command: Extract<AgentCommand, { command: "run" }>, brief: string, prompts: URL, options: AgentCliOptions): Promise<string | Error> {
  const { project: projectName, role } = command;
  const configuration = await loadProject(projectName, options.projects ?? join(source, "projects"));
  if (configuration === null) return new Error(`Cannot read the configuration of project "${projectName}".`);
  if (configuration instanceof Error) return configuration;
  if (configuration.dispatch === null) return new Error(`Configuration for project "${projectName}" needs dispatch for a run.`);
  const prompt = await readRolePrompt(projectName, role, roleMaxRuntime(configuration.dispatch, role), prompts);
  if (prompt instanceof Error) return prompt;
  const root = options.root ?? source;
  const path = options.path ?? process.env.PATH ?? "";
  const runId = (options.runId ?? randomUUID)();
  const build = (directory: string, base: string) => manualStart({
    projectName, configuration, role, prompt, brief, runId, root, path, directory, base, branch: command.branch,
  });
  const planned = build("", "0".repeat(40));
  if (planned instanceof Error) return planned;
  const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
  const { checkout, baseBranch, tools } = configuration.dispatch;
  let base: string;
  try {
    await findCommands(tools ?? [], path);
    await fetchOrigin(checkout, baseBranch);
    base = await readCommit(checkout, command.base ?? `origin/${baseBranch}`);
  } catch (error) {
    return new Error(reason(error));
  }
  const { workspace } = planned;
  let session;
  try {
    session = await openPaseo(options.paseo ?? paseo);
  } catch (error) {
    return new Error(reason(error));
  }
  try {
    let directory: string;
    try {
      const created = await session.createWorkspace(workspace);
      if (created.workspace?.directory == null) return new Error(`Paseo did not create the workspace ${workspace.workspaceId}: ${created.error}`);
      directory = created.workspace.directory;
    } catch (error) {
      return new Error(`${reason(error)} The workspace ${workspace.workspaceId} may exist.`);
    }
    const at = ` The workspace ${workspace.workspaceId} is at ${directory}.`;
    const { agent, branch } = build(directory, base) as Exclude<ReturnType<typeof build>, Error>;
    const unclear = ` The agent ${agent.agentId} may exist.`;
    try {
      await checkoutCommit(directory, base, branch);
    } catch (error) {
      return new Error(`${reason(error)}${at}`);
    }
    let answer;
    try {
      answer = await session.createAgent(agent);
    } catch (error) {
      // Only the adapter can tell whether the request left. Anything else might have sent it.
      const sent = !(error instanceof PaseoRequestError) || error.sent;
      return new Error(`${reason(error)}${sent ? unclear : ""}${at}`);
    }
    if (answer.receipt === null) return new Error(`Paseo did not create the agent: ${answer.error}${at}`);
    const problem = receiptProblem(answer.receipt, agent.agentId);
    if (problem !== null) return new Error(`${problem.reason}${problem.failed ? "" : unclear}${at}`);
    return `${agent.agentId}\n`;
  } finally {
    session.close();
  }
}

if (import.meta.main) {
  const output = await agentCli(process.argv.slice(2));
  if (output instanceof Error) {
    process.stderr.write(`yada agent: ${output.message}\n`);
    process.exitCode = 1;
  } else process.stdout.write(output);
}
