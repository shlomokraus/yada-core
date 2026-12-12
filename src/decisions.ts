import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

// keyFile holds the API key. It must be a regular file of this user, readable by nobody else, outside every protected root:
// the target checkout, the YADA source, and the working directory. sleep waits between the two tries.
export type DecisionsOptions = Readonly<{
  url: string;
  keyFile: string;
  protectedRoots: readonly string[];
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  tryTimeoutMs?: number;
  retryAfterMaxMs?: number;
}>;

// A failed call. permanent is true when asking again with the same request cannot help.
export class DecisionsError extends Error {
  permanent: boolean;
  constructor(message: string, permanent = false) {
    super(message);
    this.name = "DecisionsError";
    this.permanent = permanent;
  }
}

// HTTP 400 is a request that the API refuses. 413 and 422 cover an input over the API's limit.
const permanentStatuses = new Set([400, 413, 422]);
// The wait before the retry when the answer gives no usable Retry-After, or after a timeout or a network error.
const retryDefaultMs = 1000;

// Calls the Decisions API with the request body and returns the parsed answer of a 2xx response. Makes at most two tries:
// one retry after a timeout, a network error, HTTP 429, or HTTP 5xx. Every failure throws a DecisionsError whose message
// never contains the key. An unusable key file sends nothing.
export async function callDecisions(options: DecisionsOptions, body: unknown): Promise<unknown> {
  let key: string;
  try {
    key = await readKey(options.keyFile, options.protectedRoots, "The Decisions API key");
  } catch (error) {
    throw new DecisionsError((error as Error).message);
  }
  const request = JSON.stringify(body);
  let outcome = await tryOnce(options, key, request);
  if ("failure" in outcome && outcome.retry) {
    await options.sleep(outcome.wait);
    outcome = await tryOnce(options, key, request);
  }
  if ("value" in outcome) return outcome.value;
  throw outcome.failure;
}

type Outcome = Readonly<{ value: unknown }> | Readonly<{ failure: DecisionsError; retry: boolean; wait: number }>;

// One try with its own deadline. wait is the time before the retry.
async function tryOnce(options: DecisionsOptions, key: string, request: string): Promise<Outcome> {
  let response: Response;
  let text: string;
  try {
    response = await options.fetch(options.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: request,
      signal: AbortSignal.timeout(options.tryTimeoutMs ?? 10_000),
    });
    text = await response.text();
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    const reason = name === "TimeoutError" || name === "AbortError" ? "The Decisions API did not answer in time." : "The Decisions API could not be reached.";
    return { failure: new DecisionsError(reason), retry: true, wait: retryDefaultMs };
  }
  if (response.ok) {
    try {
      return { value: JSON.parse(text) as unknown };
    } catch {
      return { failure: new DecisionsError("The Decisions API answer has no answers list."), retry: false, wait: 0 };
    }
  }
  const message = errorMessage(text, key);
  const failure = new DecisionsError(`The Decisions API returned HTTP ${response.status}.${message ? ` ${message}` : ""}`, permanentStatuses.has(response.status));
  return { failure, retry: response.status === 429 || response.status >= 500, wait: retryAfter(response.headers.get("Retry-After"), options.retryAfterMaxMs ?? 30_000) };
}

// The key, trimmed, read only after the file passes every rule: a regular file of this user, readable by nobody else, outside every
// protected root, and not empty. No rule's reason contains the key. name names the key in the reason, for example "The GitHub App key".
export async function readKey(keyFile: string, protectedRoots: readonly string[], name: string): Promise<string> {
  const unusable = (rule: string) => new Error(`${name} is unusable: the key file ${keyFile} ${rule}.`);
  const exposed = unusable("must be outside the repository and readable only by its owner");
  let path: string;
  let contents: string;
  try {
    path = await realpath(keyFile);
    const file = await stat(path);
    if (!file.isFile() || file.uid !== process.getuid!() || (file.mode & 0o077) !== 0) throw exposed;
    for (const root of protectedRoots) {
      const real = await realpath(root).catch(() => resolve(root));
      if (path === real || path.startsWith(real.endsWith(sep) ? real : real + sep)) throw exposed;
    }
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (error === exposed) throw error;
    throw unusable("cannot be read");
  }
  const key = contents.trim();
  if (key === "") throw unusable("is empty");
  return key;
}

// The API's error message from a JSON error body: at most 200 characters, with every occurrence of the key removed first.
function errorMessage(text: string, key: string): string {
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } } | null)?.error?.message;
    return typeof message === "string" ? message.replaceAll(key, "[redacted]").slice(0, 200) : "";
  } catch {
    return "";
  }
}

// Retry-After in seconds, limited to the range from 0 to the maximum. Anything else waits the default second.
function retryAfter(header: string | null, maxMs: number): number {
  const seconds = header === null || header.trim() === "" ? Number.NaN : Number(header);
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds * 1000, 0), maxMs) : retryDefaultMs;
}
