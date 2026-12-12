import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { clonedRepository, gitRepository } from "./git-repository.ts";

test("the start's base commit is the fetched origin/<branch>, and the repository root is the real path of the main repository", async (t) => {
  const { readOriginCommit, readRepositoryRoot } = await import("../src/git.ts") as Record<string, any>;
  const { realpath } = await import("node:fs/promises");
  const { directory, commits } = await gitRepository(t, ["2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z"]);
  assert.equal(await readOriginCommit(directory, "main"), commits[1]);
  await assert.rejects(readOriginCommit(directory, "release"), { message: new RegExp(`^Cannot read origin/release in ${directory}: `) });
  await assert.rejects(readOriginCommit(join(directory, "missing"), "main"), { message: new RegExp(`^Cannot read origin/main in ${directory}/missing: `) });
  assert.equal(await readRepositoryRoot(directory), await realpath(directory));
  await assert.rejects(readRepositoryRoot(join(directory, "missing")), { message: new RegExp(`^Cannot read the repository root of ${directory}/missing: `) });
});

test("fetchOrigin updates the checkout's origin/<branch> to the remote's newest commit", async (t) => {
  const { fetchOrigin, readOriginCommit } = await import("../src/git.ts") as Record<string, any>;
  const { checkout, first, push } = await clonedRepository(t);
  const newer = push();
  assert.equal(await readOriginCommit(checkout, "main"), first);
  await fetchOrigin(checkout, "main");
  assert.equal(await readOriginCommit(checkout, "main"), newer);
  await assert.rejects(fetchOrigin(checkout, "release"), { message: new RegExp(`^Cannot fetch origin/release in ${checkout}: `) });
  await assert.rejects(fetchOrigin(join(checkout, "missing"), "main"), { message: new RegExp(`^Cannot fetch origin/main in ${checkout}/missing: `) });
});

test("containsCommit tells whether a commit is in the history of the base, and an unknown commit is not", async (t) => {
  const { containsCommit } = await import("../src/git.ts") as Record<string, any>;
  const { directory, commits } = await gitRepository(t, ["2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z"]);
  assert.equal(await containsCommit(directory, commits[0], commits[1]), true);
  assert.equal(await containsCommit(directory, commits[1], commits[1]), true);
  assert.equal(await containsCommit(directory, commits[1], commits[0]), false);
  assert.equal(await containsCommit(directory, "e".repeat(40), commits[1]), false);
  await assert.rejects(containsCommit(join(directory, "missing"), commits[0], commits[1]), {
    message: new RegExp(`^Cannot check whether ${commits[1]} contains ${commits[0]} in ${directory}/missing: `),
  });
});

