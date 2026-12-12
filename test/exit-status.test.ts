import assert from "node:assert/strict";
import test from "node:test";
import { dryRunExitStatus, exitStatus } from "../src/exit-status.ts";

const operationId = (issue: number) => String(issue).repeat(64).slice(0, 64);

test("each startup failure exits with status 1, and Idle exits with status 0", () => {
  for (const checkpoint of ["ProjectLockFailed", "ProjectLoadFailed", "BoardReadFailed"]) {
    assert.equal(exitStatus({ phase: "Startup", checkpoint, projectName: "one", reason: "Failed." }), 1, checkpoint);
  }
  assert.equal(exitStatus({ phase: "Idle", projectName: "one" }), 0);
});

test("Idle exits with status 0 with any archive field, and its dry run with 0 unless a write was blocked", () => {
  const failed = { issue: 2, agentId: "agent-2", operationId: operationId(2), workspaceId: null, result: "failed" as const, reason: "denied" };
  assert.equal(exitStatus({ phase: "Idle", projectName: "one", archive: { results: [failed] } }), 0);
  assert.equal(exitStatus({ phase: "Idle", projectName: "one", archive: { results: [], reason: "Cannot archive retired agents: refused" } }), 0);
  assert.equal(dryRunExitStatus({ phase: "Idle", projectName: "one", archive: { results: [failed] } }), 0);
  assert.equal(dryRunExitStatus({ phase: "Idle", projectName: "one", reason: "The dry run blocked a write: paseo archive_agent_request." } as never), 1);
});

test("a hub-mode pass exits with 0 for issues at Hub, and with 1 for a failed or uncertain start, an issue that could not be read, or a pass failure", () => {
  const event = { role: "Worker", eventId: "IC_1", url: "https://github.test/1#IC_1", operationId: "a".repeat(64), agentId: "agent-1", start: "created" };
  const hub = (issues: unknown[], reason?: string) => ({ phase: "Ready", projectName: "widget", issues, ...reason === undefined ? {} : { reason } }) as never;
  assert.equal(exitStatus(hub([{ issue: 1, checkpoint: "Hub", events: [event, { ...event, start: "exists" }, { ...event, start: "pending" }] }])), 0);
  assert.equal(exitStatus(hub([{ issue: 1, checkpoint: "Hub", events: [] }])), 0);
  for (const checkpoint of ["StartFailed", "StartUncertain"]) {
    assert.equal(exitStatus(hub([{ issue: 1, checkpoint, reason: "boom", events: [{ ...event, start: "failed", reason: "boom" }] }])), 1, checkpoint);
  }
  assert.equal(exitStatus(hub([{ issue: 1, checkpoint: "Unknown", reason: "Cannot read the role events of issue example/one#1." }])), 1);
  assert.equal(exitStatus(hub([], 'Cannot dispatch for project "widget": Paseo closed the connection.')), 1);
});

test("a hub-mode pass exits with status 1 for a failed flow write or read, and with 0 for a flow that writes, plans, queues, or waits", () => {
  const hub = (flow: Record<string, unknown>) => ({ phase: "Ready", projectName: "one", issues: [{ issue: 1, checkpoint: "Hub", events: [], flow }] }) as never;
  for (const flow of [
    { write: "command", id: "pm@admission-2026-10-26T09:00:00Z", result: "failed", url: null, reason: "HTTP 502." },
    { write: "label", id: "agent:approved", result: "failed", reason: "HTTP 502." },
    { write: "judgment", id: "j-1", result: "failed", reason: "The Decisions API could not be reached." },
    { write: null, result: "failed", reason: "Cannot read the comments of issue example/one#1." },
  ]) assert.equal(exitStatus(hub(flow)), 1, JSON.stringify(flow));
  for (const flow of [
    { write: "command", id: "pm@admission-2026-10-26T09:00:00Z", result: "posted", url: "https://github.test/1#c" },
    { write: "label", id: "agent:approved", result: "added" },
    { write: "judgment", id: "j-1", result: "queued", reason: "The Decisions API judges one result per pass. This result waits for a later pass." },
    { write: "question", id: "q-1", kind: "review", result: "exists", url: "https://github.test/1#q" },
    { write: null, reason: "Question q-1 waits for an answer: https://github.test/1#q" },
  ]) assert.equal(exitStatus(hub(flow)), 0, JSON.stringify(flow));
});

