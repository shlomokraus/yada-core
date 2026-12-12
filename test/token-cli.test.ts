import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// src/token-cli.ts and bin/gh as an agent runs them (Book chapter 17). Every token comes from a fresh cache that the test writes, so no
// test contacts GitHub or reads a key.
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "bin");
const tokenCli = join(root, "src", "token-cli.ts");
const node = dirname(process.execPath);
const token = "ghs_cachedInstallationToken0123456789";
const agent = {
  YADA_GITHUB_APP_ID: "1003", YADA_GITHUB_KEY_FILE: "/srv/keys/missing.pem",
  YADA_GITHUB_REPOSITORIES: "example/one", YADA_GITHUB_PERMISSIONS: '{"contents":"read","issues":"write"}',
};

// A cache directory that holds a token of the agent's request with an hour left.
async function cache(t: TestContext) {
  const { cacheName } = await import("../src/github-app.ts");
  const home = await mkdtemp(join(tmpdir(), "yada-token-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, "cache", "yada", "tokens");
  await mkdir(directory, { recursive: true });
  const request = { appId: 1003, keyFile: agent.YADA_GITHUB_KEY_FILE, repositories: ["example/one"], permissions: { contents: "read", issues: "write" } };
  await writeFile(join(directory, cacheName(request)), JSON.stringify({ token, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }), { mode: 0o600 });
  return { home, env: { HOME: home, XDG_CACHE_HOME: join(home, "cache") } };
}

function run(file: string, args: string[], env: Record<string, string>) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    execFile(file, args, { env, timeout: 5000 }, (error, stdout, stderr) => done({ status: error ? Number(error.code) : 0, stdout, stderr }));
  });
}

// Synthetic project configurations. Neither names a real project, owner, app or key, and no key file is read: every token is cached.
const githubApps = {
  author: { appId: 1001, keyFile: "/srv/keys/author.pem", login: "author-bot[bot]", userId: 2001 },
  reviewer: { appId: 1002, keyFile: "/srv/keys/reviewer.pem", login: "reviewer-bot[bot]", userId: 2002 },
};
function projectConfig(repository: string, auditOf?: string) {
  const roles: Record<string, unknown> = { Product: { provider: "claude" }, Architect: { provider: "claude" } };
  const dispatch: Record<string, unknown> = {
    checkout: "/srv/fixture", baseBranch: "main", agentLogin: "author-bot", decisionsKeyFile: "/srv/keys/none", roles, githubApps,
  };
  if (auditOf !== undefined) {
    roles.Auditor = { provider: "claude", github: { app: "reviewer", permissions: { contents: "read" } } };
    Object.assign(dispatch, {
      hub: true,
      approvalRule: { words: "Test only", at: "2026-01-01T00:00:00Z" },
      audit: { since: "2026-01-01T00:00:00Z", yadaRepository: auditOf },
    });
  }
  return {
    github: { repository, project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } },
    owner: "alice",
    dispatch,
  };
}

// A synthetic YADA root: its src is a symbolic link to the real src, and its projects are temporary. The child Node preserves the
// link, so the CLI takes the synthetic directory as its root and reads only these projects. No config.local.json exists.
async function syntheticRoot(home: string) {
  const synthetic = join(home, "root");
  await mkdir(synthetic);
  await symlink(join(root, "src"), join(synthetic, "src"));
  await writeFile(join(synthetic, "package.json"), JSON.stringify({ type: "module" }));
  const projects: Record<string, unknown> = { one: projectConfig("example/one"), two: projectConfig("example/two", "example/one") };
  for (const [name, config] of Object.entries(projects)) {
    await mkdir(join(synthetic, "projects", name), { recursive: true });
    await writeFile(join(synthetic, "projects", name, "config.json"), JSON.stringify(config, null, 2));
  }
  return ["--preserve-symlinks", "--preserve-symlinks-main", join(synthetic, "src", "token-cli.ts")];
}

