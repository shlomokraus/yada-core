import assert from "node:assert/strict";
import test from "node:test";
const reader = () => import("../src/hub-plan.ts");

// A predecessor given as a number is `ST-k` of the same plan, and one given as text is as written: `#N ST-k` or `#N`.
const subtask = (number: number, title: string, dependsOn: readonly (number | string)[] = []) =>
  ({ id: `ST-${number}`, number, title, dependsOn: dependsOn.map((other) => typeof other === "number" ? `ST-${other}` : other) });

const marker = "<!-- paseo-architect:v1 revision=3 blocked=false commit=0123abcd -->";
// A small plan comment: an ST heading under Design that does not count, the Subtasks section, and the marker.
const plan = (subtasks: string, end = marker) => [
  "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Design", "", "### ST-1: design notes", "", "- Depends on: ST-9.", "",
  "## Subtasks", "", subtasks, "", "## Implementation steps", "", "1. Build it.", "", end,
].join("\n");
const one = (depends: string) => plan(["### ST-1: One", "", "- Kind: build", "- Depends on: None.", "", "### ST-2: Two", "", depends].join("\n"));

test("a Depends on line names its predecessors in its first sentence", async () => {
  const { hubPlan } = await reader();
  const cases: Record<string, readonly number[]> = {
    "- Depends on: None.": [],
    "- Depends on: none": [],
    "- Depends on: nothing. It can merge before or after ST-1.": [],
    "- **Depends on:** None (#987 is merged).": [],
    "- Depends on: ST-1.": [1],
    "- Depends on: ST-1 merged.": [1],
    "- Depends on: ST-1. It also needs ST-3.": [1],
    "- Depends on: ST-1 and ST-1.": [1],
    "- Depends on: ST-1, only to avoid a conflict in `listening.md`. The code does not need ST-1.": [1],
    "- Depends on: ST-1, for C-1.": [1],
    "- Depends on: ST-1 (the `scored` answer).": [1],
    "- Depends on: `ST-1` completed.": [1],
    "- Depends on: ST-1 and\n  ST-3.": [1, 3],
  };
  for (const [line, dependsOn] of Object.entries(cases)) {
    const text = plan(["### ST-1: One", "- Depends on: None.", "### ST-2: Two", line, "### ST-3: Three", "- Depends on: None."].join("\n"));
    const read = hubPlan(text);
    assert.ok(typeof read !== "string", `${line}: ${read}`);
    assert.deepEqual(read.subtasks[1].dependsOn, dependsOn.map((other) => `ST-${other}`), line);
  }
});

test("a range names each subtask in it, and a subtask's own ID is left out", async () => {
  const { hubPlan } = await reader();
  const read = hubPlan(plan([
    "### ST-1: One", "- Depends on: None.", "### ST-2: Two", "- Depends on: ST-1.", "### ST-3: Three", "- Depends on: ST-1 through ST-3.",
    "### ST-4: Four", "- Depends on: ST-1 to ST-2 and ST-3.", "### ST-5: Five", "- Depends on: ST-2 – ST-4, ST-1.",
  ].join("\n")));
  assert.ok(typeof read !== "string", read);
  assert.deepEqual(read.subtasks.map((each) => each.dependsOn), [[], ["ST-1"], ["ST-1", "ST-2"], ["ST-1", "ST-2", "ST-3"], ["ST-2", "ST-3", "ST-4", "ST-1"]]);
});

test("a Depends on line names subtasks of other issues and whole issues, which the plan does not check", async () => {
  const { hubPlan } = await reader();
  const cases: Record<string, readonly string[]> = {
    "- Depends on: #1487 ST-1. It gives the tokens.": ["#1487 ST-1"],
    "- Depends on: #1487 ST-1, #1487 ST-3. They give the tokens.": ["#1487 ST-1", "#1487 ST-3"],
    "- Depends on: #1610. #1610 provides C-3.": ["#1610"],
    "- Depends on: ST-1, #1627, #1629. Each named issue must have all its subtasks in main.": ["ST-1", "#1627", "#1629"],
    "- Depends on: #966 ST-1 to ST-3.": ["#966 ST-1", "#966 ST-2", "#966 ST-3"],
    "- Depends on: ST-1 through ST-2 and #966 ST-1 – ST-2.": ["ST-1", "#966 ST-1", "#966 ST-2"],
    "- Depends on: #1487 ST-9 and #1487 ST-9 (the shell).": ["#1487 ST-9"],
    "- Depends on: ST-1, #1488 ST-2. They give `recipientName` and `CatalogWidget`.": ["ST-1", "#1488 ST-2"],
  };
  for (const [line, dependsOn] of Object.entries(cases)) {
    const read = hubPlan(plan(["### ST-1: One", "- Depends on: None.", "### ST-2: Two", line].join("\n")));
    assert.ok(typeof read !== "string", `${line}: ${read}`);
    assert.deepEqual(read.subtasks[1].dependsOn, dependsOn, line);
  }
  assert.equal(hubPlan(one("- Depends on: #966 ST-3 to ST-1.")), 'its ST-2 has a Depends on line that cannot be read: "#966 ST-3 to ST-1"');
});

