import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

// The GitHub access of a project with GitHub Apps (Book chapter 17): each role's app and token limits, the agent's environment, the
// app's JWT, the mint against a fake fetch, and the token cache. No test contacts GitHub, and every key is generated here.
const app = async () => ({ ...await import("../src/github-app.ts"), ...await import("../src/agent-environment.ts") });

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
const author = { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 };
const reviewer = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 };
const apps = { author, reviewer };
// 2027-01-15T08:00:00Z in seconds.
const nowSeconds = 1_800_000_000;
const now = nowSeconds * 1000;
const token = "ghs_secretInstallationToken0123456789";
const expiresAt = "2027-01-15T09:00:00Z";
const segment = (text: string) => Buffer.from(text).toString("base64url");

test("a role's github setting gives its app and permissions for the project's repository, and a role without one the author app without a limit", async () => {
  const { roleScope } = await app();
  assert.deepEqual(roleScope(apps, "example/one", { app: "reviewer", permissions: { contents: "read", issues: "write" } }),
    { app: reviewer, repositories: ["example/one"], permissions: { contents: "read", issues: "write" } });
  assert.deepEqual(roleScope(apps, "example/one", { app: "reviewer" }), { app: reviewer, repositories: ["example/one"], permissions: {} });
  assert.deepEqual(roleScope(apps, "example/one", { app: "author", permissions: { contents: "write" } }), { app: author, repositories: ["example/one"], permissions: { contents: "write" } });
  assert.deepEqual(roleScope(apps, "example/one", { app: "author" }), { app: author, repositories: ["example/one"], permissions: {} });
  assert.deepEqual(roleScope(apps, "example/one"), { app: author, repositories: ["example/one"], permissions: {} });


});

