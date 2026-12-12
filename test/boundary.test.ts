import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The one-way rule between the layers of YADA (Book chapter 2, "Layers"): the core, the shared adapters, the project packs, and the
// tracked project policy. New project rules cannot leak into the core: a finding of test/boundary.ts that this list does not hold with its
// exact count fails the test, and so does an exception that applies but that the code does not have now. Each exception names the
// responsible role and the task that removes it. The module loads inside the tests, as it did while the tests were marked todo.
const boundary = () => import("./boundary.ts") as Promise<Record<string, any>>;

type ListedException = import("./boundary.ts").BoundaryException & Readonly<{ responsible: string; reason: string; removal: string }>;
const boundaryExceptions: readonly ListedException[] = [];

const root = fileURLToPath(new URL("..", import.meta.url));

// The files of the repository that git tracks or would add, by path. A checkout without projects/ has none of its files.
function repositoryFiles(): Record<string, string> {
  const listed = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "src", "projects", "prompts", "test"], { encoding: "utf8" })
    .split("\0").filter((path) => path !== "" && existsSync(`${root}${path}`));
  return Object.fromEntries([...new Set(listed)].sort().map((path) => [path, readFileSync(`${root}${path}`, "utf8")]));
}

test("the layer map: core and adapters under src/, and the reserved pack and policy paths, also of a pack that is not installed", async () => {
  const { layerOf } = await boundary();
  assert.deepEqual(layerOf("src/flow.ts"), { layer: "core" });
  assert.deepEqual(layerOf("src/startup.ts"), { layer: "core" });
  for (const path of ["src/github.ts", "src/paseo.ts", "src/cli.ts", "src/timer-cli.ts", "src/flow-runner.ts", "src/hook-runner.ts"]) {
    assert.deepEqual(layerOf(path), { layer: "adapter" }, path);
  }
  assert.deepEqual(layerOf("projects/one/hooks/announce.ts"), { layer: "pack", pack: "one" });
  assert.deepEqual(layerOf("prompts/projects/two/base.md"), { layer: "pack", pack: "two" });
  assert.deepEqual(layerOf("projects/one/config.json"), { layer: "policy", pack: "one" });
  assert.deepEqual(layerOf("projects/three/hooks/x.ts"), { layer: "pack", pack: "three" });
  assert.deepEqual(layerOf("test/one-announce.test.ts"), { layer: "test" });
  assert.deepEqual(layerOf("test/hooks.test.ts"), { layer: "test" });
  assert.deepEqual(layerOf("prompts/worker.md"), { layer: "other" });
});

