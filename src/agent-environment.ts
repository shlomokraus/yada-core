import { join } from "node:path";
import type { DispatchConfiguration, GitHubApp, GitHubApps, GitHubLogin, RoleAgent, RoleGitHub } from "./startup.ts";
import type { Role } from "./request.ts";

// The environment of an agent (Book chapter 17): pure values from the configuration, YADA's root directory, and the host's PATH. It
// holds no secret. The adapters src/github-app.ts and src/github-login.ts mint and read the tokens that this environment names.

// What one token may do: the app that mints it, its repositories in owner/name form, and its permissions. No permissions means all
// of the app installation's permissions.
export type TokenScope = Readonly<{ app: GitHubApp; repositories: readonly string[]; permissions: Readonly<Record<string, string>> }>;

// A role's token is for the project's repository, from the app that its github setting names, with that setting's permissions. A role
// without a github setting, and YADA itself, get the author app with all of its installation's permissions.
export function roleScope(apps: GitHubApps, repository: string, github?: RoleGitHub): TokenScope {
  return { app: apps[github?.app ?? "author"], repositories: [repository], permissions: github?.permissions ?? {} };
}

// The agent's environment: no secret. PATH puts YADA's bin/gh first, the YADA_GITHUB_* variables tell src/token-cli.ts which token to
// mint, and the git variables are the Paseo Hub's without GH_TOKEN: the app's bot as the commit author, HTTPS for GitHub remotes, gh
// as git's credential helper, and no global or system git configuration.
export function agentEnvironment(scope: TokenScope, root: string, path: string): Readonly<Record<string, string>> {
  const { app } = scope;
  return {
    PATH: `${join(root, "bin")}:${path}`,
    YADA_GITHUB_APP_ID: String(app.appId),
    YADA_GITHUB_KEY_FILE: app.keyFile,
    YADA_GITHUB_REPOSITORIES: scope.repositories.join(","),
    YADA_GITHUB_PERMISSIONS: JSON.stringify(scope.permissions),
    GIT_CONFIG_COUNT: "5",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: app.login,
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: `${app.userId}+${app.login}@users.noreply.github.com`,
    GIT_CONFIG_KEY_2: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_2: "git@github.com:",
    GIT_CONFIG_KEY_3: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_3: "ssh://git@github.com/",
    GIT_CONFIG_KEY_4: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_4: "!gh auth git-credential",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

// The roles that may push in login mode. git rewrites every other role's push to GitHub to an address that does not resolve.
export const pushingRoles: readonly string[] = ["Worker", "Fixer", "Documenter"];

// The address of a refused push: a reserved name (RFC 2606) that never resolves, so git fails before it sends anything.
export const refusedPushUrl = "https://push-refused.yada.invalid/";

// The agent's environment in login mode: no secret. PATH puts YADA's bin/gh first. YADA_GITHUB_LOGIN tells bin/gh and
// src/token-cli.ts which login of the host's gh to use, YADA_GITHUB_REPOSITORIES which repositories the guard permits, and YADA_ROLE
// which role runs. The git variables give the login's name and email as the commit author, HTTPS for GitHub remotes, gh as git's
// credential helper, and no global or system git configuration. A push goes only to the permitted repositories, and only for the
// pushing roles: git rewrites every other push URL of github.com to refusedPushUrl. A push to a repository whose name starts with a
// permitted name, such as owner/repo-other for owner/repo, is not refused: git's pushInsteadOf matches a prefix.
export function loginEnvironment(
  login: GitHubLogin, repositories: readonly string[], role: Role, root: string, path: string,
): Readonly<{ [name: string]: string }> {
  const config: [string, string][] = [
    ["user.name", login.name],
    ["user.email", login.email],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ["credential.https://github.com.helper", "!gh auth git-credential"],
    [`url.${refusedPushUrl}.pushInsteadOf`, "https://github.com/"],
    [`url.${refusedPushUrl}.pushInsteadOf`, "git@github.com:"],
    [`url.${refusedPushUrl}.pushInsteadOf`, "ssh://git@github.com/"],
  ];
  // The longest match wins: each permitted repository's own URLs map to its HTTPS URL.
  if (pushingRoles.includes(role)) {
    for (const repository of repositories) {
      for (const prefix of ["https://github.com/", "git@github.com:", "ssh://git@github.com/"]) {
        config.push([`url.https://github.com/${repository}.pushInsteadOf`, `${prefix}${repository}`]);
      }
    }
  }
  return {
    PATH: `${join(root, "bin")}:${path}`,
    YADA_GITHUB_LOGIN: login.login,
    YADA_GITHUB_REPOSITORIES: repositories.join(","),
    YADA_ROLE: role,
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

// The environment of a role's agent for the repositories, or undefined for a project without a GitHub identity. With GitHub Apps it is
// agentEnvironment of the role's app, for the first repository. In login mode it is loginEnvironment.
export function roleEnvironment(
  dispatch: DispatchConfiguration, repositories: readonly string[], role: Role, agent: RoleAgent, root: string, path: string,
): Readonly<{ [name: string]: string }> | undefined {
  if (dispatch.githubApps) return agentEnvironment(roleScope(dispatch.githubApps, repositories[0], agent.github), root, path);
  if (dispatch.githubLogin) return loginEnvironment(dispatch.githubLogin, repositories, role, root, path);
  return undefined;
}
