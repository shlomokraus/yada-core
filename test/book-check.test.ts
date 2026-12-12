import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// The pure Book check (#17 plan C-9): BK-1 book-coverage, BK-2 book-code-links, and BK-3 book-links, and its command.
const load = () => import("../src/book-check.ts");

// A small repository tree: its tracked paths and the text of its Markdown files.
const tree = (markdown: Record<string, string>, others: string[] = []) => ({
  paths: [...Object.keys(markdown), ...others].sort(), markdown,
});
const book = {
  "book/README.md": "# The Book\n\n1. [Delivery](12-delivery.md): the delivery.\n",
  "book/12-delivery.md": [
    "# 12. Delivery", "", "[src/delivery.ts](../src/delivery.ts) holds the walk. See [the walk](#the-walk) and [FLOW](../FLOW.md#2-main-flow).", "",
    "## The walk", "", "[`continueDelivery`](../src/chain.ts) and [package.json](../package.json).", "", "## The walk", "",
    "[prompts](../prompts/README.md), [prompts/worker.md](../prompts/worker.md), [test](../test/delivery.test.ts#L1), [config](../projects/yada/config.json).", "",
  ].join("\n"),
  "FLOW.md": "# Flow\n\n## 2. Main flow\n\nText.\n",
  "prompts/README.md": "# Prompts\n",
  "prompts/worker.md": "# Worker\n",
};
const code = ["src/delivery.ts", "src/chain.ts", "package.json", "test/delivery.test.ts", "projects/yada/config.json", "README.md"];

test("headings get GitHub's anchors: lowercase, punctuation removed, spaces as hyphens, code and link text kept, and repeats numbered", async () => {
  const { headingAnchors } = await load();
  assert.deepEqual(headingAnchors([
    "# 12. Delivery", "## Design principle: restart at any point", "### C-9 Book check (owner T-5)", "## `dispatch.delivery` settings",
    "## The [walk](x.md) again ##", "```", "## Not a heading", "```", "## The walk again", "#Not a heading", "    ## Indented code",
  ].join("\n")), ["12-delivery", "design-principle-restart-at-any-point", "c-9-book-check-owner-t-5", "dispatchdelivery-settings", "the-walk-again", "the-walk-again-1"]);
});

test("book-links passes when every relative link of the Book resolves to a file or a directory, and each anchor to a heading (BK-3)", async () => {
  const { bookLinks } = await load();
  assert.deepEqual(bookLinks(tree(book, code)), { name: "book-links", passed: true, problems: [] });
  // External links, autolinks, links in code, and links outside the Book are not checked.
  const ignored = tree({
    "book/README.md": "[site](https://example.com/x.md) <https://example.com> [mail](mailto:a@b.c) `[x](missing.md)`\n\n```\n[y](missing.md)\n```\n",
    "FLOW.md": "[z](missing.md)\n",
  });
  assert.deepEqual(bookLinks(ignored).problems, []);
  // A link to a directory resolves when a tracked file is under it.
  assert.deepEqual(bookLinks(tree({ "book/README.md": "[prompts](../prompts/) [title](../prompts/README.md \"Prompts\")\n", "prompts/README.md": "# P\n" })).problems, []);
});

test("book-links fails for a link to a missing file and for an anchor without its heading in a Markdown file (BK-3, AC-30)", async () => {
  const { bookLinks } = await load();
  const broken = tree({
    "book/README.md": "[gone](12-gone.md) and [walk](12-delivery.md#the-run) and [self](#nowhere) and [code](../src/delivery.ts#L3) and [up](../../outside.md)\n",
    "book/12-delivery.md": "# 12. Delivery\n\n## The walk\n",
  }, ["src/delivery.ts"]);
  assert.deepEqual(bookLinks(broken), {
    name: "book-links", passed: false, problems: [
      "book/README.md links to 12-gone.md: book/12-gone.md does not exist.",
      "book/README.md links to 12-delivery.md#the-run: book/12-delivery.md has no heading #the-run.",
      "book/README.md links to #nowhere: book/README.md has no heading #nowhere.",
      "book/README.md links to ../../outside.md: it leaves the repository.",
    ],
  });
});

test("book-code-links passes when every tracked file under src/, test/, projects/, and prompts/, and package.json, is linked from a Book chapter (BK-2)", async () => {
  const { bookCodeLinks } = await load();
  assert.deepEqual(bookCodeLinks(tree(book, code)), { name: "book-code-links", passed: true, problems: [] });
});

