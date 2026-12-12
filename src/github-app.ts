import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { roleScope } from "./agent-environment.ts";
import type { TokenScope } from "./agent-environment.ts";
import { readKey } from "./decisions.ts";
import { step } from "./startup.ts";
import type { ProjectConfiguration } from "./startup.ts";

// The GitHub access of a project with dispatch.githubApps (Book chapter 17). Each agent gets an environment without secrets that names
// its app and its token's limits. Inside the agent, bin/gh runs src/token-cli.ts, which mints the token through this module and keeps
// it in a cache until 15 minutes before it expires.

// What a mint needs: the app ID, the key file, and the token's limits.
export type TokenRequest = Readonly<{ appId: number; keyFile: string; repositories: readonly string[]; permissions: Readonly<Record<string, string>> }>;
export type InstallationToken = Readonly<{ token: string; expiresAt: string }>;
// What a creation's environment needs from the shell: YADA's root directory and the host's PATH.
export type GitHubAccess = Readonly<{ root: string; path: string }>;

export function scopeRequest(scope: TokenScope): TokenRequest {
  return { appId: scope.app.appId, keyFile: scope.app.keyFile, repositories: scope.repositories, permissions: scope.permissions };
}

// The token request that an agent's environment names, or the first variable that is missing or invalid.
export function environmentRequest(env: Readonly<Record<string, string | undefined>>): TokenRequest | Error {
  const appId = Number(env.YADA_GITHUB_APP_ID);
  if (!/^[1-9]\d*$/.test(env.YADA_GITHUB_APP_ID ?? "")) return new Error("YADA_GITHUB_APP_ID must be a GitHub App ID.");
  const keyFile = env.YADA_GITHUB_KEY_FILE ?? "";
  if (!keyFile.startsWith("/")) return new Error("YADA_GITHUB_KEY_FILE must be an absolute path.");
  const repositories = (env.YADA_GITHUB_REPOSITORIES ?? "").split(",");
  if (!repositories.every((repository) => /^[^/\s,]+\/[^/\s,]+$/.test(repository))) {
    return new Error("YADA_GITHUB_REPOSITORIES must list repositories in owner/name form, separated by commas.");
  }
  let permissions: unknown;
  try {
    permissions = JSON.parse(env.YADA_GITHUB_PERMISSIONS ?? "");
  } catch {
    permissions = null;
  }
  if (permissions === null || typeof permissions !== "object" || Array.isArray(permissions) || !Object.values(permissions).every((level) => typeof level === "string")) {
    return new Error("YADA_GITHUB_PERMISSIONS must be a JSON object of permission levels.");
  }
  return { appId, keyFile, repositories, permissions: permissions as Record<string, string> };
}

// The author app's token request of a project, from its configuration file's contents and its local override: null for a project without dispatch.githubApps,
// or the configuration's failure. The token also covers YADA's repository of an Auditor, which gets the fixes of YADA (#197 C-3).
export function projectRequest(projectName: string, contents: string, localOverride?: string | null): TokenRequest | null | Error {
  const loaded = step({ phase: "Startup", checkpoint: "LoadProject", projectName }, { type: "ProjectConfigRead", contents, ...localOverride === undefined ? {} : { localOverride } }).state;
  if (loaded.phase !== "Startup" || loaded.checkpoint !== "ProjectLoaded") return new Error("reason" in loaded ? loaded.reason : "The configuration did not load.");
  const { configuration } = loaded;
  const apps = configuration.dispatch?.githubApps;
  if (!apps) return null;
  const { repository } = configuration.github;
  const yada = configuration.dispatch?.audit?.yadaRepository;
  const scope = roleScope(apps, repository);
  return scopeRequest(yada === undefined || yada === repository ? scope : { ...scope, repositories: [repository, yada] });
}

// The token request of the blockers read of the board read (#335): the author app for the project's repository and its
// github.blockerRepositories, with issues: read only. null for a project without blocker repositories, whose board read reads its
// blockers with the pass's token. The roles' tokens do not change.
export function blockersRequest(configuration: ProjectConfiguration): TokenRequest | null {
  const { repository, blockerRepositories = [] } = configuration.github;
  const apps = configuration.dispatch?.githubApps;
  if (blockerRepositories.length === 0 || !apps) return null;
  return scopeRequest({ app: apps.author, repositories: [repository, ...blockerRepositories], permissions: { issues: "read" } });
}

