import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The configuration example of Book chapter 3 against the neutral configuration (#21 plan C-A): compared as parsed values, with one
// problem for each differing leaf.
const chapterPath = "book/3-current-state.md";
const configPath = "projects/example/config.json";

function exampleBlock(chapter: string): { block: string } | { problem: string } {
  const lines = chapter.split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === "## Configuration");
  if (start === -1) return { problem: `${chapterPath} has no "## Configuration" section.` };
  let fence: { marker: string; json: boolean; body: string[] } | undefined;
  for (const line of lines.slice(start + 1)) {
    if (fence === undefined) {
      if (line.startsWith("## ")) break;
      const opening = /^(`{3,}|~{3,})(.*)$/.exec(line);
      if (opening !== null) fence = { marker: opening[1], json: opening[2].trim() === "json", body: [] };
    } else if (line.startsWith(fence.marker[0].repeat(fence.marker.length)) && line.trim().replace(/^[`~]+/, "") === "") {
      if (fence.json) return { block: fence.body.join("\n") };
      fence = undefined;
    } else {
      fence.body.push(line);
    }
  }
  return { problem: `${chapterPath} has no json block in its "## Configuration" section.` };
}

function parsed(text: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

const missing = Symbol("missing");
type Value = unknown | typeof missing;

function kind(value: Value): "missing" | "array" | "object" | "scalar" {
  if (value === missing) return "missing";
  if (Array.isArray(value)) return "array";
  return typeof value === "object" && value !== null ? "object" : "scalar";
}

function differences(path: string, example: Value, config: Value): string[] {
  const kinds = [kind(example), kind(config)];
  if (kinds[0] === kinds[1] && kinds[0] === "array") {
    const [left, right] = [example as unknown[], config as unknown[]];
    return Array.from({ length: Math.max(left.length, right.length) }, (_, index) =>
      differences(`${path}[${index}]`, index < left.length ? left[index] : missing, index < right.length ? right[index] : missing),
    ).flat();
  }
  if (kinds[0] === kinds[1] && kinds[0] === "object") {
    const [left, right] = [example as Record<string, unknown>, config as Record<string, unknown>];
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
    return keys.flatMap((key) =>
      differences(path === "" ? key : `${path}.${key}`, Object.hasOwn(left, key) ? left[key] : missing, Object.hasOwn(right, key) ? right[key] : missing),
    );
  }
  if (kinds[0] === "scalar" && kinds[1] === "scalar" && example === config) return [];
  const shown = (value: Value) => (value === missing ? "nothing" : JSON.stringify(value));
  return [`${path === "" ? "(root)" : path}: ${chapterPath} has ${shown(example)}, ${configPath} has ${shown(config)}.`];
}

export function configExampleProblems(chapter: string, config: string): string[] {
  const block = exampleBlock(chapter);
  if ("problem" in block) return [block.problem];
  const example = parsed(block.block);
  if ("error" in example) return [`${chapterPath} has a json block in "## Configuration" that is not valid JSON: ${example.error}.`];
  const actual = parsed(config);
  if ("error" in actual) return [`${configPath} is not valid JSON: ${actual.error}.`];
  return differences("", example.value, actual.value);
}

function chapterWith(example: string): string {
  return ["# Current state", "", "## Configuration", "", "For example:", "", "```json", example, "```", "", "## Tests", ""].join("\n");
}

const config = JSON.stringify(
  {
    github: { repository: "example/widget", project: 2 },
    admitters: ["demo-agent", "other"],
    dispatch: {
      roles: { Product: { provider: "claude", modeId: "auto" }, Documenter: { provider: "claude", modeId: "auto" } },
      capacity: 3,
    },
  },
  null,
  2,
);

function exampleWith(change: (value: any) => void): string {
  const value = JSON.parse(config);
  change(value);
  return JSON.stringify(value, null, 2);
}

test("an example equal to the configuration gives no problem", () => {
  assert.deepEqual(configExampleProblems(chapterWith(config), config), []);
});

test("a different value names the path, both files, and both values (AC-2)", () => {
  const four = exampleWith((value) => (value.dispatch.capacity = 4));
  assert.deepEqual(configExampleProblems(chapterWith(config), four), [
    "dispatch.capacity: book/3-current-state.md has 3, projects/example/config.json has 4.",
  ]);
});

test("key order and whitespace do not matter (AC-3)", () => {
  const reordered = `{"dispatch": {"capacity": 3, "roles": {"Documenter": {"modeId": "auto", "provider": "claude"},
    "Product": {"modeId": "auto", "provider": "claude"}}}, "admitters": ["demo-agent", "other"],
    "github": {"project": 2, "repository": "example/widget"}}`;
  assert.deepEqual(configExampleProblems(chapterWith(reordered), config), []);
});

test("array order matters (R-2)", () => {
  const swapped = exampleWith((value) => value.admitters.reverse());
  assert.deepEqual(configExampleProblems(chapterWith(swapped), config), [
    'admitters[0]: book/3-current-state.md has "other", projects/example/config.json has "demo-agent".',
    'admitters[1]: book/3-current-state.md has "demo-agent", projects/example/config.json has "other".',
  ]);
});

test("value types matter (R-2)", () => {
  const text = exampleWith((value) => (value.dispatch.capacity = "3"));
  assert.deepEqual(configExampleProblems(chapterWith(text), config), [
    'dispatch.capacity: book/3-current-state.md has "3", projects/example/config.json has 3.',
  ]);
});

test("an entry only the configuration has is shown as nothing in the example (AC-4)", () => {
  const withoutDocumenter = exampleWith((value) => delete value.dispatch.roles.Documenter);
  assert.deepEqual(configExampleProblems(chapterWith(withoutDocumenter), config), [
    'dispatch.roles.Documenter: book/3-current-state.md has nothing, projects/example/config.json has {"provider":"claude","modeId":"auto"}.',
  ]);
});

test("an entry only the example has and a missing array element are differences at their paths", () => {
  const text = exampleWith((value) => {
    value.owner = "someone";
    value.admitters.pop();
  });
  assert.deepEqual(configExampleProblems(chapterWith(text), config), [
    'admitters[1]: book/3-current-state.md has nothing, projects/example/config.json has "other".',
    'owner: book/3-current-state.md has "someone", projects/example/config.json has nothing.',
  ]);
});

test("values of different types at one path are one difference", () => {
  const text = exampleWith((value) => (value.github = ["example/widget", 2]));
  assert.deepEqual(configExampleProblems(chapterWith(text), config), [
    'github: book/3-current-state.md has ["example/widget",2], projects/example/config.json has {"repository":"example/widget","project":2}.',
  ]);
});

test("the example is the first json block of the section, and fenced headings do not end the section (R-1)", () => {
  const chapter = [
    "## Configuration",
    "```sh",
    "## not a heading",
    "```",
    "```json",
    config,
    "```",
    "```json",
    "{}",
    "```",
    "## Tests",
  ].join("\n");
  assert.deepEqual(configExampleProblems(chapter, config), []);
});

test("a chapter without the section names it (AC-5)", () => {
  assert.deepEqual(configExampleProblems(`# Current state\n\n## Tests\n\n\`\`\`json\n${config}\n\`\`\`\n`, config), [
    'book/3-current-state.md has no "## Configuration" section.',
  ]);
});

test("a section without a json block names it, also when a json block follows the next heading (AC-5)", () => {
  const chapter = `## Configuration\n\n\`\`\`sh\nnpm start\n\`\`\`\n\n## Tests\n\n\`\`\`json\n${config}\n\`\`\`\n`;
  assert.deepEqual(configExampleProblems(chapter, config), [
    'book/3-current-state.md has no json block in its "## Configuration" section.',
  ]);
});

test("an example that is not valid JSON names the parser message (AC-5)", () => {
  const parserMessage = parsed("{ capacity: 3 }") as { error: string };
  assert.deepEqual(configExampleProblems(chapterWith("{ capacity: 3 }"), config), [
    `book/3-current-state.md has a json block in "## Configuration" that is not valid JSON: ${parserMessage.error}.`,
  ]);
});

test("a configuration that is not valid JSON names the parser message (AC-5)", () => {
  const parserMessage = parsed("{") as { error: string };
  assert.deepEqual(configExampleProblems(chapterWith(config), "{"), [`projects/example/config.json is not valid JSON: ${parserMessage.error}.`]);
});

test("the configuration example in Book chapter 3 equals projects/example/config.json (AC-1)", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const chapter = readFileSync(`${root}${chapterPath}`, "utf8");
  const actual = readFileSync(`${root}${configPath}`, "utf8");
  assert.deepEqual(configExampleProblems(chapter, actual), []);
});