// The kept work of an earlier agent (Book chapter 21, "Kept work"): its uncommitted changes and the commits that only its HEAD holds.
test("keptCommit holds a worktree's changes on its HEAD without a write to the worktree, the same commit each time, and keepWork keeps it on a branch and cleans the worktree", async (t) => {
  const { keptCommit, keepWork } = await import("../src/git.ts") as Record<string, any>;
  const { checkout, first, git } = await clonedRepository(t);
  const env = { GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@example.com", GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@example.com" };
  const commit = (message: string) => execFileSync("git", ["-C", checkout, "commit", "-q", "-am", message], { env: { ...process.env, ...env } });

  // A clean worktree on a commit that a ref holds keeps nothing.
  git(["checkout", "-q", "--detach", first]);
  assert.equal(await keptCommit(checkout, 7), null);

  // A clean worktree whose HEAD only it holds keeps HEAD.
  await writeFile(join(checkout, "tracked.txt"), "two\n");
  commit("feat: unpushed");
  const unpushed = git(["rev-parse", "HEAD"]);
  assert.equal(await keptCommit(checkout, 7), unpushed);

  // Changes: one commit on HEAD with the tracked and the untracked files, not the ignored ones, and the same commit again.
  await writeFile(join(checkout, ".git", "info", "exclude"), "ignored.txt\n");
  await writeFile(join(checkout, "tracked.txt"), "three\n");
  await writeFile(join(checkout, "notes.txt"), "draft\n");
  await writeFile(join(checkout, "ignored.txt"), "cache\n");
  const status = git(["status", "--porcelain"]);
  const kept = await keptCommit(checkout, 7);
  assert.match(kept, /^[0-9a-f]{40}$/);
  assert.equal(await keptCommit(checkout, 7), kept);
  assert.equal(git(["status", "--porcelain"]), status);
  assert.equal(git(["rev-parse", "HEAD"]), unpushed);
  assert.equal(git(["for-each-ref", "refs/heads/yada"]), "");
  assert.equal(git(["rev-parse", `${kept}^`]), unpushed);
  assert.equal(git(["show", `${kept}:tracked.txt`]), "three");
  assert.equal(git(["show", `${kept}:notes.txt`]), "draft");
  assert.throws(() => git(["show", `${kept}:ignored.txt`]));
  assert.equal(git(["log", "-1", "--format=%s", kept]), "chore: keep the work of an earlier agent of issue #7");

  // keepWork puts it on the branch and leaves a clean worktree on HEAD with the ignored file. A repeat changes nothing.
  await keepWork(checkout, kept, "yada/kept/issue-7-x");
  assert.equal(git(["rev-parse", "refs/heads/yada/kept/issue-7-x"]), kept);
  assert.equal(git(["status", "--porcelain"]), "");
  assert.equal(git(["rev-parse", "HEAD"]), unpushed);
  assert.equal(await readFile(join(checkout, "ignored.txt"), "utf8"), "cache\n");
  await keepWork(checkout, kept, "yada/kept/issue-7-x");
  assert.equal(git(["rev-parse", "refs/heads/yada/kept/issue-7-x"]), kept);
  // HEAD is now on the kept branch, so nothing more is kept.
  assert.equal(await keptCommit(checkout, 7), null);
  await assert.rejects(keptCommit(join(checkout, "missing"), 7), { message: new RegExp(`^Cannot read the work of the worktree ${checkout}/missing: `) });
});

// The evidence case of #318: an agent commits on a detached HEAD, then checks out origin's main, so no ref holds its commits.
test("keptCommit keeps the commits that only the HEAD reflog or the local branch holds, and keepWork puts them on the kept branch", async (t) => {
  const { keptCommit, keepWork } = await import("../src/git.ts") as Record<string, any>;
  const { checkout, first, git } = await clonedRepository(t);
  const env = { GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@example.com", GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@example.com" };
  const commit = (message: string) => execFileSync("git", ["-C", checkout, "commit", "-q", "-am", message], { env: { ...process.env, ...env } });
  git(["checkout", "-q", "--detach", first]);
  await writeFile(join(checkout, "tracked.txt"), "two\n");
  commit("fix: one");
  await writeFile(join(checkout, "tracked.txt"), "three\n");
  commit("fix: two");
  const lost = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", "--detach", "origin/main"]);
  assert.equal(git(["for-each-ref", "--contains", lost]), "");

  // Without changes, the one lost tip is the kept commit, and the same one each time.
  assert.equal(await keptCommit(checkout, 7), lost);
  assert.equal(await keptCommit(checkout, 7), lost);

  // With changes, the kept commit has HEAD and then the lost tip as its parents, and the changes as its files.
  await writeFile(join(checkout, "notes.txt"), "draft\n");
  const kept = await keptCommit(checkout, 7);
  assert.equal(await keptCommit(checkout, 7), kept);
  assert.equal(git(["rev-list", "--parents", "-1", kept]), `${kept} ${first} ${lost}`);
  assert.equal(git(["show", `${kept}:notes.txt`]), "draft");
  assert.equal(git(["show", `${kept}:tracked.txt`]), "one");
  await keepWork(checkout, kept, "yada/kept/issue-7-x");
  assert.equal(git(["for-each-ref", "--format=%(refname)", "--contains", lost]), "refs/heads/yada/kept/issue-7-x");
  assert.equal(git(["status", "--porcelain"]), "");
  assert.equal(await keptCommit(checkout, 7), null);

  // Two lost tips without changes get one commit with both as its parents.
  git(["checkout", "-q", "--detach", first]);
  await writeFile(join(checkout, "tracked.txt"), "four\n");
  commit("fix: three");
  const third = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", "--detach", first]);
  await writeFile(join(checkout, "tracked.txt"), "five\n");
  commit("fix: four");
  const fourth = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", "--detach", first]);
  const both = await keptCommit(checkout, 7);
  assert.equal(git(["rev-list", "--parents", "-1", both]), `${both} ${[third, fourth].sort().join(" ")}`);
  await keepWork(checkout, both, "yada/kept/issue-7-y");
  assert.equal(await keptCommit(checkout, 7), null);

  // An unpushed commit that only the named local branch holds, outside the HEAD reflog, is kept too.
  const tree = git(["rev-parse", `${first}^{tree}`]);
  const branchOnly = execFileSync("git", ["-C", checkout, "commit-tree", tree, "-p", first, "-m", "fix: elsewhere"], { encoding: "utf8", env: { ...process.env, ...env } }).trim();
  git(["update-ref", "refs/heads/codex/pr-5", branchOnly]);
  assert.equal(await keptCommit(checkout, 7), null);
  assert.equal(await keptCommit(checkout, 7, "codex/pr-5"), branchOnly);
  assert.equal(await keptCommit(checkout, 7, "codex/missing"), null);
});

