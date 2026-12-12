import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// A rendered prompt without its "# Your role" head, for the checks of the parts after it. The head has its own test.
const body = (prompt: unknown) => typeof prompt === "string" && prompt.startsWith("# Your role\n") ? prompt.slice(prompt.indexOf("\n# Base prompt\n") + 1) : prompt;

// The role prompts (Book chapter 17): a generic prompt per role with {{name}} placeholders and {{block:name}} slots, a project's values,
// its blocks, and its other rules appended after one blank line. A rendered prompt holds no data of a run: YADA sends it as the system
// prompt, and the task in the first message.
const roles = ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"] as const;
const module = () => import("../src/role-prompt.ts");
test("rolePrompt fills each placeholder and appends the project rules after one blank line", async () => {
  const { rolePrompt } = await module();
  const template = "You review {{repository}} for {{owner}}.\n\nYour task is in your first message.\n";
  assert.equal(rolePrompt(template, { repository: "example/one", owner: "Ana" }, "## Project rules (Example)\n\nRun {{owner}}'s checks.\n"),
    "You review example/one for Ana.\n\nYour task is in your first message.\n\n## Project rules (Example)\n\nRun Ana's checks.\n");
  // Without project rules the generic prompt stands alone. A template without a final newline still gets one blank line.
  assert.equal(rolePrompt("Hello {{owner}}.\n", { owner: "Ana" }, null), "Hello Ana.\n");
  assert.equal(rolePrompt("Hello {{owner}}.", { owner: "Ana" }, "More.\n"), "Hello Ana.\n\nMore.\n");
  assert.equal(rolePrompt("Hello {{owner}}.\n\n\n", { owner: "Ana" }, "More.\n"), "Hello Ana.\n\nMore.\n");
  // A value is text: it is never filled again. {{event}} is not reserved: it is a placeholder like any other.
  assert.equal(rolePrompt("A {{x}} {{event}}.\n", { x: "{{y}}", y: "no", event: "data" }, "B {{y}}.\n"), "A {{y}} data.\n\nB no.\n");
  // Only {{name}} with lowercase letters and underscores is a placeholder.
  const other = "${{ paseo.context }} {{Owner}} {{ owner }} {owner} {{owner-login}} {{}}\n";
  assert.equal(rolePrompt(other, {}, null), other);
});

test("rolePrompt names every placeholder without a value, in order and once, also {{event}}", async () => {
  const { placeholders, rolePrompt } = await module();
  assert.deepEqual(rolePrompt("{{owner}} {{lead}} {{owner}} {{event}}\n", { lead: "YADA" }, "{{book_path}} {{owner_login}}\n"),
    new Error("The role prompt has no value for {{owner}}, {{event}}, {{book_path}}, {{owner_login}}."));
  assert.deepEqual(placeholders("{{owner}} {{lead}} {{owner}} {{event}} {{Owner}}\n"), ["owner", "lead", "event"]);
});

