import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { callDecisions } from "../src/decisions.ts";

// A dummy key. No test uses a real key.
const key = "test-decisions-key-0123456789";
const url = "http://decisions.test/v1/decisions";
const body = { model: "gpt-6-luna", input: "The admitted issue #4, example/one:\n\nTitle\n\nBody", questions: [{ type: "predicate", name: "q", instructions: "Yes?" }] };
const answered = { answers: [{ name: "q", type: "predicate", probability: 0.95 }] };

// A temporary directory with a key file readable only by its owner, and a protected root beside it.
async function keys(t: TestContext, contents = `${key}\n`, mode = 0o600) {
  const directory = await mkdtemp(join(tmpdir(), "yada-decisions-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyFile = join(directory, "decisions.key");
  await writeFile(keyFile, contents);
  await chmod(keyFile, mode);
  const root = join(directory, "checkout");
  await mkdir(root);
  return { directory, keyFile, root };
}

// A fake fetch that answers each try in turn and records each request. An answer is a Response or an error to throw.
function fakeFetch(...answers: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (input: string, init: RequestInit) => {
    calls.push({ url: input, init });
    const answer = answers.shift();
    if (!answer) throw new Error("No more answers.");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetch, calls };
}
const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });
const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

async function call(t: TestContext, fetch: unknown, changes: Record<string, unknown> = {}) {
  const { keyFile, root } = await keys(t);
  const sleeps: number[] = [];
  const options = { url, keyFile, protectedRoots: [root], fetch, sleep: async (ms: number) => { sleeps.push(ms); }, ...changes };
  return { sleeps, result: callDecisions(options, body) };
}

test("one call posts exactly the body with the key as a bearer token, and returns the parsed answer", async (t) => {
  const { fetch, calls } = fakeFetch(json(200, answered));
  const { sleeps, result } = await call(t, fetch);
  assert.deepEqual(await result, answered);
  assert.equal(calls.length, 1);
  const [{ url: sent, init }] = calls;
  assert.equal(sent, url);
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { Authorization: `Bearer ${key}`, "Content-Type": "application/json" });
  assert.equal(init.body, JSON.stringify(body));
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(sleeps, []);
});

test("each try has its own deadline, and a call that does not answer in time is retried once", async (t) => {
  // This fetch never answers on its own; only the try's signal ends it.
  let tries = 0;
  const hanging = (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    tries++;
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
  });
  const { sleeps, result } = await call(t, hanging, { tryTimeoutMs: 20 });
  await assert.rejects(result, { message: "The Decisions API did not answer in time.", permanent: false });
  assert.equal(tries, 2);
  assert.deepEqual(sleeps, [1000]);
});