test("book-code-links fails for an unlinked prompts/ file, and a link from outside the Book does not count (BK-2, AC-30)", async () => {
  const { bookCodeLinks } = await load();
  const unlinked = tree({ ...book, "prompts/documenter.md": "# Documenter\n", "FLOW.md": "[documenter](prompts/documenter.md) [src/new.ts](src/new.ts)\n" },
    [...code, "src/new.ts", "test/fixtures/x.json", "README.md", ".gitignore"]);
  assert.deepEqual(bookCodeLinks(unlinked), {
    name: "book-code-links", passed: false, problems: [
      "prompts/documenter.md is not linked from the Book.", "src/new.ts is not linked from the Book.", "test/fixtures/x.json is not linked from the Book.",
    ],
  });
  assert.deepEqual(bookCodeLinks(tree({ "book/README.md": "# Book\n" }, ["package.json"])).problems, ["package.json is not linked from the Book."]);
});

// An impact list as the Documenter publishes it.
const impact = (...rows: string[]) => ["## Impact", "", "| Path | Disposition | Book section or reason |", "| --- | --- | --- |", ...rows, "", "Checks follow."].join("\n");

test("book-coverage passes when every changed path outside book/ has an impact row with its disposition (BK-1)", async () => {
  const { bookCoverage } = await load();
  const list = impact(
    "| `src/delivery.ts` | updated | [The walk](book/12-delivery.md#the-walk) |",
    "| src/chain.ts | already current | [Delivery](book/12-delivery.md) |",
    "| `package.json` | `no Book impact` | Only the version changed. |",
  );
  assert.deepEqual(bookCoverage(tree(book, code), ["book/12-delivery.md", "package.json", "src/chain.ts", "src/delivery.ts"], list), {
    name: "book-coverage", passed: true, problems: [],
  });
  // Nothing outside book/ changed: no row is needed.
  assert.deepEqual(bookCoverage(tree(book, code), ["book/README.md"], impact()).problems, []);
});

test("book-coverage fails for a changed src/ file that the impact list lacks, and for each row that does not hold (BK-1, AC-30)", async () => {
  const { bookCoverage } = await load();
  const list = impact(
    "| src/chain.ts | updated | The chain section. |",
    "| package.json | changed | [Delivery](book/12-delivery.md) |",
    "| test/delivery.test.ts | already current | [Gone](book/13-gone.md) |",
    "| projects/yada/config.json | already current | [Run](book/12-delivery.md#the-run) |",
    "| README.md | no Book impact |  |",
  );
  const changed = ["README.md", "package.json", "projects/yada/config.json", "src/chain.ts", "src/delivery.ts", "test/delivery.test.ts"];
  assert.deepEqual(bookCoverage(tree(book, code), changed, list), {
    name: "book-coverage", passed: false, problems: [
      "The impact row of src/chain.ts (updated) names no existing Book section.",
      "The impact row of package.json has the disposition changed, not updated, already current, or no Book impact.",
      "The impact row of test/delivery.test.ts (already current) names no existing Book section.",
      "The impact row of projects/yada/config.json (already current) names no existing Book section.",
      "The impact row of README.md (no Book impact) gives no reason.",
      "src/delivery.ts changed and is not in the impact list.",
    ],
  });
  assert.deepEqual(bookCoverage(tree(book, code), ["src/chain.ts"], "No table here.").problems, [
    "The impact list has no table with the header | Path | Disposition | Book section or reason |.",
  ]);
  assert.deepEqual(bookCoverage(tree(book, code), ["src/chain.ts"], null).problems, ["No impact list was given."]);
});

test("the report names each check with passed or failed, and the problems of a failed check below it", async () => {
  const { bookCheck, bookCheckReport } = await load();
  const results = bookCheck(tree({ ...book, "book/README.md": "[gone](gone.md)\n" }, code), ["src/chain.ts"], impact("| src/chain.ts | already current | [Delivery](book/12-delivery.md) |"));
  assert.deepEqual(results.map(({ name, passed }) => [name, passed]), [["book-coverage", true], ["book-code-links", true], ["book-links", false]]);
  assert.equal(bookCheckReport(results), "book-coverage: passed\nbook-code-links: passed\nbook-links: failed\n- book/README.md links to gone.md: book/gone.md does not exist.\n");
});

// A repository with a base commit and a head commit, and the command run in it.
const command = fileURLToPath(new URL("../src/book-check-cli.ts", import.meta.url));
const identity = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };
async function repository(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "yada-book-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", env: { ...process.env, ...identity } }).trim();
  const write = async (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(join(directory, path), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "commit");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { directory, write };
}
const check = (directory: string, args: string[]) => spawnSync(process.execPath, [command, ...args], { cwd: directory, encoding: "utf8" });