test("the agent's environment puts YADA's bin first, names the token to mint, and sets the Hub's git variables without a token", async () => {
  const { agentEnvironment } = await app();
  const scope = { app: reviewer, repositories: ["example-org/widget-app", "example-org/automation"], permissions: { contents: "read", issues: "write" } };
  assert.deepEqual(agentEnvironment(scope, "/opt/yada/current", "/usr/local/bin:/usr/bin:/bin"), {
    PATH: "/opt/yada/current/bin:/usr/local/bin:/usr/bin:/bin",
    YADA_GITHUB_APP_ID: "10202",
    YADA_GITHUB_KEY_FILE: "/srv/keys/reviewer.pem",
    YADA_GITHUB_REPOSITORIES: "example-org/widget-app,example-org/automation",
    YADA_GITHUB_PERMISSIONS: '{"contents":"read","issues":"write"}',
    GIT_CONFIG_COUNT: "5",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "example-reviewer[bot]",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: "20202+example-reviewer[bot]@users.noreply.github.com",
    GIT_CONFIG_KEY_2: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_2: "git@github.com:",
    GIT_CONFIG_KEY_3: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_3: "ssh://git@github.com/",
    GIT_CONFIG_KEY_4: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_4: "!gh auth git-credential",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  const full = agentEnvironment({ app: author, repositories: ["example-org/widget-app"], permissions: {} }, "/opt/yada/current", "/usr/bin");
  assert.deepEqual([full.YADA_GITHUB_APP_ID, full.YADA_GITHUB_PERMISSIONS, full.GIT_CONFIG_VALUE_0, full.GIT_CONFIG_VALUE_1],
    ["10101", "{}", "example-author[bot]", "20201+example-author[bot]@users.noreply.github.com"]);
});

test("the agent's environment gives back its token request, and a missing or invalid variable is an error", async () => {
  const { agentEnvironment, environmentRequest } = await app();
  const env = agentEnvironment({ app: reviewer, repositories: ["example-org/widget-app", "example-org/automation"], permissions: { issues: "write" } }, "/opt/yada", "/usr/bin");
  assert.deepEqual(environmentRequest(env), { appId: 10202, keyFile: "/srv/keys/reviewer.pem", repositories: ["example-org/widget-app", "example-org/automation"], permissions: { issues: "write" } });
  assert.deepEqual(environmentRequest({ ...env, YADA_GITHUB_PERMISSIONS: "{}" }), { appId: 10202, keyFile: "/srv/keys/reviewer.pem", repositories: ["example-org/widget-app", "example-org/automation"], permissions: {} });
  const appId = "YADA_GITHUB_APP_ID must be a GitHub App ID.";
  const keyFile = "YADA_GITHUB_KEY_FILE must be an absolute path.";
  const repositories = "YADA_GITHUB_REPOSITORIES must list repositories in owner/name form, separated by commas.";
  const permissions = "YADA_GITHUB_PERMISSIONS must be a JSON object of permission levels.";
  const cases: [Record<string, string | undefined>, string][] = [
    [{ YADA_GITHUB_APP_ID: undefined }, appId], [{ YADA_GITHUB_APP_ID: "" }, appId], [{ YADA_GITHUB_APP_ID: "0" }, appId], [{ YADA_GITHUB_APP_ID: "12a" }, appId],
    [{ YADA_GITHUB_KEY_FILE: undefined }, keyFile], [{ YADA_GITHUB_KEY_FILE: "key.pem" }, keyFile],
    [{ YADA_GITHUB_REPOSITORIES: undefined }, repositories], [{ YADA_GITHUB_REPOSITORIES: "" }, repositories],
    [{ YADA_GITHUB_REPOSITORIES: "example-org/widget-app," }, repositories], [{ YADA_GITHUB_REPOSITORIES: "widget-app" }, repositories],
    [{ YADA_GITHUB_PERMISSIONS: undefined }, permissions], [{ YADA_GITHUB_PERMISSIONS: "" }, permissions], [{ YADA_GITHUB_PERMISSIONS: "[]" }, permissions],
    [{ YADA_GITHUB_PERMISSIONS: "null" }, permissions], [{ YADA_GITHUB_PERMISSIONS: '{"issues":1}' }, permissions],
  ];
  for (const [changes, message] of cases) {
    const request = environmentRequest({ ...env, ...changes });
    assert.ok(request instanceof Error, JSON.stringify(changes));
    assert.equal(request.message, message);
  }
});

test("the blockers token request is the author app for the project's repository and its blocker repositories, with issues: read only", async () => {
  const { blockersRequest } = await app() as any;
  const configuration = (blockerRepositories?: string[], githubApps: unknown = apps) => ({
    github: { repository: "example/one", project: 7, ...blockerRepositories ? { blockerRepositories } : {} }, dispatch: githubApps ? { githubApps } : null,
  });
  assert.deepEqual(blockersRequest(configuration(["example/two", "example/three"])), {
    appId: 10101, keyFile: "/srv/keys/author.pem", repositories: ["example/one", "example/two", "example/three"], permissions: { issues: "read" },
  });
  // Without blocker repositories the board read keeps the pass's token.
  assert.equal(blockersRequest(configuration()), null);
  assert.equal(blockersRequest(configuration([])), null);
});

test("a project's own token request is its author app for its repository and YADA's repository without a limit, and none without GitHub Apps", async () => {
  const { projectRequest } = await app();
  const dispatch = {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile: "/srv/keys/decisions.key",
    roles: { Product: { provider: "claude" }, Architect: { provider: "claude" } },
  };
  const config = (changes: object) => JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } }, owner: "alice", dispatch: { ...dispatch, ...changes } });
  assert.deepEqual(projectRequest("one", config({ githubApps: apps })), { appId: 10101, keyFile: "/srv/keys/author.pem", repositories: ["example/one"], permissions: {} });
  assert.equal(projectRequest("one", config({})), null);
  // An Auditor files the fixes of YADA in YADA's repository, so the token also covers it (#197 C-3), once when it is the same one.
  const Auditor = { provider: "codex", github: { app: "reviewer", permissions: { contents: "read" } } };
  const auditing = (yadaRepository: string) => config({
    githubApps: apps, hub: true, agentLogin: "example-author", approvalRule: { words: "Approve.", at: "2026-10-01T00:00:00Z" },
    roles: { ...dispatch.roles, Auditor }, audit: { since: "2026-10-29T11:00:00Z", yadaRepository },
  });
  assert.deepEqual(projectRequest("one", auditing("example/yada")), { appId: 10101, keyFile: "/srv/keys/author.pem", repositories: ["example/one", "example/yada"], permissions: {} });
  assert.deepEqual(projectRequest("one", auditing("example/one")), { appId: 10101, keyFile: "/srv/keys/author.pem", repositories: ["example/one"], permissions: {} });
  assert.equal(projectRequest("one", JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } }, owner: "alice" })), null);
  const invalid = projectRequest("one", config({ githubApps: { author } }));
  assert.ok(invalid instanceof Error);
  assert.equal(invalid.message, 'Configuration for project "one" needs dispatch.githubApps.reviewer.appId as a whole number of 1 or more.');
  const unreadable = projectRequest("one", "");
  assert.ok(unreadable instanceof Error);
  assert.equal(unreadable.message, 'Configuration for project "one" must be valid JSON.');
});