test("a deliberately invalid sample import is rejected, with its rule, file, detail, and count", async () => {
  const { boundaryFindings } = await boundary();
  const tree = {
    "src/flow.ts": [
      `import { announce } from "../projects/one/hooks/announce.ts";`,
      `import { readFile } from "node:fs/promises";`,
      `import { read } from "./github.ts";`,
      `const answer = await fetch("https://example.test");`,
      `const at = Date.now();`,
      `const later = Date.now();`,
    ].join("\n"),
    "src/github.ts": `import { fixture } from "../test/hooks.test.ts";\nconst repository = "acme/one-app";\nexport const defaultProjects = ["one"];`,
    "src/timer-runner.ts": `const config = join(directory, "projects", "two", "config.json");`,
    "projects/one/hooks/announce.ts": [
      `import { flowStep } from "../../../src/flow.ts";`,
      `import { hookEvents } from "../../../src/startup.ts";`,
      `import { other } from "../../two/hooks/other.ts";`,
    ].join("\n"),
    "projects/two/hooks/other.ts": `export const other = 1;`,
    "test/hooks.test.ts": `import { announce } from "../projects/one/hooks/announce.ts";`,
    "test/one-announce.test.ts": `import { other } from "../projects/two/hooks/other.ts";`,
  };
  const key = (a: Record<string, unknown>) => `${a.file}\u0000${a.rule}\u0000${a.detail}`;
  assert.deepEqual(boundaryFindings(tree), [
    { rule: "core-pack-import", file: "src/flow.ts", detail: "imports projects/one/hooks/announce.ts", count: 1 },
    { rule: "core-adapter", file: "src/flow.ts", detail: "imports read from the adapter src/github.ts", count: 1 },
    { rule: "core-io", file: "src/flow.ts", detail: "imports node:fs/promises", count: 1 },
    { rule: "core-io", file: "src/flow.ts", detail: "uses fetch", count: 1 },
    { rule: "core-io", file: "src/flow.ts", detail: "uses Date.now", count: 2 },
    { rule: "core-pack-import", file: "src/github.ts", detail: "imports test/hooks.test.ts", count: 1 },
    { rule: "core-project-reference", file: "src/github.ts", detail: "selects the project one in defaultProjects", count: 1 },
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `names the folder of the project two in "projects", "two"`, count: 1 },
    { rule: "pack-import", file: "projects/one/hooks/announce.ts", detail: "imports src/flow.ts", count: 1 },
    { rule: "pack-import", file: "projects/one/hooks/announce.ts", detail: "imports values of the published contract src/startup.ts", count: 1 },
    { rule: "pack-import", file: "projects/one/hooks/announce.ts", detail: "imports projects/two/hooks/other.ts", count: 1 },
    { rule: "test-pack-scope", file: "test/hooks.test.ts", detail: "imports projects/one/hooks/announce.ts of the pack one", count: 1 },
    { rule: "test-pack-scope", file: "test/one-announce.test.ts", detail: "imports projects/two/hooks/other.ts of the pack two", count: 1 },
  ].sort((a, b) => key(a) < key(b) ? -1 : 1));
});

test("a sample pack that depends only on published contracts, node built-ins, and its own files passes", async () => {
  const { boundaryFindings } = await boundary();
  const tree = {
    "projects/one/config.json": `{ "dispatch": { "checkout": "/home/u/one", "hooks": [{ "name": "announce", "run": ["node", "projects/one/hooks/announce.ts"] }] } }`,
    "projects/one/hooks/announce.ts": [
      `import type { HookSettings } from "../../../src/startup.ts";`,
      `import { readFile } from "node:fs/promises";`,
      `import { escape } from "./text.ts";`,
      `const settings = JSON.parse(await readFile(process.argv[2], "utf8")) as HookSettings;`,
      `console.log(escape(settings.name), Date.now());`,
    ].join("\n"),
    "projects/one/hooks/text.ts": `export const escape = (text: string) => text.replace(/&/g, "&amp;");`,
    // A gate module of the pack uses only the types of the published gate contract (Book chapter 22, "Gates").
    "projects/one/gates/label.ts": [
      `import type { GateInput, GateResult } from "../../../src/gate.ts";`,
      `export function decide(input: GateInput): GateResult { return input.read.labels.includes("ok") ? { passes: {} } : { waits: "No label ok." }; }`,
    ].join("\n"),
    "prompts/projects/one/base.md": "The rules of the project one.",
    // The core reads the types of an adapter, uses the words of the pack in other strings, and names no project, also not in a comment.
    "src/flow.ts": [
      `import type { IssueComment } from "./github.ts";`,
      `import { createHash } from "node:crypto";`,
      `// A hook of the project one runs from projects/one/hooks/announce.ts: "one".`,
      `const folder = join(home, ".local", "state", "yada");`, `const kind = "one"; const call = "one/call";`,
      `const process = { state: "Z" }; if (process.state === "Z") stop();`,
    ].join("\n"),
    "src/github.ts": `import { flowStep } from "./flow.ts";\nexport const read = () => fetch("https://api.github.test");`,
    "projects/one/test/announce.test.ts": `import { escape } from "../hooks/text.ts";`,
    "test/hooks.test.ts": `import { flowStep } from "../src/flow.ts";\nconst run = ["node", "projects/one/hooks/announce.ts"];`,
  };
  assert.deepEqual(boundaryFindings(tree), []);
});

