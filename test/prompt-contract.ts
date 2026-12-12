import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { hubDefaults, roleMaxRuntime } from "../src/hub.ts";
import { idleGraceMs } from "../src/run-end.ts";
const body = (prompt: unknown) => typeof prompt === "string" && prompt.startsWith("# Your role\n") ? prompt.slice(prompt.indexOf("\n# Base prompt\n") + 1) : prompt;
const module = () => import("../src/role-prompt.ts");
const roles = ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"] as const;
const prompts = new URL("../prompts/", import.meta.url);
const text = (path: string) => readFile(new URL(path, prompts), "utf8");
const optional = (path: string) => text(path).catch(() => null);

const run = { max_runtime: hubDefaults.maxRuntime };
const limitPrefix = "XDG_RUNTIME_DIR=/run/user/$(id -u) NODE_OPTIONS=--max-old-space-size=2048 systemd-run --user --scope -q --slice=agent-tests.slice -p MemoryMax=4G -p MemorySwapMax=0 timeout -k 30 480";
const limitCommand = `log=$(mktemp); echo "log: $log"; ${limitPrefix} <command> > "$log" 2>&1; echo "exit $?"`;
function agentsRules(text: string): string[] {
  const rules: string[] = [];
  let current: string | null = null;
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.startsWith("#")) {
      if (current !== null) rules.push(current);
      current = null;
    } else if (/^(- |\d+\. )/.test(line)) {
      if (current !== null) rules.push(current);
      current = line.replace(/^(- |\d+\. )/, "");
    } else current = current === null ? line : `${current}\n${line}`;
  }
  if (current !== null) rules.push(current);
  return rules.map(squash).filter((rule) => rule !== "");
}
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const occurrences = (texts: readonly string[], rule: string) => texts.reduce((count, text) => count + text.split(rule).length - 1, 0);
const count = (text: string, part: string) => text.split(part).length - 1;
export const taskLine = "Your task is in your first message: the GitHub event context, your prepared worktree and its base commit, and the context from YADA.";
const auditorTaskLine = "Your task is in your first message: the audit folder, the brief, and the check command.";
const runtime = (project: string, role: string) => {
  const config = JSON.parse(readFileSync(new URL(`../projects/${project}/config.json`, import.meta.url), "utf8"));
  return roleMaxRuntime(config.dispatch, role as never);
};
export const codeRules = [/^# Code rules$/m, /Conventional Commits/, /Commit and push/i, /Push logical commits/, /\bgit push\b/, /Open (a|one|each) pull request/i,
    /Definition of done/, /`yada\/<short-task>` branch/, /merging `origin\/main` into the branch/, /post one comment whose first line is exactly/];

export { body, roles, prompts, text, optional, runtime, run, limitPrefix, limitCommand, agentsRules, squash, occurrences, count, auditorTaskLine };

// Every pack uses the same role envelope. The neutral example exercises it without any real installation.
export function checkEnvelope(pack: string, excluded: readonly string[] = []) {
  test("each rendered role prompt starts with its role: the first paragraph of the role prompt, before the base prompt", async () => {
    const { readRolePrompt, readProjectPrompt } = await module();
    for (const project of [pack]) {
      for (const role of [...roles, "Auditor"] as const) {
        const rendered = await readRolePrompt(project, role, "1h") as string;
        assert.equal(typeof rendered, "string", `${project} ${role}: ${rendered}`);
        const part = await readProjectPrompt(project, role.toLowerCase(), undefined, { max_runtime: "1h" }) as string;
        const first = part.split(/\n\s*\n/).find((p) => p.trim() !== "")!.replace(/<\/?role>/g, "").trim();
        assert.ok(rendered.startsWith(`# Your role\n\n${first}\n\nYour full role prompt is the last part of this prompt, under "# Role prompt".\n\n# Base prompt\n`), `${project} ${role}`);
        assert.ok(rendered.endsWith(`# Role prompt\n\n${part}`), `${project} ${role}`);
      }
    }
  });

  test("the Auditor gets the base prompt without the sections for agents that work in the repository", async () => {
    const { readRolePrompt } = await module();
    for (const project of [pack]) {
      const prompt = await readRolePrompt(project, "Auditor", "1h") as string;
      const base = prompt.slice(prompt.indexOf("# Base prompt\n"), prompt.indexOf("\n# Role prompt\n"));
      for (const gone of ["### Start from the Book", "### Implement narrowly", "### Suggest follow-up work", "### Optimize the feedback loop",
        "### Reviews and signatures", "### The agent host", "### Keep test runs bounded", ...excluded]) {
        assert.ok(!base.includes(gone), `${project}: ${gone}`);
      }
      for (const kept of ["Where two rules differ", "### The lead, the owner, and decisions", "### Hosted environments", "### Roles, prompts and templates"]) {
        assert.ok(base.includes(kept), `${project}: ${kept}`);
      }
    }
  });
}