test("keptBranches lists the issue's kept branches, pushBranch pushes one to origin again and again, and checkoutCommit starts on a branch unless another worktree has it", async (t) => {
  const { keptBranches, pushBranch, checkoutCommit } = await import("../src/git.ts") as Record<string, any>;
  const { checkout, first, push, git } = await clonedRepository(t);
  assert.deepEqual(await keptBranches(checkout, 7), []);
  for (const branch of ["yada/kept/issue-7-bbb", "yada/kept/issue-7-aaa", "yada/kept/issue-70-ccc", "yada/other"]) git(["update-ref", `refs/heads/${branch}`, first]);
  assert.deepEqual(await keptBranches(checkout, 7), ["yada/kept/issue-7-aaa", "yada/kept/issue-7-bbb"]);
  await pushBranch(checkout, "yada/kept/issue-7-aaa");
  await pushBranch(checkout, "yada/kept/issue-7-aaa");
  assert.equal(git(["ls-remote", "origin", "refs/heads/yada/kept/*"]), `${first}\trefs/heads/yada/kept/issue-7-aaa`);
  await assert.rejects(pushBranch(checkout, "yada/kept/missing"), { message: new RegExp(`^Cannot push yada/kept/missing from ${checkout} to origin: `) });

  // The start on a branch sets the branch to the commit, also over an older local branch of that name.
  const second = push();
  git(["fetch", "-q", "origin"]);
  git(["update-ref", "refs/heads/codex/pr-5", first]);
  await checkoutCommit(checkout, second, "codex/pr-5");
  assert.equal(git(["symbolic-ref", "--short", "HEAD"]), "codex/pr-5");
  assert.equal(git(["rev-parse", "HEAD"]), second);
  await checkoutCommit(checkout, first);
  assert.throws(() => git(["symbolic-ref", "-q", "HEAD"]));
  assert.equal(git(["rev-parse", "HEAD"]), first);
  // Another worktree has the branch: the start is on the commit, detached, and the other worktree's branch does not move.
  const other = join(checkout, "..", "other");
  git(["worktree", "add", "-q", other, "codex/pr-5"]);
  await checkoutCommit(checkout, first, "codex/pr-5");
  assert.throws(() => git(["symbolic-ref", "-q", "HEAD"]));
  assert.equal(git(["rev-parse", "HEAD"]), first);
  assert.equal(git(["rev-parse", "refs/heads/codex/pr-5"]), second);
  await assert.rejects(checkoutCommit(checkout, "0".repeat(40)), { message: new RegExp(`^Cannot check out ${"0".repeat(40)} in ${checkout}: `) });
});