test("the scan reads code without comments, keeps strings, and names the values of each import", async () => {
  const { withoutComments, importsOf, resolved, projectReferences, builtinName } = await boundary();
  assert.equal(withoutComments(`a // b\nc /* d\ne */ f "// g" 'h /* i' \`j // k\``), `a \nc \n f "// g" 'h /* i' \`j // k\``);
  assert.deepEqual(importsOf([
    `import type { A } from "./a.ts";`, `import { type B, type C } from "./b.ts";`, `import { type D, e } from "./d.ts";`,
    `import f, { g as h } from "./f.ts";`, `export { g } from "./g.ts";`, `export type { H } from "./h.ts";`, `import * as all from "./all.ts";`,
    `import "./side.ts";`, `await import("./late.ts");`,
  ].join("\n")), [
    { from: "./a.ts", typeOnly: true, values: [] }, { from: "./b.ts", typeOnly: true, values: [] }, { from: "./d.ts", typeOnly: false, values: ["e"] },
    { from: "./f.ts", typeOnly: false, values: ["default", "g"] }, { from: "./g.ts", typeOnly: false, values: ["g"] },
    { from: "./h.ts", typeOnly: true, values: [] }, { from: "./all.ts", typeOnly: false, values: ["*"] },
    { from: "./side.ts", typeOnly: false, values: ["(side effect)"] }, { from: "./late.ts", typeOnly: false, values: ["(dynamic)"] },
  ]);
  assert.equal(resolved("projects/one/hooks/a.ts", "../../../src/startup.ts"), "src/startup.ts");
  assert.equal(resolved("src/a.ts", "./b.ts"), "src/b.ts");
  assert.equal(resolved("src/a.ts", "node:fs"), "node:fs");
  assert.equal(builtinName("fs/promises"), "node:fs/promises");
  assert.equal(builtinName("node:crypto"), "node:crypto");
  assert.equal(builtinName("./fs.ts"), null);
  assert.equal(builtinName("left-pad"), null);
  // A project ID counts only in a context of project reference, for any name; a word of another string does not.
  assert.deepEqual(projectReferences(`const a = "one"; const b = "tools/call"; const c = "yada.hook.v1";`, ["token"]), []);
  assert.deepEqual(projectReferences(`const a = "projects/yada/config.json";`, []), [`names the folder of the project yada in "projects/yada/config.json"`]);
  assert.deepEqual(projectReferences(`step({ projectName: "yada" })`, []), [`selects the project yada in projectName: "yada"`]);
  assert.deepEqual(projectReferences(`await token("api"); await tokens("api");`, ["token"]), [`looks up the project api in token("api"`]);
});

test("the repository has only the listed exceptions with their exact counts, each with its responsible role, reason, and removal task", async () => {
  const { boundaryFindings, exceptionCheck } = await boundary();
  const files = repositoryFiles();
  assert.deepEqual(exceptionCheck(boundaryFindings(files), boundaryExceptions, files), { unlisted: [], stale: [] });
  assert.equal(new Set(boundaryExceptions.map((item) => item.id)).size, boundaryExceptions.length);
  for (const item of boundaryExceptions) {
    for (const field of ["responsible", "reason", "removal"] as const) assert.ok(item[field].length > 0, `${item.id} ${field}`);
  }
});

// YF-06: the pure helpers worktreeSlug, roleEnvironment, and hubMcpConfig are in core modules, so the core imports no value of an
// adapter, and the list holds no core-adapter exception.
test("YF-06: the core imports no value of an adapter, and the list holds no core-adapter exception", async () => {
  const { boundaryFindings } = await boundary();
  assert.deepEqual(boundaryFindings(repositoryFiles()).filter((finding: Record<string, unknown>) => finding.rule === "core-adapter"), []);
  assert.deepEqual(boundaryExceptions.filter((item) => item.rule === "core-adapter").map((item) => item.id), []);
});