test("a hub-mode pass whose issues are Held exits with status 0, and a failure next to a Held issue with 1", () => {
  const held = { issue: 1, checkpoint: "Held", reason: "It waits for #7.", flow: { write: null, reason: "It waits for #7." } };
  const hub = (issues: unknown[]) => ({ phase: "Ready", projectName: "widget", issues }) as never;
  assert.equal(exitStatus(hub([held, { ...held, issue: 2 }])), 0);
  assert.equal(exitStatus(hub([held, { issue: 2, checkpoint: "Unknown", reason: "Cannot read the role events of issue example/one#2." }])), 1);
});


// A hub-mode issue at Hub, and a hub-mode pass over issues.
const atHub = (issue: number, changes: Record<string, unknown> = {}) => ({ issue, checkpoint: "Hub", events: [], ...changes });
const ready = (issues: unknown[], reason?: string) => ({ phase: "Ready", projectName: "one", issues, ...reason ? { reason } : {} }) as never;

test("a failed card move fails the pass with status 1, and a moved, skipped, or planned one does not", () => {
  assert.equal(exitStatus(ready([atHub(1, { board: { from: "Planned", to: "In work", result: "failed", reason: "HTTP 502." } })])), 1);
  for (const result of ["moved", "skipped", "planned"]) assert.equal(exitStatus(ready([atHub(1, { board: { from: "Planned", to: "In work", result } })])), 0, result);
});

test("the Ready of a run without --dispatch exits with status 0", () => {
  const issue = { issue: 1, parent: null, issueId: "I_1", itemId: "PVTI_1", status: "Planned" };
  assert.equal(exitStatus({ phase: "Ready", projectName: "one", issues: [issue], board: { projectId: "PVT_one", status: null }, done: [] } as never), 0);
});

test("the same state gives the same exit status", () => {
  const state = ready([atHub(1, { flow: { write: null, result: "failed", reason: "Cannot read the comments of issue example/one#1." } }), atHub(2)]);
  assert.equal(exitStatus(state), exitStatus(structuredClone(state)));
  assert.deepEqual(state, ready([atHub(1, { flow: { write: null, result: "failed", reason: "Cannot read the comments of issue example/one#1." } }), atHub(2)]), "The state is not changed.");
});

test("a dry run exits with status 1 for a startup failure or a top-level reason, a blocked write included, and with status 0 otherwise", () => {
  for (const checkpoint of ["ProjectLockFailed", "ProjectLoadFailed", "BoardReadFailed"]) {
    assert.equal(dryRunExitStatus({ phase: "Startup", checkpoint, projectName: "one", reason: "Failed." } as never), 1, checkpoint);
  }
  assert.equal(dryRunExitStatus({ phase: "Idle", projectName: "one" }), 0);
  assert.equal(dryRunExitStatus(ready([atHub(1)], "Cannot dispatch for project \"one\": Paseo is unreachable.")), 1);
  assert.equal(dryRunExitStatus(ready([atHub(2)], "The dry run blocked a write: github mutation.")), 1);
  // Positions do not change the status: a failed start, an issue that could not be read, a failed flow, and a failed card move exit with status 0.
  assert.equal(dryRunExitStatus(ready([
    { issue: 1, checkpoint: "StartFailed", reason: "boom", events: [] }, { issue: 2, checkpoint: "Unknown", reason: "Resource not accessible by integration" },
    atHub(3, { flow: { write: "label", id: "agent:approved", result: "failed", reason: "HTTP 502." } }),
    atHub(4, { board: { from: "Planned", to: "In work", result: "failed", reason: "HTTP 502." } }),
  ])), 0);
});

test("a failed card archive exits with status 1, also when Idle; a skipped or planned one and a reason of the card archive do not", () => {
  const card = (result: string, reason?: string) => ({ issue: 5, itemId: "PVTI_5", result, ...reason === undefined ? {} : { reason } });
  const idle = (cardArchive: unknown) => ({ phase: "Idle", projectName: "one", cardArchive }) as never;
  assert.equal(exitStatus(idle({ results: [card("archived"), card("failed", "GitHub did not archive card PVTI_5 on PVT_one.")] })), 1);
  assert.equal(exitStatus(idle({ results: [card("archived"), card("skipped", "The card changed during the pass.")] })), 0);
  assert.equal(exitStatus(idle({ results: [], reason: "Cannot archive done cards: Paseo is down." })), 0);
  assert.equal(exitStatus({ ...(ready([atHub(1)]) as object), cardArchive: { results: [card("failed", "No.")] } } as never), 1);
  assert.equal(exitStatus({ ...(ready([atHub(1)]) as object), cardArchive: { results: [card("archived")] } } as never), 0);
  // A dry run's exit status tells only whether the dry run completed.
  assert.equal(dryRunExitStatus(idle({ results: [card("failed", "No.")] })), 0);
});
