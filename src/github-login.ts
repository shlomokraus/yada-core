import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { step } from "./startup.ts";
import type { DispatchConfiguration, ProjectConfiguration } from "./startup.ts";

// The GitHub identity of a project (Book chapter 17): its two GitHub Apps (src/github-app.ts), or one ordinary login, "login mode". In
// login mode YADA and every agent act as dispatch.githubLogin.login with the token of the host's gh. The agent's environment holds no
// secret: YADA's bin/gh runs the guard (src/gh-guard.ts) and then the host's gh with the login's stored token.

// The logins that the role events, the results, and the gates read (Book chapters 19, 20, and 22): the owner, the author of YADA's
// commands and of the authoring roles' outputs, and the reviewer. With GitHub Apps they are the apps' bots. In login mode all three
// are the one login, also the owner when the project's owner is that login. Without either, the author is dispatch.agentLogin and
// the reviewer is unknown ("").
export type EventLogins = Readonly<{ owner: string; author: string; reviewer: string }>;

export function eventLogins(configuration: ProjectConfiguration): EventLogins {
  const { owner, dispatch } = configuration;
  if (dispatch?.githubApps) return { owner, author: dispatch.githubApps.author.login, reviewer: dispatch.githubApps.reviewer.login };
  if (dispatch?.githubLogin) return { owner, author: dispatch.githubLogin.login, reviewer: dispatch.githubLogin.login };
  return { owner, author: dispatch?.agentLogin ?? "", reviewer: "" };
}

// Whether YADA gives the project's agents their GitHub access: with GitHub Apps or with a login. Only then does an agent get an
// environment, with the host's PATH.
export function hasGitHubIdentity(dispatch: DispatchConfiguration | null | undefined): boolean {
  return Boolean(dispatch?.githubApps || dispatch?.githubLogin);
}

// The login of a login-mode project, from the tracked configuration and the local override: null for a project without dispatch.githubLogin, or the
// configuration's failure.
export function projectLogin(projectName: string, contents: string, localOverride?: string | null): string | null | Error {
  const loaded = step({ phase: "Startup", checkpoint: "LoadProject", projectName }, { type: "ProjectConfigRead", contents, ...localOverride === undefined ? {} : { localOverride } }).state;
  if (loaded.phase !== "Startup" || loaded.checkpoint !== "ProjectLoaded") return new Error("reason" in loaded ? loaded.reason : "The configuration did not load.");
  return loaded.configuration.dispatch?.githubLogin?.login ?? null;
}

// The arguments of the host's gh that print the login's stored token.
export function loginTokenArguments(login: string): readonly string[] {
  return ["auth", "token", "--hostname", "github.com", "--user", login];
}

// The environment of the host's gh: PATH without YADA's bin directory, also under another name, so that "gh" is the host's gh and not
// bin/gh, and no token variable, so that gh reads the login's stored token and not a token of the caller.
export function hostGhEnvironment(env: Readonly<Record<string, string | undefined>>, bin: string): Record<string, string> {
  const real = (directory: string) => {
    try {
      return realpathSync(directory);
    } catch {
      return resolve(directory);
    }
  };
  const own = real(bin);
  const path = (env.PATH ?? "").split(":").filter((entry) => entry !== "" && real(entry) !== own).join(":");
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].includes(name)) clean[name] = value;
  }
  return { ...clean, PATH: path };
}

// A command's exit status and its output. The output is a secret here: no error message contains it.
export type GhResult = Readonly<{ status: number; stdout: string }>;
export type RunGh = (args: readonly string[], env: Readonly<Record<string, string>>) => Promise<GhResult>;

// The login's token from the host's gh. Every failure throws an error without a secret.
export async function loginToken(login: string, env: Readonly<Record<string, string | undefined>>, bin: string, run: RunGh = runGh): Promise<string> {
  const result = await run(loginTokenArguments(login), hostGhEnvironment(env, bin));
  const token = result.stdout.trim();
  if (result.status !== 0 || token === "" || /\s/.test(token)) {
    throw new Error(`The host's gh has no token of the login ${login}. Run gh auth login as ${login} on the host.`);
  }
  return token;
}

// Runs the host's gh with stdin closed. Its stderr goes nowhere: it can name the login, never the token, but YADA has no use for it.
export function runGh(args: readonly string[], env: Readonly<Record<string, string>>): Promise<GhResult> {
  return new Promise((done) => {
    const child = spawn("gh", args, { env, stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", () => done({ status: 127, stdout: "" }));
    child.on("close", (code) => done({ status: code ?? 1, stdout }));
  });
}