test("the exceptions are on the core side only: no pack, no policy, and no test of the repository breaks the rule", async () => {
  const { layerOf } = await boundary();
  for (const item of boundaryExceptions) assert.ok(["core", "adapter"].includes(layerOf(item.file).layer), item.id);
});

// Review of YF-02 (regressions): the guard must hold for nested shared source, for packs that are not installed, for a second use or a
// new symbol in a file that has an exception, and on a checkout with no pack or with one pack.
test("a nested src file is classified, and an import of a pack path is a finding also when no pack is installed", async () => {
  const { layerOf, boundaryFindings } = await boundary();
  assert.deepEqual(layerOf("src/core/plan.ts"), { layer: "core" });
  assert.deepEqual(layerOf("src/shell/read-runner.ts"), { layer: "adapter" });
  assert.deepEqual(layerOf("projects/sample/gate.ts"), { layer: "pack", pack: "sample" });
  assert.deepEqual(layerOf("projects/sample/config.json"), { layer: "policy", pack: "sample" });
  assert.deepEqual(layerOf("prompts/projects/sample/base.md"), { layer: "pack", pack: "sample" });
  const tree = {
    "src/core/plan.ts": `import { gate } from "../../projects/sample/gate.ts";\nimport { read } from "../shell/read-runner.ts";`,
    "src/flow.ts": `import { gate } from "../projects/sample/gate.ts";`,
    "src/shell/read-runner.ts": `export const read = () => fetch("https://example.test");`,
    "test/hooks.test.ts": `import { gate } from "../projects/sample/gate.ts";`,
  };
  for (const packs of [[], ["other"]]) {
    assert.deepEqual(boundaryFindings(tree), [
      { rule: "core-adapter", file: "src/core/plan.ts", detail: "imports read from the adapter src/shell/read-runner.ts", count: 1 },
      { rule: "core-pack-import", file: "src/core/plan.ts", detail: "imports projects/sample/gate.ts", count: 1 },
      { rule: "core-pack-import", file: "src/flow.ts", detail: "imports projects/sample/gate.ts", count: 1 },
      { rule: "test-pack-scope", file: "test/hooks.test.ts", detail: "imports projects/sample/gate.ts of the pack sample", count: 1 },
    ], packs.join());
  }
});

test("a second use of a project ID and a new symbol from an excepted adapter change the findings", async () => {
  const { boundaryFindings, exceptionCheck } = await boundary();
  const once = { "src/timer-runner.ts": `export const timerProjects = ["one"] as const;`, "src/agent.ts": `import { worktreeSlug } from "./paseo.ts";` };
  const listed = [
    { id: "X-1", rule: "core-project-reference", file: "src/timer-runner.ts", detail: "selects the project one in timerProjects", count: 1 },
    { id: "X-2", rule: "core-adapter", file: "src/agent.ts", detail: "imports worktreeSlug from the adapter src/paseo.ts", count: 1 },
  ];
  const check = (tree: Record<string, string>) => exceptionCheck(boundaryFindings(tree), listed, tree);
  assert.deepEqual(check(once), { unlisted: [], stale: [] });
  const twice = { ...once, "src/timer-runner.ts": `export const timerProjects = ["one", "one"] as const;` };
  assert.deepEqual(check(twice), {
    unlisted: [{ rule: "core-project-reference", file: "src/timer-runner.ts", detail: "selects the project one in timerProjects", count: 2 }], stale: ["X-1"],
  });
  const wider = { ...once, "src/agent.ts": `import { worktreeSlug, createAgent } from "./paseo.ts";` };
  assert.deepEqual(check(wider), {
    unlisted: [{ rule: "core-adapter", file: "src/agent.ts", detail: "imports createAgent from the adapter src/paseo.ts", count: 1 }], stale: [],
  });
});

