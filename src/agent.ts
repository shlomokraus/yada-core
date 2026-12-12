import { createHash } from "node:crypto";
import { hubDefaults } from "./hub.ts";
import type { AgentCreation, WorkspaceCreation } from "./paseo.ts";
import { worktreeSlug } from "./worktree-slug.ts";
import type { Role } from "./request.ts";
import { derivedAgentId, derivedMessageId } from "./request.ts";
import { roleSettings } from "./role-start.ts";
import type { ProjectConfiguration } from "./startup.ts";

// The pure rules of agents started by hand (Book chapter 17): the command line of src/agent-cli.ts, the brief, the first message, the
// output of the prompt command, and the creations of the run command. YADA does not track these agents.

export const agentRoles: readonly Role[] = ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"];

export const usage = "Usage: node src/agent-cli.ts prompt <project> <role> [--brief <file>] | run <project> <role> --brief <file> [--base <ref>] [--branch <name>]";

export type AgentCommand =
  | Readonly<{ command: "prompt"; project: string; role: Role; brief: string | null }>
  | Readonly<{ command: "run"; project: string; role: Role; brief: string; base: string | null; branch: string | null }>;

// The flags of each command. A run needs its brief.
const commandFlags: Readonly<Record<AgentCommand["command"], readonly string[]>> = { prompt: ["--brief"], run: ["--brief", "--base", "--branch"] };

// The command of the arguments: `prompt <project> <role> [--brief <file>]` or `run <project> <role> --brief <file> [--base <ref>]
// [--branch <name>]`, where each flag occurs at most one time and needs a value, and a --base or --branch value does not start with
// "-". The project is a plain name of projects, the directories of projects/ with a prompts/values.json, and the role is one of
// agentRoles without regard to case.
export function agentCommand(args: readonly string[], projects: readonly string[]): AgentCommand | Error {
  const [command, project, role, ...rest] = args;
  if ((command !== "prompt" && command !== "run") || role === undefined || project.startsWith("--") || role.startsWith("--")) return new Error(usage);
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const [flag, value] = [rest[index], rest[index + 1]];
    if (!commandFlags[command].includes(flag) || flags.has(flag) || value === undefined) return new Error(usage);
    if (flag !== "--brief" && value.startsWith("-")) return new Error(usage);
    flags.set(flag, value);
  }
  if (command === "run" && !flags.has("--brief")) return new Error(usage);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project) || !projects.includes(project)) {
    return new Error(`Unknown project "${project}". The projects are ${[...projects].sort().join(", ")}.`);
  }
  const named = agentRoles.find((name) => name.toLowerCase() === role.toLowerCase());
  if (named === undefined) return new Error(`Unknown role "${role}". The roles are ${agentRoles.map((name) => name.toLowerCase()).join(", ")}.`);
  const brief = flags.get("--brief") ?? null;
  if (command === "prompt") return { command, project, role: named, brief };
  return { command, project, role: named, brief: brief!, base: flags.get("--base") ?? null, branch: flags.get("--branch") ?? null };
}

// The brief of the file at path: its contents, or null when it cannot be read. A blank brief is an error.
export function briefText(path: string, contents: string | null): string | Error {
  if (contents === null) return new Error(`Cannot read the brief ${path}.`);
  return contents.trim() === "" ? new Error(`The brief ${path} is empty.`) : contents;
}

export const manualLead = "A person started you by hand, not a GitHub event. You have no event context, no command, and no context from "
  + "YADA, and YADA does not track this run. The brief below is your task: it takes the place of the issue text and of the brief of your "
  + "command. Where your prompt reads the event context, your command, or the context from YADA, use the brief.";

// The worktree of a run, its base commit, and the run limits of its role, which the first message states and nothing enforces.
export type ManualRunLines = Readonly<{ directory: string; base: string; idleTimeout: string; maxRuntime: string }>;