test("the app's JWT is RS256 over the exact header and claims, signed by the app's key", async () => {
  const { appJwt } = await app();
  const jwt = appJwt(10202, pem, nowSeconds);
  assert.equal(typeof jwt, "string");
  const [header, payload, signature, ...rest] = (jwt as string).split(".");
  assert.deepEqual(rest, []);
  assert.equal(header, segment('{"alg":"RS256","typ":"JWT"}'));
  assert.equal(payload, segment('{"iat":1799999940,"exp":1800000540,"iss":"10202"}'));
  // RSA PKCS#1 v1.5 signatures are deterministic, so the signature is exact.
  assert.equal(signature, sign("sha256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url"));
  assert.ok(verify("sha256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url")));
  assert.equal(appJwt(10202, pem, nowSeconds), jwt);
  // A PKCS#8 key gives the same token.
  assert.equal(appJwt(10202, privateKey.export({ type: "pkcs8", format: "pem" }) as string, nowSeconds), jwt);
});

test("a key that is not an RSA private key gives an error that does not contain it", async () => {
  const { appJwt } = await app();
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const spki = publicKey.export({ type: "spki", format: "pem" }) as string;
  for (const key of ["not a key", ec, spki, ""]) {
    const jwt = appJwt(10202, key, nowSeconds);
    assert.ok(jwt instanceof Error, key);
    assert.equal(jwt.message, "The GitHub App key is not an RSA private key.");
  }
});

// A key file of this user, readable by nobody else, in a temporary directory.
async function keyFile(t: TestContext, contents = pem) {
  const directory = await mkdtemp(join(tmpdir(), "yada-github-app-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "app.pem");
  await writeFile(path, contents, { mode: 0o600 });
  return { directory, path };
}

type Call = { url: string; method: string | undefined; headers: unknown; body: unknown; signal: boolean };
// A fake GitHub REST API: answer gives the status and JSON body of each call, by method and path.
function fakeFetch(answer: (method: string, path: string) => [number, unknown] | Error) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body, signal: init.signal instanceof AbortSignal });
    const result = answer(init.method ?? "GET", new URL(url).pathname);
    if (result instanceof Error) throw result;
    const [status, body] = result;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}
const installed = (method: string): [number, unknown] => method === "GET"
  ? [200, { id: 42, account: { login: "example-org" } }]
  : [201, { token, expires_at: expiresAt, permissions: { contents: "read", issues: "write" }, repository_selection: "selected" }];
const permissions = { contents: "read", issues: "write" };

async function request(t: TestContext, changes: Record<string, unknown> = {}) {
  const { path } = await keyFile(t);
  return { appId: 10202, keyFile: path, repositories: ["example-org/widget-app"], permissions, ...changes };
}
const options = (fetch: typeof globalThis.fetch, changes: Record<string, unknown> = {}) => ({ fetch, now: () => now + 999, protectedRoots: [], ...changes });