test("a timeout, a network error, HTTP 429, and HTTP 5xx get one retry after Retry-After, limited to 30 seconds", async (t) => {
  const cases: [(Response | Error)[], number[], unknown][] = [
    [[timeout(), json(200, answered)], [1000], answered],
    [[new TypeError("fetch failed"), json(200, answered)], [1000], answered],
    [[json(429, {}, { "Retry-After": "5" }), json(200, answered)], [5000], answered],
    [[json(503, {}, { "Retry-After": "120" }), json(200, answered)], [30000], answered],
    [[json(500, {}, { "Retry-After": "-3" }), json(200, answered)], [0], answered],
    [[json(502, {}, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" }), json(200, answered)], [1000], answered],
  ];
  for (const [answers, waits, expected] of cases) {
    const { fetch, calls } = fakeFetch(...answers);
    const { sleeps, result } = await call(t, fetch);
    assert.deepEqual(await result, expected);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, waits);
  }
  const failures: [(Response | Error)[], string][] = [
    [[timeout(), timeout()], "The Decisions API did not answer in time."],
    [[new TypeError("fetch failed"), new TypeError("fetch failed")], "The Decisions API could not be reached."],
    [[timeout(), json(500, { error: { message: "Server error." } }, { "Retry-After": "0" })], "The Decisions API returned HTTP 500. Server error."],
    [[json(429, {}), json(429, {})], "The Decisions API returned HTTP 429."],
  ];
  for (const [answers, message] of failures) {
    const { fetch, calls } = fakeFetch(...answers);
    const { result } = await call(t, fetch);
    await assert.rejects(result, { message, permanent: false });
    assert.equal(calls.length, 2, message);
  }
});

test("other statuses are not retried, and only HTTP 400, 413, and 422 are permanent", async (t) => {
  const cases: [number, boolean][] = [[400, true], [413, true], [422, true], [401, false], [403, false], [404, false]];
  for (const [status, permanent] of cases) {
    const { fetch, calls } = fakeFetch(json(status, { error: { message: `Refused with ${status}.` } }));
    const { sleeps, result } = await call(t, fetch);
    await assert.rejects(result, { message: `The Decisions API returned HTTP ${status}. Refused with ${status}.`, permanent });
    assert.equal(calls.length, 1);
    assert.deepEqual(sleeps, []);
  }
  const { fetch } = fakeFetch(new Response("<html>Bad gateway</html>", { status: 400 }));
  await assert.rejects((await call(t, fetch)).result, { message: "The Decisions API returned HTTP 400.", permanent: true });
  const long = fakeFetch(json(400, { error: { message: "x".repeat(300) } }));
  await assert.rejects((await call(t, long.fetch)).result, { message: `The Decisions API returned HTTP 400. ${"x".repeat(200)}`, permanent: true });
});

test("a successful answer that is not JSON has no answers list and is not retried", async (t) => {
  const { fetch, calls } = fakeFetch(new Response("not json", { status: 200 }));
  await assert.rejects((await call(t, fetch)).result, { message: "The Decisions API answer has no answers list.", permanent: false });
  assert.equal(calls.length, 1);
});

test("the key never appears in a reason, even when the API echoes it", async (t) => {
  const echo = `Incorrect API key provided: ${key}. Also ${key.slice(0, 10)}${key.slice(10)}.`;
  const { fetch } = fakeFetch(json(401, { error: { message: echo } }));
  const { result } = await call(t, fetch);
  const error = await result.then(() => null, (failure: Error) => failure);
  assert.equal(error?.message, "The Decisions API returned HTTP 401. Incorrect API key provided: [redacted]. Also [redacted].");
  assert.ok(!JSON.stringify(error).includes(key) && !String(error?.stack).includes(key));
});

test("an unusable key file sends no request, and its reason names only the path", async (t) => {
  const unusable = (path: string) => `The Decisions API key is unusable: the key file ${path} must be outside the repository and readable only by its owner.`;
  const cases: [(context: Awaited<ReturnType<typeof keys>>) => Promise<{ keyFile: string; roots?: string[] }>, (path: string) => string][] = [
    [async ({ keyFile }) => { await chmod(keyFile, 0o640); return { keyFile }; }, unusable],
    [async ({ keyFile }) => { await chmod(keyFile, 0o604); return { keyFile }; }, unusable],
    [async ({ root }) => {
      const inside = join(root, "decisions.key");
      await writeFile(inside, key, { mode: 0o600 });
      return { keyFile: inside };
    }, unusable],
    // A link outside every root that resolves into one.
    [async ({ directory, root }) => {
      const inside = join(root, "hidden.key");
      await writeFile(inside, key, { mode: 0o600 });
      const link = join(directory, "link.key");
      await symlink(inside, link);
      return { keyFile: link };
    }, unusable],
    [async ({ keyFile, directory }) => ({ keyFile, roots: [directory] }), unusable],
    [async ({ directory }) => {
      const folder = join(directory, "folder.key");
      await mkdir(folder, { mode: 0o700 });
      return { keyFile: folder };
    }, unusable],
    [async ({ directory }) => ({ keyFile: join(directory, "missing.key") }),
      (path) => `The Decisions API key is unusable: the key file ${path} cannot be read.`],
    [async ({ keyFile }) => { await writeFile(keyFile, " \n\t"); return { keyFile }; },
      (path) => `The Decisions API key is unusable: the key file ${path} is empty.`],
  ];
  for (const [prepare, reason] of cases) {
    const context = await keys(t);
    const { keyFile, roots } = await prepare(context);
    const { fetch, calls } = fakeFetch(json(200, answered));
    const result = callDecisions({ url, keyFile, protectedRoots: roots ?? [context.root], fetch, sleep: async () => {} }, body);
    const error = await result.then(() => null, (failure: Error) => failure) as (Error & { permanent: boolean }) | null;
    assert.deepEqual({ message: error?.message, permanent: error?.permanent }, { message: reason(keyFile), permanent: false });
    assert.ok(!String(error?.message).includes(key));
    assert.equal(calls.length, 0, reason(keyFile));
  }
});
