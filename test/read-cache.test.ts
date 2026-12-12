import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

// The read cache of hub mode (Book chapter 21, "The read cache"), in a temporary folder. The module loads inside the tests, as it did
// while they were marked todo.
const cache = () => import("../src/read-cache.ts") as Promise<Record<string, any>>;

const key = { updatedAt: "2026-10-30T10:00:00Z", pullRequests: [{ number: 4, updatedAt: "2026-10-30T09:00:00Z", reviews: 1 }] };
const read = {
  facts: { issue: { number: 1, url: "https://github.test/issues/1", title: "One", body: "Body", author: "alice" }, comments: [], pullRequests: [] },
  comments: [],
};
const readAt = "2026-10-30T12:00:00.000Z";

async function folder(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "yada-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "cache", "yada");
}

test("a file with an equal key under 60 minutes old gives the cached read", async () => {
  const { cacheText, cachedRead } = await cache();
  const text = cacheText(1, key, readAt, read);
  assert.deepEqual(JSON.parse(text), { version: 1, issue: 1, key, readAt, ...read });
  assert.deepEqual(cachedRead(text, 1, key, readAt), read);
  assert.deepEqual(cachedRead(text, 1, structuredClone(key), "2026-10-30T12:59:59.999Z"), read);
  // The comments of a read without each editor are null, and stay null.
  assert.deepEqual(cachedRead(cacheText(1, key, readAt, { ...read, comments: null }), 1, key, readAt), { ...read, comments: null });
});

test("each key change, an old file, a file from the future, another issue's file, and a malformed file give no cached read", async () => {
  const { cacheText, cachedRead } = await cache();
  const text = cacheText(1, key, readAt, read);
  const pull = key.pullRequests[0];
  const changed = [
    { ...key, updatedAt: "2026-10-30T10:00:01Z" },
    { ...key, pullRequests: [{ ...pull, updatedAt: "2026-10-30T09:00:01Z" }] },
    { ...key, pullRequests: [{ ...pull, reviews: 2 }] },
    { ...key, pullRequests: [] },
    { ...key, pullRequests: [pull, { number: 5, updatedAt: "2026-10-30T09:00:00Z", reviews: 0 }] },
  ];
  for (const other of changed) assert.equal(cachedRead(text, 1, other, readAt), null, JSON.stringify(other));
  assert.equal(cachedRead(text, 1, null, readAt), null);
  assert.equal(cachedRead(text, 1, key, "2026-10-30T13:00:00.000Z"), null);
  assert.equal(cachedRead(text, 1, key, "2026-10-30T11:59:59.999Z"), null);
  assert.equal(cachedRead(text, 2, key, readAt), null);
  assert.equal(cachedRead(null, 1, key, readAt), null);
  const file = JSON.parse(text);
  const malformed = [
    "", "{", "null", "[]", JSON.stringify({ ...file, version: 2 }), JSON.stringify({ ...file, readAt: "yesterday" }), JSON.stringify({ ...file, readAt: 7 }),
    JSON.stringify({ ...file, key: undefined }), JSON.stringify({ ...file, facts: null }), JSON.stringify({ ...file, facts: { ...read.facts, issue: { ...read.facts.issue, number: 2 } } }),
    JSON.stringify({ ...file, facts: { ...read.facts, comments: null } }), JSON.stringify({ ...file, facts: { ...read.facts, pullRequests: {} } }),
    JSON.stringify({ ...file, comments: undefined }), JSON.stringify({ ...file, comments: "none" }),
  ];
  for (const broken of malformed) assert.equal(cachedRead(broken, 1, key, readAt), null, broken);
});

test("writeCache writes the file of an issue atomically in its folder, and readCache gives its text, or null without a file", async (t) => {
  const { cacheText, readCache, writeCache } = await cache();
  const dir = await folder(t);
  assert.equal(await readCache(dir, 1), null);
  const text = cacheText(1, key, readAt, read);
  await writeCache(dir, 1, text);
  assert.equal(await readCache(dir, 1), text);
  assert.equal(await readFile(join(dir, "1.json"), "utf8"), text);
  // A write replaces the file, and leaves no temporary file. A temporary file of a stopped write does not stop the next write.
  await writeFile(join(dir, "1.json.tmp"), "{");
  const next = cacheText(1, key, "2026-10-30T12:05:00.000Z", read);
  await writeCache(dir, 1, next);
  assert.equal(await readCache(dir, 1), next);
  assert.deepEqual(await readdir(dir), ["1.json"]);
});

