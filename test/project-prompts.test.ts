import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { body, roles, text, squash, limitCommand, checkEnvelope } from "./prompt-contract.ts";
const module = () => import("../src/role-prompt.ts");
checkEnvelope("example");
// The weekly docs sweep is gone (#494): no prompt has a sweep mode or leaves work for a sweep, and the Documenter files each page
// that it does not fix as a backlog issue.
test("no prompt has a docs sweep, and the Documenter files each page it does not fix as a backlog issue", async () => {
  for (const role of roles) assert.doesNotMatch(await text(`${role.toLowerCase()}.md`), /@documenter sweep|next sweep|Docs sweep|sweep report|paseo-docs:v1 sweep/, role);
  assert.match(await text("documenter.md"), /For each other page that needs\n\s+a fix, search existing issues, then file one issue labeled agent:backlog that names\n\s+the page and the claims to fix\. Name each issue in your report\./);
});

// Briefs (Book chapters 17 and 22): YADA owns each transition, so the Product, Architect, Worker, and Reviewer prompts work from the
// brief of the command that started the run, and none checks another role's result or approval before it accepts its task.
test("the Product, Architect, Worker, and Reviewer prompts work from their command's brief and check no other role's approval", async () => {
  const briefed = { Product: await text("product.md"), Architect: await text("architect.md"), Worker: await text("worker.md"), Reviewer: await text("reviewer.md") };
  for (const [role, prompt] of Object.entries(briefed)) {
    assert.match(prompt, /Brief:/, role);
    if (role !== "Reviewer") assert.match(prompt, /github\.delivery_id/, role);
    for (const check of [/approved only when/, /An approval label counts only/, /valid approval comments/, /product manager first/, /approval is needed/])
      assert.doesNotMatch(prompt, check, role);
  }
  // A spec or issue brief is built as one pull request, ST-1, and an open one is answered with its link.
  assert.match(briefed.Worker, /as one subtask, ST-1/);
  assert.match(briefed.Worker, /If an open pull request already\s+covers the chosen subtask, and your command has no "Stack:" line, reply once with its link and finish\./);
  // Without a plan subtask, the Reviewer's yardstick is the brief of the newest @worker by the lead or the owner.
  assert.match(briefed.Reviewer, /newest @worker comment/);
  assert.match(briefed.Reviewer, /unmet part of that brief/);
  // A sub-issue's Worker builds the one subtask of its description, reads nothing from the parent, and its pull request closes the
  // sub-issue alone. The Reviewer reviews it against that description.
  assert.match(briefed.Worker, /"Brief: the description of sub-issue #NUMBER by \{\{lead\}\}\."/);
  assert.match(briefed.Worker, /Read nothing from the parent issue\./);
  assert.match(briefed.Worker, /"Closes #NUMBER" follows instead of "Part of #NUMBER", and the body names no\s+other issue/);
  assert.match(briefed.Reviewer, /a sub-issue's description by \{\{lead\}\}, whose subtask is the\s+specification/);
  // The Architect keeps its own question when the spec cannot be built.
  assert.match(briefed.Architect, /"Spec change needed" open question/);
});

// Issue #184: a pull request closes only its own issue. The Worker names each other issue with Refs, the Reviewer's closing gate hands
// another closing keyword to the Fixer, and the Fixer changes it to Refs in the body.
test("the Worker names each other issue with Refs, the Reviewer's closing gate asks for AR-CLOSES, and the Fixer changes the keyword to Refs", async () => {
  const worker = await text("worker.md");
  const reviewer = await text("reviewer.md");
  const fixer = await text("fixer.md");
  assert.match(worker, /name that issue with "Refs #N", never with a\s+closing keyword/);
  assert.match(reviewer, /Closing gate\./);
  assert.match(reviewer, /closingIssuesReferences/);
  assert.match(reviewer, /a single blocker AR-CLOSES/);
  assert.match(reviewer, /<!-- paseo-closes:v1 head=HEAD_SHA -->/);
  assert.match(fixer, /Closing keywords \(AR-CLOSES\)\./);
  assert.match(fixer, /Work only on AR-CONFLICT, AR-CHECKS, AR-CLOSES/);
  assert.match(fixer, /"Closes #N" to "Refs #N"/);
});

// Stacked pull requests (#stack-prs): the Worker of an "at" command opens its pull request at once, with the head branch of the Stack
// line's pull request as its base and a Stack line in its body. A restack of a branch with an open pull request posts the stacked comment
// and opens no second pull request, and the code rules allow its rebase and force push.
test("the Worker opens a stacked pull request at once on the branch of the Stack line's pull request, and a restack posts the stacked comment", async () => {
  const worker = await text("worker.md");
  const code = await text("code.md");
  assert.match(worker, /--json headRefName/);
  assert.match(worker, /with that branch as its base, not\s+\{\{base_branch\}\}/);
  assert.match(worker, /"Stack: on #<n>"/);
  assert.match(worker, /When an open pull request of your branch exists, open no second one/);
  assert.doesNotMatch(worker, /Open no pull request\./);
  assert.match(code, /also after its pull request opens/);
});

// Issue #158: the Worker named the parent issue in the lead of a sub-issue's pull request, copied a plan's "Fixes #1509", and a Fixer kept
// a body false after its fix. Step 5 of the Worker and the pull request template give the examples of a plan subtask and of sub-issue
// #2024 of #1717, and "Change nothing else" of the Fixer applies only to its AR-CLOSES fix.
test("the Worker and the pull request template give the lead of a plan subtask and of sub-issue #2024 of #1717", async () => {
  const worker = await text("worker.md");
  const step5 = worker.slice(worker.indexOf("\n5. "), worker.indexOf("\n6. "));
  assert.match(step5, /subtask ST-2 of the plan on issue #1703 starts with "ST-2 of #1703" and\s+"Part of #1703"/);
  assert.match(step5, /Sub-issue #2024 of #1717 starts with "ST-1 of #2024" and "Closes #2024", and\s+names #1717 only as "Refs #1717"/);
  assert.match(step5, /a closing\s+keyword for another issue, such as "Fixes #1509", write "Refs #1509"/);
  assert.match(step5, /Before you create the\s+pull request, compare the number of the lead and the number of the closing keyword with\s+the brief\./);
  for (const path of ["templates/pull_request.md"]) {
    const template = await text(path);
    assert.ok(template.includes('- A subtask of the plan on issue #1703: "ST-2 of #1703" and "Part of #1703".\n'), path);
    assert.ok(template.includes('- Sub-issue #2024 of #1717: "ST-1 of #2024" and "Closes #2024". Name #1717 only as "Refs #1717".\n'), path);
    assert.ok(template.includes("Compare their numbers with the brief before you create the pull request."), path);
    assert.ok(template.includes('Name each other issue with "Refs #N", never with a closing keyword.'), path);
  }
});

test("the Fixer changes nothing else only in its AR-CLOSES fix, and after another fix updates each claim of the body that the fix made false", async () => {
  const fixer = await text("fixer.md");
  assert.match(fixer, /"Closes #N" to "Refs #N"\. In this fix, change nothing else in the body\./);
  assert.doesNotMatch(fixer, /Change nothing else\./);
  assert.match(fixer, /After a fix other than AR-CLOSES, update each claim of the PR body that\s+your fix made false, with gh pr edit NUMBER --body-file\./);
});

test("the Fixer fetches and merges origin/main again just before its last push, and never merges the pull request into main", async () => {
  const fixer = squash(await text("fixer.md"));
  assert.match(fixer, /Just before your last push, run git fetch origin again and merge origin\/\{\{base_branch\}\} into\s+the branch the same way, also when it does not conflict\./);
  assert.match(fixer, /Never edit the canonical checkout, reuse another agent's worktree,\s+force-push, merge the PR into \{\{base_branch\}\}, deploy/);
  assert.doesNotMatch(fixer, /if the branch conflicts with (main|\{\{base_branch\}\}), merge (main|\{\{base_branch\}\}) first/);
});

test("the Reviewer fetches first, always runs the trial merge, and approves only a MERGEABLE pull request at the reviewed head", async () => {
  const reviewer = squash(await text("reviewer.md"));
  const gate = reviewer.slice(reviewer.indexOf("Conflict gate."), reviewer.indexOf("Closing gate."));
  assert.ok(gate.indexOf("git fetch origin") > 0 && gate.indexOf("git fetch origin") < gate.indexOf("gh pr view NUMBER --json mergeable,headRefOid"));
  assert.match(gate, /Always run a trial merge of origin\/\{\{base_branch\}\}/);
  assert.match(gate, /If mergeable is CONFLICTING, or the trial merge has a conflict, do not review the code:/);
  assert.match(gate, /Read the value of mergeable itself\. The exit status of a command does not show it\./);
  const step9 = reviewer.slice(reviewer.indexOf(" 9. Submit"));
  assert.match(step9, /Just before submitting, run git fetch origin again, run the trial merge of the conflict\s+gate again, and read mergeable and headRefOid again\./);
  // The verdicts are a default block, which a project in login mode replaces (Book chapter 17, "Default blocks").
  assert.match(step9, /\{\{block:verdicts\}\}/);
  assert.match(squash(await text("defaults/reviewer.md")), /mergeable is MERGEABLE, and headRefOid is HEAD_SHA: APPROVE\./);
  assert.match(step9, /When mergeable is not MERGEABLE or headRefOid is not HEAD_SHA, write it on a\s+verification-limit line\./);
});

// The first message (Book chapters 17 and 18): each role starts from the context after the event context, which names what it holds,
// and reads GitHub only for what it needs and the context does not hold. No prompt has a thread snapshot or a rule to read GitHub again
// before each write, and no brief is a quoted text.
test("each role prompt names the context of its first message and reads GitHub only for what that context does not hold", async () => {
  const holds: Readonly<Record<string, RegExp>> = {
    "product.md": /It holds your command, the issue comment whose node ID is github\.delivery_id, with the answers that it quotes, your brief with its text, and on a revision your previous spec and each earlier @pm command since that spec\./,
    "architect.md": /It holds your command with the answers that it quotes, your brief with its text, and on a revision your previous plan and each earlier @architect command since that plan\./,
    "worker.md": /It holds your command, your brief with its text, and with a plan brief\s+the product spec\./,
    "reviewer.md": /It holds the pull request's\s+head commit, your earlier reviews of it, and for a subtask pull request the brief of\s+the issue's newest @worker with its text, and the product spec with a plan brief, and\s+\{\{owner\}\}'s decisions\./,
    "fixer.md": /It holds the pull request's head commit, the brief of the issue's\s+newest @worker with its text, \{\{owner\}\}'s decisions, and the review that started you, with\s+its findings\./,
    "documenter.md": /It holds your command, and the product\s+spec and the plan when the issue has them\./,
  };
  for (const [role, held] of Object.entries(holds)) {
    const prompt = await text(role);
    assert.match(prompt, /Start from the context after\s+the\s+event context\./, role);
    assert.match(prompt, held, role);
    assert.match(prompt, /Read\s+GitHub\s+only\s+for\s+what\s+you\s+need\s+and\s+the\s+context\s+does\s+not\s+hold\./, role);
    for (const gone of [/thread\s+snapshot/, /again\s+before\s+each\s+write/, /with the text that it quotes/, /the quoted (title|subtask|plan)/, /at its admission of <time>:/]) {
      assert.doesNotMatch(prompt, gone, role);
    }
  }
});

test("no role prompt repeats the base prompt's rules on merges, commits, and ready pull requests, and YADA's base prompt allows npm test", async () => {
  for (const role of roles) {
    const prompt = await text(`${role.toLowerCase()}.md`);
    for (const repeated of [/normal\s+merge\s+commit/, /Never\s+rebase/, /Conventional\s+Commit\s+title/, /ready[- ]for[- ]review/, /ready\s+for\s+review/, /starts\s+the\s+automated\s+review/]) {
      assert.doesNotMatch(prompt, repeated, role);
    }
  }
});

test("only test/book.test.ts and test/config-example.test.ts read the Book pages", async () => {
  const { readdir } = await import("node:fs/promises");
  const reads = new RegExp(["new URL\\(\"\\.\\.", "book"].join("/"));
  const readers = [];
  for (const file of (await readdir(new URL(".", import.meta.url))).sort()) {
    if (file.endsWith(".ts") && reads.test(await readFile(new URL(file, import.meta.url), "utf8"))) readers.push(file);
  }
  assert.deepEqual(readers, []);
});

test("the bounded test procedure preserves output and exit status", async (t) => {
  const procedure = limitCommand;
  // Pack tests compare each rendered procedure with this literal before execution.
  if (process.platform !== "linux") {
    t.skip("the limit prefix needs systemd-run, which exists only on Linux");
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "yada-test-procedure-"));
  try {
    await writeFile(join(directory, "fails.test.mjs"), "import test from 'node:test';\ntest('passes', () => {});\ntest('fails', () => { throw new Error('expected failure'); });\n");
    await writeFile(join(directory, "passes.test.mjs"), "import test from 'node:test';\ntest('passes', () => {});\n");
    // The heap limit reaches the node --test child: 2048 MB of old space and the young space (#668).
    await writeFile(join(directory, "heap.test.mjs"), "import test from 'node:test';\nimport assert from 'node:assert';\nimport v8 from 'node:v8';\ntest('heap', () => assert.ok(v8.getHeapStatistics().heap_size_limit <= 2300 * 1024 * 1024));\n");
    for (const reporter of ["tap", "spec"]) {
      for (const [file, status] of [["fails.test.mjs", 1], ["passes.test.mjs", 0], ["heap.test.mjs", 0]] as const) {
        const script = procedure.replace("<command>", `node --test --test-reporter=${reporter} ${file}`);
        // Without NODE_TEST_CONTEXT, the inner node --test is a test process of its own, not a part of this run.
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT"));
        const run = spawnSync("bash", ["-c", script], { cwd: directory, encoding: "utf8", env });
        // A later tool call has only the printed path, not the variable.
        const [path, exit] = run.stdout.trim().split("\n");
        assert.equal(exit, `exit ${status}`, `${reporter} ${file}`);
        const log = path.replace(/^log: /, "");
        const output = await readFile(log, "utf8");
        await rm(log);
        assert.match(output, reporter === "tap" ? /^# pass 1$/m : /^ℹ pass 1$/m, `${reporter} ${file}`);
        if (status === 1) assert.match(output, /expected failure/, reporter);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
// The runs of six words that a role prompt shares with the base prompt: a rule of the base prompt that the role prompt repeats.
function sharedRuns(prompt: string, base: string, length = 6): string[] {
  const words = (source: string) => source.toLowerCase().match(/[\p{L}\p{N}_'{}:-]+/gu) ?? [];
  const runs = (list: string[]) => list.slice(0, Math.max(0, list.length - length + 1)).map((_, index) => list.slice(index, index + length).join(" "));
  const known = new Set(runs(words(base)));
  return [...new Set(runs(words(prompt)).filter((run) => known.has(run)))];
}

test("sharedRuns finds a base rule that a role prompt repeats in other words", () => {
  const base = "- Dispute a wrong finding with concrete evidence (a test, a repro, or an exact trace) instead of\n  changing correct code.\n";
  const fixer = "Dispute it instead, with concrete\n  evidence: a test, a repro, or an exact code trace.\n";
  assert.deepEqual(sharedRuns(fixer, base), ["a test a repro or an", "test a repro or an exact"]);
  assert.deepEqual(sharedRuns("Dispute it with a test or a repro.\n", base), []);
});

// One place for each rule (Book chapter 17): no role prompt repeats a rule of the base prompt, also in other words.
test("no role prompt shares a run of six words with the base prompt or the code rules", async () => {
  const base = `${await text("base.md")}\n${await text("code.md")}`;
  for (const role of roles) assert.deepEqual(sharedRuns(await text(`${role.toLowerCase()}.md`), base), [], role);
});

test("readRolePrompt gives the Auditor the base prompt and its role prompt, without the code rules and templates", async (t) => {
  const { readRolePrompt, roleTemplates } = await module();
  const tree = await mkdtemp(join(tmpdir(), "yada-prompts-"));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const directory = join(tree, "prompts");
  await mkdir(directory);
  await mkdir(join(tree, "projects", "one", "prompts"), { recursive: true });
  await writeFile(join(directory, "base.md"), "# Base prompt\n\nFor {{owner}}.\n");
  await writeFile(join(directory, "code.md"), "# Code rules\n\nCommit for {{owner}}.\n");
  await writeFile(join(directory, "auditor.md"), "Audit for {{owner}}.\n");
  await writeFile(join(tree, "projects", "one", "prompts", "values.json"), JSON.stringify({ owner: "Ana" }));
  assert.deepEqual(roleTemplates.Auditor, []);
  assert.equal(body(await readRolePrompt("one", "Auditor", "1h", pathToFileURL(`${directory}/`))), "# Base prompt\n\nFor Ana.\n\n# Role prompt\n\nAudit for Ana.\n");
});
