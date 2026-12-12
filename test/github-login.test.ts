import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { eventLogins, hasGitHubIdentity, hostGhEnvironment, loginToken, loginTokenArguments, projectLogin } from "../src/github-login.ts";
import { agentEnvironment, loginEnvironment, refusedPushUrl, roleEnvironment, roleScope } from "../src/agent-environment.ts";
import type { DispatchConfiguration, ProjectConfiguration } from "../src/startup.ts";

// Login mode (Book chapter 17): one ordinary login for YADA and for every agent, with the token of the host's gh.
const githubLogin = { login: "demo-maintainer", name: "Morgan Taylor", email: "morgan@example.com" };
const author = { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 };
const reviewer = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 };
const role = { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" };
const base = { checkout: "/srv/one", baseBranch: "dev", decisionsKeyFile: "/srv/keys/decisions.key", roles: { Product: role, Architect: role } };
const loginDispatch: DispatchConfiguration = { ...base, agentLogin: "demo-maintainer", githubLogin, hub: true };
const appDispatch: DispatchConfiguration = { ...base, agentLogin: "example-author", githubApps: { author, reviewer }, hub: true };
const project = (dispatch: DispatchConfiguration | null): ProjectConfiguration => ({ github: { repository: "demo-org/sample-app", project: 1 }, owner: "demo-maintainer", admitters: [], dispatch });

test("eventLogins gives the apps' bots with GitHub Apps, the one login three times in login mode, and else the agent login without a reviewer", () => {
  assert.deepEqual(eventLogins(project(appDispatch)), { owner: "demo-maintainer", author: "example-author[bot]", reviewer: "example-reviewer[bot]" });
  assert.deepEqual(eventLogins(project(loginDispatch)), { owner: "demo-maintainer", author: "demo-maintainer", reviewer: "demo-maintainer" });
  assert.deepEqual(eventLogins({ ...project(loginDispatch), owner: "alice" }), { owner: "alice", author: "demo-maintainer", reviewer: "demo-maintainer" });
  assert.deepEqual(eventLogins(project({ ...base, agentLogin: "agent-bot" })), { owner: "demo-maintainer", author: "agent-bot", reviewer: "" });
  assert.deepEqual(eventLogins(project(null)), { owner: "demo-maintainer", author: "", reviewer: "" });
});

test("hasGitHubIdentity is true with GitHub Apps or a login, and false without either or without dispatch settings", () => {
  assert.deepEqual([appDispatch, loginDispatch, { ...base, agentLogin: "agent-bot" }, null, undefined].map(hasGitHubIdentity), [true, true, false, false, false]);
});

// The git variables of the login's environment, in their order.
const gitConfig = (env: Readonly<Record<string, string>>) =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, index) => [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]);

test("loginEnvironment holds no secret: YADA's bin first on PATH, the login, the permitted repositories, the role, the login's commit identity, gh as git's credential helper, and push rewrites", () => {
  const env = loginEnvironment(githubLogin, ["demo-org/sample-app"], "Reviewer", "/opt/yada", "/usr/bin:/bin");
  const shared = {
    PATH: "/opt/yada/bin:/usr/bin:/bin", YADA_GITHUB_LOGIN: "demo-maintainer", YADA_GITHUB_REPOSITORIES: "demo-org/sample-app",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  };
  const common = [
    ["user.name", "Morgan Taylor"], ["user.email", "morgan@example.com"],
    ["url.https://github.com/.insteadOf", "git@github.com:"], ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ["credential.https://github.com.helper", "!gh auth git-credential"],
    [`url.${refusedPushUrl}.pushInsteadOf`, "https://github.com/"], [`url.${refusedPushUrl}.pushInsteadOf`, "git@github.com:"],
    [`url.${refusedPushUrl}.pushInsteadOf`, "ssh://git@github.com/"],
  ];
  assert.deepEqual(gitConfig(env), common);
  assert.deepEqual({ ...env }, { ...shared, YADA_ROLE: "Reviewer", GIT_CONFIG_COUNT: "8", ...Object.fromEntries(common.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])) });
  // A pushing role gets each permitted repository's own URLs back.
  const worker = loginEnvironment(githubLogin, ["demo-org/sample-app", "demo-org/docs"], "Worker", "/opt/yada", "/usr/bin:/bin");
  assert.equal(worker.YADA_ROLE, "Worker");
  assert.equal(worker.YADA_GITHUB_REPOSITORIES, "demo-org/sample-app,demo-org/docs");
  assert.deepEqual(gitConfig(worker), [...common, ...["demo-org/sample-app", "demo-org/docs"].flatMap((repository) =>
    ["https://github.com/", "git@github.com:", "ssh://git@github.com/"].map((prefix) => [`url.https://github.com/${repository}.pushInsteadOf`, `${prefix}${repository}`]))]);
  for (const name of ["YADA_GITHUB_APP_ID", "YADA_GITHUB_KEY_FILE", "YADA_GITHUB_PERMISSIONS", "GH_TOKEN", "GITHUB_TOKEN"]) assert.equal(name in worker, false, name);
});

// A repository with one remote URL and the git variables of the environment: the URL that git pushes to.
async function pushUrl(t: TestContext, remote: string, env: Readonly<Record<string, string>>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "yada-push-url-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = { ...process.env, ...Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("GIT_"))) };
  execFileSync("git", ["init", "-q", directory], { env: git });
  execFileSync("git", ["-C", directory, "remote", "add", "origin", remote], { env: git });
  return execFileSync("git", ["-C", directory, "remote", "get-url", "--push", "origin"], { env: git, encoding: "utf8" }).trim();
}