test("readRolePrompt renders a project's role from prompts/, its values, and its optional rules", async (t) => {
  const { readRolePrompt } = await module();
  const tree = await mkdtemp(join(tmpdir(), "yada-prompts-"));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const directory = join(tree, "prompts");
  await mkdir(directory);
  const root = pathToFileURL(`${directory}/`);
  await mkdir(join(tree, "projects", "one", "prompts"), { recursive: true });
  for (const role of roles) await writeFile(join(directory, `${role.toLowerCase()}.md`), `${role} for {{owner}}.\n`);
  await writeFile(join(directory, "base.md"), "# Base prompt\n\nFor {{owner}}.\n{{block:extra}}\n");
  await writeFile(join(directory, "code.md"), "# Code rules\n\nCommit for {{owner}}.\n");
  await mkdir(join(directory, "templates"));
  for (const name of ["spec.md", "spec-example.md", "plan.md", "pull_request.md", "bug.md"]) await writeFile(join(directory, "templates", name), `Generic ${name}\n\n`);
  await writeFile(join(tree, "projects", "one", "prompts", "values.json"), JSON.stringify({ owner: "Ana" }));
  await writeFile(join(tree, "projects", "one", "prompts", "worker.md"), "## Project rules (One)\n\nRun the checks.\n");
  // The base prompt comes first, then the code rules for a role that changes code, then the role's templates, then the role prompt.
  // Without its own templates, a project gets the generic ones.
  assert.equal(body(await readRolePrompt("one", "Fixer", "1h", root)), "# Base prompt\n\nFor Ana.\n\n# Code rules\n\nCommit for Ana.\n\n# Role prompt\n\nFixer for Ana.\n");
  assert.equal(body(await readRolePrompt("one", "Architect", "1h", root)),
    "# Base prompt\n\nFor Ana.\n\n# Templates\n\n<template name=\"plan.md\">\nGeneric plan.md\n</template>\n\n# Role prompt\n\nArchitect for Ana.\n");
  assert.equal(body(await readRolePrompt("one", "Worker", "1h", root)),
    "# Base prompt\n\nFor Ana.\n\n# Code rules\n\nCommit for Ana.\n\n# Templates\n\n<template name=\"pull_request.md\">\nGeneric pull_request.md\n</template>\n\n" +
    "# Role prompt\n\nWorker for Ana.\n\n## Project rules (One)\n\nRun the checks.\n");
  // A project's base rules fill the base prompt's blocks, and each of its own templates replaces the generic one of the same name; a
  // template that it does not have stays generic. A template gets the project's values too.
  await mkdir(join(tree, "projects", "one", "prompts", "templates"));
  await writeFile(join(tree, "projects", "one", "prompts", "templates", "spec.md"), "Own {{owner}} spec\n");
  await writeFile(join(tree, "projects", "one", "prompts", "base.md"), "## block:extra\n\nAlso {{owner}}.\n");
  assert.equal(body(await readRolePrompt("one", "Product", "1h", root)),
    "# Base prompt\n\nFor Ana.\nAlso Ana.\n\n# Templates\n\n<template name=\"spec.md\">\nOwn Ana spec\n</template>\n\n" +
    "<template name=\"spec-example.md\">\nGeneric spec-example.md\n</template>\n\n# Role prompt\n\nProduct for Ana.\n");
  await writeFile(join(tree, "projects", "one", "prompts", "templates", "spec-example.md"), "Own example\n");
  assert.equal(body(await readRolePrompt("one", "Product", "1h", root)),
    "# Base prompt\n\nFor Ana.\nAlso Ana.\n\n# Templates\n\n<template name=\"spec.md\">\nOwn Ana spec\n</template>\n\n" +
    "<template name=\"spec-example.md\">\nOwn example\n</template>\n\n# Role prompt\n\nProduct for Ana.\n");
  await writeFile(join(tree, "projects", "one", "prompts", "templates", "spec.md"), "Own {{lead}} spec\n");
  assert.deepEqual(body(await readRolePrompt("one", "Product", "1h", root)), new Error("The role prompt has no value for {{lead}}."));
  await rm(join(tree, "projects", "one", "prompts", "base.md"));
  await rm(join(tree, "projects", "one", "prompts", "templates"), { recursive: true });
  // A project without values, values that are not an object of texts, a missing value, and a missing generic prompt fail.
  assert.deepEqual(body(await readRolePrompt("two", "Product", "1h", root)), new Error(`Cannot read the prompt values ${join(tree, "projects", "two", "prompts", "values.json")}.`));
  for (const values of ["[]", "{\"owner\": 1}", "not json", "null"]) {
    await writeFile(join(tree, "projects", "one", "prompts", "values.json"), values);
    assert.deepEqual(body(await readRolePrompt("one", "Product", "1h", root)),
      new Error(`The prompt values ${join(tree, "projects", "one", "prompts", "values.json")} must be a JSON object of texts.`), values);
  }
  await writeFile(join(tree, "projects", "one", "prompts", "values.json"), "{}");
  assert.deepEqual(body(await readRolePrompt("one", "Fixer", "1h", root)), new Error("The role prompt has no value for {{owner}}."));
  await writeFile(join(tree, "projects", "one", "prompts", "values.json"), "{\"owner\": \"Ana\"}");
  await rm(join(directory, "code.md"));
  assert.deepEqual(body(await readRolePrompt("one", "Fixer", "1h", root)), new Error(`Cannot read the code rules ${join(directory, "code.md")}.`));
  assert.equal(body(await readRolePrompt("one", "Reviewer", "1h", root)),
    "# Base prompt\n\nFor Ana.\n\n# Templates\n\n<template name=\"bug.md\">\nGeneric bug.md\n</template>\n\n# Role prompt\n\nReviewer for Ana.\n");
  await rm(join(directory, "base.md"));
  assert.deepEqual(body(await readRolePrompt("one", "Fixer", "1h", root)), new Error(`Cannot read the base prompt ${join(directory, "base.md")}.`));
  await rm(join(directory, "fixer.md"));
  assert.deepEqual(body(await readRolePrompt("one", "Fixer", "1h", root)), new Error(`Cannot read the role prompt ${join(directory, "fixer.md")}.`));
});
// Each run gets its role's maxRuntime in the code rules (#317), from the project's configuration or the Hub's default, so that it can
// push and hand off at half of it.
test("readRolePrompt fills {{max_runtime}} with the supplied runtime", async (t) => {
  const { readProjectPrompt, readRolePrompt } = await module();
  const tree = await mkdtemp(join(tmpdir(), "yada-prompts-"));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const directory = join(tree, "prompts");
  await mkdir(directory);
  const root = pathToFileURL(`${directory}/`);
  await mkdir(join(tree, "projects", "one", "prompts"), { recursive: true });
  await mkdir(join(directory, "templates"));
  await writeFile(join(directory, "templates", "pull_request.md"), "Generic\n");
  await writeFile(join(directory, "base.md"), "# Base prompt\n");
  await writeFile(join(directory, "code.md"), "# Code rules\n\nHand off at half of {{max_runtime}}.\n");
  await writeFile(join(directory, "fixer.md"), "Fixer.\n");
  await writeFile(join(tree, "projects", "one", "prompts", "values.json"), "{}");
  assert.equal(body(await readRolePrompt("one", "Fixer", "2h", root)), "# Base prompt\n\n# Code rules\n\nHand off at half of 2h.\n\n# Role prompt\n\nFixer.\n");
  assert.equal(await readProjectPrompt("one", "code", root, { max_runtime: "45m" }), "# Code rules\n\nHand off at half of 45m.\n");
  assert.deepEqual(await readProjectPrompt("one", "code", root), new Error("The role prompt has no value for {{max_runtime}}."));
});

