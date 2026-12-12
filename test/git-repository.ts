// A temporary repository for tests that need a real checkout.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

const identity = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };

// origin/main has one commit at each time, oldest first. The local main has one more commit.
export async function gitRepository(t: TestContext, times: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "yada-git-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (args: string[], time?: string) => execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...identity, ...(time ? { GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time } : {}) },
  }).trim();
  git(["init", "-q"]);
  const commits = times.map((time) => {
    git(["commit", "-q", "--allow-empty", "-m", time], time);
    return git(["rev-parse", "HEAD"]);
  });
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(["commit", "-q", "--allow-empty", "-m", "local only"]);
  return { directory, commits };
}

// A checkout cloned from a bare origin whose main has one commit with a tracked file. push adds a commit to origin's main from
// another clone and returns it. git runs a git command in the checkout.
export async function clonedRepository(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "yada-clone-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (directory: string, args: string[]) => execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8", env: { ...process.env, ...identity }, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const checkout = join(root, "checkout");
  run(root, ["init", "-q", "--bare", "-b", "main", origin]);
  run(root, ["clone", "-q", origin, seed]);
  let count = 0;
  const push = () => {
    count += 1;
    run(seed, ["commit", "-q", "--allow-empty", "-m", `origin ${count}`]);
    run(seed, ["push", "-q", "origin", "HEAD:main"]);
    return run(seed, ["rev-parse", "HEAD"]);
  };
  await writeFile(join(seed, "tracked.txt"), "one\n");
  run(seed, ["add", "tracked.txt"]);
  const first = push();
  run(root, ["clone", "-q", origin, checkout]);
  // seed runs a git command in the clone that pushes.
  return { origin, checkout, first, push, git: (args: string[]) => run(checkout, args), seed: (args: string[]) => run(seed, args) };
}
