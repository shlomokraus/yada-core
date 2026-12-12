import assert from "node:assert/strict";
import test from "node:test";
import type { AgentState } from "../src/paseo.ts";
import { idleGraceMs, inIdleGrace, isRunning } from "../src/run-end.ts";
import { createRequest } from "./agent-request.ts";

const base = "0123456789abcdef0123456789abcdef01234567";
const target = { repository: "example/one", project: 7, owner: "alice", issue: 4 };
const product = createRequest(target, "Product", { id: "I_4", title: "Title", body: "Body" }, "Instructions", base);
const ended: AgentState = { id: product.agentId, labels: {}, status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null, updatedAt: "2026-10-23T10:00:00.000Z" };

// The pass time: one minute after the agent's last update, and sixteen minutes after it.
const now = "2026-10-23T10:01:00.000Z";
const later = "2026-10-23T10:16:00.000Z";

test("an agent runs while a turn is open or a permission waits, whatever its status says", () => {
  assert.equal(isRunning({ ...ended, status: "running", activeTurnId: "turn-1" }, later), true);
  assert.equal(isRunning({ ...ended, pendingPermissions: 1 }, later), true);
  assert.equal(isRunning({ ...ended, status: "error", lastError: "crashed" }, now), false);
  assert.equal(isRunning({ ...ended, status: "closed" }, now), false);
  assert.equal(isRunning(ended, now), false);
});

test("a running or initializing status without an open turn counts as running until it is fifteen minutes stale", () => {
  for (const status of ["running", "initializing"] as const) {
    assert.equal(isRunning({ ...ended, status }, now), true);
    assert.equal(isRunning({ ...ended, status }, "2026-10-23T10:14:59.999Z"), true);
    // A status left over from a crash ends the run once Paseo has recorded no activity for fifteen minutes.
    assert.equal(isRunning({ ...ended, status }, "2026-10-23T10:15:00.000Z"), false);
    assert.equal(isRunning({ ...ended, status }, later), false);
  }
});

test("an idle agent is in its grace until 45 minutes after its last activity; an error, closed, or open status never is (issues #25, #493)", () => {
  assert.equal(idleGraceMs, 45 * 60_000);
  assert.equal(inIdleGrace(ended, now), true);
  // A background job of 30 minutes, such as a render, keeps the agent in its grace.
  assert.equal(inIdleGrace(ended, "2026-10-23T10:30:00.000Z"), true);
  assert.equal(inIdleGrace(ended, "2026-10-23T10:44:59.999Z"), true);
  assert.equal(inIdleGrace(ended, "2026-10-23T10:45:00.000Z"), false);
  assert.equal(inIdleGrace(ended, "2026-10-23T11:00:00.000Z"), false);
  for (const changes of [{ status: "error" as const, lastError: "crashed" }, { status: "closed" as const }, { activeTurnId: "turn-1" }, { pendingPermissions: 1 }, { status: "running" as const }]) {
    assert.equal(inIdleGrace({ ...ended, ...changes }, now), false, JSON.stringify(changes));
  }
});

// A hung tool call (issue #294): the run's last tool call has no result for 15 minutes. The functions load inside the tests, as they
// did while the tests were marked todo.
const hung = async () => await import("../src/run-end.ts") as Record<string, any>;
const tool = (timestamp: string, status: string, detail: Record<string, unknown> = { type: "shell", command: "node scripts/capture.mjs" }) =>
  ({ timestamp, item: { type: "tool_call", callId: `call-${timestamp}`, name: "Bash", status, detail, error: null } });
const said = (timestamp: string) => ({ timestamp, item: { type: "assistant_message", text: "Capturing." } });

test("a running agent may hang once its open turn has no Paseo activity for 15 minutes, without a pending permission", async () => {
  const { mayHang, hungToolMs } = await hung();
  assert.equal(hungToolMs, 15 * 60_000);
  const open: AgentState = { ...ended, status: "running", activeTurnId: "turn-1", createdAt: null, archivedAt: null, workspaceId: null };
  assert.equal(mayHang(open, "2026-10-23T10:14:59.999Z"), false);
  assert.equal(mayHang(open, "2026-10-23T10:15:00.000Z"), true);
  assert.equal(mayHang({ ...open, activeTurnId: null }, "2026-10-23T11:00:00.000Z"), false);
  assert.equal(mayHang({ ...open, pendingPermissions: 1 }, "2026-10-23T11:00:00.000Z"), false);
  assert.equal(mayHang({ ...open, archivedAt: "2026-10-23T10:30:00.000Z" }, "2026-10-23T11:00:00.000Z"), false);
});

