import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The prompts README check (#21 plan C-B): every prompt file under prompts/ is linked from prompts/README.md, and every link
// from the README to a path inside prompts/ has a file.
const readmePath = "prompts/README.md";

function readmeLinkTargets(readme: string): string[] {
  const prose: string[] = [];
  let fence: string | null = null;
  for (const line of readme.split("\n")) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    prose.push(line.replace(/(`+)[^`]*?\1/g, ""));
  }
  const text = prose.join("\n");
  const inline = [...text.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((match) => ({ index: match.index, target: match[1] }));
  const definitions = [...text.matchAll(/^ {0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/gm)].map((match) => ({ index: match.index, target: match[1] }));
  return [...inline, ...definitions].sort((a, b) => a.index - b.index).map(({ target }) => target);
}

function promptPath(target: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return null;
  const withoutAnchor = target.split("#")[0];
  if (withoutAnchor === "") return null;
  let decoded = withoutAnchor;
  try {
    decoded = decodeURIComponent(withoutAnchor);
  } catch {
    // A malformed escape stays as written.
  }
  const path = decoded.startsWith("/") ? posix.normalize(decoded.slice(1)) : posix.normalize(`prompts/${decoded}`);
  return path.startsWith("prompts/") ? path : null;
}

export function promptsProblems(files: readonly string[], readme: string): string[] {
  const existing = new Set(files);
  const links = readmeLinkTargets(readme).flatMap((target) => {
    const path = promptPath(target);
    return path === null ? [] : [{ target, path }];
  });
  const linked = new Set(links.map(({ path }) => path));
  const unlinked = files
    .filter((file) => file.endsWith(".md") && file !== readmePath && !linked.has(file))
    .sort()
    .map((file) => `${file} is not linked from ${readmePath}.`);
  const missing = links
    .filter(({ path }) => !existing.has(path))
    .map(({ target, path }) => `${readmePath} links to ${target}, but ${path} does not exist.`);
  return [...unlinked, ...new Set(missing)];
}

const baseFiles = ["prompts/README.md", "prompts/architect.md", "prompts/common.md", "prompts/fixer.md"];
const baseReadme = "# Role prompts\n\nUse [Common](common.md) plus [Architect](architect.md) or [Fixer](fixer.md).\n";

test("promptsProblems: every prompt file linked and every link with a file gives no problem", () => {
  assert.deepEqual(promptsProblems(baseFiles, baseReadme), []);
});

test("promptsProblems: a new prompt file without a link is named (AC-7)", () => {
  assert.deepEqual(promptsProblems([...baseFiles, "prompts/tester.md"], baseReadme), [
    "prompts/tester.md is not linked from prompts/README.md.",
  ]);
});

test("promptsProblems: a renamed prompt gives the unlinked file and then the link without a file, in one list (AC-8, R-9)", () => {
  const renamed = baseFiles.map((file) => (file === "prompts/fixer.md" ? "prompts/fix.md" : file));
  assert.deepEqual(promptsProblems(renamed, baseReadme), [
    "prompts/fix.md is not linked from prompts/README.md.",
    "prompts/README.md links to fixer.md, but prompts/fixer.md does not exist.",
  ]);
});

test("promptsProblems: unlinked files are sorted by path, and missing links follow in README order without repeats", () => {
  const readme = "[Zeta](zeta.md), [Alpha](alpha.md), [Zeta again](zeta.md).\n";
  assert.deepEqual(promptsProblems(["prompts/README.md", "prompts/b.md", "prompts/a.md"], readme), [
    "prompts/a.md is not linked from prompts/README.md.",
    "prompts/b.md is not linked from prompts/README.md.",
    "prompts/README.md links to zeta.md, but prompts/zeta.md does not exist.",
    "prompts/README.md links to alpha.md, but prompts/alpha.md does not exist.",
  ]);
});

test("promptsProblems: links outside prompts/ and external URLs are not prompt links, and an anchor still names its file (AC-9)", () => {
  const readme = `${baseReadme}\nSee [chapter 12](../book/12-delivery.md), [source](https://github.com/example-org/widget-app/blob/x/a.yml),
[mail](mailto:someone@example.com), [proto](//example.com/x.md), and [this file](#files).\n`;
  assert.deepEqual(promptsProblems(baseFiles, readme), []);
  const anchored = "[Common](common.md#files), [Architect](./architect.md), [Fixer](sub/../fixer.md)\n";
  assert.deepEqual(promptsProblems(baseFiles, anchored), []);
});

test("promptsProblems: a link in a code span or a fenced block does not count (A-2)", () => {
  const readme = `${baseReadme}\nNot a link: \`[Tester](tester.md)\`.\n\n\`\`\`markdown\n[Tester](tester.md)\n[Gone](gone.md)\n\`\`\`\n`;
  assert.deepEqual(promptsProblems([...baseFiles, "prompts/tester.md"], readme), [
    "prompts/tester.md is not linked from prompts/README.md.",
  ]);
});

test("promptsProblems: images and reference definitions are links", () => {
  const readme = `${baseReadme}\n![Diagram](diagram.png) and [Tester][t].\n\n[t]: tester.md "The tester"\n`;
  assert.deepEqual(promptsProblems([...baseFiles, "prompts/tester.md", "prompts/diagram.png"], readme), []);
  assert.deepEqual(promptsProblems([...baseFiles, "prompts/tester.md"], readme), [
    "prompts/README.md links to diagram.png, but prompts/diagram.png does not exist.",
  ]);
});

test("promptsProblems: prompt files in subdirectories count, README.md needs no link, and other files need none (R-5, A-1, A-3)", () => {
  const files = [...baseFiles, "prompts/sub/x.md", "prompts/notes.txt"];
  assert.deepEqual(promptsProblems(files, baseReadme), ["prompts/sub/x.md is not linked from prompts/README.md."]);
  assert.deepEqual(promptsProblems(files, `${baseReadme}\n[X](sub/x.md)\n`), []);
  assert.deepEqual(promptsProblems(files, `${baseReadme}\n[X](sub%2Fx.md)\n`), []);
});

// The real check over this repository's prompts/, listed from the filesystem so that files git does not track yet count (R-10).
const root = fileURLToPath(new URL("..", import.meta.url));
function promptFiles(): string[] {
  const entries = readdirSync(`${root}prompts`, { recursive: true, encoding: "utf8" });
  return entries
    .map((entry) => `prompts/${entry.split("\\").join("/")}`)
    .filter((path) => statSync(`${root}${path}`).isFile())
    .sort();
}

test("prompts/README.md links every prompt file under prompts/, and every prompt link has a file", () => {
  assert.deepEqual(promptsProblems(promptFiles(), readFileSync(`${root}${readmePath}`, "utf8")), []);
});