// The pulls file of an issue (Book chapter 21, "The read cache"): its subtask pull requests of one read, with the same key and age rules,
// and none while one of them is open.
const pull = (state: string) => ({
  id: "PR_4", number: 4, url: "https://github.test/pull/4", title: "PR 4", body: "ST-1 of #1", st: 1, state, head: "a".repeat(40), mergeState: "CLEAN",
  closes: [], checks: [],
});

test("a pulls file with an equal key under 60 minutes old and no open pull request gives the cached pull requests", async () => {
  const { pullsText, cachedPulls } = await cache();
  const pulls = [pull("MERGED"), { ...pull("CLOSED"), id: "PR_5", number: 5 }];
  const text = pullsText(1, key, readAt, pulls);
  assert.deepEqual(JSON.parse(text), { version: 1, issue: 1, key, readAt, pulls });
  assert.deepEqual(cachedPulls(text, 1, key, readAt), pulls);
  assert.deepEqual(cachedPulls(text, 1, structuredClone(key), "2026-10-30T12:59:59.999Z"), pulls);
  assert.deepEqual(cachedPulls(pullsText(1, key, readAt, []), 1, key, readAt), []);
});

test("a pulls file at an age of 60 minutes, with another key, from the future, with an open pull request, of another issue, or malformed gives nothing", async () => {
  const { pullsText, cachedPulls } = await cache();
  const text = pullsText(1, key, readAt, [pull("MERGED")]);
  assert.equal(cachedPulls(text, 1, key, "2026-10-30T13:00:00.000Z"), null);
  assert.equal(cachedPulls(text, 1, { ...key, updatedAt: "2026-10-30T10:00:01Z" }, readAt), null);
  assert.equal(cachedPulls(text, 1, null, readAt), null);
  assert.equal(cachedPulls(text, 1, key, "2026-10-30T11:59:59.999Z"), null);
  assert.equal(cachedPulls(pullsText(1, key, readAt, [pull("MERGED"), { ...pull("OPEN"), number: 5 }]), 1, key, readAt), null);
  assert.equal(cachedPulls(text, 2, key, readAt), null);
  assert.equal(cachedPulls(null, 1, key, readAt), null);
  const file = JSON.parse(text);
  const malformed = [
    "", "{", "null", JSON.stringify({ ...file, version: 2 }), JSON.stringify({ ...file, readAt: "yesterday" }), JSON.stringify({ ...file, pulls: null }),
    JSON.stringify({ ...file, pulls: {} }), JSON.stringify({ ...file, pulls: [null] }), JSON.stringify({ ...file, pulls: [{ ...pull("MERGED"), state: "DRAFT" }] }),
    JSON.stringify({ ...file, pulls: [{ ...pull("MERGED"), number: "4" }] }), JSON.stringify({ ...file, pulls: [{ ...pull("MERGED"), closes: null }] }),
    JSON.stringify({ ...file, pulls: [{ ...pull("MERGED"), checks: null }] }),
  ];
  for (const broken of malformed) assert.equal(cachedPulls(broken, 1, key, readAt), null, broken);
});

test("the pulls file of an issue is <issue>.pulls.json next to its facts file", async (t) => {
  const { pullsText, readCache, writeCache } = await cache();
  const dir = await folder(t);
  assert.equal(await readCache(dir, 1, "pulls"), null);
  const text = pullsText(1, key, readAt, [pull("MERGED")]);
  await writeCache(dir, 1, text, "pulls");
  assert.equal(await readCache(dir, 1, "pulls"), text);
  assert.equal(await readCache(dir, 1), null);
  assert.deepEqual(await readdir(dir), ["1.pulls.json"]);
});