test("rolePrompt puts each block that the project defines in its slot, also an indented one, fills its values, and removes the slot of a block it does not define", async () => {
  const { rolePrompt } = await module();
  const template = "Intro {{owner}}.\n\n{{block:checks}}\n\nMiddle.\n  {{block:missing}}\nAfter.\n\n{{block:gone}}\n\nEnd.\n{{block:last}}\n";
  const rules = "## block:checks\n\nRun {{owner}}'s checks.\n  Indented line.\n\n## block:last\n\nLast words.\n";
  assert.equal(rolePrompt(template, { owner: "Ana" }, rules), "Intro Ana.\n\nRun Ana's checks.\n  Indented line.\n\nMiddle.\nAfter.\n\nEnd.\nLast words.\n");
  // Without project rules every slot alone on its line goes, and no blank line is left twice.
  assert.equal(rolePrompt("A.\n\n{{block:x}}\n\nB.\n{{block:y}}\nC.\n", {}, null), "A.\n\nB.\nC.\n");
});

test("the project rules outside block sections are still appended after one blank line, and a block ends at the next level-2 heading", async () => {
  const { projectRules, rolePrompt } = await module();
  const rules = "## Project rules (One)\n\nAlways {{owner}}.\n\n## block:a\n\nBlock A.\n\nSecond paragraph of A.\n\n## Notes\n\nMore notes.\n### Not a block end\n";
  assert.deepEqual(projectRules(rules), {
    blocks: { a: "Block A.\n\nSecond paragraph of A." },
    appendix: "## Project rules (One)\n\nAlways {{owner}}.\n\n## Notes\n\nMore notes.\n### Not a block end\n",
  });
  assert.deepEqual(projectRules("## block:a\n\nOnly a block.\n"), { blocks: { a: "Only a block." }, appendix: null });
  assert.equal(rolePrompt("Start.\n{{block:a}}\n", { owner: "Ana" }, rules),
    "Start.\nBlock A.\n\nSecond paragraph of A.\n\n## Project rules (One)\n\nAlways Ana.\n\n## Notes\n\nMore notes.\n### Not a block end\n");
});

