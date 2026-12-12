import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { belongsTo } from "../src/events.ts";
import { planChecks, specCriteria } from "../src/hub-judgments.ts";
import { hubPlan } from "../src/hub-plan.ts";
import { rolePrompt } from "../src/role-prompt.ts";

// The generic templates are rendered with neutral, checked-in values.
const root = new URL("../", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");
const headings = (text: string, level: "##" | "###") => text.split("\n").filter((line) => line.startsWith(`${level} `));
const template = async (path: string) => rolePrompt(await read(path), JSON.parse(await read("projects/example/prompts/values.json")), null) as string;

test("each role gets its templates from the prompt pack: the project's own when it has them, otherwise the generic ones", async () => {
  const { readRoleTemplates } = await import("../src/role-prompt.ts");
  for (const [project, directory] of [["example", "prompts/templates/"]]) {
    assert.deepEqual(await readRoleTemplates(project, "Product"), [
      { name: "spec.md", text: await template(`${directory}spec.md`) }, { name: "spec-example.md", text: await template(`${directory}spec-example.md`) },
    ], project);
    assert.deepEqual(await readRoleTemplates(project, "Fixer"), [], project);
    for (const name of ["spec.md", "spec-example.md", "plan.md", "pull_request.md", "bug.md"]) await access(new URL(`${directory}${name}`, root));
  }
});

test("the spec template has the signature, both markers, every section in order, and the lines the spec judgment reads", async () => {
  const spec = await template("prompts/templates/spec.md");
  const lines = spec.trimEnd().split("\n");
  assert.deepEqual(lines.slice(0, 2), ["📋 **Product Manager**", "[paseo-pm:spec]"]);
  assert.equal(lines.at(-1), "<!-- paseo-pm:v1 revision=R blocked=B commit=SHA -->");
  assert.deepEqual(headings(spec, "##"), [
    "## Problem", "## Size and scope", "## Facts that shape the product", "## Approach", "## Flows", "## States and rules", "## Acceptance criteria",
    "## Wording", "## Book pages this changes", "## Notes for the Architect", "## Later", "## Assumptions", "## Decisions for Maintainer", "## Suggestions",
  ]);
  assert.deepEqual(headings(spec, "###"), ["### P1: <name>"]);
  for (const line of ["**Signal:**", "**Size:**", "**In scope:**", "**Out of scope:**", "Check:", "- R-1:", "<details><summary>Evidence</summary>"]) {
    assert.ok(lines.some((text) => text.startsWith(line)), line);
  }
  assert.deepEqual(specCriteria(spec), ["AC-1"]);
});

test("the spec example follows the spec template: its sections in order, every mandatory one, its criteria, and a filled end marker", async () => {
  const specSections = headings(await template("prompts/templates/spec.md"), "##");
  const example = await template("prompts/templates/spec-example.md");
  const sections = headings(example, "##");
  assert.deepEqual(specSections.filter((heading) => sections.includes(heading)), sections);
  const mandatory = ["Problem", "Size and scope", "Flows", "States and rules", "Acceptance criteria", "Book pages this changes", "Assumptions", "Decisions for Maintainer"];
  assert.deepEqual(mandatory.filter((name) => !sections.includes(`## ${name}`)), []);
  assert.deepEqual(specCriteria(example), ["AC-1", "AC-2", "AC-3", "AC-4", "AC-5"]);
  const lines = example.trimEnd().split("\n");
  assert.ok(lines.includes("📋 **Product Manager**") && lines.includes("[paseo-pm:spec]"));
  assert.match(lines.at(-1)!, /^<!-- paseo-pm:v1 revision=1 blocked=false commit=[0-9a-f]+ -->$/);
});

test("the plan template has the signature, both markers, every section in order, and a subtask with its Depends on line", async () => {
  const plan = await template("prompts/templates/plan.md");
  const lines = plan.trimEnd().split("\n");
  assert.deepEqual(lines.slice(0, 2), ["🏛️ **Architect**", "[paseo-architect:plan]"]);
  assert.equal(lines.at(-1), "<!-- paseo-architect:v1 revision=R blocked=B commit=SHA -->");
  assert.deepEqual(headings(plan, "##"), [
    "## Goal", "## Behavior", "## Design", "## Subtasks", "## Implementation steps", "## Test plan", "## Risks, migrations and rollout", "## Suggestions",
    "## Open questions for Maintainer",
  ]);
  assert.deepEqual(headings(plan, "###"), ["### Decisions", "### Where each rule is enforced", "### ST-1: <title>"]);
  for (const line of ["- Acceptance criteria:", "- Depends on:"]) assert.ok(lines.some((text) => text.startsWith(line)), line);
});

test("a plan written with the plan template is read by hubPlan, and its subtasks cover the spec example's criteria", async () => {
  const plan = await read("test/fixtures/templates/plan.md");
  assert.deepEqual(headings(plan, "##"), headings(await template("prompts/templates/plan.md"), "##"));
  assert.deepEqual(hubPlan(plan), {
    revision: 1, blocked: false, subtasks: [
      { id: "ST-1", number: 1, title: "Plan mode in the runners", dependsOn: [] },
      { id: "ST-2", number: 2, title: "Guards on the adapters", dependsOn: ["ST-1"] },
    ],
  });
  assert.deepEqual(planChecks(plan, await template("prompts/templates/spec-example.md")), []);
});

test("a pull request body written with the pull request template names its issue, and the bug template has the Reviewer's sections", async () => {
  const pullRequest = await template("prompts/templates/pull_request.md");
  assert.ok(pullRequest.includes("\nST-<n> of #<issue>\nPart of #<issue>\n"));
  assert.deepEqual(headings(pullRequest, "##"), [
    "## Summary", "## Changes", "## Where each rule is enforced", "## Documentation", "## Brief map", "## Deviations from the plan", "## Verification",
    "## Suggestions", "## Notes",
  ]);
  const body = `🔨 **Worker**\n${pullRequest.replace(/<!--[\s\S]*?-->\n?/g, "").replaceAll("<n>", "2").replaceAll("<issue>", "7")}`;
  assert.deepEqual([belongsTo(body, 7), belongsTo(body, 71)], [true, false]);
  assert.deepEqual(headings(await read("prompts/templates/bug.md"), "##"), [
    "## Observed behavior", "## Expected behavior", "## Steps to reproduce", "## Location", "## Impact and severity", "## Found in",
  ]);
});