// A pull request of a yada/issue-N- branch without a cross-reference is not in the change key: GitHub adds the cross-reference minutes
// later, and a file read before the pull request opened would hide it (example-org/widget-app#1727).
test("the probed key holds only when each branch-matched pull request of the issue is in it", async () => {
  const { probedKey } = await cache();
  assert.deepEqual(probedKey(key, []), key);
  assert.deepEqual(probedKey(key, [4]), key);
  assert.equal(probedKey(key, [4, 5]), null);
  assert.equal(probedKey(key, [5]), null);
  assert.equal(probedKey(null, []), null);
});

// YADA's own comment (#405): its answer shows the issue after the comment, and the file takes the comment and the issue's new
// updatedAt, so the next probe matches. The file keeps its read time, so its 60 minutes still count from the read.
const prior = { id: "IC_1", url: "https://github.test/issues/1#IC_1", body: "Hi", createdAt: "2026-10-30T09:00:00Z", author: "alice" };
const posted = { id: "IC_2", url: "https://github.test/issues/1#IC_2", body: "🤖 **YADA**", createdAt: "2026-10-30T12:05:00Z", author: "example-author[bot]" };
const own = {
  comment: posted, shown: { ...posted, author: "example-author", editor: null, lastEditedAt: null },
  issue: { number: 1, updatedAt: "2026-10-30T12:05:00Z", title: "One", body: "Body", comments: 2, previous: "IC_1", last: "IC_2" },
};

test("YADA's own comment goes into the issue's file with the issue's new updatedAt, and the file keeps its read time (#405)", async (t) => {
  const { cacheText, cachedRead, ownCommentText, readCache, recordOwnComment, writeCache } = await cache();
  const before = { facts: { ...read.facts, comments: [prior] }, comments: [{ ...prior, editor: null, lastEditedAt: null }] };
  const text = cacheText(1, key, readAt, before);
  const next = ownCommentText(text, 1, own, key, before.comments);
  const later = "2026-10-30T12:06:00.000Z";
  assert.deepEqual(cachedRead(next, 1, { ...key, updatedAt: "2026-10-30T12:05:00Z" }, later), {
    facts: { ...before.facts, comments: [prior, posted] }, comments: [...before.comments, own.shown],
  });
  assert.equal(cachedRead(next, 1, key, later), null);
  assert.equal(JSON.parse(next).readAt, readAt);
  // A read without the editors keeps comments null.
  assert.equal(cachedRead(ownCommentText(cacheText(1, key, readAt, { ...before, comments: null }), 1, own, key, before.comments), 1, { ...key, updatedAt: own.issue.updatedAt }, later)!.comments, null);
  // The first comment of an issue.
  const first = { ...own, issue: { ...own.issue, comments: 1, previous: null } };
  assert.deepEqual(cachedRead(ownCommentText(cacheText(1, key, readAt, read), 1, first, key, []), 1, { ...key, updatedAt: own.issue.updatedAt }, later)!.facts.comments, [posted]);
  // The file on disk: a file is replaced, and an issue without a file gets none.
  const dir = await folder(t);
  await writeCache(dir, 1, text);
  await recordOwnComment(dir, 1, own, key, before.comments);
  await recordOwnComment(dir, 2, { ...own, issue: { ...own.issue, number: 2 } }, key, before.comments);
  assert.equal(await readCache(dir, 1), next);
  assert.deepEqual(await readdir(dir), ["1.json"]);
});

test("each sign of another change since the read, another issue's answer, and no or a malformed file leave the file as it is (#405)", async (t) => {
  const { cacheText, ownCommentText, readCache, recordOwnComment, writeCache } = await cache();
  const text = cacheText(1, key, readAt, { facts: { ...read.facts, comments: [prior] }, comments: [] });
  const changes = [{ title: "Other" }, { body: "Other" }, { comments: 3 }, { previous: "IC_0" }, { previous: null }, { last: "IC_3" }, { number: 2 }];
  for (const change of changes) assert.equal(ownCommentText(text, 1, { ...own, issue: { ...own.issue, ...change } }, key, []), null, JSON.stringify(change));
  for (const broken of [null, "", "{", JSON.stringify({ ...JSON.parse(text), version: 2 }), cacheText(2, key, readAt, read)]) assert.equal(ownCommentText(broken, 1, own, key, []), null, String(broken));
  const dir = await folder(t);
  await writeCache(dir, 1, text);
  await recordOwnComment(dir, 1, { ...own, issue: { ...own.issue, comments: 3 } }, key, []);
  assert.equal(await readCache(dir, 1), text);
});