test("the token CLI prints the cached token that the agent's environment names", async (t) => {
  const { env } = await cache(t);
  assert.deepEqual(await run(process.execPath, [tokenCli], { ...env, ...agent }), { status: 0, stdout: `${token}\n`, stderr: "" });
});

test("the token CLI prints a project's own token: its author app's, for its repository, without a permission limit", async (t) => {
  const { cacheName } = await import("../src/github-app.ts");
  const { home, env } = await cache(t);
  const cli = await syntheticRoot(home);
  const own = "ghs_cachedOneAuthorToken0123456789";
  const request = { appId: 1001, keyFile: "/srv/keys/author.pem", repositories: ["example/one"], permissions: {} };
  await writeFile(join(home, "cache", "yada", "tokens", cacheName(request)), JSON.stringify({ token: own, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }), { mode: 0o600 });
  assert.deepEqual(await run(process.execPath, [...cli, "one"], env), { status: 0, stdout: `${own}\n`, stderr: "" });
  // Project two has the same author app, for its own repository and for the audited YADA repository, which gets its Auditor's fixes (#197).
  const two = "ghs_cachedTwoAuthorToken0123456789";
  const twoRequest = { ...request, repositories: ["example/two", "example/one"] };
  await writeFile(join(home, "cache", "yada", "tokens", cacheName(twoRequest)), JSON.stringify({ token: two, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }), { mode: 0o600 });
  assert.deepEqual(await run(process.execPath, [...cli, "two"], env), { status: 0, stdout: `${two}\n`, stderr: "" });
});

test("the token CLI exits 1 with its reason on stderr and nothing on stdout", async (t) => {
  const { env } = await cache(t);
  const { YADA_GITHUB_APP_ID: _, ...withoutApp } = agent;
  const failed = (reason: string) => ({ status: 1, stdout: "", stderr: `yada token: ${reason}\n` });
  assert.deepEqual(await run(process.execPath, [tokenCli], { ...env, ...withoutApp }), failed("YADA_GITHUB_APP_ID must be a GitHub App ID."));
  assert.deepEqual(await run(process.execPath, [tokenCli], { ...agent }), failed("The token cache needs HOME or XDG_CACHE_HOME as an absolute path."));
  assert.deepEqual(await run(process.execPath, [tokenCli, "missing"], env), failed('Cannot read configuration for project "missing".'));
  assert.deepEqual(await run(process.execPath, [tokenCli, "../one"], env), failed('Cannot read configuration for project "../one".'));
  assert.deepEqual(await run(process.execPath, [tokenCli, "one", "two"], env), failed("Usage: node src/token-cli.ts [project]"));
});

// A directory with a fake gh that prints its token, its arguments, and its PATH.
async function fakeGh(home: string) {
  const directory = join(home, "fake");
  await mkdir(directory);
  await writeFile(join(directory, "gh"), '#!/bin/sh\nprintf "%s\\n" "$GH_TOKEN" "$*" "$PATH"\n', { mode: 0o755 });
  return directory;
}

test("bin/gh runs the next gh on PATH with the token, and without its own directory on PATH under any name", async (t) => {
  const { home, env } = await cache(t);
  const fake = await fakeGh(home);
  const alias = join(home, "alias");
  await symlink(bin, alias);
  const PATH = `${bin}:${alias}:${bin}/:${fake}:${node}:/usr/bin:/bin`;
  const { status, stdout, stderr } = await run("gh", ["pr", "view", "1", "--json", "title"], { ...env, ...agent, PATH });
  assert.equal(stderr, "");
  assert.equal(status, 0);
  assert.deepEqual(stdout.split("\n"), [token, "pr view 1 --json title", `${fake}:${node}:/usr/bin:/bin`, ""]);
});

