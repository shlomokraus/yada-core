import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

// Fetches origin's <branch> into the checkout's origin/<branch>, right before hub mode reads the base of a role agent's prepared
// worktree.
export function fetchOrigin(checkout: string, branch: string): Promise<void> {
  return new Promise((resolved, rejected) => {
    execFile("git", ["-C", checkout, "fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { encoding: "utf8" }, (error, _stdout, stderr) => {
      if (error) rejected(new Error(`Cannot fetch origin/${branch} in ${checkout}: ${stderr.trim().split("\n")[0] || error.message}`));
      else resolved();
    });
  });
}

// Whether the base commit's history holds the commit. A commit that the checkout does not have is not in it.
export function containsCommit(checkout: string, commit: string, base: string): Promise<boolean> {
  const run = (args: readonly string[]) => new Promise<Readonly<{ code: number; stderr: string }>>((resolved) => {
    execFile("git", ["-C", checkout, ...args], { encoding: "utf8" }, (error, _stdout, stderr) => {
      resolved({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stderr: stderr.trim().split("\n")[0] || error?.message || "" });
    });
  });
  return (async () => {
    const reason = `Cannot check whether ${base} contains ${commit} in ${checkout}`;
    const known = await run(["cat-file", "-e", `${commit}^{commit}`]);
    if (known.code !== 0) {
      // A failure that is not about the commit fails the check.
      const repository = await run(["rev-parse", "--git-dir"]);
      if (repository.code !== 0) throw new Error(`${reason}: ${repository.stderr}`);
      return false;
    }
    const ancestor = await run(["merge-base", "--is-ancestor", commit, base]);
    if (ancestor.code === 0 || ancestor.code === 1) return ancestor.code === 0;
    throw new Error(`${reason}: ${ancestor.stderr}`);
  })();
}

// The commit of the checkout's fetched origin/<branch>, the base of a role agent's prepared worktree. Hub mode fetches it right before
// (fetchOrigin).
export function readOriginCommit(checkout: string, branch: string): Promise<string> {
  return git(checkout, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`], `Cannot read origin/${branch} in ${checkout}`);
}

// The changes of the checkout's origin/<branch>, as last fetched, since the base commit (Book chapter 22, "The drift check"): its head
// commit and each path that `git diff --name-only --no-renames` names, so a rename gives the old path and the new one. A base that the
// checkout does not have gives the reason. A branch that the checkout does not have fails.
export async function changedFiles(checkout: string, base: string, branch: string): Promise<Readonly<{ head: string; files: readonly string[] }> | Readonly<{ reason: string }>> {
  const head = await readOriginCommit(checkout, branch);
  const known = await new Promise<boolean>((resolved) => {
    execFile("git", ["-C", checkout, "cat-file", "-e", `${base}^{commit}`], (error) => resolved(error === null));
  });
  if (!known) return { reason: `the checkout has no commit ${base}.` };
  const output = await run(checkout, ["diff", "--name-only", "--no-renames", base, head, "--"], `Cannot compare ${base} with origin/${branch} in ${checkout}`);
  return { head, files: output.split("\n").filter((line) => line !== "") };
}

// The commit of a ref in the checkout, such as the --base of an agent started by hand (Book chapter 17).
export function readCommit(checkout: string, ref: string): Promise<string> {
  return git(checkout, ["rev-parse", "--verify", `${ref}^{commit}`], `Cannot read the commit of ${ref} in ${checkout}`);
}

// The HEAD commit of the repository at directory, such as YADA's own root.
export function readHead(directory: string): Promise<string> {
  return git(directory, ["rev-parse", "--verify", "HEAD^{commit}"], `Cannot read HEAD in ${directory}`);
}

// The real path of the checkout's main repository, from which Paseo derives the project hash of its worktrees.
export async function readRepositoryRoot(checkout: string): Promise<string> {
  const reason = `Cannot read the repository root of ${checkout}`;
  const common = await git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"], reason);
  const real = await realpath(common).catch((error: unknown) => { throw new Error(`${reason}: ${error instanceof Error ? error.message : String(error)}`); });
  return basename(real) === ".git" ? dirname(real) : real;
}

// Fetches the head of origin's pull request into the checkout's refs/remotes/origin/pull/<number>, right before hub mode puts the
// issue's worktree on that head for the Reviewer or the Fixer.
export function fetchPullHead(checkout: string, number: number): Promise<void> {
  return new Promise((resolved, rejected) => {
    execFile("git", ["-C", checkout, "fetch", "--quiet", "origin", `+refs/pull/${number}/head:refs/remotes/origin/pull/${number}`], { encoding: "utf8" }, (error, _stdout, stderr) => {
      if (error) rejected(new Error(`Cannot fetch the head of pull request #${number} in ${checkout}: ${stderr.trim().split("\n")[0] || error.message}`));
      else resolved();
    });
  });
}