test("the last tool call hung when it is still running 15 minutes after its entry; its command is one line of at most 200 characters", async () => {
  const { hungToolCall } = await hung();
  const at = "2026-10-30T23:50:02.000Z";
  const call = { command: "node scripts/capture.mjs", startedAt: at };
  assert.deepEqual(hungToolCall([said("2026-10-30T23:49:00.000Z"), tool(at, "running")], "2026-10-31T00:05:02.000Z"), call);
  assert.equal(hungToolCall([tool(at, "running")], "2026-10-31T00:05:01.999Z"), null);
  // Only the last tool call counts, and only while it has no result.
  assert.equal(hungToolCall([tool(at, "completed")], "2026-10-31T02:00:00.000Z"), null);
  assert.equal(hungToolCall([tool(at, "failed")], "2026-10-31T02:00:00.000Z"), null);
  assert.equal(hungToolCall([tool(at, "running"), tool("2026-10-31T00:00:00.000Z", "completed")], "2026-10-31T02:00:00.000Z"), null);
  assert.deepEqual(hungToolCall([tool(at, "running"), said("2026-10-30T23:51:00.000Z")], "2026-10-31T02:00:00.000Z"), call);
  assert.equal(hungToolCall([said(at)], "2026-10-31T02:00:00.000Z"), null);
  assert.equal(hungToolCall([], "2026-10-31T02:00:00.000Z"), null);
  // Without a shell command the tool's name stands for it. Whitespace becomes one space, and a backtick a quote.
  assert.deepEqual(hungToolCall([tool(at, "running", { type: "unknown", input: null, output: null })], "2026-10-31T02:00:00.000Z"), { command: "Bash", startedAt: at });
  assert.deepEqual(hungToolCall([tool(at, "running", { type: "shell", command: "cd app &&\n  echo `date`" })], "2026-10-31T02:00:00.000Z"),
    { command: "cd app && echo 'date'", startedAt: at });
  const long = hungToolCall([tool(at, "running", { type: "shell", command: "x".repeat(300) })], "2026-10-31T02:00:00.000Z");
  assert.equal(long.command, `${"x".repeat(199)}…`);
});

// A pending permission (#686): an agent whose permission request waits for an answer for 15 minutes ends its run as a hung tool call does.
test("a pending permission ends the run once the agent has no Paseo activity for 15 minutes; the wait names the first entry's tool and normalized command", async () => {
  const { permissionWait } = await hung();
  const updatedAt = "2026-10-23T10:00:00.000Z";
  const waiting = {
    ...ended, status: "running", activeTurnId: "turn-1", pendingPermissions: 1, updatedAt, createdAt: null, archivedAt: null, workspaceId: null,
    permission: { tool: "Bash", command: "out=$(cat .tmp/evdir);\n  rm -f $out/*" },
  } as AgentState;
  const form = { permission: "Bash", command: "out=$(cat .tmp/evdir); rm -f $out/*", startedAt: updatedAt };
  assert.deepEqual(permissionWait(waiting, "2026-10-23T10:16:00.000Z"), form);
  assert.deepEqual(permissionWait(waiting, "2026-10-23T10:15:00.000Z"), form);
  assert.equal(permissionWait(waiting, "2026-10-23T10:14:59.999Z"), null);
  assert.equal(permissionWait(waiting, "2026-10-23T10:14:00.000Z"), null);
  assert.equal(permissionWait({ ...waiting, archivedAt: "2026-10-23T10:05:00.000Z" }, "2026-10-23T10:16:00.000Z"), null);
  const { permission: _, ...none } = waiting as AgentState & { permission: unknown };
  assert.equal(permissionWait({ ...none, pendingPermissions: 0 } as AgentState, "2026-10-23T10:16:00.000Z"), null);
  // Without a command, the form has a null command. A backtick becomes a quote, and a long command has at most 200 characters.
  assert.deepEqual(permissionWait({ ...waiting, permission: { tool: "Edit", command: null } } as AgentState, "2026-10-23T10:16:00.000Z"),
    { permission: "Edit", command: null, startedAt: updatedAt });
  assert.deepEqual(permissionWait({ ...waiting, permission: { tool: "Bash", command: "echo `date`" } } as AgentState, "2026-10-23T10:16:00.000Z"),
    { permission: "Bash", command: "echo 'date'", startedAt: updatedAt });
  assert.equal(permissionWait({ ...waiting, permission: { tool: "Bash", command: "x".repeat(300) } } as AgentState, "2026-10-23T10:16:00.000Z").command, `${"x".repeat(199)}…`);
});
