import assert from "node:assert/strict";
import test from "node:test";

// The pure plan of the flow's writes (Book chapter 22, "Read, decide, execute"): one order for the send pass and for the dry run. The
// module loads inside the tests, as it did while they were marked todo.
const plan = () => import("../src/flow-plan.ts");

const entry = (issue: number, type: string | null) => ({ issue, action: type === null ? null : { type } });

// The released send pass makes the immediate writes in the order of the issues, and the deferred writes after them: the comment posts,
// the closes, and the split stage (the card moves come last, from the board stage).
test("each action type of the flow has one write stage: immediate, or deferred to the posts, the closes, or the splits", async () => {
  const { writeStages } = await plan();
  assert.deepEqual(Object.entries(writeStages).sort(([a], [b]) => a.localeCompare(b)), [
    ["Admission", "post"], ["Close", "close"], ["Closure", "post"], ["Command", "post"], ["Describe", "immediate"], ["Dispatch", "immediate"],
    ["File", "immediate"], ["Hook", "immediate"], ["Judge", "immediate"], ["Label", "immediate"], ["Merge", "immediate"], ["Notice", "post"],
    ["Question", "post"], ["Rerun", "immediate"], ["Retarget", "immediate"], ["Retire", "post"], ["Retitle", "immediate"], ["Split", "split"],
    ["Triage", "post"], ["Unblock", "immediate"], ["Unlabel", "immediate"], ["Withdraw", "post"],
  ]);
});

test("the plan keeps the immediate writes in the order of the issues, then the posts, the closes, and the splits, each in the order of the issues; an issue without an action has no write", async () => {
  const { plannedWrites } = await plan();
  const entries = [
    entry(1, "Merge"), entry(2, "Label"), entry(3, null), entry(4, "Command"), entry(5, "Judge"), entry(6, "Close"), entry(7, "Split"),
    entry(8, "Rerun"), entry(9, "Hook"), entry(10, "Question"),
  ];
  assert.deepEqual(plannedWrites(entries).map(({ issue }) => issue), [1, 2, 5, 8, 9, 4, 10, 6, 7]);
  // Each board order keeps its own order of the immediate writes.
  assert.deepEqual(plannedWrites([entry(2, "Label"), entry(1, "Merge")]).map(({ issue }) => issue), [2, 1]);
  assert.deepEqual(plannedWrites([entry(4, "Command"), entry(1, "Merge")]).map(({ issue }) => issue), [1, 4]);
  // The same entries give the same plan, and the plan keeps the entries themselves.
  assert.deepEqual(plannedWrites(entries), plannedWrites(entries));
  assert.equal(plannedWrites(entries)[0], entries[0]);
  assert.deepEqual(plannedWrites([]), []);
});

// The facts that the hub pass and the flow share, from one pure function each: the merge settings of the project, and the admission
// of an issue from YADA's record in its comments.
test("mergeSettings gives the hub pass and the flow one view of the delivery settings; the human merge settings count only with dispatch.humanMerge", async () => {
  const { mergeSettings } = await import("../src/flow.ts");
  const delivery = {
    requiredChecks: ["pr-checks", "Paseo review"], trustedRequiredChecks: { "pr-checks": "github-actions" }, humanGateChecks: ["ux"],
    mergeWhenClean: "squash",
  };
  const hooks = [{ name: "announce", on: "review-ready", run: ["node", "announce.ts"] }];
  assert.deepEqual(mergeSettings({ delivery, hooks } as never, "one"), { requiredChecks: ["pr-checks", "Paseo review"], trustedChecks: { "pr-checks": "github-actions" } });
  assert.deepEqual(mergeSettings({ delivery: { ...delivery, gates: [{ name: "quality", module: "gates/quality.ts" }] }, hooks, humanMerge: true } as never, "one"), {
    requiredChecks: ["pr-checks", "Paseo review"], trustedChecks: { "pr-checks": "github-actions" }, humanMerge: true, humanGates: ["ux"],
    mergeWhenClean: "SQUASH", hooks: { project: "one", list: hooks }, gateNames: ["quality"],
  });
  assert.deepEqual(mergeSettings({ humanMerge: true, delivery: { mergeWhenClean: "merge" } } as never, "one"), {
    requiredChecks: [], trustedChecks: {}, humanMerge: true, mergeWhenClean: "MERGE",
  });
  assert.deepEqual(mergeSettings({} as never, "one"), { requiredChecks: [], trustedChecks: {} });
});

test("recordedAdmission gives the admission of YADA's record in the comments, or null without a record", async () => {
  const { recordedAdmission, admission, admissionRecord, admissionComments } = await import("../src/admission.ts");
  const body = admissionComments({ at: "2026-10-26T09:00:00Z", labels: [], title: "One", text: "Body of one" }).at(-1)!.body;
  const comment = (author: string) => ({ id: "IC_1", url: "https://github.test/issues/1#IC_1", body, author, editor: null, createdAt: "2026-10-26T09:00:00Z", lastEditedAt: null });
  const place = { repository: "example/one", issue: 1, parent: null };
  const found = recordedAdmission([comment("example-author")], "example-author", place, "one");
  assert.deepEqual(found, admission(admissionRecord([comment("example-author")], "example-author"), place, true, "one"));
  assert.equal(found?.admittedAt, "2026-10-26T09:00:00Z");
  assert.equal(recordedAdmission([comment("mallory")], "example-author", place, "one"), null);
  assert.equal(recordedAdmission([], "example-author", place, "one"), null);
});