test("bin/gh runs no gh when it cannot get a token", async (t) => {
  const { home, env } = await cache(t);
  const fake = await fakeGh(home);
  const { YADA_GITHUB_PERMISSIONS: _, ...withoutPermissions } = agent;
  const result = await run(join(bin, "gh"), ["auth", "git-credential"], { ...env, ...withoutPermissions, PATH: `${bin}:${fake}:${node}:/usr/bin:/bin` });
  assert.deepEqual(result, { status: 1, stdout: "", stderr: "yada token: YADA_GITHUB_PERMISSIONS must be a JSON object of permission levels.\n" });
});

// Login mode (Book chapter 17): a fake host gh that prints a login's token for `gh auth token --hostname github.com --user <login>`
// only when no token variable is set, and otherwise its token, its arguments, and its PATH.
const login = { YADA_GITHUB_LOGIN: "test-login", YADA_GITHUB_REPOSITORIES: "example/two", YADA_ROLE: "Reviewer" };
async function fakeHostGh(home: string) {
  const directory = join(home, "host");
  await mkdir(directory);
  await writeFile(join(directory, "gh"), [
    "#!/bin/sh",
    'if [ "$1 $2" = "auth token" ]; then',
    '  [ -z "$GH_TOKEN$GITHUB_TOKEN" ] || exit 9',
    '  [ "$3 $4 $5" = "--hostname github.com --user" ] || exit 8',
    '  printf "gho_loginToken_%s\\n" "$6"; exit 0',
    "fi",
    'printf "%s\\n" "$GH_TOKEN" "$*" "$PATH"',
    "",
  ].join("\n"), { mode: 0o755 });
  return directory;
}

test("in login mode the token CLI prints the login's token from the host's gh, without YADA's bin on its PATH and without a caller's token", async (t) => {
  const { home } = await cache(t);
  const host = await fakeHostGh(home);
  const env = { HOME: home, ...login, GH_TOKEN: "caller", GITHUB_TOKEN: "caller", PATH: `${bin}:${host}:${node}:/usr/bin:/bin` };
  assert.deepEqual(await run(process.execPath, [tokenCli], env), { status: 0, stdout: "gho_loginToken_test-login\n", stderr: "" });
  // A login that the host's gh does not hold fails without output.
  await writeFile(join(host, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.deepEqual(await run(process.execPath, [tokenCli], env),
    { status: 1, stdout: "", stderr: "yada token: The host's gh has no token of the login test-login. Run gh auth login as test-login on the host.\n" });
});

test("in login mode bin/gh asks the guard first, then runs the host's gh with the login's token, also for git's credential helper", async (t) => {
  const { home } = await cache(t);
  const host = await fakeHostGh(home);
  const PATH = `${bin}:${host}:${node}:/usr/bin:/bin`;
  const permitted = await run("gh", ["pr", "view", "5", "--json", "headRefOid"], { HOME: home, ...login, PATH });
  assert.deepEqual(permitted, { status: 0, stderr: "", stdout: ["gho_loginToken_test-login", "pr view 5 --json headRefOid", `${host}:${node}:/usr/bin:/bin`, ""].join("\n") });
  const credential = await run(join(bin, "gh"), ["auth", "git-credential", "get"], { HOME: home, ...login, PATH });
  assert.equal(credential.status, 0);
  assert.equal(credential.stdout.split("\n")[1], "auth git-credential get");
  // A refused command runs no gh: the fake would print its arguments.
  assert.deepEqual(await run("gh", ["pr", "merge", "5"], { HOME: home, ...login, PATH }),
    { status: 1, stdout: "", stderr: "yada gh guard: refused: gh pr merge: merging is YADA's write.\n" });
  assert.deepEqual(await run("gh", ["auth", "token"], { HOME: home, ...login, PATH }),
    { status: 1, stdout: "", stderr: "yada gh guard: refused: gh auth token: it shows the login's token.\n" });
  assert.deepEqual(await run("gh", ["pr", "update-branch", "5"], { HOME: home, ...login, PATH }),
    { status: 1, stdout: "", stderr: "yada gh guard: refused: the Reviewer does not push.\n" });
});
