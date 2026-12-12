import assert from "node:assert/strict";
import test from "node:test";
import { projectCloses, stepCloses } from "../src/close.ts";

const issue = (number: number) => ({ issue: number, issueId: `I_${number}` });
const state = (number: number, open: string, stateReason: string | null = null) =>
  ({ type: "IssueStateRead", issue: number, state: { id: `I_${number}`, state: open, stateReason } });
function run(start: { state: unknown; actions: readonly unknown[] }, ...inputs: unknown[]) {
  let transition = start;
  for (const input of inputs) transition = stepCloses(transition.state, input);
  return transition;
}

test("without a Closing issue the stage reads and writes nothing", () => {
  assert.deepEqual(projectCloses({ issues: [] }), { state: { checkpoint: "Done", queue: [], results: [] }, actions: [] });
});

test("each close reads the issue's state right before it, one issue at a time, and closes only an open issue", () => {
  const start = projectCloses({ issues: [issue(1), issue(2), issue(3), issue(4)] });
  assert.deepEqual(start.actions, [{ type: "ReadIssueState", issue: 1 }]);
  const closing = run(start, state(1, "OPEN"));
  assert.deepEqual(closing.actions, [{ type: "CloseIssue", issue: 1, issueId: "I_1" }]);
  const done = run(closing,
    { type: "IssueClosed", issue: 1 },
    state(2, "CLOSED", "COMPLETED"),
    state(3, "CLOSED", "NOT_PLANNED"),
    { type: "IssueStateReadFailed", issue: 4, reason: "GitHub returned HTTP 502." });
  assert.deepEqual(done, {
    state: {
      checkpoint: "Done", queue: [],
      results: [
        { issue: 1, close: { result: "closed" } },
        { issue: 2, close: { result: "exists" } },
        { issue: 3, close: { result: "skipped", reason: "The issue was closed with state reason NOT_PLANNED during the pass." } },
        { issue: 4, close: { result: "failed", reason: "GitHub returned HTTP 502." } },
      ],
    },
    actions: [],
  });
});

test("a failed close is reported, and a dry run plans the close after the same read", () => {
  const failed = run(projectCloses({ issues: [issue(1), issue(2)] }), state(1, "OPEN"), { type: "IssueCloseFailed", issue: 1, reason: "Resource not accessible by integration" });
  assert.deepEqual(failed.state.results, [{ issue: 1, close: { result: "failed", reason: "Resource not accessible by integration" } }]);
  assert.deepEqual(failed.actions, [{ type: "ReadIssueState", issue: 2 }]);
  const planned = run(projectCloses({ issues: [issue(1)] }), state(1, "OPEN"), { type: "ClosePlanned", issue: 1 });
  assert.deepEqual(planned.state.results, [{ issue: 1, close: { result: "planned" } }]);
});

test("an input that does not fit the checkpoint, or that names another issue, is a programming error", () => {
  const start = projectCloses({ issues: [issue(1)] });
  assert.throws(() => stepCloses(start.state, { type: "IssueClosed", issue: 1 }), { message: "The close stage cannot accept IssueClosed at Check." });
  assert.throws(() => stepCloses(start.state, state(2, "OPEN")), { message: "The close stage cannot accept IssueStateRead at Check." });
  assert.throws(() => stepCloses(run(start, state(1, "OPEN")).state, { type: "ClosePlanned", issue: 2 }), { message: "The close stage cannot accept ClosePlanned at Close." });
});

test("a close as not planned, for a sub-issue that hub mode's flow retires, carries its reason, and an issue already closed as not planned exists", () => {
  const retire = (number: number) => ({ ...issue(number), reason: "NOT_PLANNED" as const });
  const start = projectCloses({ issues: [retire(12), retire(13), retire(14)] });
  assert.deepEqual(run(start, state(12, "OPEN")).actions, [{ type: "CloseIssue", issue: 12, issueId: "I_12", reason: "NOT_PLANNED" }]);
  const done = run(start, state(12, "OPEN"), { type: "IssueClosed", issue: 12 }, state(13, "CLOSED", "NOT_PLANNED"), state(14, "CLOSED", "COMPLETED"));
  assert.deepEqual((done.state as { results: unknown }).results, [
    { issue: 12, close: { result: "closed" } }, { issue: 13, close: { result: "exists" } },
    { issue: 14, close: { result: "skipped", reason: "The issue was closed with state reason COMPLETED during the pass." } },
  ]);
});