test("minting reads the installation of the first repository, then asks for a token limited to the repositories and permissions", async (t) => {
  const { appJwt, mintInstallationToken } = await app();
  const github = fakeFetch(installed);
  assert.deepEqual(await mintInstallationToken(options(github.fetch), await request(t)), { token, expiresAt });
  const headers = { Authorization: `Bearer ${appJwt(10202, pem, nowSeconds)}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  assert.deepEqual(github.calls, [
    { url: "https://api.github.com/repos/example-org/widget-app/installation", method: "GET", headers, body: undefined, signal: true },
    {
      url: "https://api.github.com/app/installations/42/access_tokens", method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: ["widget-app"], permissions }), signal: true,
    },
  ]);
});

test("a token for several repositories names each without its owner, and a token without permissions asks for none", async (t) => {
  const { mintInstallationToken } = await app();
  const github = fakeFetch(installed);
  await mintInstallationToken(options(github.fetch), await request(t, { repositories: ["example-org/widget-app", "example-org/automation"] }));
  await mintInstallationToken(options(github.fetch), await request(t, { permissions: {} }));
  assert.deepEqual(github.calls.map(({ url, body }) => [url, body]), [
    ["https://api.github.com/repos/example-org/widget-app/installation", undefined],
    ["https://api.github.com/app/installations/42/access_tokens", JSON.stringify({ repositories: ["widget-app", "automation"], permissions })],
    ["https://api.github.com/repos/example-org/widget-app/installation", undefined],
    ["https://api.github.com/app/installations/42/access_tokens", JSON.stringify({ repositories: ["widget-app"] })],
  ]);
});

test("repositories of several owners, none, or not in owner/name form send nothing", async (t) => {
  const { mintInstallationToken } = await app();
  const github = fakeFetch(installed);
  const several = "A GitHub App token needs repositories of one owner in owner/name form.";
  for (const [repositories, message] of [
    [["example-org/widget-app", "other/tool"], several],
    [["widget-app"], several],
    [["example-org/widget-app/extra"], several],
    [[], "A GitHub App token needs at least one repository."],
  ] as const) {
    await assert.rejects(mintInstallationToken(options(github.fetch), await request(t, { repositories })), { message }, JSON.stringify(repositories));
  }
  assert.deepEqual(github.calls, []);
});

test("an unusable key file sends nothing, and its reason names only the path", async (t) => {
  const { mintInstallationToken } = await app();
  const github = fakeFetch(installed);
  const exposed = (path: string) => `The GitHub App key is unusable: the key file ${path} must be outside the repository and readable only by its owner.`;
  const readable = await keyFile(t);
  await chmod(readable.path, 0o640);
  const inside = await keyFile(t);
  const empty = await keyFile(t, "\n");
  const ec = await keyFile(t, generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
  const cases: [string, readonly string[], string][] = [
    [readable.path, [], exposed(readable.path)],
    [inside.path, [inside.directory], exposed(inside.path)],
    [join(inside.directory, "missing.pem"), [], `The GitHub App key is unusable: the key file ${join(inside.directory, "missing.pem")} cannot be read.`],
    [empty.path, [], `The GitHub App key is unusable: the key file ${empty.path} is empty.`],
    [ec.path, [], `The GitHub App key is unusable: the key file ${ec.path} is not an RSA private key.`],
  ];
  for (const [path, protectedRoots, message] of cases) {
    await assert.rejects(mintInstallationToken(options(github.fetch, { protectedRoots }), await request(t, { keyFile: path })), { message });
  }
  assert.deepEqual(github.calls, []);
});

test("every failed answer, an unreachable GitHub, and a late answer fail without the key, the JWT, or a token in the reason", async (t) => {
  const { appJwt, mintInstallationToken } = await app();
  const jwt = appJwt(10202, pem, nowSeconds) as string;
  const prefix = "Cannot mint a GitHub App token for example-org/widget-app:";
  // A failed answer that echoes the JWT and a token.
  const echo = { message: `Bad credentials ${jwt} ${token}` };
  const cases: [(method: string, path: string) => [number, unknown] | Error, string][] = [
    [() => [404, echo], `${prefix} the installation read answered HTTP 404.`],
    [() => [200, { account: { login: "example-org" } }], `${prefix} the installation read gave no installation ID.`],
    [() => [200, "not JSON"], `${prefix} the installation read gave no installation ID.`],
    [(method) => method === "GET" ? [200, { id: 42 }] : [422, echo], `${prefix} the token request answered HTTP 422.`],
    // Only 201 is a created token, and a token without its expiry is incomplete.
    [(method) => method === "GET" ? [200, { id: 42 }] : [200, { token, expires_at: expiresAt }], `${prefix} the token request answered HTTP 200.`],
    [(method) => method === "GET" ? [200, { id: 42 }] : [201, { token }], `${prefix} the token answer is incomplete.`],
    [(method) => method === "GET" ? [200, { id: 42 }] : [201, { token: 7, expires_at: expiresAt }], `${prefix} the token answer is incomplete.`],
    [() => new TypeError(`fetch failed ${jwt}`), `${prefix} GitHub could not be reached.`],
    [(method) => method === "GET" ? [200, { id: 42 }] : new TypeError(`fetch failed ${jwt}`), `${prefix} GitHub could not be reached.`],
  ];
  const minting = await request(t);
  for (const [answer, message] of cases) {
    const github = fakeFetch(answer);
    const failure = await mintInstallationToken(options(github.fetch), minting).then(() => null, (error: Error) => error);
    assert.ok(failure instanceof Error, message);
    assert.equal(failure.message, message);
    for (const secret of [pem, jwt, jwt.split(".")[2], token]) assert.equal(failure.message.includes(secret), false);
  }
  // Each call has its own deadline.
  const silent = (async (_url: string, init: RequestInit) => new Promise((_, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
  })) as typeof globalThis.fetch;
  await assert.rejects(mintInstallationToken(options(silent, { timeoutMs: 20 }), minting), { message: `${prefix} GitHub did not answer in time.` });
});

test("a cached token is fresh while more than 15 minutes of it remain", async () => {
  const { freshToken } = await app();
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  assert.equal(freshToken({ token, expiresAt: at(60) }, now), token);
  assert.equal(freshToken({ token, expiresAt: at(15) }, now - 1), token);
  for (const cached of [
    { token, expiresAt: at(15) }, { token, expiresAt: at(14) }, { token, expiresAt: at(-1) },
    { token: "", expiresAt: at(60) }, { token: 7, expiresAt: at(60) }, { token }, { token, expiresAt: "soon" }, null, "text", [token],
  ]) {
    assert.equal(freshToken(cached, now), null, JSON.stringify(cached));
  }
});

test("the cache file of a token request depends on its app, repositories, and permissions, and the cache directory on XDG_CACHE_HOME or HOME", async () => {
  const { cacheDirectory, cacheName } = await app();
  const base = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", repositories: ["example-org/widget-app"], permissions: { contents: "read", issues: "write" } };
  const name = cacheName(base);
  assert.match(name, /^[0-9a-f]{64}\.json$/);
  assert.equal(cacheName({ ...base, keyFile: "/elsewhere.pem" }), name);
  assert.equal(cacheName({ ...base, permissions: { issues: "write", contents: "read" } }), name);
  for (const changes of [{ appId: 10101 }, { repositories: ["example-org/automation"] }, { permissions: {} }, { permissions: { contents: "write", issues: "write" } }]) {
    assert.notEqual(cacheName({ ...base, ...changes }), name, JSON.stringify(changes));
  }
  assert.equal(cacheDirectory({ XDG_CACHE_HOME: "/var/cache/runner", HOME: "/home/runner" }), "/var/cache/runner/yada/tokens");
  assert.equal(cacheDirectory({ XDG_CACHE_HOME: "", HOME: "/home/runner" }), "/home/runner/.cache/yada/tokens");
  for (const env of [{}, { HOME: "relative" }, { XDG_CACHE_HOME: "relative" }]) {
    const directory = cacheDirectory(env);
    assert.ok(directory instanceof Error);
    assert.equal(directory.message, "The token cache needs HOME or XDG_CACHE_HOME as an absolute path.");
  }
});

test("the token cache mints once, keeps the token in a file of mode 600, uses it while it is fresh, and mints again when it is not", async (t) => {
  const { cacheName, cachedToken } = await app();
  const directory = join(await mkdtemp(join(tmpdir(), "yada-token-cache-")), "yada", "tokens");
  t.after(() => rm(join(directory, "..", ".."), { recursive: true, force: true }));
  let clock = now;
  let minted = 0;
  const github = fakeFetch((method) => method === "GET" ? [200, { id: 42 }] : [201, { token: `ghs_token${++minted}`, expires_at: new Date(clock + 3_600_000).toISOString() }]);
  const settings = { ...options(github.fetch), now: () => clock, directory };
  const minting = await request(t);
  assert.equal(await cachedToken(settings, minting), "ghs_token1");
  const file = join(directory, cacheName(minting));
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { token: "ghs_token1", expiresAt: new Date(now + 3_600_000).toISOString() });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  // 44 minutes later 16 minutes remain: the cached token.
  clock = now + 44 * 60_000;
  assert.equal(await cachedToken(settings, minting), "ghs_token1");
  assert.equal(github.calls.length, 2);
  // At 45 minutes only 15 remain: a new token replaces the file.
  clock = now + 45 * 60_000;
  assert.equal(await cachedToken(settings, minting), "ghs_token2");
  assert.equal(JSON.parse(await readFile(file, "utf8")).token, "ghs_token2");
  // Another request has its own file.
  assert.equal(await cachedToken(settings, { ...minting, permissions: {} }), "ghs_token3");
  assert.equal(await cachedToken(settings, minting), "ghs_token2");
  // A corrupt cache file is minted again. No temporary file stays.
  await writeFile(file, "{not json");
  assert.equal(await cachedToken(settings, minting), "ghs_token4");
  assert.deepEqual((await readdir(directory)).sort(), [cacheName(minting), cacheName({ ...minting, permissions: {} })].sort());
});

test("a failed mint leaves the cache as it was, and a cache that cannot be written still gives the new token", async (t) => {
  const { cachedToken } = await app();
  const root = await mkdtemp(join(tmpdir(), "yada-token-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const minting = await request(t);
  const refused = fakeFetch(() => [404, {}]);
  await assert.rejects(cachedToken({ ...options(refused.fetch), directory: root }, minting), { message: "Cannot mint a GitHub App token for example-org/widget-app: the installation read answered HTTP 404." });
  assert.deepEqual(await readdir(root), []);
  // The cache directory is a file, so nothing can be written in it.
  const blocked = join(root, "blocked");
  await writeFile(blocked, "");
  assert.equal(await cachedToken({ ...options(fakeFetch(installed).fetch), directory: blocked }, minting), token);
  assert.deepEqual(await readdir(root), ["blocked"]);
  assert.equal(await readFile(blocked, "utf8"), "");
});