// Register the rendering checks for a pack with configured role limits and exact snapshots.
export function checkPrompts(pack: string, label: string, owner: string, bookIndex: string,
  expectedRuntime: Record<string, string>, overrides: readonly string[] = []) {
  const projects = [[pack, label]] as const;
  const template = (file: string) => text(overrides.includes(file) ? `../projects/${pack}/prompts/templates/${file}` : `templates/${file}`);

  test("each rendered code role names its configured value or the Hub's 1h", async (t) => {
    const { readProjectPrompt, readRolePrompt } = await module();
    const { roleMaxRuntime } = await import("../src/hub.ts");
    const line = (value: string) => `\n- Your \`maxRuntime\` is ${value}. Run \`date -u\` as your first command`;
    for (const [project, expected] of [[pack, expectedRuntime]] as const) {
      const { dispatch } = JSON.parse(await readFile(new URL(`../projects/${project}/config.json`, import.meta.url), "utf8"));
      for (const [role, value] of Object.entries(expected)) {
        assert.equal(roleMaxRuntime(dispatch, role as never), value, `${project} ${role}`);
        const rendered = await readRolePrompt(project, role as never, roleMaxRuntime(dispatch, role as never)) as string;
        assert.equal(rendered.split(line(value)).length, 2, `${project} ${role}`);
      }

      const { maxRuntime: _, ...fixer } = dispatch.roles.Fixer;
      const unset = roleMaxRuntime({ ...dispatch, roles: { ...dispatch.roles, Fixer: fixer } }, "Fixer");
      assert.equal(unset, "1h");
      assert.ok((await readRolePrompt(project, "Fixer", unset) as string).includes(line("1h")), project);
    }
  });

  for (const [project, name] of projects) {
    test(`every placeholder of the base and generic prompts, the code rules, ${name}'s project rules, and ${name}'s templates has a ${name} value, and every ${name} value is used`, async () => {
      const { placeholders } = await module();
      const values = JSON.parse(await text(`../projects/${project}/prompts/values.json`)) as Record<string, string>;
      const used = new Set<string>();
      for (const file of ["base", "code", ...roles.map((role) => role.toLowerCase())]) {
        for (const source of [await text(`${file}.md`), await optional(`../projects/${project}/prompts/${file}.md`)]) {
          for (const placeholder of source === null ? [] : placeholders(source)) used.add(placeholder);
        }
      }
      for (const file of ["spec.md", "spec-example.md", "plan.md", "pull_request.md", "bug.md"]) for (const placeholder of placeholders(await template(file))) used.add(placeholder);

      assert.deepEqual([...used].filter((name) => name !== "max_runtime").sort(), Object.keys(values).sort());
      assert.ok(used.has("max_runtime") && !Object.hasOwn(values, "max_runtime"));
      assert.ok(Object.values(values).every((value) => typeof value === "string" && value !== ""));
    });

    test(`each rendered ${name} role prompt has no placeholder, says that the task is in the first message, and equals its checked-in snapshot, and so do the base prompt and the code rules`, async () => {
      const { readProjectPrompt, readRolePrompt } = await module();
      for (const role of roles) {
        const rendered = await readRolePrompt(project, role, runtime(project, role));
        assert.equal(typeof rendered, "string", `${role}: ${rendered}`);
        assert.deepEqual([...(rendered as string).matchAll(/\{\{.*?\}\}/g)].map(([match]) => match), [], role);

        assert.ok((rendered as string).includes(`\n${taskLine}\n`), role);
        assert.doesNotMatch(rendered as string, /<github_event_data>|GitHub event context:/, role);
        const snapshot = await readFile(new URL(`../projects/${project}/test/fixtures/role-prompts/${role.toLowerCase()}.md`, import.meta.url), "utf8");
        assert.equal(rendered, snapshot, role);
      }
      for (const name of ["base", "code"]) {
        const part = await readProjectPrompt(project, name, undefined, run);
        assert.equal(typeof part, "string", `${name}: ${part}`);
        assert.deepEqual([...(part as string).matchAll(/\{\{.*?\}\}/g)], [], name);
        assert.equal(part, await readFile(new URL(`../projects/${project}/test/fixtures/role-prompts/${name}.md`, import.meta.url), "utf8"), name);
      }
    });

    test(`each rendered ${name} role prompt starts with ${name}'s base prompt, holds the role's templates word for word, and names no file of the prompt pack`, async () => {
      const { codeRoles, readProjectPrompt, readRolePrompt, rolePrompt, roleTemplates, withBase } = await module();
      const base = await readProjectPrompt(project, "base", undefined, run) as string;
      assert.match(base, /^# Base prompt\n/);
      const code = async (role: string) => await readProjectPrompt(project, "code", undefined, { max_runtime: runtime(project, role) }) as string;
      const values = JSON.parse(await text(`../projects/${project}/prompts/values.json`)) as Record<string, string>;
      assert.deepEqual(codeRoles, ["Worker", "Fixer", "Documenter"]);
      for (const role of roles) {
        const rendered = await readRolePrompt(project, role, runtime(project, role)) as string;
        assert.ok((body(rendered) as string).startsWith(`${base}\n`), role);
        const templates = await Promise.all(roleTemplates[role].map(async (file) => ({ name: file, text: rolePrompt(await template(file), values, null) as string })));
        assert.equal(rendered, withBase(base, codeRoles.includes(role) ? await code(role) : null, templates, await readProjectPrompt(project, role.toLowerCase(), undefined, run) as string), role);
        assert.doesNotMatch(rendered, /prompts\/(projects\/[a-z]+\/)?templates\//, role);
      }
      assert.deepEqual(roleTemplates, {
        Product: ["spec.md", "spec-example.md"], Architect: ["plan.md"], Worker: ["pull_request.md"], Reviewer: ["bug.md"], Fixer: [],
        Documenter: ["pull_request.md", "bug.md"], Auditor: [],
      });
    });

    test(`every block that a ${name} base or role file defines has a slot in its generic prompt, and ${name} appends nothing`, async () => {
      const { blockSlots, projectRules } = await module();
      for (const file of ["base", "code", ...roles.map((role) => role.toLowerCase())]) {
        const role = file;
        const rules = await optional(`../projects/${project}/prompts/${file}.md`);
        if (rules === null) continue;
        const parsed = projectRules(rules);
        assert.ok(!(parsed instanceof Error), `${role}: ${parsed}`);
        const slots = blockSlots(await text(`${file}.md`));
        assert.deepEqual(Object.keys(parsed.blocks).filter((block) => !slots.includes(block)), [], role);
        assert.equal(parsed.appendix, null, role);
      }
    });
  }
  test("the code rules merge the newest origin/main before the final checks, in one order", async () => {
    const { readProjectPrompt } = await module();
    {
      const project = pack;
      const code = await readProjectPrompt(project, "code", undefined, run) as string;
      assert.ok(code.includes("- Before the final checks, fetch `origin/main` and merge it into the branch. Then run the final\n  checks on the merged branch."), project);
      assert.doesNotMatch(code, /before final verification/, project);
      const done = code.slice(code.indexOf("### Definition of done"), code.indexOf("### Handoff"));
      const merge = done.indexOf("- The branch has the newest `origin/main`: you fetched it and merged it into the branch before the\n  checks below.");
      assert.equal(merge, done.indexOf("\n- ", done.indexOf("in this order:")) + 1, `${project}: the merge is the first step`);
      assert.doesNotMatch(done, /merges cleanly with the latest/, project);
    }
  });

  test("the rendered rules avoid duplicates, and YADA's base prompt allows npm test", async () => {
    const { readProjectPrompt } = await module();
    const project = pack;
    for (const name of ["base", "code"]) assert.doesNotMatch(await readProjectPrompt(project, name, undefined, run) as string, /step 1/, project);
  });

  test("every Fixer fixes a small defect on main that blocks a required fix and reports blocked only for a product choice", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const fixer = squash(await readRolePrompt(project, "Fixer") as string);
      for (const part of [
        "A defect on main can block a required fix.",
        "When the fix of that defect is small and inside the files that this pull request changes or that a finding names, fix it in this pull request, and list it as a deviation in the @review comment.",
        "Do not report [paseo-fix:blocked] for such a defect unless its fix needs a product choice.",
      ]) assert.equal(count(fixer, part), 1, `${project}: ${part}`);
    }
  });

  test("the Reviewer gives a P1 for a missing required item listed as a deviation and for an unsupported Book claim, and the Documenter waits for a later issue", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const reviewer = squash(await readRolePrompt(project, "Reviewer", runtime(project, "Reviewer")) as string);
      const documenter = squash(await readRolePrompt(project, "Documenter", runtime(project, "Documenter")) as string);

      for (const part of [
        "Before the verdict, map each required item and each required evidence item of the brief (spec, plan, subtask, or issue text) to its artifact in the pull request.",
        "Show this map in the review.",
        "A required item without its artifact is a P1 violated requirement, also when the pull request body lists it as a deviation.",
        "A low risk does not change this.",
        "Other deviations listed in the pull request body are acceptable when they preserve the planned behavior. Verify them.",

        "In any pull request, a new or changed Book claim that origin/main does not support is a P1.",
        "An open issue that will change the code, or a later pull request, does not change this.",
        "A numeric claim needs an active token or a value measured on main.",
      ]) assert.equal(count(reviewer, part), 1, `${project} Reviewer: ${part}`);
      assert.equal(count(reviewer, "Deviations listed in the pull request body are acceptable"), 0, project);
      assert.equal(count(reviewer, "a claim that contradicts main is a P1"), 0, project);
      for (const part of [
        "Write only claims that main supports on the day of the merge.",
        "A claim that becomes true only after a later issue waits for that issue.",
      ]) assert.equal(count(documenter, part), 1, `${project} Documenter: ${part}`);
    }
  });

  test("the Reviewer gives a P1 for an explanation in place of an artifact and a verification limit for an image it did not open", async () => {
    const { readRolePrompt } = await module();
    const rows = [
      "Give each row of the map one of four results: \"present\", \"missing\", \"after merge\", or \"approved scope change\".",
      "A \"present\" row names the file or the link of the artifact. An \"approved scope change\" row names the link to the approval.",
      "A row whose artifact is \"not changed\", a generic sample, or an explanation is \"missing\".",
    ];
    {
      const project = pack;
      const reviewer = squash(await readRolePrompt(project, "Reviewer", runtime(project, "Reviewer")) as string);

      for (const part of [...rows,
        "Only an equivalent artifact that shows the requested behavior, or a scope change that the plan or " + owner + " approved, removes it.",
      ]) assert.equal(count(reviewer, part), 1, `${project} Reviewer: ${part}`);
      assert.equal(count(reviewer, "Only an equivalent piece of evidence"), 0, project);

      for (const role of ["Worker", "Documenter"] as const) {
        const prompt = squash(await readRolePrompt(project, role, runtime(project, role)) as string);
        for (const part of [
          "## Brief map",
          "One row for each required item and each required evidence item of the brief.",
          "Its result is \"present\", \"missing\", \"after merge\", or \"approved scope change\".",
          "A \"present\" row names the file or the link of the artifact. An \"approved scope change\" row names the link to the approval.",
          "\"Not changed\", a generic sample, or an explanation is not an artifact: its result is \"missing\".",
          "| Required item | Result | Artifact or approval |",
        ]) assert.equal(count(prompt, part), 1, `${project} ${role}: ${part}`);
      }
    }
  });

  test("the Worker checks each required item before the implementation, maps it before the pull request, and reports a gap as blocked", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const worker = squash(await readRolePrompt(project, "Worker", runtime(project, "Worker")) as string);
      for (const part of [

        "Before the implementation, make sure that you can make each required item and each required evidence item of the brief.",
        "If you cannot make one, the brief is incomplete: stop in the same way, and name the item and the reason.",

        "Before you create the pull request, fill its brief map: map each required item and each required evidence item of the brief to its file or link.",
        "A missing item is not a Suggestion, a deviation, or an explanation. Make it, or stop as step 4 says and open no pull request.",

        "A required test that fails is a missing item, also when it fails on origin/main.",
      ]) assert.equal(count(worker, part), 1, `${project} Worker: ${part}`);
      for (const role of ["Worker", "Documenter"] as const) {
        const prompt = squash(await readRolePrompt(project, role, runtime(project, role)) as string);
        for (const part of [
          "A \"missing\" row is a P1. Only an equivalent artifact that shows the requested behavior, or a scope change that the plan or " + owner + " approved, removes it.",
          "Never write a missing item under Suggestions.",
        ]) assert.equal(count(prompt, part), 1, `${project} ${role}: ${part}`);
      }
    }
  });

  test("the Reviewer gives each required state and width its own row and checks each scope exclusion against the diff", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const reviewer = squash(await readRolePrompt(project, "Reviewer", runtime(project, "Reviewer")) as string);
      for (const part of [

        "Give each required state and each required width its own row.",
        "A file count or a link to a folder does not make a row \"present\": a \"present\" row names its file.",

        "A row that the pull request body lists as a deviation stays \"missing\" until it names the link to an approval.",

        "For each required image, show the file, the image size, your visual inspection, and your comparison with the board or the mockup in separate columns.",
        "Write \"inspected\" only for an image that you opened in this run.",
        "If you did not open a required image, name it as a verification limit and give the manual verdict of step 9. Do not approve.",

        "Also map each scope exclusion of the brief. Compare each change of the diff with each exclusion before you accept the change.",
        "A change that an exclusion forbids is a P1 violated requirement, unless a scope change that the plan or " + owner + " approved names it.",

        "That approval must name the exact departure.",
        "A change of one requirement of the brief, such as its method, does not approve a departure from another requirement that it does not name.",
      ]) assert.equal(count(reviewer, part), 1, `${project} Reviewer: ${part}`);
    }
  });

  test("the Reviewer writes one map header, a line for each verification limit, and only claims of files and searches of its run", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const reviewer = squash(await readRolePrompt(project, "Reviewer") as string);
      for (const part of [

        "Write it as one table with the header `| Required item | Result | Artifact or approval |`, the header of the Worker's brief map.",
        "Write only `present`, `missing`, `after merge`, or `approved scope change` in each Result cell.",
        "Put other columns, such as the image columns, after these three.",
        "Write the scope exclusions in a different table without a `Required item` cell.",

        "Write each verification limit as its own line that starts with `Verification limit:`.",
        "A verification limit gives the manual verdict of step 9. Without a limit, write no such line.",
        "A stop condition or a verification limit applies: REQUEST_CHANGES.",

        "Compare the changed files of the diff with the files that you read in this run.",
        "Each claim names a file that this run read, or a search that this run ran.",
        "A required check that this run did not do is a verification limit, not a claim.",

        "The equivalent of a required run is a run of the same workflow on the same runner.",

        "A local capture is not a board reference.",
      ]) assert.equal(count(reviewer, part), 1, `${project} Reviewer: ${part}`);

      assert.equal(count(reviewer, "state that as a verification limit"), 0, project);
      assert.equal(count(reviewer, "state the limit"), 0, project);
      assert.equal(count(reviewer, "state a verification limit"), 0, project);
    }
  });

  test("the base prompt keeps the complete test output in a temporary file and takes the exit status of the test process as the result", async (t) => {
    const { readProjectPrompt } = await module();

    {
      const project = pack;
      const base = await readProjectPrompt(project, "base", undefined, run) as string;
      const section = base.slice(base.indexOf("### Keep test runs bounded"), base.indexOf("### Hosted environments"));
      const command = /`(log=\$\(mktemp\);[^`]*)`/.exec(section)?.[1];
      assert.equal(command, limitCommand, project);

      const prose = squash(section);
      for (const rule of ["Do not pipe the test command", "600000 ms for `timeout -k 30 480`", "The exit status is the result of the run",
        "A filter of the summary", "is not a result", "Read it again before you run the same tests again"]) assert.ok(prose.includes(rule), `${project}: ${rule}`);
    }
  });
  const limitRules = [
    "A repro command runs code to reproduce or diagnose a failure, for example `node --prof <script>`.",
    "A command that only lints, typechecks, or builds keeps its own form.",
    "`0` is a pass. `124` is the time limit.",
    "`137` is a kill: the time limit after 480 s, or the memory cap before.",
    "`134`, or `heap out of memory` in the log, is the heap limit.",
    "do not run the command without the limit prefix",
  ];
  const rerunRule = "When a command ends at a limit of step 3, do not run the same command again, also not on `origin/main`.";
  const rerunRules = [rerunRule, "First make the case smaller, for example one test or a smaller input.",
    "Never raise or remove a limit to get a result."];
  test("each rendered prompt runs test and repro commands under the memory limits, and every test command form starts with the limit prefix", async () => {
    const { readProjectPrompt, readRolePrompt } = await module();
    {
      const project = pack;
      const prompts: [string, string][] = [];
      for (const role of roles) prompts.push([role, await readRolePrompt(project, role, runtime(project, role)) as string]);
      for (const name of ["base", "code"]) prompts.push([name, await readProjectPrompt(project, name, undefined, run) as string]);
      for (const [name, prompt] of prompts) {
        const flat = squash(prompt);
        if (name !== "code") {
          assert.equal(count(flat, `\`${limitCommand}\``), 1, `${project} ${name}: the command`);
          for (const rule of [...limitRules, ...rerunRules]) assert.equal(count(flat, rule), 1, `${project} ${name}: ${rule}`);
        }
        assert.equal(count(flat, "run again only the case that did not complete"), 0, `${project} ${name}`);
      }
    }
  });

  test("the base prompt names the idle grace as the shortest idle limit and keeps each background job's timeout below it", async () => {
    const { readProjectPrompt } = await module();
    const minutes = `${idleGraceMs / 60_000} minutes`;
    {
      const project = pack;
      const base = squash(await readProjectPrompt(project, "base") as string);
      const tests = base.slice(base.indexOf("### Keep test runs bounded"), base.indexOf("### Hosted environments"));
      for (const rule of [`The idle limit is the role's \`idleTimeout\` or ${minutes}, the longer of the two.`,
        `Give each background job a timeout below ${minutes}.`]) assert.equal(tests.split(rule).length, 2, `${project}: ${rule}`);
      assert.equal(base.includes("10 minutes"), false, project);
    }
  });

  test("the base prompt prints each temporary path, reads a background command through its task output, and posts only a new message file", async () => {
    const { readProjectPrompt } = await module();
    {
      const project = pack;
      const base = squash(await readProjectPrompt(project, "base") as string);
      const tests = base.slice(base.indexOf("### Keep test runs bounded"), base.indexOf("### Hosted environments"));
      assert.ok(tests.includes(`\`${limitCommand}\``), project);
      for (const rule of ["Later commands use the printed path, not the variable",
        "read its result through the task output of your shell tool", "Never wait for it with `pgrep`, `pkill`, or a monitor"]) {
        assert.equal(tests.split(rule).length, 2, `${project}: ${rule}`);
      }
      const reviews = base.slice(base.indexOf("### Reviews and signatures"), base.indexOf("### Roles, prompts and templates"));
      for (const rule of ["Write each message that you post on GitHub to a new file from `mktemp`", "If the write fails, stop",
        "Post only that file"]) assert.equal(reviews.split(rule).length, 2, `${project}: ${rule}`);
    }
  });

  test("a failure also occurs on main only when the same test case fails there with the same error", async () => {
    const { readProjectPrompt } = await module();
    {
      const project = pack;
      const base = squash(await readProjectPrompt(project, "base") as string);
      const tests = base.slice(base.indexOf("### Keep test runs bounded"), base.indexOf("### Hosted environments"));
      for (const rule of ["A failure also occurs on main only when the same test case fails on `origin/main` with the same error",
        "A run on main that selects no test, also with exit 0, stops at an earlier step, or fails in other tests proves nothing",
        "write \"not known\"", "commit your task edits first", "Record the task SHA and MAIN_SHA",
        "switch back to the task SHA and check that `HEAD` is the task SHA"]) {
        assert.equal(tests.split(rule).length, 2, `${project}: ${rule}`);
      }
    }
  });

  test("the base prompt starts with the order of rules, and the Architect's transition rule gives way to the project's rules", async () => {
    const { readProjectPrompt } = await module();
    const order = "# Base prompt\n\nThese rules apply to every automated agent that works in this repository. Three sets of rules apply\n" +
      "to you, in this order:\n\n" +
      "1. The rules of {{project}}: the rules in these prompts about {{project}}'s own product, files,\n" +
      "   commands, stack, and people. They win over your role prompt and over the generic rules.\n" +
      "2. Your role prompt. It wins over the generic rules.\n" +
      "3. The generic rules, which apply to every project.\n\n" +
      "Where two rules differ, follow the one that comes first in this order.\n";
    assert.ok((await text("base.md")).startsWith(order));
    for (const [project, name] of projects) {
      assert.ok((await readProjectPrompt(project, "base", undefined, run) as string).startsWith(order.replaceAll("{{project}}", name)), project);
    }
    assert.doesNotMatch(await text("base.md"), /your role prompt wins/);
    assert.match(await text("architect.md"), /Unless \{\{project\}\}'s rules say otherwise, plan changes to stored data/);
  });
  const codeRoles = ["Worker", "Fixer", "Documenter"] as const;
  test("only the Worker, the Fixer, and the Documenter get the code rules, and no other rendered prompt holds a commit, push, or pull request rule", async () => {
    const { readProjectPrompt, readRolePrompt } = await module();
    {
      const project = pack;
      const code = await readProjectPrompt(project, "code", undefined, run) as string;
      assert.match(code, /^# Code rules\n/, project);
      const base = await readProjectPrompt(project, "base", undefined, run) as string;
      for (const rule of codeRules) assert.doesNotMatch(base, rule, `${project} base: ${rule}`);
      for (const role of roles) {
        const rendered = await readRolePrompt(project, role, runtime(project, role)) as string;
        if ((codeRoles as readonly string[]).includes(role)) {
          const own = await readProjectPrompt(project, "code", undefined, { max_runtime: runtime(project, role) }) as string;
          assert.ok((body(rendered) as string).startsWith(`${base}\n${own}\n`), `${project} ${role}`);
          continue;
        }
        assert.ok(!rendered.includes(squash(code).slice(0, 200)), `${project} ${role}`);
        for (const rule of codeRules) assert.doesNotMatch(rendered, rule, `${project} ${role}: ${rule}`);
      }
    }
  });

  test("no prompt or template names a codex/ branch", async () => {
    const { readdir } = await import("node:fs/promises");
    const { readProjectPrompt, readRolePrompt } = await module();
    const codex = /(?<![.\w])codex\//;
    {
      const project = pack;
      for (const name of ["base", "code"]) assert.doesNotMatch(await readProjectPrompt(project, name, undefined, run) as string, codex, `${project} ${name}`);
      for (const role of roles) assert.doesNotMatch(await readRolePrompt(project, role, runtime(project, role)) as string, codex, `${project} ${role}`);
    }
    for (const file of await readdir(prompts, { recursive: true })) {
      if (file.endsWith(".md")) assert.doesNotMatch(await text(file), codex, file);
    }

    assert.match(await text("worker.md"), /create a new branch yada\/issue-NUMBER-st-N-\{\{branch_slug\}\}/);
    assert.match(await text("documenter.md"), /create a new branch yada\/docs-NUMBER-\{\{branch_slug\}\}/);
    {
      const project = pack;
      assert.match(await readRolePrompt(project, "Worker", runtime(project, "Worker")) as string, /create a new branch yada\/issue-NUMBER-st-N-<short-slug>/, project);
      assert.match(await readRolePrompt(project, "Documenter", runtime(project, "Documenter")) as string, /create a new branch yada\/docs-NUMBER-<short-slug>/, project);
    }
  });

  test("the Documenter starts from the review's Book findings, searches each old phrase alone, follows each claim, and keeps one table in one pull request", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const documenter = squash(await readRolePrompt(project, "Documenter") as string);
      for (const part of [

        "Start these lists with each Book finding of the reviews of the pull requests in scope.",

        "Search for each old phrase alone, and show the lines around each match.",
        "Do not filter the results for a second word, and do not cut them short.",
        "Read each match in full before you mark it updated, still true or not affected.",

        "Follow each claim to its final effect in the code, also through its fallbacks and exceptions, before you mark it true or still true.",

        "Changes to the same table or paragraph always go in one pull request.",
      ]) assert.equal(count(documenter, part), 1, `${project} Documenter: ${part}`);
    }
  });

  test("each rendered Worker prompt commits a note for a subtask that changes no file, and opens no pull request when main already has the change", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const worker = squash(await readRolePrompt(project, "Worker") as string);
      const step = worker.slice(worker.indexOf(" 5. Open one pull request"), worker.indexOf(" 6. Comment on the issue"));
      assert.ok(step.includes("When the subtask changes no file, commit one short note that links the evidence. An example is a brief that asks only for evidence, such as screenshots or measurements. " +
        "Use the path that the brief names, or else `docs/evidence/issue-NUMBER.md`. Then open the pull request as this step says."), project);
      assert.ok(step.includes("When origin/main already has the change that the brief asks for, open no pull request. " +
        "Comment on the issue with the commits of origin/main that contain the change, remove agent:in-progress, and call hub.finish_execution."), project);
    }
  });

  test("each rendered Architect prompt says one time that a missing part is work to plan, in its Faithful check", async () => {
    const { readRolePrompt } = await module();
    const sentence = "A part that does not exist yet is work to plan, not a reason to drop a requirement of the brief.";
    {
      const project = pack;
      const architect = await readRolePrompt(project, "Architect") as string;
      assert.equal(architect.split(sentence).length, 2, project);
      assert.ok(architect.includes(`   - Faithful: scope matches the brief. No user-visible behavior was added, dropped or changed. No AC was rewritten or added. ${sentence}\n`), project);
    }
  });

  test("each rendered Architect prompt orders subtasks that change the same file or component, and traces a shared component to each layout", async () => {
    const { readRolePrompt } = await module();
    const order = "When two subtasks change the same file, symbol or shared component, put one of them in the Depends on line of the other. Or let one subtask own the shared change.";
    const trace = "- Trace each shared component that a subtask changes to each route and layout that uses it, also a layout that the brief excludes. For each excluded layout that uses it, give a check before and after the change.\n";
    {
      const project = pack;
      const architect = await readRolePrompt(project, "Architect") as string;
      assert.equal(architect.split(order).length, 2, project);
      assert.equal(architect.split(trace).length, 2, project);
      assert.ok(architect.includes(`Give each schema and interface one owner. ${order}\n${trace}`), project);
    }
  });

  test("the code rules of the project search the Book and its index for each changed name, value, and command", async () => {
    const { readRolePrompt } = await module();

    {
      const project = pack;
      const rules = [
        "Before the final checks, search the Book for each name, value, and command that the change adds, changes, or removes.",
        `Search for the old text and the new text, also in the Book index, \`${bookIndex}\`.`,
        "Update each page that the search finds, in the same pull request, and name these pages in the Documentation section of the pull request.",
        "A Book claim about current behavior names the code that does it.",
        "Write a rule that the code does not obey yet as a rule, not as current behavior.",
      ];
      for (const role of ["Worker", "Fixer", "Documenter"] as const) {
        const prompt = squash(await readRolePrompt(project, role, runtime(project, role)) as string);
        for (const rule of rules) assert.equal(count(prompt, rule), 1, `${project} ${role}: ${rule}`);
      }
      const reviewer = squash(await readRolePrompt(project, "Reviewer", runtime(project, "Reviewer")) as string);
      for (const rule of rules) assert.equal(count(reviewer, rule), 0, `${project} Reviewer: ${rule}`);
    }
  });

  test("the Worker and the Reviewer mark an item that needs the merge \"after merge\", and the review checks it", async () => {
    const { readRolePrompt } = await module();
    {
      const project = pack;
      const worker = squash(await readRolePrompt(project, "Worker", runtime(project, "Worker")) as string);
      for (const part of [
        "An item of the brief that only the merge can show, such as a live timer pass or a card move, is not missing.",
        "List each such item as \"after merge: <check>\" in the progress comment and in the pull request body.",
        "Its row in the brief map has the result \"after merge\" and names the check.",

        "Do not put it under Suggestions, Notes, or a follow-up section.",

        "An \"after merge\" row names the check after the merge, for an item that only the merge can show.",
      ]) assert.equal(count(worker, part), 1, `${project} Worker: ${part}`);
      const reviewer = squash(await readRolePrompt(project, "Reviewer", runtime(project, "Reviewer")) as string);
      for (const part of [
        "An item that only the merge can show, such as a live timer pass or a card move, gets the result \"after merge\", not \"present\".",
        "An \"after merge\" row names the check after the merge.",

        "A local test or a note is not live evidence for such an item.",
        "An \"after merge\" row does not block the approval.",
        "No blockers, each map row \"present\", \"after merge\", or \"approved scope change\", no verification-limit line, mergeable is MERGEABLE, and headRefOid is HEAD_SHA: APPROVE.",
      ]) assert.equal(count(reviewer, part), 1, `${project} Reviewer: ${part}`);
      assert.equal(count(reviewer, "Write only `present`, `missing`, or `approved scope change` in each Result cell."), 0, project);
    }
  });

  test("the Worker and the Fixer make no other worktree but the pr-evidence worktree of the code rules", async () => {
    const { readProjectPrompt, readRolePrompt } = await module();
    const rule = "Make no other worktree. The one exception is the `pr-evidence` worktree that the code rules of the project describe. Do not use a temporary index.";
    {
      const project = pack;
      for (const role of ["Worker", "Fixer"]) {
        const prompt = squash(await readRolePrompt(project, role, runtime(project, role)) as string);
        assert.equal(count(prompt, rule), 1, `${project} ${role}`);
        assert.equal(count(prompt, "make another worktree"), 0, `${project} ${role}`);
        assert.equal(count(prompt, "Make no other worktree, and"), 0, `${project} ${role}`);
      }
    }
  });

  test("the Worker prompts carry out a Stack line, open the stacked pull request at once, and write the stacked comment for a restack, and the code rules allow its rebase", async () => {
    const { readProjectPrompt, readRolePrompt } = await module();
    const worker = [
      "When your command has a \"Stack:\" line after its \"Brief:\" line, your branch builds on the head of the pull request that the line names, before that pull request merges.",
      "Fetch that head with `git fetch origin refs/pull/<n>/head`, where <n> is the number of that pull request, and read its head branch with `gh pr view <n> --json headRefName`.",
      "\"Stack: PR <url> of #<B> at <H>.\": create your branch from <H>.",
      "With \"Your branch <branch> is on <base>.\", fetch and check out <branch> instead, and run `git rebase --onto <H> <base>`.",
      "Do the steps of the subtask, run the final checks, and push the branch with `--force-with-lease`. Then open the pull request at once, as step 5 says, with that branch as its base, not main: `gh pr create --base <head branch>`.",
      "Its body has the line \"Stack: on #<n>\" after its lead lines. YADA changes its base to main after that pull request merges.",
      "\"Stack: PR <url> of #<B> merged. Your branch <branch> is on <base>.\": fetch origin, check out <branch>, and run `git rebase --onto origin/main <base>`.",
      "After the rebase, run the final checks, push the branch with `--force-with-lease`, and open the pull request as step 5 says.",
      "When an open pull request of your branch exists, open no second one. Comment on the issue with exactly these five lines and nothing else: the line 🔨 **Worker**, the line [paseo-worker:stacked], `Branch: <branch>`, `Head: <commit>` with the commit of the branch that you pushed, and `Base: <commit>` with the commit that you rebased it on.",
    ];
    const code = "- One exception: a stacked branch. That is a branch that a `Stack:` line of your command names, or whose pull request has the branch of another pull request as its base. Do not merge `origin/main` into it: where these rules say `origin/main`, use the base branch of its pull request. When a `Stack:` line of your command names it, rebase it as your role prompt says and push it with `--force-with-lease`, also after its pull request opens. For this branch, this exception wins over the other rules of these code rules on `origin/main` and on force pushes.";
    {
      const project = pack;
      const rendered = squash(await readRolePrompt(project, "Worker") as string);
      for (const part of worker) assert.equal(count(rendered, squash(part)), 1, `${project} Worker: ${part}`);
      assert.equal(count(squash(await readProjectPrompt(project, "code", undefined, run) as string), squash(code)), 1, `${project} code rules`);
      for (const role of roles.filter((role) => role !== "Worker")) {
        assert.equal(count(await readRolePrompt(project, role) as string, "[paseo-worker:stacked]"), 0, `${project} ${role}`);
      }
    }
  });
}
