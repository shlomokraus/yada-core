import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The timeline reads that YADA has (Book chapter 2, "Design principles"): each `itemTypes:` selection in src/*.ts, by its file and its
// item types, with the number of selections and its ID. Only the written exceptions E-1 and E-2 are left (#330 plan, ST-4). A new
// selection fails this test until the list holds it.
const allowed: readonly Readonly<{ id: string; file: string; types: string; count: number }>[] = [
  { id: "E-2", file: "src/github.ts", types: "LABELED_EVENT, UNLABELED_EVENT", count: 2 },
  { id: "E-1", file: "src/github.ts", types: "CROSS_REFERENCED_EVENT", count: 3 },
];

const src = fileURLToPath(new URL("../src/", import.meta.url));

// Each itemTypes selection of the source text, by its file and item types, with its count.
function selections(files: Readonly<Record<string, string>>): Record<string, number> {
  const found: Record<string, number> = {};
  for (const [file, text] of Object.entries(files)) {
    for (const match of text.matchAll(/itemTypes:\s*\[([^\]]*)\]/g)) {
      const key = `${file}: ${match[1].split(",").map((type) => type.trim()).join(", ")}`;
      found[key] = (found[key] ?? 0) + 1;
    }
  }
  return found;
}

test("each timeline read in src/*.ts is on the list of state reads, with its count, and the list names no read that src/ does not have", () => {
  const files = Object.fromEntries(readdirSync(src).filter((name) => name.endsWith(".ts")).sort()
    .map((name) => [`src/${name}`, readFileSync(`${src}${name}`, "utf8")]));
  assert.deepEqual(selections(files), Object.fromEntries(allowed.map(({ file, types, count }) => [`${file}: ${types}`, count])));
});

test("the scan finds a new selection, a second one, and one in another file", () => {
  assert.deepEqual(selections({
    "src/a.ts": "timelineItems(itemTypes: [CLOSED_EVENT], first: 1) timelineItems(itemTypes: [ CLOSED_EVENT ], last: 1)",
    "src/b.ts": "x: timelineItems(itemTypes: [LABELED_EVENT,UNLABELED_EVENT], first: 1)",
    "src/c.ts": "no reads",
  }), { "src/a.ts: CLOSED_EVENT": 2, "src/b.ts: LABELED_EVENT, UNLABELED_EVENT": 1 });
});