test("git pushes a pushing role's work only to a permitted repository, and every other role's push to an address that does not resolve", async (t) => {
  const worker = loginEnvironment(githubLogin, ["demo-org/sample-app"], "Worker", "/opt/yada", "/usr/bin:/bin");
  const reviewer = loginEnvironment(githubLogin, ["demo-org/sample-app"], "Reviewer", "/opt/yada", "/usr/bin:/bin");
  for (const remote of ["https://github.com/demo-org/sample-app.git", "git@github.com:demo-org/sample-app.git", "ssh://git@github.com/demo-org/sample-app.git"]) {
    assert.equal(await pushUrl(t, remote, worker), "https://github.com/demo-org/sample-app.git", remote);
    assert.equal(await pushUrl(t, remote, reviewer), `${refusedPushUrl}demo-org/sample-app.git`, remote);
  }
  for (const remote of ["https://github.com/demo-org/other.git", "git@github.com:widget-owner/sample-app.git"]) {
    assert.ok((await pushUrl(t, remote, worker)).startsWith(refusedPushUrl), remote);
  }
});

test("roleEnvironment gives the app's environment with GitHub Apps, the login's in login mode, and none without either", () => {
  const worker = { ...role, github: { app: "reviewer" as const } };
  assert.deepEqual(roleEnvironment(appDispatch, ["example/one"], "Worker", worker, "/opt/yada", "/usr/bin"),
    agentEnvironment(roleScope(appDispatch.githubApps!, "example/one", worker.github), "/opt/yada", "/usr/bin"));
  assert.deepEqual(roleEnvironment(loginDispatch, ["example/one", "example/yada"], "Auditor", role, "/opt/yada", "/usr/bin"),
    loginEnvironment(githubLogin, ["example/one", "example/yada"], "Auditor", "/opt/yada", "/usr/bin"));
  assert.equal(roleEnvironment({ ...base, agentLogin: "agent-bot" }, ["example/one"], "Worker", role, "/opt/yada", "/usr/bin"), undefined);
});

test("projectLogin gives the login of a login-mode project, null for another project, and the configuration's failure", () => {
  const writers = { owner: "demo-maintainer", admitters: [], date: "2026-11-23" };
  const config = (dispatch: object) => JSON.stringify({ github: { repository: "demo-org/sample-app", project: 1, boardWriters: writers }, owner: "demo-maintainer", dispatch });
  const approvalRule = { words: "YADA may approve for me.", at: "2026-11-23T09:00:00Z" };
  assert.equal(projectLogin("demo", config({ ...loginDispatch, approvalRule })), "demo-maintainer");
  assert.equal(projectLogin("demo", config({ ...appDispatch, approvalRule })), null);
  assert.equal(projectLogin("demo", JSON.stringify({ github: { repository: "demo-org/sample-app", project: 1, boardWriters: writers }, owner: "demo-maintainer" })), null);
  assert.deepEqual(projectLogin("demo", "{"), new Error('Configuration for project "demo" must be valid JSON.'));
});

test("hostGhEnvironment drops YADA's bin from PATH, also under another name, and every token variable", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "yada-host-gh-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "yada", "bin");
  execFileSync("mkdir", ["-p", bin]);
  await symlink(bin, join(home, "alias"));
  const env = hostGhEnvironment({
    PATH: `${bin}:${join(home, "alias")}:${bin}/::/usr/bin:/bin`, HOME: home, GH_TOKEN: "a", GITHUB_TOKEN: "b", GH_ENTERPRISE_TOKEN: "c",
    GITHUB_ENTERPRISE_TOKEN: "d", YADA_GITHUB_LOGIN: "demo-maintainer", UNSET: undefined,
  }, bin);
  assert.deepEqual(env, { PATH: "/usr/bin:/bin", HOME: home, YADA_GITHUB_LOGIN: "demo-maintainer" });
});

test("loginToken runs the host's gh for the login's token without a token variable, and a failure names the login, never output", async () => {
  assert.deepEqual(loginTokenArguments("demo-maintainer"), ["auth", "token", "--hostname", "github.com", "--user", "demo-maintainer"]);
  const calls: [readonly string[], Readonly<Record<string, string>>][] = [];
  const answer = (status: number, stdout: string) => async (args: readonly string[], env: Readonly<Record<string, string>>) => {
    calls.push([args, env]);
    return { status, stdout };
  };
  const env = { PATH: "/opt/yada/bin:/usr/bin", GH_TOKEN: "caller" };
  assert.equal(await loginToken("demo-maintainer", env, "/opt/yada/bin", answer(0, "gho_loginToken\n")), "gho_loginToken");
  assert.deepEqual(calls, [[loginTokenArguments("demo-maintainer"), { PATH: "/usr/bin" }]]);
  const failure = { message: "The host's gh has no token of the login demo-maintainer. Run gh auth login as demo-maintainer on the host." };
  for (const [status, stdout] of [[1, "gho_partial"], [0, ""], [0, "no token here"], [127, ""]] as const) {
    await assert.rejects(loginToken("demo-maintainer", env, "/opt/yada/bin", answer(status, stdout)), failure, `${status} ${stdout}`);
  }
});