test("a checkout with no pack or with one pack passes, and the result does not depend on the installed packs", async () => {
  const { boundaryFindings, exceptionCheck, installedPacks } = await boundary();
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const bare = mkdtempSync(`${tmpdir()}/yada-boundary-`);
  assert.deepEqual(installedPacks(bare), []);
  mkdirSync(`${bare}/projects/one/hooks`, { recursive: true });
  assert.deepEqual(installedPacks(bare), ["one"]);
  const listed = [{ id: "X-1", rule: "core-project-reference", file: "src/timer-runner.ts", detail: "selects the project two in timerProjects", count: 1 }];
  const core = { "src/timer-runner.ts": `export const timerProjects = ["two"] as const;`, "src/flow.ts": `export const flowStep = () => null;` };
  // No pack: the reference to the absent project two is the listed exception.
  assert.deepEqual(exceptionCheck(boundaryFindings(core), listed, core), { unlisted: [], stale: [] });
  // One pack with a hook that uses the published contract.
  const one = { ...core, "projects/one/hooks/a.ts": `import type { HookSettings } from "../../../src/startup.ts";`, "projects/one/config.json": "{}" };
  assert.deepEqual(exceptionCheck(boundaryFindings(one), listed, one), { unlisted: [], stale: [] });
  // The pack two installed: the same findings.
  const two = { ...core, "projects/two/config.json": "{}" };
  assert.deepEqual(exceptionCheck(boundaryFindings(two), listed, two), { unlisted: [], stale: [] });
});

test("tracked project policy holds a host location only at a listed key", async () => {
  const { boundaryFindings, hostLocationKeys } = await boundary();
  assert.deepEqual(hostLocationKeys, [
    "dispatch.checkout", "dispatch.decisionsKeyFile", "dispatch.githubApps.author.keyFile", "dispatch.githubApps.reviewer.keyFile", "dispatch.hooks[].run[]",
  ]);
  const config = JSON.stringify({
    github: { repository: "example/one" },
    dispatch: { checkout: "/home/u/one", hooks: [{ run: ["node", "projects/one/hooks/a.ts", "--settings", "~/.config/one.json"] }], cache: "/var/cache/one", list: ["/tmp/a", "/tmp/b"] },
  });
  assert.deepEqual(boundaryFindings({ "projects/one/config.json": config }), [
    { rule: "policy-host-location", file: "projects/one/config.json", detail: "holds a host location at dispatch.cache", count: 1 },
    { rule: "policy-host-location", file: "projects/one/config.json", detail: "holds a host location at dispatch.list[]", count: 2 },
  ]);
});

test("each exception names a responsible role and its removal task, not a person", async () => {
  const { exceptionCheck } = await boundary();
  assert.equal(typeof exceptionCheck, "function");
  for (const item of boundaryExceptions as readonly Record<string, unknown>[]) {
    assert.equal(item.responsible, "core maintainer", String(item.id));
    assert.match(String(item.removal), /^YF-0[56]: /, String(item.id));
    assert.equal(item.owner, undefined, String(item.id));
  }
});

test("the repository passes also without its packs, and with each one of its packs alone, as a fork or a base checkout has it", async () => {
  const { boundaryFindings, exceptionCheck, installedPacks } = await boundary();
  const files = repositoryFiles();
  const all = installedPacks(root);
  const ofPack = (path: string, pack: string) => path.startsWith(`projects/${pack}/`);
  for (const kept of [[], ...all.map((pack: string) => [pack])]) {
    const tree = Object.fromEntries(Object.entries(files).filter(([path]) => !all.some((pack: string) => !kept.includes(pack) && ofPack(path, pack))));
    assert.deepEqual(exceptionCheck(boundaryFindings(tree), boundaryExceptions, tree), { unlisted: [], stale: [] }, kept.join() || "no pack");
  }
});