// The commit that keeps the work of an earlier agent in a worktree (Book chapter 21, "Kept work"), or null when it has none. Its work
// is its uncommitted changes, each `git status --porcelain` entry, and its unpushed commits: each commit of the worktree's HEAD reflog,
// and of the local branch when it exists, that no remote-tracking ref and no tag holds. These commits have tips: the unpushed commits
// that no other unpushed commit has as a parent, in the order of their IDs. With changes, the kept commit has every file that is not
// ignored, built in a temporary index, and HEAD and then each other tip as its parents. Its author, committer, and dates come from
// HEAD, so the same work gives the same commit in each pass. Without changes, a tip that a kept branch holds is kept already: one new
// tip is the kept commit, and more new tips get a new commit with HEAD's files and the new tips as its parents. It writes no ref, no
// index, and no file of the worktree.
export async function keptCommit(directory: string, issue: number, branch?: string): Promise<string | null> {
  const reason = `Cannot read the work of the worktree ${directory}`;
  const changed = await run(directory, ["status", "--porcelain"], reason);
  const head = await git(directory, ["rev-parse", "--verify", "HEAD^{commit}"], reason);
  const local = branch === undefined ? "" : await run(directory, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`], reason);
  const logged = (await run(directory, ["reflog", "show", "--format=%H", "HEAD"], reason)).split("\n");
  const candidates = [...new Set([head, ...logged, local].filter((commit) => commit !== ""))];
  const unpushed = (await run(directory, ["rev-list", "--parents", ...candidates, "--not", "--remotes", "--tags"], reason))
    .split("\n").filter((line) => line !== "").map((line) => line.split(" "));
  const parents = new Set(unpushed.flatMap(([, ...rest]) => rest));
  const tips = unpushed.map(([commit]) => commit).filter((commit) => !parents.has(commit)).sort();
  const message = `chore: keep the work of an earlier agent of issue #${issue}`;
  const date = `@${await git(directory, ["log", "-1", "--format=%ct", head], reason)} +0000`;
  const identity = {
    GIT_AUTHOR_NAME: "YADA", GIT_AUTHOR_EMAIL: "yada@localhost", GIT_COMMITTER_NAME: "YADA", GIT_COMMITTER_EMAIL: "yada@localhost", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
  };
  if (changed === "") {
    const fresh: string[] = [];
    for (const tip of tips) {
      if (await run(directory, ["for-each-ref", "--count=1", "--contains", tip, "--format=%(refname)", "refs/heads/yada/kept"], reason) === "") fresh.push(tip);
    }
    if (fresh.length <= 1) return fresh[0] ?? null;
    return git(directory, ["commit-tree", `${head}^{tree}`, ...fresh.flatMap((tip) => ["-p", tip]), "-m", message], reason, { ...process.env, ...identity });
  }
  const index = await mkdtemp(join(tmpdir(), "yada-kept-"));
  try {
    const env = { ...process.env, ...identity, GIT_INDEX_FILE: join(index, "index") };
    await run(directory, ["read-tree", head], reason, env);
    await run(directory, ["add", "--all"], reason, env);
    const tree = await git(directory, ["write-tree"], reason, env);
    const others = tips.filter((tip) => tip !== head).flatMap((tip) => ["-p", tip]);
    return await git(directory, ["commit-tree", tree, "-p", head, ...others, "-m", message], reason, env);
  } finally {
    await rm(index, { recursive: true, force: true });
  }
}

// The kept branches of the issue in the checkout, in the order of their names.
export async function keptBranches(checkout: string, issue: number): Promise<string[]> {
  const output = await run(checkout, ["for-each-ref", "--format=%(refname:lstrip=2)", "--sort=refname", `refs/heads/yada/kept/issue-${issue}-*`],
    `Cannot list the kept branches of issue #${issue} in ${checkout}`);
  return output.split("\n").filter((line) => line !== "");
}

// Pushes the local branch to the same branch on origin. A repeat after a push changes nothing.
export async function pushBranch(checkout: string, branch: string): Promise<void> {
  await run(checkout, ["push", "--quiet", "origin", `refs/heads/${branch}:refs/heads/${branch}`], `Cannot push ${branch} from ${checkout} to origin`);
}

// Puts the kept commit on the branch, then removes the worktree's uncommitted changes, also its untracked files, but not its ignored
// files. HEAD does not move. A repeat with the same commit changes nothing.
export async function keepWork(directory: string, commit: string, branch: string): Promise<void> {
  const reason = `Cannot keep the work of the worktree ${directory} on ${branch}`;
  await run(directory, ["update-ref", `refs/heads/${branch}`, commit], reason);
  await run(directory, ["reset", "--quiet", "--hard"], reason);
  await run(directory, ["clean", "--quiet", "-ffd"], reason);
}

// Puts the worktree on the commit so that its next agent starts there: on the local branch, which this sets to the commit, or detached
// without a branch or when another worktree has the branch, which git does not let two worktrees have. Only a clean worktree is
// switched: keepWork cleans it.
export async function checkoutCommit(directory: string, commit: string, branch?: string): Promise<void> {
  const reason = `Cannot check out ${branch === undefined ? commit : `${branch} at ${commit}`} in ${directory}`;
  let target = ["--detach", commit];
  if (branch !== undefined) {
    const own = await realpath(await git(directory, ["rev-parse", "--show-toplevel"], reason));
    const listed = (await run(directory, ["worktree", "list", "--porcelain"], reason)).split("\n\n").map((entry) => entry.split("\n"));
    const elsewhere = listed.some((lines) => lines.includes(`branch refs/heads/${branch}`) && lines[0] !== `worktree ${own}`);
    if (!elsewhere) target = ["-B", branch, commit];
  }
  await run(directory, ["checkout", "--quiet", ...target], reason);
}

// Writes a file of the agent's own at path, relative to the worktree, such as its Claude Code settings (Book chapter 17, "The Bash
// guard"). Before the write it adds /<path> to the repository's info/exclude, once, so that git status, the kept work, and every
// commit leave the file out. A path that the repository tracks is not written: the install fails with the reason. A repeat writes the
// same file and adds no line.
export async function installWorktreeFile(directory: string, path: string, contents: string): Promise<void> {
  const reason = `Cannot install ${path} in the worktree ${directory}`;
  if (await run(directory, ["ls-files", "--", path], reason) !== "") throw new Error(`${reason}: the repository tracks it.`);
  const exclude = await git(directory, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], reason);
  const pattern = `/${path}`;
  const text = await readFile(exclude, "utf8").catch(() => "");
  if (!text.split("\n").includes(pattern)) {
    await mkdir(dirname(exclude), { recursive: true });
    await appendFile(exclude, `${text === "" || text.endsWith("\n") ? "" : "\n"}${pattern}\n`);
  }
  await mkdir(dirname(join(directory, path)), { recursive: true });
  await writeFile(join(directory, path), contents);
}

// The trimmed output of one git command in the checkout, or a failure with the reason and git's first error line.
async function git(checkout: string, args: readonly string[], reason: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const output = await run(checkout, args, reason, env);
  if (output === "") throw new Error(`${reason}: git gave no output.`);
  return output;
}

// The trimmed output of one git command, which may be empty, or a failure with the reason and git's first error line.
function run(checkout: string, args: readonly string[], reason: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolved, rejected) => {
    execFile("git", ["-C", checkout, ...args], { encoding: "utf8", ...env ? { env } : {} }, (error, stdout, stderr) => {
      if (error) rejected(new Error(`${reason}: ${stderr.trim().split("\n")[0] || error.message}`));
      else resolved(stdout.trim());
    });
  });
}