// #412 review: the file takes YADA's own comment only when this pass probed it with the file's key, and when the comments that the
// comment stage read just before its post equal the file's. An edit of an earlier comment moves Issue.updatedAt (checked on
// example-org/automation#420), so the answer's key would hide it.
const shownPrior = { ...prior, editor: null, lastEditedAt: null };

test("an own comment needs this pass's probe key and a comment read before the post equal to the file's comments (#412 review)", async () => {
  const { cacheText, cachedRead, ownCommentText } = await cache();
  const text = cacheText(1, key, readAt, { facts: { ...read.facts, comments: [prior] }, comments: [shownPrior] });
  const moved = { ...key, updatedAt: own.issue.updatedAt };
  assert.ok(cachedRead(ownCommentText(text, 1, own, key, [shownPrior]), 1, moved, "2026-10-30T12:06:00.000Z"));
  // Another key: the pass did not probe the file's read, or the issue changed before the probe.
  assert.equal(ownCommentText(text, 1, own, { ...key, updatedAt: "2026-10-30T11:00:00Z" }, [shownPrior]), null);
  // The read before the post shows an edit of the earlier comment, by its body, its editor, or its edit time, or another list.
  const reads = [
    [{ ...shownPrior, body: "Hi, edited", editor: "mallory", lastEditedAt: "2026-10-30T12:04:00Z" }], [{ ...shownPrior, lastEditedAt: "2026-10-30T12:04:00Z" }],
    [{ ...shownPrior, editor: "mallory" }], [], [shownPrior, { ...shownPrior, id: "IC_9" }],
  ];
  for (const shown of reads) assert.equal(ownCommentText(text, 1, own, key, shown), null, JSON.stringify(shown));
  // A file without the comments' editors compares the comment IDs only: its facts hold each comment as created.
  const blind = cacheText(1, key, readAt, { facts: { ...read.facts, comments: [prior] }, comments: null });
  assert.ok(ownCommentText(blind, 1, own, key, [{ ...shownPrior, body: "Hi, edited", editor: "mallory", lastEditedAt: "2026-10-30T12:04:00Z" }]));
  assert.equal(ownCommentText(blind, 1, own, key, []), null);
});

test("an own comment gives the pulls file of this pass's probe key the issue's new updatedAt (#412 review)", async (t) => {
  const { cacheText, cachedPulls, ownPullsText, pullsText, readCache, recordOwnComment, writeCache } = await cache();
  const pulls = [{ number: 4, state: "MERGED", closes: [1], checks: [] }];
  const text = pullsText(1, key, readAt, pulls);
  const moved = { ...key, updatedAt: own.issue.updatedAt };
  assert.deepEqual(cachedPulls(ownPullsText(text, 1, key, own.issue.updatedAt), 1, moved, "2026-10-30T12:06:00.000Z"), pulls);
  assert.equal(JSON.parse(ownPullsText(text, 1, key, own.issue.updatedAt)).readAt, readAt);
  for (const [file, probe] of [[text, { ...key, updatedAt: "2026-10-30T11:00:00Z" }], [null, key], ["{", key], [pullsText(2, key, readAt, pulls), key]] as const) {
    assert.equal(ownPullsText(file, 1, probe, own.issue.updatedAt), null);
  }
  // recordOwnComment moves both files of the issue, each by its own rule.
  const dir = await folder(t);
  await writeCache(dir, 1, cacheText(1, key, readAt, { facts: { ...read.facts, comments: [prior] }, comments: [shownPrior] }));
  await writeCache(dir, 1, text, "pulls");
  await recordOwnComment(dir, 1, own, key, [shownPrior]);
  assert.equal(JSON.parse((await readCache(dir, 1))!).key.updatedAt, own.issue.updatedAt);
  assert.equal(JSON.parse((await readCache(dir, 1, "pulls"))!).key.updatedAt, own.issue.updatedAt);
});