// Review of YF-02 (regressions): a fork adds a pack with any ordinary name without a change of shared code or of the
// exceptions. Only a project ID in a context of project reference counts. A Node built-in counts with or without its node: prefix.
test("an ordinary new pack name such as tools, api, or release adds no finding to the real core", async () => {
  const { boundaryFindings, exceptionCheck } = await boundary();
  const files = repositoryFiles();
  for (const name of ["tools", "api", "release"]) {
    const tree = {
      ...files,
      [`projects/${name}/config.json`]: `{ "github": { "repository": "example/${name}" } }`,
      [`projects/${name}/hooks/announce.ts`]: `import type { HookSettings } from "../../../src/startup.ts";\nimport { readFile } from "fs/promises";`,
      [`projects/${name}/prompts/base.md`]: `The rules of ${name}.`,
      [`projects/${name}/test/announce.test.ts`]: `import { x } from "../hooks/announce.ts";`,
    };
    assert.deepEqual(exceptionCheck(boundaryFindings(tree), boundaryExceptions, tree), { unlisted: [], stale: [] }, name);
  }
});

test("a hardcoded project ID in a context of project selection, lookup, or path is a finding with its count; a generic word is not", async () => {
  const { boundaryFindings } = await boundary();
  const tree = {
    "src/timer-runner.ts": [
      `export const defaultProjects = ["api", "tools", "api"] as const;`,
      `if (projectName === "release") stop();`,
      `const loaded = step({ phase: "Startup", projectName: "api" });`,
      `const config = join(directory, "projects", "tools", "config.json");`,
      `const other = "projects/release/hooks/a.ts";`,
      `async function token(project: string) { return project; }`,
      `await token("tools");`,
      // No project reference: a protocol method, a field value, a type check, and a word in a message.
      `const call = { method: "tools/call", kind: "api" };`,
      `if (typeof value.project === "string" && value.project !== "") ok();`,
      `const text = "Cannot read configuration for project.";`,
    ].join("\n"),
    "src/flow.ts": `const selected = token2("api");\nconst release = "release";`,
  };
  assert.deepEqual(boundaryFindings(tree), [
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `looks up the project tools in token("tools"`, count: 1 },
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `names the folder of the project release in "projects/release/hooks/a.ts"`, count: 1 },
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `names the folder of the project tools in "projects", "tools"`, count: 1 },
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `selects the project api in defaultProjects`, count: 2 },
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `selects the project api in projectName: "api"`, count: 1 },
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `selects the project release in projectName === "release"`, count: 1 },
    { rule: "core-project-reference", file: "src/timer-runner.ts", detail: `selects the project tools in defaultProjects`, count: 1 },
  ]);
});

test("a Node built-in counts with or without the node: prefix; a type-only import of a built-in and a pack's built-ins are no finding", async () => {
  const { boundaryFindings } = await boundary();
  const tree = {
    "src/flow.ts": [
      `import { readFile } from "fs/promises";`, `import { spawn } from "child_process";`, `import { createHash } from "crypto";`,
      `import { join } from "path";`, `import type { Stats } from "node:fs";`, `import type { Readable } from "stream";`,
    ].join("\n"),
    "projects/one/hooks/a.ts": `import { readFile } from "fs/promises";\nimport { execFile } from "node:child_process";`,
  };
  assert.deepEqual(boundaryFindings(tree), [
    { rule: "core-io", file: "src/flow.ts", detail: "imports node:child_process", count: 1 },
    { rule: "core-io", file: "src/flow.ts", detail: "imports node:fs/promises", count: 1 },
  ]);
});

test("the removal tasks: YF-05 owns the host paths and the timer selection, YF-06 the pure seams between core and adapters", async () => {
  for (const item of boundaryExceptions as readonly Record<string, unknown>[]) {
    const task = item.rule === "core-adapter" ? "YF-06" : "YF-05";
    assert.match(String(item.removal), new RegExp(`^${task}: `), String(item.id));
  }
});

test("YF-05 removed its exceptions: the timer names no project, and the host chooses its projects", async () => {
  assert.deepEqual((boundaryExceptions as readonly Record<string, unknown>[]).filter((item) => String(item.removal).startsWith("YF-05")).map((item) => item.id), []);
});