// The app's JWT for GitHub's App API: RS256 over the header and claims, issued a minute ago against clock drift, valid for 10 minutes.
export function appJwt(appId: number, privateKeyPem: string, nowSeconds: number): string | Error {
  let key;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    return new Error("The GitHub App key is not an RSA private key.");
  }
  if (key.asymmetricKeyType !== "rsa") return new Error("The GitHub App key is not an RSA private key.");
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) })}`;
  return `${signed}.${sign("sha256", Buffer.from(signed), key).toString("base64url")}`;
}

// now gives the time in milliseconds. url is GitHub's REST API. protectedRoots are the directories that must not hold the key file.
export type MintOptions = Readonly<{ fetch: typeof fetch; now: () => number; protectedRoots: readonly string[]; timeoutMs?: number; url?: string }>;

// Mints an installation token of the app: reads the installation of the first repository, then asks it for a token limited to the
// repositories, and to the permissions when there are any. Every failure throws an error whose message never contains the key, the
// JWT, or a token. Invalid repositories and an unusable key file send nothing.
export async function mintInstallationToken(options: MintOptions, request: TokenRequest): Promise<InstallationToken> {
  const { repositories, permissions } = request;
  if (repositories.length === 0) throw new Error("A GitHub App token needs at least one repository.");
  const owner = repositories[0].split("/")[0];
  if (!repositories.every((repository) => /^[^/\s]+\/[^/\s]+$/.test(repository) && repository.split("/")[0] === owner)) {
    throw new Error("A GitHub App token needs repositories of one owner in owner/name form.");
  }
  const key = await readKey(request.keyFile, options.protectedRoots, "The GitHub App key");
  const jwt = appJwt(request.appId, key, Math.floor(options.now() / 1000));
  if (jwt instanceof Error) throw new Error(`The GitHub App key is unusable: the key file ${request.keyFile} is not an RSA private key.`);
  const url = options.url ?? "https://api.github.com";
  const fail = (detail: string) => new Error(`Cannot mint a GitHub App token for ${repositories[0]}: ${detail}.`);
  const headers = { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  // One call with its own deadline: its status and its JSON body, or null for a body that is not JSON.
  const call = async (path: string, init: RequestInit): Promise<[number, Record<string, unknown> | null]> => {
    let response: Response;
    let text: string;
    try {
      response = await options.fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) });
      text = await response.text();
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      throw fail(name === "TimeoutError" || name === "AbortError" ? "GitHub did not answer in time" : "GitHub could not be reached");
    }
    try {
      const body: unknown = JSON.parse(text);
      return [response.status, body !== null && typeof body === "object" ? body as Record<string, unknown> : null];
    } catch {
      return [response.status, null];
    }
  };
  const [found, installation] = await call(`/repos/${repositories[0]}/installation`, { method: "GET", headers });
  if (found !== 200) throw fail(`the installation read answered HTTP ${found}`);
  const id = installation?.id;
  if (typeof id !== "number" || !Number.isInteger(id)) throw fail("the installation read gave no installation ID");
  const body = { repositories: repositories.map((repository) => repository.split("/")[1]), ...Object.keys(permissions).length > 0 ? { permissions } : {} };
  const [created, answer] = await call(`/app/installations/${id}/access_tokens`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (created !== 201) throw fail(`the token request answered HTTP ${created}`);
  if (typeof answer?.token !== "string" || answer.token === "" || typeof answer.expires_at !== "string") throw fail("the token answer is incomplete");
  return { token: answer.token, expiresAt: answer.expires_at };
}

// A cached token is used while more than 15 minutes of it remain.
export const tokenRefreshMs = 15 * 60_000;

// The token of a cache file's parsed contents when it is still fresh at now (milliseconds), or null.
export function freshToken(cached: unknown, now: number): string | null {
  if (cached === null || typeof cached !== "object") return null;
  const { token, expiresAt } = cached as Record<string, unknown>;
  if (typeof token !== "string" || token === "" || typeof expiresAt !== "string") return null;
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires - now > tokenRefreshMs ? token : null;
}

// The cache file's name of a token request: the sha256 of its app, repositories, and permissions. The key file does not count.
export function cacheName(request: TokenRequest): string {
  const permissions = Object.fromEntries(Object.entries(request.permissions).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return `${createHash("sha256").update(JSON.stringify([request.appId, request.repositories, permissions])).digest("hex")}.json`;
}

// The directory of the token cache: ${XDG_CACHE_HOME:-$HOME/.cache}/yada/tokens.
export function cacheDirectory(env: Readonly<Record<string, string | undefined>>): string | Error {
  const base = env.XDG_CACHE_HOME || (env.HOME ? join(env.HOME, ".cache") : "");
  return base.startsWith("/") ? join(base, "yada", "tokens") : new Error("The token cache needs HOME or XDG_CACHE_HOME as an absolute path.");
}

// The request's token from the cache while it is fresh, or a new one, which replaces the cache file. The file is written with mode
// 600 and renamed into place, so a reader sees a whole file. Two concurrent mints are harmless: each writes a valid token. A cache that
// cannot be read is minted again, and one that cannot be written leaves the new token uncached.
export async function cachedToken(options: MintOptions & Readonly<{ directory: string }>, request: TokenRequest): Promise<string> {
  const file = join(options.directory, cacheName(request));
  const cached = await readFile(file, "utf8").then((text) => JSON.parse(text) as unknown).catch(() => null);
  const fresh = freshToken(cached, options.now());
  if (fresh !== null) return fresh;
  const minted = await mintInstallationToken(options, request);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(minted), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return minted.token;
}