test("a Depends on line with words around its references names each reference in it", async () => {
  const { hubPlan } = await reader();
  const cases: Record<string, readonly string[]> = {
    "- Depends on: Not ready. It waits for ST-1.": ["ST-1"],
    "- Depends on: Not ready. It waits for ST-1 and Coordinator's go on #1659.": ["ST-1"],
    "- Depends on: Not ready. It waits for ST-1 and #1660.": ["ST-1", "#1660"],
    "- Depends on: #1053 ST-1 in main.": ["#1053 ST-1"],
    "- Depends on: ST-1, and a deploy that Coordinator authorizes.": ["ST-1"],
    "- Depends on: ST-1 (and #1053 ST-2 to ST-3).": ["ST-1", "#1053 ST-2", "#1053 ST-3"],
    "- Depends on: `ST-1` in main, and\n  ST-2 when it is merged.": ["ST-1"],
  };
  for (const [line, dependsOn] of Object.entries(cases)) {
    const read = hubPlan(plan(["### ST-1: One", "- Depends on: None.", "### ST-2: Two", line].join("\n")), 1659);
    assert.ok(typeof read !== "string", `${line}: ${read}`);
    assert.deepEqual(read.subtasks[1].dependsOn, dependsOn, line);
  }
});

test("a reference to the plan's own issue as a whole is left out", async () => {
  const { hubPlan } = await reader();
  const read = hubPlan(one("- Depends on: ST-1, #1659, #1660."), 1659);
  assert.ok(typeof read !== "string", read);
  assert.deepEqual(read.subtasks[1].dependsOn, ["ST-1", "#1660"]);
  const without = hubPlan(one("- Depends on: ST-1, #1659, #1660."));
  assert.ok(typeof without !== "string", without);
  assert.deepEqual(without.subtasks[1].dependsOn, ["ST-1", "#1659", "#1660"]);
});

test("the plan gives the marker's revision and blocked flag, and each title without its (new) or (changed) mark", async () => {
  const { hubPlan } = await reader();
  const subtasks = ["### ST-2 (new): Two", "- Depends on: None.", "### ST-1: One (changed)", "- Depends on: ST-2.", "### OP-1: Operator step", "- Depends on: ST-9."];
  assert.deepEqual(hubPlan(plan(subtasks.join("\n"), "<!-- paseo-architect:v1 revision=12 blocked=true -->")), {
    revision: 12, blocked: true, subtasks: [subtask(2, "Two"), subtask(1, "One", [2])],
  });
});

test("a plan that cannot be read gives the reason", async () => {
  const { hubPlan } = await reader();
  const cases: Record<string, string> = {
    [plan("### ST-1: One\n- Depends on: None.", "")]: "it has no plan marker",
    [plan("### ST-1: One\n- Depends on: None.", "<!-- paseo-architect:v1 revision=R blocked=B commit=SHA -->")]: "it has no plan marker",
    [plan("### ST-1: One\n- Depends on: None.", `${marker}\n${marker}`)]: "it has more than one plan marker",
    [plan("None.")]: "it has no ST-n heading under ## Subtasks",
    [plan("### ST-1: One\n- Depends on: None.").replace("## Subtasks", "## Steps")]: "it has no ST-n heading under ## Subtasks",
    [plan("### ST-1: One\n- Depends on: None.\n### ST-1: Again\n- Depends on: None.")]: "its ST-1 repeats",
    [plan("### ST-1: One\n- Depends on: None.\n### ST-4b: Split\n- Depends on: None.")]: 'its heading "### ST-4b: Split" cannot be read',
    [plan("### ST-1 One\n- Depends on: None.")]: 'its heading "### ST-1 One" cannot be read',
    [one("- Kind: build")]: "its ST-2 has no Depends on line",
    [one("- Depends on: ST-3 through ST-1.")]: 'its ST-2 has a Depends on line that cannot be read: "ST-3 through ST-1"',
    [one("- Depends on: the design pack.")]: 'its ST-2 has a Depends on line that cannot be read: "the design pack"',
    [one("- Depends on: Not ready. It waits for Coordinator's go.")]: 'its ST-2 has a Depends on line that cannot be read: "Not ready"',
    [one("- Depends on: Not ready. It waits for ST-3 through ST-1.")]: 'its ST-2 has a Depends on line that cannot be read: "Not ready"',
    [one("- Depends on:\n  - ST-1.")]: 'its ST-2 has a Depends on line that cannot be read: ""',
    [one("- Depends on: ST-1 and ST-3.")]: "its ST-2 depends on ST-3, which the plan does not have",
    [plan("### ST-1: One\n- Depends on: ST-2.\n### ST-2: Two\n- Depends on: ST-1.")]: "its Depends on lines form a cycle",
  };
  for (const [text, reason] of Object.entries(cases)) assert.equal(hubPlan(text), reason, reason);
});