test("a gate module of a pack and its pack-local helpers do no input or output; a hook of the same pack may", async () => {
  const { boundaryFindings } = await boundary();
  const tree = {
    "projects/one/gates/label.ts": [
      `import type { GateInput } from "../../../src/gate.ts";`, `import { createHash } from "node:crypto";`, `import { readFileSync } from "node:fs";`,
      `import { helper } from "./lib/helper.ts";`, `import { share } from "../shared/text.ts";`,
      `export function decide(input: GateInput) { const now = Date.now(); console.log(now); return helper(input) ?? share(); }`,
      `const later = import("./other.ts"); const code = eval("1"); const made = new Function("return 1");`,
    ].join("\n"),
    "projects/one/gates/lib/helper.ts": `export const helper = (input: unknown) => fetch("https://example.test") && process.env.TOKEN && input;`,
    "projects/one/shared/text.ts": `export const share = () => Math.random();`,
    "projects/one/shared/unused.ts": `export const unused = () => Math.random();`,
    "projects/one/hooks/announce.ts": `import { readFile } from "node:fs/promises";\nconsole.log(process.env.HOME, Date.now(), await readFile("x"));`,
  };
  assert.deepEqual(boundaryFindings(tree), [
    { rule: "gate-io", file: "projects/one/gates/label.ts", detail: "imports node:fs", count: 1 },
    { rule: "gate-io", file: "projects/one/gates/label.ts", detail: "uses Date.now", count: 1 },
    { rule: "gate-io", file: "projects/one/gates/label.ts", detail: "uses console", count: 1 },
    { rule: "gate-io", file: "projects/one/gates/label.ts", detail: "uses dynamic code", count: 3 },
    { rule: "gate-io", file: "projects/one/gates/lib/helper.ts", detail: "uses fetch", count: 1 },
    { rule: "gate-io", file: "projects/one/gates/lib/helper.ts", detail: "uses process", count: 1 },
    { rule: "gate-io", file: "projects/one/shared/text.ts", detail: "uses Math.random", count: 1 },
  ]);
});

test("a pack test uses the test layer and the standard test command discovers it", async () => {
  const { layerOf } = await boundary();
  assert.deepEqual(layerOf("projects/one/test/feature.test.ts"), { layer: "test", pack: "one" });
  const { boundaryFindings } = await boundary();
  const findings = boundaryFindings({
    "projects/one/test/feature.test.ts": 'import "../hooks/a.ts";\nimport "../../two/hooks/b.ts";',
    "projects/one/hooks/a.ts": "", "projects/two/hooks/b.ts": "",
  });
  assert.deepEqual(findings.map((item: { rule: string }) => item.rule), ["test-pack-scope"]);
  const manifest = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  assert.match(manifest.scripts.test, /projects\/\*\/test\/\*\.test\.ts/);
});

test("only a pack's own tests may import its policy, modules or test helpers", async () => {
  const { boundaryFindings } = await boundary();
  const tree = {
    "projects/one/test/own.test.ts": `import own from "../config.json" with { type: "json" };`,
    "projects/two/test/other.test.ts": `import other from "../../one/config.json" with { type: "json" };`,
    "test/one-policy.test.ts": `import config from "../projects/one/config.json" with { type: "json" };`,
    "test/one-code.test.ts": `import { gate } from "../projects/one/gates/check.ts";`,
    "test/one-helper.test.ts": `import { facts } from "../projects/one/test/facts.ts";`,
  };
  const violation = (file: string, path: string) => ({ rule: "test-pack-scope", file, detail: `imports projects/one/${path} of the pack one`, count: 1 });
  assert.deepEqual(boundaryFindings(tree), [
    violation("projects/two/test/other.test.ts", "config.json"),
    violation("test/one-code.test.ts", "gates/check.ts"),
    violation("test/one-helper.test.ts", "test/facts.ts"),
    violation("test/one-policy.test.ts", "config.json"),
  ]);
});