test("a block that is not alone on its line, a block defined twice, and a missing value in a block are errors", async () => {
  const { blockSlots, projectRules, rolePrompt } = await module();
  assert.deepEqual(rolePrompt("Run {{block:a}} now.\n", {}, null), new Error("The role prompt has {{block:a}} inside a line: a block stands alone on its line."));
  assert.deepEqual(projectRules("## block:a\n\nOne.\n\n## block:a\n\nTwo.\n"), new Error("The project rules define the block a twice."));
  assert.deepEqual(rolePrompt("{{block:a}}\n", {}, "## block:a\n\nFor {{owner}}.\n"), new Error("The role prompt has no value for {{owner}}."));
  assert.deepEqual(blockSlots("{{block:a}}\n  {{block:b}}\n{{block:a}}\nx {{block:c}}\n"), ["a", "b"]);
});

test("prompt values, rules and templates come only from the selected project directory", async (t) => {
  const { readProjectPrompt, readRoleTemplates } = await module();
  const tree = await mkdtemp(join(tmpdir(), "prompt-pack-"));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const shared = join(tree, "prompts");
  const root = pathToFileURL(`${shared}/`);
  const pack = join(tree, "projects", "one", "prompts");
  await mkdir(join(shared, "projects", "one"), { recursive: true });
  await writeFile(join(shared, "projects", "one", "values.json"), '{"owner":"obsolete"}');
  await writeFile(join(shared, "worker.md"), "Hello {{owner}}.\n");
  assert.deepEqual(await readProjectPrompt("one", "worker", root), new Error(`Cannot read the prompt values ${join(pack, "values.json")}.`));
  await mkdir(join(pack, "templates"), { recursive: true });
  await writeFile(join(pack, "values.json"), '{"owner":"Ana"}');
  await writeFile(join(pack, "worker.md"), "Own rules.\n");
  await writeFile(join(pack, "templates", "plan.md"), "Plan for {{owner}}.\n");
  assert.equal(await readProjectPrompt("one", "worker", root), "Hello Ana.\n\nOwn rules.\n");
  assert.deepEqual(await readRoleTemplates("one", "Architect", root), [{ name: "plan.md", text: "Plan for Ana.\n" }]);
});

test("the example renders every role without unresolved placeholders or personal tool directories", async () => {
  const { readRolePrompt } = await module();
  for (const role of [...roles, "Auditor"] as const) {
    const prompt = await readRolePrompt("example", role, "1h");
    assert.ok(typeof prompt === "string", String(prompt));
    assert.match(prompt, /^# Your role\n/);
    assert.doesNotMatch(prompt, /\{\{(?:block:)?[a-z_]+\}\}|~\/\.(?:claude|codex)\/|\/Users\/|\/home\//);
  }
});
