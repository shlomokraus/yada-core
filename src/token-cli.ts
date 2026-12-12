import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDirectory, cachedToken, environmentRequest, projectRequest } from "./github-app.ts";
import { loginToken, projectLogin } from "./github-login.ts";
import { readProjectFiles } from "./project-files.ts";

// Prints a GitHub token (Book chapter 17). Without an argument it prints the agent's token: in login mode, when YADA_GITHUB_LOGIN is
// set, the login's token from the host's gh, or else the GitHub App installation token that the agent's YADA_GITHUB_* variables name;
// bin/gh runs it this way. With a project name it prints YADA's own token of the project: the author app's token with
// dispatch.githubApps, or the login's token from the host's gh with dispatch.githubLogin. A cached app token is printed while more
// than 15 minutes of it remain. A login's token is never cached: the host's gh keeps it. Errors go to stderr, without a secret, with
// exit status 1.

// The YADA source. The key file must not be inside it.
const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "bin");
const args = process.argv.slice(2);

// YADA's own token of a project, from its configuration and its local override.
async function ownToken(projectName: string): Promise<string> {
  const read = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(projectName) ? await readProjectFiles(join(root, "projects"), projectName) : { status: "missing" as const };
  if (read.status === "unreadable") throw new Error(read.reason);
  if (read.status === "missing") throw new Error(`Cannot read configuration for project "${projectName}".`);
  const { contents, localOverride } = read;
  const request = projectRequest(projectName, contents, localOverride);
  if (request instanceof Error) throw request;
  if (request !== null) return appToken(request);
  const login = projectLogin(projectName, contents, localOverride);
  if (login instanceof Error) throw login;
  if (login === null) throw new Error(`Project "${projectName}" has no dispatch.githubApps or dispatch.githubLogin.`);
  return loginToken(login, process.env, bin);
}

async function appToken(request: Exclude<ReturnType<typeof environmentRequest>, Error>): Promise<string> {
  const directory = cacheDirectory(process.env);
  if (directory instanceof Error) throw directory;
  return cachedToken({ directory, fetch, now: Date.now, protectedRoots: [root, process.cwd()] }, request);
}

async function agentToken(): Promise<string> {
  const login = process.env.YADA_GITHUB_LOGIN;
  if (login) return loginToken(login, process.env, bin);
  const request = environmentRequest(process.env);
  if (request instanceof Error) throw request;
  return appToken(request);
}

try {
  if (args.length > 1) throw new Error("Usage: node src/token-cli.ts [project]");
  process.stdout.write(`${args.length === 0 ? await agentToken() : await ownToken(args[0])}\n`);
} catch (error) {
  process.stderr.write(`yada token: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