test("changedFiles gives the head of origin/<branch> and each file that changed since the base, a rename as two files, and the reason for an unknown base", async (t) => {
  const { changedFiles, fetchOrigin } = await import("../src/git.ts") as Record<string, any>;
  const { checkout, first, seed } = await clonedRepository(t);
  assert.deepEqual(await changedFiles(checkout, first, "main"), { head: first, files: [] });
  seed(["mv", "tracked.txt", "moved.txt"]);
  await writeFile(join(seed(["rev-parse", "--show-toplevel"]), "added.txt"), "two\n");
  seed(["add", "added.txt"]);
  seed(["commit", "-q", "-m", "rename and add"]);
  seed(["push", "-q", "origin", "HEAD:main"]);
  const head = seed(["rev-parse", "HEAD"]);
  // The read uses origin/<branch> as last fetched.
  assert.deepEqual(await changedFiles(checkout, first, "main"), { head: first, files: [] });
  await fetchOrigin(checkout, "main");
  assert.deepEqual(await changedFiles(checkout, first, "main"), { head, files: ["added.txt", "moved.txt", "tracked.txt"] });
  const unknown = "d".repeat(40);
  assert.deepEqual(await changedFiles(checkout, unknown, "main"), { reason: `the checkout has no commit ${unknown}.` });
  // A branch that the checkout does not have fails.
  await assert.rejects(changedFiles(checkout, first, "release"), { message: new RegExp(`^Cannot read origin/release in ${checkout}: `) });
});

// The Bash guard's settings in an agent's worktree (Book chapter 17, "The Bash guard").
test("installWorktreeFile writes the file and excludes it once in the repository's info/exclude, so git status stays clean, also in a linked worktree", async (t) => {
  const { installWorktreeFile, keptCommit } = await import("../src/git.ts") as Record<string, any>;
  const { directory, commits } = await gitRepository(t, ["2026-10-01T00:00:00Z"]);
  const linked = `${directory}-linked`;
  execFileSync("git", ["-C", directory, "worktree", "add", "-q", "--detach", linked, commits[0]]);
  t.after(() => execFileSync("rm", ["-rf", linked]));
  const exclude = execFileSync("git", ["-C", linked, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { encoding: "utf8" }).trim();
  const before = await readFile(exclude, "utf8").catch(() => "");
  for (const contents of ["{\"a\":1}\n", "{\"a\":2}\n"]) {
    await installWorktreeFile(linked, ".claude/settings.local.json", contents);
    assert.equal(await readFile(join(linked, ".claude", "settings.local.json"), "utf8"), contents);
  }
  // One line, after the earlier contents, though the install ran twice.
  assert.equal(await readFile(exclude, "utf8"), `${before}${before === "" || before.endsWith("\n") ? "" : "\n"}/.claude/settings.local.json\n`);
  assert.equal(execFileSync("git", ["-C", linked, "status", "--porcelain"], { encoding: "utf8" }), "");
  // The kept work of an earlier agent leaves it out.
  assert.equal(await keptCommit(linked, 1), null);
});

test("installWorktreeFile writes nothing over a file that the repository tracks", async (t) => {
  const { installWorktreeFile } = await import("../src/git.ts") as Record<string, any>;
  const { directory } = await gitRepository(t, ["2026-10-01T00:00:00Z"]);
  execFileSync("mkdir", ["-p", join(directory, ".claude")]);
  await writeFile(join(directory, ".claude", "settings.local.json"), "{}\n");
  execFileSync("git", ["-C", directory, "add", ".claude/settings.local.json"]);
  execFileSync("git", ["-C", directory, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "tracked"]);
  await assert.rejects(installWorktreeFile(directory, ".claude/settings.local.json", "{\"a\":1}\n"),
    { message: `Cannot install .claude/settings.local.json in the worktree ${directory}: the repository tracks it.` });
  assert.equal(await readFile(join(directory, ".claude", "settings.local.json"), "utf8"), "{}\n");
});