// The first message of an agent started by hand: the lead, for a run the worktree, the base commit, and the role limits, then the
// brief without its trailing newlines, without a trailing newline.
export function manualFirstMessage({ brief, run }: Readonly<{ brief: string; run?: ManualRunLines }>): string {
  const lines = run === undefined ? []
    : [`Worktree: ${run.directory}`, `Base commit: ${run.base}`, `Role limits: idleTimeout ${run.idleTimeout}, maxRuntime ${run.maxRuntime}.`, ""];
  return [manualLead, "", ...lines, "Brief:", brief.replace(/\n+$/, "")].join("\n");
}

// The output of the prompt command: the role prompt, and with a first message the prompt, "# First message", and the message.
export function promptOutput(prompt: string, message: string | null): string {
  return message === null ? prompt : `${prompt.replace(/\n+$/, "")}\n\n# First message\n\n${message}\n`;
}

// The start of a run: the project, the role, its rendered prompt, the brief, and the run ID that the shell makes, so that each run makes
// a new workspace and agent. root is YADA's root directory and path the host's PATH. directory is the workspace's directory, base the
// commit that the worktree starts on, and branch the --branch of the command, or null.
export type ManualStart = Readonly<{
  projectName: string; configuration: ProjectConfiguration; role: Role; prompt: string; brief: string; runId: string; root: string; path: string;
  directory: string; base: string; branch: string | null;
}>;

// The keys of a run's agent and of its workspace.
function manualKey(kind: "manual" | "manual-workspace", repository: string, role: Role, runId: string): string {
  return createHash("sha256").update(JSON.stringify([`yada.${kind}.v1`, repository, role, runId])).digest("hex");
}

// The creations of a run: a new Paseo worktree of dispatch.checkout off origin/<baseBranch> on the run's own branch
// yada/manual-<role>-<8 hex digits of the agent key>, the branch that the worktree then goes on (--branch or that branch), and the
// role's agent in the workspace with the role settings of the hub-mode start, the rendered prompt as its system prompt, and the first
// message with the run lines. Its labels are not those that YADA's loop selects, so YADA never archives the agent or its workspace.
export function manualStart(input: ManualStart): Readonly<{ workspace: WorkspaceCreation; branch: string; agent: AgentCreation }> | Error {
  const { projectName, configuration, role, prompt, brief, runId, root, path, directory, base } = input;
  const settings = roleSettings(configuration, role, root, path);
  if (settings instanceof Error) return settings;
  if (!/^[0-9a-f]{40}$/.test(base)) return new Error(`The base commit ${JSON.stringify(base)} is not a 40-hex commit.`);
  const { repository } = configuration.github;
  const { checkout, baseBranch } = configuration.dispatch!;
  const limits = (configuration.dispatch!.roles[role] ?? {}) as Readonly<{ idleTimeout?: string; maxRuntime?: string }>;
  const key = manualKey("manual", repository, role, runId);
  const workspaceKey = manualKey("manual-workspace", repository, role, runId);
  const workspaceId = `wks_${workspaceKey.slice(0, 16)}`;
  const branchName = `yada/manual-${role.toLowerCase()}-${key.slice(0, 8)}`;
  const run = { directory, base, idleTimeout: limits.idleTimeout ?? hubDefaults.idleTimeout, maxRuntime: limits.maxRuntime ?? hubDefaults.maxRuntime };
  return {
    workspace: { idempotencyKey: workspaceKey, workspaceId, cwd: checkout, refName: `origin/${baseBranch}`, branchName, worktreeSlug: worktreeSlug(branchName) },
    branch: input.branch ?? branchName,
    agent: {
      idempotencyKey: key, agentId: derivedAgentId(key), clientMessageId: derivedMessageId(key), ...settings, cwd: directory, systemPrompt: prompt,
      initialPrompt: manualFirstMessage({ brief, run }), workspaceId,
      labels: { "yada.manual.project": repository, "yada.manual.role": role }, title: `${projectName.toUpperCase()} manual ${role}`,
    },
  };
}