test("npm run book:check -- <base> <impact file> checks HEAD against the base commit and exits with status 0 only when all three pass", async (t) => {
  const { directory, write } = await repository(t);
  const base = await write({ "book/README.md": "# Book\n\n[src/a.ts](../src/a.ts)\n", "src/a.ts": "a\n", "FLOW.md": "# Flow\n" });
  await write({ "book/README.md": "# Book\n\n[src/a.ts](../src/a.ts) [src/b.ts](../src/b.ts)\n\n## B\n", "src/b.ts": "b\n", "FLOW.md": "# Flow, changed\n" });
  const list = join(directory, "..", `${directory.split("/").at(-1)}-impact.md`);
  t.after(() => rm(list, { force: true }));
  await writeFile(list, impact("| src/b.ts | updated | [B](book/README.md#b) |", "| FLOW.md | no Book impact | A title only. |"));
  const passed = check(directory, [base, list]);
  assert.equal(passed.stdout, "book-coverage: passed\nbook-code-links: passed\nbook-links: passed\n");
  assert.equal(passed.status, 0, passed.stderr);
  // An uncommitted change does not count: the command checks HEAD.
  await writeFile(join(directory, "src/c.ts"), "c\n");
  await writeFile(list, impact("| src/b.ts | updated | [B](book/README.md#b) |"));
  const failed = check(directory, [base, list]);
  assert.equal(failed.stdout, "book-coverage: failed\n- FLOW.md changed and is not in the impact list.\nbook-code-links: passed\nbook-links: passed\n");
  assert.equal(failed.status, 1);
  const missing = check(directory, [base, join(directory, "missing.md")]);
  assert.ok(missing.stdout.startsWith(`book-coverage: failed\n- Cannot read the impact list ${join(directory, "missing.md")}.\n`), missing.stdout);
  assert.equal(missing.status, 1);
  for (const args of [[], [base], [base, list, "extra"]]) {
    const usage = check(directory, args);
    assert.equal(usage.stderr, "Usage: npm run book:check -- <base commit> <impact list file>\n");
    assert.equal(usage.status, 1);
  }
  const unknown = check(directory, ["f".repeat(40), list]);
  assert.match(unknown.stderr, /^Cannot read the change from f{40} to HEAD: /);
  assert.equal(unknown.status, 1);
});

test("a pack Book indexes its own files and checks its links without a shared Book edit", async () => {
  const { bookCodeLinks, bookLinks } = await import("../src/book-check.ts");
  const chapter = "projects/one/book/README.md";
  const file = "projects/one/config.json";
  const local = { paths: [chapter, file], markdown: { [chapter]: "[Policy](../config.json)" } };
  assert.deepEqual(bookCodeLinks(local).problems, []);
  assert.deepEqual(bookLinks(local).problems, []);
  assert.deepEqual(bookCodeLinks({ ...local, markdown: { [chapter]: "" } }).problems, [`${file} is not linked from the Book.`]);
  assert.deepEqual(bookLinks({ ...local, markdown: { [chapter]: "[Missing](lost.md)" } }).problems,
    [`${chapter} links to lost.md: projects/one/book/lost.md does not exist.`]);
});

test("an optional project's chapter cannot supply missing core or other project coverage", async () => {
  const { bookCodeLinks } = await import("../src/book-check.ts");
  const chapter = "projects/one/book/README.md";
  const paths = [chapter, "projects/one/config.json", "src/state.ts", "projects/two/config.json"];
  const markdown = { [chapter]: "[local](../config.json) [core](../../../src/state.ts) [other](../../two/config.json)" };
  assert.deepEqual(bookCodeLinks({ paths, markdown }).problems, paths.slice(2).map(path => `${path} is not linked from the Book.`));
});

test("a project Book has an entry page and links its other chapters; edits still require impact rows", async () => {
  const { bookCodeLinks, bookCoverage, impactHeader } = await import("../src/book-check.ts");
  const index = "projects/one/book/README.md";
  const page = "projects/one/book/notes.md";
  const tree = { paths: [index, page], markdown: { [index]: "", [page]: "# Notes" } };
  assert.deepEqual(bookCodeLinks(tree).problems, [`${page} is not linked from the Book.`]);
  tree.markdown[index] = "[Notes](notes.md)";
  assert.deepEqual(bookCodeLinks(tree).problems, []);
  assert.deepEqual(bookCoverage(tree, [page], `${impactHeader}\n| --- | --- | --- |`).problems, [`${page} changed and is not in the impact list.`]);
});
