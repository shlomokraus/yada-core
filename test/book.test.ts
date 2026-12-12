import assert from "node:assert/strict";
import test from "node:test";
import { workingTree } from "./book-tree.ts";

test("the Book links every file under src/, test/, projects/, and prompts/, and package.json (BK-2)", async () => {
  const { bookCodeLinks } = await import("../src/book-check.ts");
  assert.deepEqual(bookCodeLinks(workingTree()), { name: "book-code-links", passed: true, problems: [] });
});

test("every relative link in the Book resolves to a file, and every heading anchor to a heading (BK-3)", async () => {
  const { bookLinks } = await import("../src/book-check.ts");
  assert.deepEqual(bookLinks(workingTree()), { name: "book-links", passed: true, problems: [] });
});

// Branch names (Book chapter 17): no Book page names a `codex/` branch. The test runs here, so that the prose checks of a prose-only
// change run it (#139 AR-001).
test("no Book page names a codex/ branch", () => {
  const { markdown } = workingTree();
  const pages = Object.keys(markdown).filter((path) => path.startsWith("book/") || /^projects\/[^/]+\/book\//.test(path));
  assert.ok(pages.includes("book/README.md"));
  for (const path of pages) assert.doesNotMatch(markdown[path], /(?<![.\w])codex\//, path);
});