test("a reference that words surround is checked against the plan", async () => {
  const { hubPlan } = await reader();
  assert.equal(hubPlan(one("- Depends on: ST-1 (and ST-3).")), "its ST-2 depends on ST-3, which the plan does not have");
  assert.equal(hubPlan(one("- Depends on: Not ready. It waits for ST-3.")), "its ST-2 depends on ST-3, which the plan does not have");
});

test("subtaskText gives a subtask's text from its heading to the next heading of level 3 or less, without trailing blank lines or the plan marker", async () => {
  const { subtaskText } = await reader() as unknown as { subtaskText: (body: string, st: string) => string | null };
  // The last subtask ends at the next section. A heading of level 4 stays in the text, and an ST heading outside ## Subtasks does not count.
  assert.equal(subtaskText(plan("### ST-1: One\n- Depends on: None.\n#### Notes\nMore.\n### ST-2: Two\n- Depends on: ST-1."), "ST-2"), "### ST-2: Two\n- Depends on: ST-1.");
  assert.equal(subtaskText(plan("### ST-1: One\n- Depends on: None.\n#### Notes\nMore.\n### ST-2: Two\n- Depends on: ST-1."), "ST-1"), "### ST-1: One\n- Depends on: None.\n#### Notes\nMore.");
  // A Subtasks section at the end of the comment ends before the plan marker.
  const last = ["## Subtasks", "", "### ST-1: One", "- Depends on: None.", "", marker].join("\n");
  assert.equal(subtaskText(last, "ST-1"), "### ST-1: One\n- Depends on: None.");
  assert.equal(subtaskText(last, "ST-3"), null);
});

test("subtaskText skips the heading lines in a fenced code block", async () => {
  const { subtaskText } = await reader() as unknown as { subtaskText: (body: string, st: string) => string | null };
  // The review repro of PR #66: a shell comment in a fence is not the next heading, and a "## " line in a fence does not end the section.
  const fenced = ["### ST-1: A", "", "- Scope: x", "", "```sh", "# run the tests", "## not a section", "npm test", "```", "- Depends on: None."].join("\n");
  assert.equal(subtaskText(plan(`${fenced}\n\n### ST-2: B\n- Depends on: ST-1.`), "ST-1"), fenced);
  // A tilde fence, and a longer fence that a shorter run does not close.
  const tilde = ["### ST-1: A", "~~~", "### ST-9: no", "~~~", "````", "```", "# no", "````", "- Depends on: None."].join("\n");
  assert.equal(subtaskText(plan(`${tilde}\n### ST-2: B\n- Depends on: ST-1.`), "ST-1"), tilde);
  // An ST heading in a fence is not a subtask.
  assert.equal(subtaskText(plan("### ST-1: A\n```\n### ST-3: no\n```\n- Depends on: None."), "ST-3"), null);
  // A run of backticks with a backtick after it opens no fence, so the heading after it still ends the subtask.
  assert.equal(subtaskText(plan("### ST-1: A\n``` a ` b\n### ST-2: B\n- Depends on: None."), "ST-1"), "### ST-1: A\n``` a ` b");
});

test("endMarkers gives the base commit of a marker that names one, and no commit for a marker without it", async () => {
  const { endMarkers, hubPlan } = await reader();
  assert.deepEqual(endMarkers(marker, "architect"), [{ revision: 3, blocked: false, commit: "0123abcd" }]);
  assert.deepEqual(endMarkers("<!-- paseo-architect:v1 revision=2 blocked=true -->", "architect"), [{ revision: 2, blocked: true }]);
  assert.deepEqual(endMarkers("<!-- paseo-pm:v1 revision=4 blocked=false commit=1234abcd -->", "pm"), [{ revision: 4, blocked: false, commit: "1234abcd" }]);
  // The plan reader keeps only the revision and the blocked flag.
  const read = hubPlan(one("- Depends on: ST-1."));
  assert.ok(typeof read !== "string");
  assert.deepEqual(Object.keys(read), ["revision", "blocked", "subtasks"]);
});
