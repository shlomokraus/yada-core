import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as adapter from "../src/paseo.ts";
import { agentCreateMessage, isPaseoRead, openPaseo } from "../src/paseo.ts";
import type { AgentCreation } from "../src/paseo.ts";
import { fakePaseo, serverInfo, session } from "./fake-paseo.ts";
import type { FakeConnection } from "./fake-paseo.ts";

const limits = { connectTimeoutMs: 1000, responseTimeoutMs: 300, createTimeoutMs: 500 };
const creation: AgentCreation = {
  idempotencyKey: "operation-1",
  agentId: "4253e228-02df-4962-9b44-2cf276fa64f1",
  clientMessageId: "message-1",
  provider: "claude",
  model: null,
  modeId: null,
  cwd: "/srv/one",
  systemPrompt: "Role instructions",
  initialPrompt: '{"task":"Issue assignment"}',
  newBranch: "yada/1-product",
  base: "0123456789abcdef0123456789abcdef01234567",
  labels: { "yada.project": "example/one", "yada.key": "operation-1" },
  title: "yada #1 Product",
};
const receipt = (changes = {}) => ({
  kind: "agent", idempotencyKey: "operation-1", revision: 3, phase: "completed",
  workspaceId: "workspace-1", agentId: creation.agentId, error: null, ...changes,
});
const lookupAnswer = (requestId: unknown, payload = {}) =>
  session({ type: "creation.subscribe.response", payload: { requestId, snapshot: receipt(), error: null, ...payload } });
const createAnswer = (requestId: unknown, payload = {}) =>
  session({ type: "agent.create.response", payload: { requestId, agent: null, error: null, creation: receipt(), ...payload } });

// The session messages the fake daemon received, without the hello.
function sent(daemon: Awaited<ReturnType<typeof fakePaseo>>) {
  return daemon.received.map(({ message }) => message).filter((message) => message.type !== "hello");
}
function requestId(message: Record<string, unknown>) {
  return (message.message as { requestId: unknown }).requestId;
}

test("the handshake says hello as a CLI client and identifies the daemon", async (t) => {
  const daemon = await fakePaseo(t, () => {}, (_, connection) => connection.send(serverInfo(undefined, "srv_one")));
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.equal(paseo.serverId, "srv_one");
  const [hello] = daemon.received.map(({ message }) => message);
  assert.match(String(hello.clientId), /^yada-[0-9a-f-]{36}$/);
  assert.deepEqual({ ...hello, clientId: "id" }, {
    type: "hello", clientId: "id", clientType: "cli", protocolVersion: 1,
    capabilities: { explicit_event_subscriptions: true, all_providers: true },
  });
});

test("a daemon without the creationLifecycle feature is refused before any request", async (t) => {
  for (const features of [{}, { creationLifecycle: false }, { agentRequestReceipts: true }]) {
    const daemon = await fakePaseo(t, () => {}, (_, connection) => connection.send(serverInfo(features)));
    await assert.rejects(openPaseo({ url: daemon.url, ...limits }), {
      message: "Paseo daemon srv_fake does not support creationLifecycle.",
    });
    assert.deepEqual(sent(daemon), []);
  }
});

test("connecting fails within its bound when the daemon is unreachable, silent, closes, or answers malformed data", async (t) => {
  const silent = await fakePaseo(t, () => {}, () => {});
  const closing = await fakePaseo(t, () => {}, (_, connection) => connection.close());
  const malformed = await fakePaseo(t, () => {}, (_, connection) => connection.send(session({ type: "status", payload: { status: "server_info" } })));
  const cases: [string, RegExp][] = [
    ["ws://127.0.0.1:9/ws", /^Cannot connect to Paseo at ws:\/\/127\.0\.0\.1:9\/ws: /],
    [silent.url, /^Paseo did not complete the handshake within 1000 ms\.$/],
    [closing.url, /^Paseo closed the connection before the handshake\.$/],
    [malformed.url, /^Paseo sent a malformed server_info\.$/],
  ];
  for (const [url, message] of cases) {
    const started = Date.now();
    await assert.rejects(openPaseo({ url, ...limits }), { message });
    assert.ok(Date.now() - started < 2000);
  }
});

test("a creation lookup asks once for the agent receipt and ignores unrelated messages", async (t) => {
  const daemon = await fakePaseo(t, (message, connection) => {
    connection.send(session({ type: "agent_update", payload: { kind: "upsert" } }));
    connection.send(lookupAnswer("another-request", { snapshot: null }));
    connection.sendText("not JSON");
    connection.send(lookupAnswer(requestId(message), { snapshot: receipt({ failedStage: "prompt", phase: "failed", error: "lost", outcomeUnknown: true }) }));
  });
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.readCreation("operation-1"), {
    idempotencyKey: "operation-1", phase: "failed", agentId: creation.agentId, error: "lost", outcomeUnknown: true,
  });
  const [lookup] = sent(daemon);
  assert.equal(typeof requestId(lookup), "string");
  assert.deepEqual(lookup, {
    type: "session",
    message: { type: "creation.subscribe.request", requestId: requestId(lookup), kind: "agent", idempotencyKey: "operation-1", subscribe: false },
  });
  assert.equal(sent(daemon).length, 1);
});

test("an explicit null is absence, while a lookup error, malformed answer, timeout, or disconnect is a failure", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp | null][] = [
    [(m, c) => c.send(lookupAnswer(requestId(m), { snapshot: null })), null],
    [(m, c) => c.send(lookupAnswer(requestId(m), { snapshot: null, error: "Unexpected token in receipt" })), /^Paseo creation lookup failed: Unexpected token in receipt$/],
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "creation.subscribe.request", error: "Session is not authorized", code: "access_denied" } })), /^Paseo rejected creation\.subscribe\.request: Session is not authorized$/],
    [(m, c) => c.send(lookupAnswer(requestId(m), { snapshot: { phase: "completed" } })), /^Paseo sent a malformed creation\.subscribe\.response\.$/],
    [(m, c) => c.send(createAnswer(requestId(m))), /^Paseo sent a malformed creation\.subscribe\.response\.$/],
    [(m, c) => c.send(lookupAnswer(requestId(m), { snapshot: receipt({ phase: "finished" }) })), /^Paseo sent a malformed creation\.subscribe\.response\.$/],
    [(m, c) => c.send(lookupAnswer(requestId(m), { snapshot: receipt({ idempotencyKey: "operation-2" }) })), /^Paseo answered with the receipt of another operation\.$/],
    [(m, c) => c.send(lookupAnswer(requestId(m), { snapshot: receipt({ kind: "workspace" }) })), /^Paseo answered with the receipt of another operation\.$/],
    [() => {}, /^Paseo did not answer creation\.subscribe\.request within 300 ms\.$/],
    [(_, c) => c.close(), /^Paseo closed the connection\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    if (failure) await assert.rejects(paseo.readCreation("operation-1"), { message: failure });
    else assert.equal(await paseo.readCreation("operation-1"), null);
  }
});

test("agent creation sends the exact keyed request and returns the daemon's receipt and error", async (t) => {
  const daemon = await fakePaseo(t, (message, connection) => {
    connection.send(createAnswer(requestId(message), { error: "prompt failed", creation: receipt({ phase: "failed", error: "prompt failed" }) }));
  });
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.createAgent(creation), {
    receipt: { idempotencyKey: "operation-1", phase: "failed", agentId: creation.agentId, error: "prompt failed", outcomeUnknown: false },
    error: "prompt failed",
  });
  const [create] = sent(daemon);
  assert.deepEqual(create, {
    type: "session",
    message: {
      type: "agent.create.request",
      requestId: requestId(create),
      idempotencyKey: "operation-1",
      agentId: creation.agentId,
      config: { provider: "claude", cwd: "/srv/one", systemPrompt: "Role instructions", title: "yada #1 Product" },
      initialPrompt: '{"task":"Issue assignment"}',
      clientMessageId: "message-1",
      worktree: { mode: "branch-off", newBranch: "yada/1-product", base: creation.base },
      labels: { "yada.project": "example/one", "yada.key": "operation-1" },
    },
  });
});

test("a replay sends the same semantic fields under a new transport request ID", () => {
  const first = agentCreateMessage({ ...creation, model: "opus", modeId: "plan" }, "transport-1");
  const second = agentCreateMessage({ ...creation, model: "opus", modeId: "plan" }, "transport-2");
  assert.deepEqual({ ...second, requestId: "transport-1" }, first);
  assert.deepEqual(first.config, { provider: "claude", cwd: "/srv/one", systemPrompt: "Role instructions", title: "yada #1 Product", model: "opus", modeId: "plan" });
});

test("the creation request sends a thinking option as config.thinkingOptionId and omits it when absent", () => {
  const message = agentCreateMessage({ ...creation, model: "opus", thinkingOptionId: "xhigh" }, "transport-1");
  assert.deepEqual(message.config, { provider: "claude", cwd: "/srv/one", systemPrompt: "Role instructions", title: "yada #1 Product", model: "opus", thinkingOptionId: "xhigh" });
  assert.equal("thinkingOptionId" in agentCreateMessage(creation, "transport-1").config, false);
});

test("the creation request sends an environment as top-level env after the labels and omits it when absent", () => {
  const env = { PATH: "/opt/yada/current/bin:/usr/bin:/bin", YADA_GITHUB_APP_ID: "10202" };
  assert.deepEqual(agentCreateMessage({ ...creation, env }, "transport-1"), {
    type: "agent.create.request",
    requestId: "transport-1",
    idempotencyKey: "operation-1",
    agentId: creation.agentId,
    config: { provider: "claude", cwd: "/srv/one", systemPrompt: "Role instructions", title: "yada #1 Product" },
    initialPrompt: '{"task":"Issue assignment"}',
    clientMessageId: "message-1",
    worktree: { mode: "branch-off", newBranch: "yada/1-product", base: creation.base },
    labels: { "yada.project": "example/one", "yada.key": "operation-1" },
    env,
  });
  assert.deepEqual(Object.keys(agentCreateMessage({ ...creation, env }, "transport-1")).at(-1), "env");
  assert.equal("env" in agentCreateMessage(creation, "transport-1"), false);
});

test("a creation with a worktree, a system prompt, and every optional field keeps its exact bytes", () => {
  const env = { PATH: "/opt/yada/current/bin:/usr/bin:/bin" };
  assert.equal(JSON.stringify(agentCreateMessage({ ...creation, model: "opus", modeId: "plan", thinkingOptionId: "xhigh", env }, "transport-1")),
    '{"type":"agent.create.request","requestId":"transport-1","idempotencyKey":"operation-1","agentId":"4253e228-02df-4962-9b44-2cf276fa64f1",'
    + '"config":{"provider":"claude","cwd":"/srv/one","systemPrompt":"Role instructions","title":"yada #1 Product","model":"opus","modeId":"plan",'
    + '"thinkingOptionId":"xhigh"},"initialPrompt":"{\\"task\\":\\"Issue assignment\\"}","clientMessageId":"message-1",'
    + '"worktree":{"mode":"branch-off","newBranch":"yada/1-product","base":"0123456789abcdef0123456789abcdef01234567"},'
    + '"labels":{"yada.project":"example/one","yada.key":"operation-1"},"env":{"PATH":"/opt/yada/current/bin:/usr/bin:/bin"}}');
});

// A role agent's creation: no worktree, no system prompt, and the hub tool.
const hub = {
  mcpServers: { hub: { type: "stdio", command: "node", args: ["/opt/yada/current/src/hub-mcp.ts"] } },
  toolPolicy: { preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }] },
} as const;
const { systemPrompt: _systemPrompt, newBranch: _newBranch, base: _base, ...roleStart } = creation;

test("a creation without a worktree or a system prompt omits both, and sends its MCP servers and tool policy at the end of config", () => {
  const message = agentCreateMessage({ ...roleStart, model: "opus", thinkingOptionId: "high", ...hub }, "transport-1");
  assert.equal(JSON.stringify(message),
    '{"type":"agent.create.request","requestId":"transport-1","idempotencyKey":"operation-1","agentId":"4253e228-02df-4962-9b44-2cf276fa64f1",'
    + '"config":{"provider":"claude","cwd":"/srv/one","title":"yada #1 Product","model":"opus","thinkingOptionId":"high",'
    + '"mcpServers":{"hub":{"type":"stdio","command":"node","args":["/opt/yada/current/src/hub-mcp.ts"]}},'
    + '"toolPolicy":{"preapproved":[{"kind":"mcp","server":"hub","tool":"finish_execution"}]}},'
    + '"initialPrompt":"{\\"task\\":\\"Issue assignment\\"}","clientMessageId":"message-1",'
    + '"labels":{"yada.project":"example/one","yada.key":"operation-1"}}');
  assert.equal("worktree" in message, false);
  assert.equal("systemPrompt" in message.config, false);
});

test("a creation in an existing workspace sends its workspaceId after the initial message and no worktree", () => {
  const message = agentCreateMessage({ ...roleStart, cwd: "/paseo/worktrees/h1/yada-workspace-1", workspaceId: "wks_0123456789abcdef" } as never, "transport-1");
  assert.equal(JSON.stringify(message),
    '{"type":"agent.create.request","requestId":"transport-1","idempotencyKey":"operation-1","agentId":"4253e228-02df-4962-9b44-2cf276fa64f1",'
    + '"config":{"provider":"claude","cwd":"/paseo/worktrees/h1/yada-workspace-1","title":"yada #1 Product"},'
    + '"initialPrompt":"{\\"task\\":\\"Issue assignment\\"}","clientMessageId":"message-1","workspaceId":"wks_0123456789abcdef",'
    + '"labels":{"yada.project":"example/one","yada.key":"operation-1"}}');
});

test("an explicit rejection without a receipt is an answer that carries the daemon's error", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, string][] = [
    [(m, c) => c.send(createAnswer(requestId(m), { creation: undefined, error: "agent_request_key_conflict" })), "agent_request_key_conflict"],
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "agent.create.request", error: "Session is not authorized", code: "access_denied" } })), "Session is not authorized"],
  ];
  for (const [answer, error] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.createAgent(creation), { receipt: null, error });
  }
});

test("a creation without a valid answer has an unknown outcome and the session sends nothing more", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [() => {}, /^Paseo did not answer agent\.create\.request within 500 ms\.$/],
    [(_, c) => c.close(), /^Paseo closed the connection\.$/],
    [(m, c) => c.send(createAnswer(requestId(m), { creation: undefined })), /^Paseo sent a malformed agent\.create\.response\.$/],
    [(m, c) => c.send(createAnswer(requestId(m), { creation: receipt({ agentId: 7 }) })), /^Paseo sent a malformed agent\.create\.response\.$/],
    [(m, c) => c.send(createAnswer(requestId(m), { creation: receipt({ idempotencyKey: "operation-2" }) })), /^Paseo answered with the receipt of another operation\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    await assert.rejects(paseo.createAgent(creation), (error: Error & { sent?: boolean }) => {
      assert.match(error.message, failure);
      assert.equal(error.sent, true);
      return true;
    });
    await assert.rejects(paseo.createAgent(creation), (error: Error & { sent?: boolean }) => {
      assert.equal(error.sent, false);
      return true;
    });
    await assert.rejects(paseo.readCreation("operation-1"));
    assert.equal(sent(daemon).length, 1);
  }
});

// An agent as the daemon reports it: live with an active turn by default.
const snapshot = (changes: Record<string, unknown> = {}) => ({
  id: creation.agentId, provider: "claude", cwd: "/srv/one", model: null,
  createdAt: "2026-10-23T00:00:00.000Z", updatedAt: "2026-10-23T00:01:00.000Z", lastUserMessageAt: null,
  status: "running", activeTurn: { turnId: "turn-1", startedAt: "2026-10-23T00:00:30.000Z" },
  capabilities: {}, currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null,
  title: null, labels: { "yada.key": "operation-1" }, requiresAttention: false, attentionReason: null, attentionTimestamp: null,
  ...changes,
});
// A stored agent that is not loaded: the daemon sends no activeTurn and no pending permissions.
const stored = (changes: Record<string, unknown> = {}) => {
  const { activeTurn: _, ...rest } = snapshot({ status: "idle", archivedAt: null, ...changes });
  return rest;
};
const agentAnswer = (requestId: unknown, payload = {}) =>
  session({ type: "fetch_agent_response", payload: { requestId, agent: snapshot(), project: null, error: null, ...payload } });

test("reading an agent asks for its exact ID and returns its status, active turn, pending permissions, and error", async (t) => {
  const permission = { id: "permission-1", provider: "claude", name: "Bash", kind: "tool" };
  const answers: [Record<string, unknown>, Record<string, unknown>][] = [
    [snapshot({ pendingPermissions: [permission, { ...permission, id: "permission-2" }], lastError: "rate limited" }),
      { status: "running", activeTurnId: "turn-1", pendingPermissions: 2, permission: { tool: "Bash", command: null }, lastError: "rate limited", updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null }],
    [snapshot({ status: "error", activeTurn: null, lastError: "provider crashed" }), { status: "error", activeTurnId: null, pendingPermissions: 0, lastError: "provider crashed", updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null }],
    [stored(), { status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null, updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null }],
  ];
  for (const [agent, state] of answers) {
    const daemon = await fakePaseo(t, (message, connection) => connection.send(agentAnswer(requestId(message), { agent })));
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.readAgent(creation.agentId), { id: creation.agentId, labels: { "yada.key": "operation-1" }, ...state });
    const [read] = sent(daemon);
    assert.deepEqual(read, { type: "session", message: { type: "fetch_agent_request", requestId: requestId(read), agentId: creation.agentId } });
  }
});

test("an agent's state names the tool and the raw command of its first pending permission, and a malformed entry never rejects the snapshot", async (t) => {
  const bash = { id: "permission-1", provider: "claude", name: "Bash", kind: "tool" };
  const answers: [unknown[], Record<string, unknown>][] = [
    [[{ ...bash, detail: { type: "shell", command: "rm -f $out/*" }, input: { command: "ignored" } }, { ...bash, id: "permission-2", name: "Edit" }],
      { pendingPermissions: 2, permission: { tool: "Bash", command: "rm -f $out/*" } }],
    [[{ ...bash, detail: { type: "unknown" }, input: { command: "ls  -la" } }], { pendingPermissions: 1, permission: { tool: "Bash", command: "ls  -la" } }],
    [[{ ...bash, name: "Edit", input: { file_path: "a.ts" } }], { pendingPermissions: 1, permission: { tool: "Edit", command: null } }],
    [[{ id: "permission-3", detail: { command: 7 } }], { pendingPermissions: 1, permission: { tool: "unknown tool", command: null } }],
    [["not an object"], { pendingPermissions: 1, permission: { tool: "unknown tool", command: null } }],
  ];
  for (const [pendingPermissions, shown] of answers) {
    const agent = snapshot({ pendingPermissions });
    const daemon = await fakePaseo(t, (message, connection) => connection.send(agentAnswer(requestId(message), { agent })));
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.readAgent(creation.agentId), {
      id: creation.agentId, labels: { "yada.key": "operation-1" }, status: "running", activeTurnId: "turn-1", lastError: null,
      updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null, ...shown,
    });
  }
});

test("an agent's state has the time of its newest user message when the daemon gives a valid one", async (t) => {
  const answers: [Record<string, unknown>, Record<string, unknown>][] = [
    [snapshot({ lastUserMessageAt: "2026-10-23T00:00:40.000Z" }), { lastUserMessageAt: "2026-10-23T00:00:40.000Z" }],
    [snapshot({ lastUserMessageAt: null }), {}],
    [snapshot({ lastUserMessageAt: "never" }), {}],
  ];
  for (const [agent, shown] of answers) {
    const daemon = await fakePaseo(t, (message, connection) => connection.send(agentAnswer(requestId(message), { agent })));
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.readAgent(creation.agentId), {
      id: creation.agentId, labels: { "yada.key": "operation-1" }, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null,
      updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null, ...shown,
    });
  }
});

test("a missing agent is an explicit null, while any other error, another agent, a malformed answer, or a timeout is a failure", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp | null][] = [
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: null, error: `Agent not found: ${creation.agentId}` })), null],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: null, error: "Agent not found: 4253e228" })), /^Paseo agent lookup failed: Agent not found: 4253e228$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: null, error: 'Agent title "x" is ambiguous (a, b)' })), /^Paseo agent lookup failed: Agent title "x" is ambiguous \(a, b\)$/],
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "fetch_agent_request", error: "denied", code: "access_denied" } })),
      /^Paseo rejected fetch_agent_request: denied$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot({ id: "00000000-0000-5000-8000-000000000000" }) })), /^Paseo answered with another agent\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: null, error: undefined })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: undefined, error: null })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot({ status: "finished" }) })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot({ activeTurn: { startedAt: null } }) })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot({ pendingPermissions: null }) })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot({ lastError: 3 }) })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot({ updatedAt: "yesterday" }) })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [(m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot({ labels: { "yada.key": 1 } }) })), /^Paseo sent a malformed fetch_agent_response\.$/],
    [() => {}, /^Paseo did not answer fetch_agent_request within 300 ms\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    if (failure) await assert.rejects(paseo.readAgent(creation.agentId), { message: failure });
    else assert.equal(await paseo.readAgent(creation.agentId), null);
  }
});

// Paseo 0.15.3 answers an unknown agent with no agent and no error, and 0.9.2 with "Agent not found: <id>" (Book chapter 5).
test("a missing agent is also null when the daemon answers no agent and no error, as Paseo 0.15.3 does", async (t) => {
  const daemon = await fakePaseo(t, (message, connection) => connection.send(agentAnswer(requestId(message), { agent: null, error: null })));
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.equal(await paseo.readAgent(creation.agentId), null);
  assert.equal(await paseo.readAgent(creation.agentId), null, "the session stays open after the answer");
});

const historyAnswer = (requestId: unknown, agents: unknown[], nextCursor: string | null) => session({
  type: "fetch_agent_history_response",
  payload: { requestId, entries: agents.map((agent) => ({ agent, project: {} })), pageInfo: { nextCursor, prevCursor: null, hasMore: nextCursor !== null } },
});

test("listing agents by label reads every page of the daemon's agent history with each agent's state, archived agents included", async (t) => {
  const daemon = await fakePaseo(t, (message, connection) => {
    const page = (message.message as { page: { cursor?: string } }).page;
    if (page.cursor === undefined) connection.send(historyAnswer(requestId(message), [snapshot({ id: "agent-1", labels: { "yada.key": "one" } })], "cursor-1"));
    else connection.send(historyAnswer(requestId(message), [stored({ id: "agent-2", labels: {} })], null));
  });
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.listAgents({ "yada.project": "example/one" }), [
    { id: "agent-1", labels: { "yada.key": "one" }, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null, updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null },
    { id: "agent-2", labels: {}, status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null, updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null },
  ]);
  assert.deepEqual(sent(daemon).map((message) => ({ ...(message.message as object), requestId: "id" })), [
    { type: "fetch_agent_history_request", requestId: "id", filter: { labels: { "yada.project": "example/one" }, includeArchived: true }, page: { limit: 200 } },
    { type: "fetch_agent_history_request", requestId: "id", filter: { labels: { "yada.project": "example/one" }, includeArchived: true }, page: { limit: 200, cursor: "cursor-1" } },
  ]);
});

test("an agent listing that is rejected, malformed, or unanswered is a failure", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "fetch_agent_history_request", error: "denied", code: "access_denied" } })),
      /^Paseo rejected fetch_agent_history_request: denied$/],
    [(m, c) => c.send(historyAnswer(requestId(m), [snapshot({ id: 7 })], null)), /^Paseo sent a malformed fetch_agent_history_response\.$/],
    [(m, c) => c.send(historyAnswer(requestId(m), [snapshot({ pendingPermissions: undefined })], null)), /^Paseo sent a malformed fetch_agent_history_response\.$/],
    [(m, c) => c.send(session({ type: "fetch_agent_history_response", payload: { requestId: requestId(m), entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: true } } })),
      /^Paseo sent a malformed fetch_agent_history_response\.$/],
    [() => {}, /^Paseo did not answer fetch_agent_history_request within 300 ms\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    await assert.rejects(paseo.listAgents({ "yada.project": "example/one" }), { message: failure });
  }
});

const message = { agentId: creation.agentId, messageId: "6f1c2b0e-8d4a-5e3f-9a7b-1c2d3e4f5a6b", text: "<!-- yada-revision:v1 {} -->\nRevise." };
const messageAnswer = (requestId: unknown, payload = {}) =>
  session({ type: "send_agent_message_response", payload: { requestId, agentId: creation.agentId, accepted: true, error: null, ...payload } });

test("sending a message asks once with the exact request and returns the daemon's answer", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, Record<string, unknown>][] = [
    [(m, c) => c.send(messageAnswer(requestId(m))), { accepted: true, error: null }],
    [(m, c) => c.send(messageAnswer(requestId(m), { accepted: false, error: "agent_request_outcome_unknown" })), { accepted: false, error: "agent_request_outcome_unknown" }],
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "send_agent_message_request", error: "denied", code: "access_denied" } })),
      { accepted: false, error: "denied" }],
  ];
  for (const [answer, outcome] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.sendAgentMessage(message), outcome);
    const [send] = sent(daemon);
    assert.deepEqual(send, {
      type: "session",
      message: { type: "send_agent_message_request", requestId: requestId(send), agentId: creation.agentId, text: message.text, messageId: message.messageId },
    });
    assert.equal(sent(daemon).length, 1);
  }
});

test("a message without a valid answer has an unknown outcome and the session sends nothing more", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [() => {}, /^Paseo did not answer send_agent_message_request within 500 ms\.$/],
    [(_, c) => c.close(), /^Paseo closed the connection\.$/],
    [(m, c) => c.send(messageAnswer(requestId(m), { agentId: "00000000-0000-5000-8000-000000000000" })), /^Paseo answered for another agent\.$/],
    [(m, c) => c.send(messageAnswer(requestId(m), { accepted: "yes" })), /^Paseo sent a malformed send_agent_message_response\.$/],
    [(m, c) => c.send(messageAnswer(requestId(m), { error: 3 })), /^Paseo sent a malformed send_agent_message_response\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    await assert.rejects(paseo.sendAgentMessage(message), (error: Error & { sent?: boolean }) => {
      assert.match(error.message, failure);
      assert.equal(error.sent, true);
      return true;
    });
    await assert.rejects(paseo.sendAgentMessage(message), (error: Error & { sent?: boolean }) => {
      assert.equal(error.sent, false);
      return true;
    });
    assert.equal(sent(daemon).length, 1);
  }
});

// A timeline row as the daemon sends it.
const row = (item: Record<string, unknown>, seq: number) => ({
  provider: "claude", item, timestamp: "2026-10-24T00:00:00.000Z", seqStart: seq, seqEnd: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], collapsed: [],
});
const timelineAnswer = (requestId: unknown, entries: unknown, payload = {}) => session({
  type: "fetch_agent_timeline_response",
  payload: {
    requestId, agentId: creation.agentId, agent: null, direction: "tail", projection: "projected", epoch: "epoch-1", reset: false, staleCursor: false, gap: false,
    window: { minSeq: 1, maxSeq: 4, nextSeq: 5 }, startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries, error: null, ...payload,
  },
});

test("reading a timeline asks for every row at once and returns its user messages in order, with absent IDs as null", async (t) => {
  const entries = [
    row({ type: "user_message", text: "First task", messageId: "provider-1", clientMessageId: "client-1" }, 1),
    row({ type: "assistant_message", text: "Working." }, 2),
    row({ type: "tool_call", callId: "call-1", name: "Bash", status: "running", detail: { type: "unknown", input: null, output: null }, error: null }, 3),
    row({ type: "user_message", text: "Rebuilt from history" }, 4),
  ];
  const daemon = await fakePaseo(t, (m, c) => c.send(timelineAnswer(requestId(m), entries)));
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.readAgentTimeline(creation.agentId), [
    { text: "First task", messageId: "provider-1", clientMessageId: "client-1" },
    { text: "Rebuilt from history", messageId: null, clientMessageId: null },
  ]);
  const [read] = sent(daemon);
  assert.deepEqual(read, {
    type: "session", message: { type: "fetch_agent_timeline_request", requestId: requestId(read), agentId: creation.agentId, direction: "tail", limit: 0 },
  });
});

test("a timeline read with an error, an incomplete or malformed answer, an answer for another agent, or no answer is a failure", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [(m, c) => c.send(timelineAnswer(requestId(m), [], { error: `Agent not found: ${creation.agentId}` })), new RegExp(`^Paseo timeline read failed: Agent not found: ${creation.agentId}$`)],
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "fetch_agent_timeline_request", error: "denied", code: "access_denied" } })),
      /^Paseo rejected fetch_agent_timeline_request: denied$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [], { hasOlder: true })), new RegExp(`^Paseo sent an incomplete timeline of agent ${creation.agentId}\\.$`)],
    [(m, c) => c.send(timelineAnswer(requestId(m), null)), new RegExp(`^Paseo sent an incomplete timeline of agent ${creation.agentId}\\.$`)],
    [(m, c) => c.send(timelineAnswer(requestId(m), [], { agentId: "00000000-0000-5000-8000-000000000000" })), /^Paseo answered for another agent\.$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [row({ type: "user_message", text: 7 }, 1)])), /^Paseo sent a malformed fetch_agent_timeline_response\.$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [row({ type: "user_message", text: "x", clientMessageId: 7 }, 1)])), /^Paseo sent a malformed fetch_agent_timeline_response\.$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [{ provider: "claude" }])), /^Paseo sent a malformed fetch_agent_timeline_response\.$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [], { error: undefined })), /^Paseo sent a malformed fetch_agent_timeline_response\.$/],
    [() => {}, /^Paseo did not answer fetch_agent_timeline_request within 300 ms\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    await assert.rejects(paseo.readAgentTimeline(creation.agentId), { message: failure });
  }
});

test("an agent's state names its model, its effort level, and the token use of its last turn, each only when the daemon gives a valid one", async (t) => {
  const usage = { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 300, totalCostUsd: 0.25 };
  const answers: [Record<string, unknown>, Record<string, unknown>][] = [
    [snapshot({ model: "gpt-6-astra", thinkingOptionId: "high", lastUsage: usage }), { model: "gpt-6-astra", thinkingOptionId: "high", lastUsage: usage }],
    [snapshot({ model: null, thinkingOptionId: null }), {}],
    [snapshot({ lastUsage: {} }), {}],
    [snapshot({ lastUsage: { inputTokens: "many" } }), {}],
    [snapshot({ lastUsage: { inputTokens: 5, unknownTokens: 1 } }), {}],
    [stored({ model: "opus", thinkingOptionId: "max" }), { status: "idle", activeTurnId: null, model: "opus", thinkingOptionId: "max" }],
  ];
  for (const [agent, shown] of answers) {
    const daemon = await fakePaseo(t, (message, connection) => connection.send(agentAnswer(requestId(message), { agent })));
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.readAgent(creation.agentId), {
      id: creation.agentId, labels: { "yada.key": "operation-1" }, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null,
      updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: null, ...shown,
    });
  }
});

test("reading the timeline entries asks for every row at once and gives each entry's time and item in order, within the timeline bound", async (t) => {
  const tool = { type: "tool_call", callId: "call-1", name: "Bash", status: "completed", detail: { type: "shell", command: "ls", output: "a" }, error: null };
  const entries = [
    { ...row({ type: "user_message", text: "First task", messageId: "provider-1" }, 1), timestamp: "2026-10-24T00:00:01.000Z" },
    { ...row(tool, 2), timestamp: "2026-10-24T00:00:05.000Z" },
    { ...row({ type: "assistant_message", text: "Done." }, 3), timestamp: "2026-10-24T00:00:09.000Z" },
  ];
  // The answer comes after the response bound of 300 ms and within the timeline bound.
  const daemon = await fakePaseo(t, (m, c) => setTimeout(() => c.send(timelineAnswer(requestId(m), entries)), 400));
  const paseo = await openPaseo({ url: daemon.url, ...limits, timelineTimeoutMs: 1000 });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.readTimelineEntries(creation.agentId), [
    { timestamp: "2026-10-24T00:00:01.000Z", item: { type: "user_message", text: "First task", messageId: "provider-1" } },
    { timestamp: "2026-10-24T00:00:05.000Z", item: tool },
    { timestamp: "2026-10-24T00:00:09.000Z", item: { type: "assistant_message", text: "Done." } },
  ]);
  const [read] = sent(daemon);
  assert.deepEqual(read, {
    type: "session", message: { type: "fetch_agent_timeline_request", requestId: requestId(read), agentId: creation.agentId, direction: "tail", limit: 0 },
  });
  assert.equal(isPaseoRead(read.message as Record<string, unknown>), true);
  assert.equal(adapter.defaultTimelineTimeoutMs, 60_000);
});

test("a timeline entries read with an error, an incomplete answer, an entry without a valid time or item, another agent, or no answer within its bound is a failure", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [(m, c) => c.send(timelineAnswer(requestId(m), [], { error: `Agent not found: ${creation.agentId}` })), new RegExp(`^Paseo timeline read failed: Agent not found: ${creation.agentId}$`)],
    [(m, c) => c.send(timelineAnswer(requestId(m), [], { hasOlder: true })), new RegExp(`^Paseo sent an incomplete timeline of agent ${creation.agentId}\\.$`)],
    [(m, c) => c.send(timelineAnswer(requestId(m), [{ ...row({ type: "assistant_message", text: "x" }, 1), timestamp: "later" }])), /^Paseo sent a malformed fetch_agent_timeline_response\.$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [{ ...row({ type: "assistant_message", text: "x" }, 1), timestamp: undefined }])), /^Paseo sent a malformed fetch_agent_timeline_response\.$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [row({ text: "no type" }, 1)])), /^Paseo sent a malformed fetch_agent_timeline_response\.$/],
    [(m, c) => c.send(timelineAnswer(requestId(m), [], { agentId: "00000000-0000-5000-8000-000000000000" })), /^Paseo answered for another agent\.$/],
    [() => {}, /^Paseo did not answer fetch_agent_timeline_request within 500 ms\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits, timelineTimeoutMs: 500 });
    t.after(() => paseo.close());
    await assert.rejects(paseo.readTimelineEntries(creation.agentId), { message: failure });
  }
});

test("the stored system prompt is config.systemPrompt of the agent's record in any project directory of Paseo's agents directory", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "yada-paseo-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const record = (config: unknown) => JSON.stringify({ id: creation.agentId, provider: "claude", cwd: "/srv/one", createdAt: "2026-10-23T00:00:00.000Z", updatedAt: "2026-10-23T00:00:00.000Z", config });
  await mkdir(join(home, "agents", "srv-one"), { recursive: true });
  await mkdir(join(home, "agents", "srv-two"), { recursive: true });
  assert.equal(await adapter.readStoredSystemPrompt(home, creation.agentId), null);
  await writeFile(join(home, "agents", "srv-two", `${creation.agentId}.json`), record({ model: "opus", systemPrompt: "Role instructions" }));
  assert.equal(await adapter.readStoredSystemPrompt(home, creation.agentId), "Role instructions");
  await writeFile(join(home, "agents", "srv-one", "other.json"), record({ systemPrompt: "Another agent" }));
  assert.equal(await adapter.readStoredSystemPrompt(home, creation.agentId), "Role instructions");
  await writeFile(join(home, "agents", "srv-two", `${creation.agentId}.json`), record(null));
  assert.equal(await adapter.readStoredSystemPrompt(home, creation.agentId), null);
  await writeFile(join(home, "agents", "srv-one", `${creation.agentId}.json`), "{");
  await assert.rejects(adapter.readStoredSystemPrompt(home, creation.agentId), SyntaxError);
  await assert.rejects(adapter.readStoredSystemPrompt(join(home, "missing"), creation.agentId), { code: "ENOENT" });
});

test("Paseo's home is YADA_PASEO_HOME, or else .paseo in the home directory", () => {
  assert.equal(adapter.paseoHome({ YADA_PASEO_HOME: "/srv/paseo" }, "/home/one"), "/srv/paseo");
  assert.equal(adapter.paseoHome({}, "/home/one"), "/home/one/.paseo");
  assert.equal(adapter.paseoHome({ YADA_PASEO_HOME: "" }, "/home/one"), "/home/one/.paseo");
});

test("a read-only session sends the handshake and the four reads, and blocks a creation and a message before they are sent", async (t) => {
  const daemon = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, unknown>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    if (message.type === "creation.subscribe.request") answer("creation.subscribe.response", { snapshot: null, error: null });
    if (message.type === "fetch_agent_request") answer("fetch_agent_response", { agent: null, project: null, error: `Agent not found: ${message.agentId}` });
    if (message.type === "fetch_agent_history_request") answer("fetch_agent_history_response", { entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    if (message.type === "fetch_agent_timeline_request") connection.send(timelineAnswer(message.requestId, []));
  });
  const blocked: string[] = [];
  const paseo = await openPaseo({ url: daemon.url, ...limits, readOnly: { blocked: (type: string) => blocked.push(type) } } as any);
  t.after(() => paseo.close());
  assert.equal(await paseo.readCreation("operation-1"), null);
  assert.equal(await paseo.readAgent(creation.agentId), null);
  assert.deepEqual(await paseo.listAgents({ "yada.project": "example/one" }), []);
  assert.deepEqual(await paseo.readAgentTimeline(creation.agentId), []);
  for (const [send, type] of [[() => paseo.createAgent(creation), "agent.create.request"], [() => paseo.sendAgentMessage(message), "send_agent_message_request"]] as const) {
    await assert.rejects(send(), (error: Error & { sent?: boolean }) => {
      assert.equal(error.message, `A read-only Paseo session does not send ${type}.`);
      assert.equal(error.sent, false);
      return true;
    });
  }
  assert.deepEqual(blocked, ["agent.create.request", "send_agent_message_request"]);
  // A blocked write leaves the session's reads usable.
  assert.equal(await paseo.readCreation("operation-2"), null);
  assert.deepEqual(daemon.received.map(({ message }) => (message.type === "session" ? (message.message as { type: string }).type : message.type)), [
    "hello", "creation.subscribe.request", "fetch_agent_request", "fetch_agent_history_request", "fetch_agent_timeline_request", "creation.subscribe.request",
  ]);
});

// Archiving: the agent's archive time and workspace in every read, the workspace listing, the listing of every unarchived agent,
// and the two archive requests.

test("an agent's state names its creation time, its archive time, and its workspace, null when the daemon omits them", async (t) => {
  const daemon = await fakePaseo(t, (message, connection) => {
    if ((message.message as { type: string }).type === "fetch_agent_request") {
      connection.send(agentAnswer(requestId(message), { agent: stored({ workspaceId: "wks_1", archivedAt: "2026-10-25T00:00:00.000Z" }) }));
    } else connection.send(historyAnswer(requestId(message), [snapshot({ workspaceId: undefined, createdAt: undefined })], null));
  });
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.readAgent(creation.agentId), {
    id: creation.agentId, labels: { "yada.key": "operation-1" }, status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null,
    updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: "2026-10-25T00:00:00.000Z", workspaceId: "wks_1",
  });
  assert.deepEqual(await paseo.listAgents({ "yada.project": "example/one" }), [{
    id: creation.agentId, labels: { "yada.key": "operation-1" }, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null,
    updatedAt: "2026-10-23T00:01:00.000Z", createdAt: null, archivedAt: null, workspaceId: null,
  }]);
  for (const changes of [{ archivedAt: 3 }, { workspaceId: null }, { workspaceId: 7 }]) {
    const malformed = await fakePaseo(t, (m, c) => c.send(agentAnswer(requestId(m), { agent: snapshot(changes) })));
    const session = await openPaseo({ url: malformed.url, ...limits });
    t.after(() => session.close());
    await assert.rejects(session.readAgent(creation.agentId), { message: "Paseo sent a malformed fetch_agent_response." });
  }
});

test("listing every unarchived agent reads every page of the agent history without a label filter", async (t) => {
  const daemon = await fakePaseo(t, (message, connection) => {
    const page = (message.message as { page: { cursor?: string } }).page;
    if (page.cursor === undefined) connection.send(historyAnswer(requestId(message), [snapshot({ id: "agent-1", labels: {}, workspaceId: "wks_1" })], "cursor-1"));
    else connection.send(historyAnswer(requestId(message), [stored({ id: "agent-2", labels: { "yada.key": "two" }, workspaceId: "wks_2" })], null));
  });
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.listActiveAgents(), [
    { id: "agent-1", labels: {}, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null, updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: "wks_1" },
    { id: "agent-2", labels: { "yada.key": "two" }, status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null, updatedAt: "2026-10-23T00:01:00.000Z", createdAt: "2026-10-23T00:00:00.000Z", archivedAt: null, workspaceId: "wks_2" },
  ]);
  assert.deepEqual(sent(daemon).map((message) => ({ ...(message.message as object), requestId: "id" })), [
    { type: "fetch_agent_history_request", requestId: "id", filter: { includeArchived: false }, page: { limit: 200 } },
    { type: "fetch_agent_history_request", requestId: "id", filter: { includeArchived: false }, page: { limit: 200, cursor: "cursor-1" } },
  ]);
});

// A workspace as fetch_workspaces_response describes it: a Paseo-owned worktree of the checkout /srv/one by default.
const workspace = (changes: Record<string, unknown> = {}, checkout: Record<string, unknown> = {}) => ({
  id: "wks_1", projectId: "prj_1", projectDisplayName: "one", projectRootPath: "/srv/one", workspaceDirectory: "/paseo/worktrees/h1/yada-1-product-0123456789ab",
  worktreeSlug: "yada-1-product-0123456789ab", projectKind: "git", workspaceKind: "worktree", name: "yada/1-product-0123456789ab", archivingAt: null,
  status: "done", statusEnteredAt: null, activityAt: null, scripts: [],
  project: {
    projectKey: "prj_1", projectName: "one", workspaceName: "yada/1-product-0123456789ab",
    checkout: {
      cwd: "/paseo/worktrees/h1/yada-1-product-0123456789ab", isGit: true, currentBranch: "yada/1-product-0123456789ab", remoteUrl: null,
      worktreeRoot: "/paseo/worktrees/h1/yada-1-product-0123456789ab", isPaseoOwnedWorktree: true, mainRepoRoot: "/srv/one", ...checkout,
    },
  },
  ...changes,
});
const workspacesAnswer = (requestId: unknown, entries: unknown[], nextCursor: string | null) => session({
  type: "fetch_workspaces_response",
  payload: { requestId, subscriptionId: null, entries, emptyProjects: [], pageInfo: { nextCursor, prevCursor: null, hasMore: nextCursor !== null } },
});

test("listing workspaces reads every page of the active workspaces with each one's kind, directory, slug, and checkout", async (t) => {
  const local = workspace({ id: "wks_2", workspaceDirectory: "/srv/one", worktreeSlug: undefined, workspaceKind: "local_checkout" },
    { cwd: "/srv/one", worktreeRoot: "/srv/one", isPaseoOwnedWorktree: false, mainRepoRoot: null });
  const daemon = await fakePaseo(t, (message, connection) => {
    const page = (message.message as { page: { cursor?: string } }).page;
    if (page.cursor === undefined) connection.send(workspacesAnswer(requestId(message), [workspace()], "cursor-1"));
    else connection.send(workspacesAnswer(requestId(message), [local, workspace({ id: "wks_3", workspaceDirectory: undefined, project: undefined })], null));
  });
  const paseo = await openPaseo({ url: daemon.url, ...limits });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.listWorkspaces(), [
    {
      id: "wks_1", kind: "worktree", directory: "/paseo/worktrees/h1/yada-1-product-0123456789ab", slug: "yada-1-product-0123456789ab",
      worktreeRoot: "/paseo/worktrees/h1/yada-1-product-0123456789ab", paseoOwned: true, mainRepoRoot: "/srv/one",
    },
    { id: "wks_2", kind: "local_checkout", directory: "/srv/one", slug: null, worktreeRoot: "/srv/one", paseoOwned: false, mainRepoRoot: null },
    { id: "wks_3", kind: "worktree", directory: null, slug: "yada-1-product-0123456789ab", worktreeRoot: null, paseoOwned: false, mainRepoRoot: null },
  ]);
  assert.deepEqual(sent(daemon).map((message) => ({ ...(message.message as object), requestId: "id" })), [
    { type: "fetch_workspaces_request", requestId: "id", page: { limit: 200 } },
    { type: "fetch_workspaces_request", requestId: "id", page: { limit: 200, cursor: "cursor-1" } },
  ]);
});

test("a workspace listing that is rejected, malformed, or unanswered is a failure", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "fetch_workspaces_request", error: "denied", code: "access_denied" } })),
      /^Paseo rejected fetch_workspaces_request: denied$/],
    [(m, c) => c.send(workspacesAnswer(requestId(m), [workspace({ id: 7 })], null)), /^Paseo sent a malformed fetch_workspaces_response\.$/],
    [(m, c) => c.send(workspacesAnswer(requestId(m), [workspace({ workspaceKind: undefined })], null)), /^Paseo sent a malformed fetch_workspaces_response\.$/],
    [(m, c) => c.send(workspacesAnswer(requestId(m), [workspace({}, { isPaseoOwnedWorktree: "yes" })], null)), /^Paseo sent a malformed fetch_workspaces_response\.$/],
    [(m, c) => c.send(session({ type: "fetch_workspaces_response", payload: { requestId: requestId(m), entries: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: true } } })),
      /^Paseo sent a malformed fetch_workspaces_response\.$/],
    [() => {}, /^Paseo did not answer fetch_workspaces_request within 300 ms\.$/],
  ];
  for (const [answer, failure] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    await assert.rejects(paseo.listWorkspaces(), { message: failure });
  }
});

test("archiving an agent asks once with the exact request and returns its archive time, also for an agent that was already archived, or the daemon's error", async (t) => {
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, Record<string, unknown>][] = [
    [(m, c) => c.send(session({ type: "agent_archived", payload: { requestId: requestId(m), agentId: creation.agentId, archivedAt: "2026-10-25T00:00:00.000Z" } })),
      { archivedAt: "2026-10-25T00:00:00.000Z", error: null }],
    // Paseo answers an agent that was already archived with its earlier archive time.
    [(m, c) => c.send(session({ type: "agent_archived", payload: { requestId: requestId(m), agentId: creation.agentId, archivedAt: "2026-10-24T00:00:00.000Z" } })),
      { archivedAt: "2026-10-24T00:00:00.000Z", error: null }],
    [(m, c) => c.send(session({
      type: "rpc_error", payload: { requestId: requestId(m), requestType: "archive_agent_request", error: `Request failed: Agent not found: ${creation.agentId}`, code: "request_failed" },
    })), { archivedAt: null, error: `Request failed: Agent not found: ${creation.agentId}` }],
  ];
  for (const [answer, outcome] of answers) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.archiveAgent(creation.agentId), outcome);
    const [archive] = sent(daemon);
    assert.deepEqual(archive, { type: "session", message: { type: "archive_agent_request", requestId: requestId(archive), agentId: creation.agentId } });
    assert.equal(sent(daemon).length, 1);
  }
});

test("archiving a workspace asks once with the exact request and returns its archive time, or the daemon's error for a missing workspace", async (t) => {
  const answer = (payload: Record<string, unknown>) => (m: Record<string, unknown>, c: FakeConnection) =>
    c.send(session({ type: "archive_workspace_response", payload: { requestId: requestId(m), workspaceId: "wks_1", ...payload } }));
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, Record<string, unknown>][] = [
    [answer({ archivedAt: "2026-10-25T00:00:00.000Z", error: null }), { archivedAt: "2026-10-25T00:00:00.000Z", error: null }],
    [answer({ archivedAt: null, error: "Workspace not found: wks_1" }), { archivedAt: null, error: "Workspace not found: wks_1" }],
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "archive_workspace_request", error: "denied", code: "access_denied" } })),
      { archivedAt: null, error: "denied" }],
  ];
  for (const [respond, outcome] of answers) {
    const daemon = await fakePaseo(t, respond);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.archiveWorkspace("wks_1"), outcome);
    const [archive] = sent(daemon);
    assert.deepEqual(archive, { type: "session", message: { type: "archive_workspace_request", requestId: requestId(archive), workspaceId: "wks_1" } });
  }
});

test("an archive without a valid answer, or an answer for another agent or workspace, is a failure, bounded like a creation", async (t) => {
  const agentCases: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [() => {}, /^Paseo did not answer archive_agent_request within 500 ms\.$/],
    [(m, c) => c.send(session({ type: "agent_archived", payload: { requestId: requestId(m), agentId: "00000000-0000-5000-8000-000000000000", archivedAt: "2026-10-25T00:00:00.000Z" } })),
      /^Paseo answered for another agent\.$/],
    [(m, c) => c.send(session({ type: "agent_archived", payload: { requestId: requestId(m), agentId: creation.agentId, archivedAt: null } })), /^Paseo sent a malformed agent_archived\.$/],
  ];
  for (const [answer, failure] of agentCases) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    await assert.rejects(paseo.archiveAgent(creation.agentId), { message: failure });
  }
  const workspaceCases: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [() => {}, /^Paseo did not answer archive_workspace_request within 500 ms\.$/],
    [(m, c) => c.send(session({ type: "archive_workspace_response", payload: { requestId: requestId(m), workspaceId: "wks_2", archivedAt: "2026-10-25T00:00:00.000Z", error: null } })),
      /^Paseo answered for another workspace\.$/],
    [(m, c) => c.send(session({ type: "archive_workspace_response", payload: { requestId: requestId(m), workspaceId: "wks_1", archivedAt: null, error: null } })),
      /^Paseo sent a malformed archive_workspace_response\.$/],
  ];
  for (const [answer, failure] of workspaceCases) {
    const daemon = await fakePaseo(t, answer);
    const paseo = await openPaseo({ url: daemon.url, ...limits });
    t.after(() => paseo.close());
    await assert.rejects(paseo.archiveWorkspace("wks_1"), { message: failure });
  }
});

test("a read-only session also sends the workspace listing and the listing of unarchived agents, and blocks both archive requests", async (t) => {
  const daemon = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, unknown>;
    if (message.type === "fetch_workspaces_request") connection.send(workspacesAnswer(message.requestId, [], null));
    if (message.type === "fetch_agent_history_request") connection.send(historyAnswer(message.requestId, [], null));
  });
  const blocked: string[] = [];
  const paseo = await openPaseo({ url: daemon.url, ...limits, readOnly: { blocked: (type: string) => blocked.push(type) } });
  t.after(() => paseo.close());
  assert.deepEqual(await paseo.listWorkspaces(), []);
  assert.deepEqual(await paseo.listActiveAgents(), []);
  for (const [send, type] of [[() => paseo.archiveAgent(creation.agentId), "archive_agent_request"], [() => paseo.archiveWorkspace("wks_1"), "archive_workspace_request"]] as const) {
    await assert.rejects(send(), (error: Error & { sent?: boolean }) => {
      assert.equal(error.message, `A read-only Paseo session does not send ${type}.`);
      assert.equal(error.sent, false);
      return true;
    });
  }
  assert.deepEqual(blocked, ["archive_agent_request", "archive_workspace_request"]);
  assert.deepEqual(daemon.received.map(({ message }) => (message.type === "session" ? (message.message as { type: string }).type : message.type)),
    ["hello", "fetch_workspaces_request", "fetch_agent_history_request"]);
  // A workspace listing that subscribes is not a read.
  assert.equal(isPaseoRead({ type: "fetch_workspaces_request", requestId: "id", subscribe: {} }), false);
  assert.equal(isPaseoRead({ type: "fetch_workspaces_request", requestId: "id", page: { limit: 200 } }), true);
});

// The workspace of an issue (Book chapter 21): its keyed creation as a worktree of the checkout, and its title.
const issueSpace = {
  idempotencyKey: "workspace-key-1", workspaceId: "wks_0123456789abcdef", cwd: "/srv/one", refName: "origin/main",
  branchName: "yada/workspace-1", worktreeSlug: "yada-workspace-1",
};

test("creating a workspace sends the exact keyed request once and returns the created workspace, or the daemon's error", async (t) => {
  const created = workspace({ id: issueSpace.workspaceId, workspaceDirectory: "/paseo/worktrees/h1/yada-workspace-1", worktreeSlug: "yada-workspace-1" },
    { worktreeRoot: "/paseo/worktrees/h1/yada-workspace-1" });
  const answer = (payload: Record<string, unknown>) => (m: Record<string, unknown>, c: FakeConnection) =>
    c.send(session({ type: "workspace.create.response", payload: { requestId: requestId(m), setupTerminalId: null, ...payload } }));
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, Record<string, unknown>][] = [
    [answer({ workspace: created, creation: { kind: "workspace", idempotencyKey: issueSpace.idempotencyKey, phase: "completed", agentId: null, error: null }, error: null }), {
      workspace: {
        id: issueSpace.workspaceId, kind: "worktree", directory: "/paseo/worktrees/h1/yada-workspace-1", slug: "yada-workspace-1",
        worktreeRoot: "/paseo/worktrees/h1/yada-workspace-1", paseoOwned: true, mainRepoRoot: "/srv/one",
      },
      error: null,
    }],
    [answer({ workspace: null, error: "Base branch not found: refs/remotes/origin/main" }), { workspace: null, error: "Base branch not found: refs/remotes/origin/main" }],
    [(m, c) => c.send(session({ type: "rpc_error", payload: { requestId: requestId(m), requestType: "workspace.create.request", error: "denied", code: "access_denied" } })),
      { workspace: null, error: "denied" }],
  ];
  for (const [respond, outcome] of answers) {
    const daemon = await fakePaseo(t, respond);
    const paseo = await openPaseo({ url: daemon.url, ...limits }) as any;
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.createWorkspace(issueSpace), outcome);
    const [request] = sent(daemon);
    assert.deepEqual(request, { type: "session", message: {
      type: "workspace.create.request", requestId: requestId(request), idempotencyKey: "workspace-key-1", workspaceId: "wks_0123456789abcdef",
      source: { kind: "worktree", cwd: "/srv/one", action: "branch-off", refName: "origin/main", branchName: "yada/workspace-1", worktreeSlug: "yada-workspace-1" },
    } });
  }
  // An answer for another workspace, a malformed answer, or none is a failure.
  const failures: [(message: Record<string, unknown>, connection: FakeConnection) => void, RegExp][] = [
    [answer({ workspace: workspace({ id: "wks_other" }), error: null }), /^Paseo answered for another workspace\.$/],
    [answer({ workspace: { id: 5 }, error: null }), /^Paseo sent a malformed workspace\.create\.response\.$/],
    [() => {}, /^Paseo did not answer workspace\.create\.request within 500 ms\.$/],
  ];
  for (const [respond, failure] of failures) {
    const daemon = await fakePaseo(t, respond);
    const paseo = await openPaseo({ url: daemon.url, ...limits }) as any;
    t.after(() => paseo.close());
    await assert.rejects(paseo.createWorkspace(issueSpace), { message: failure });
  }
});

test("setting a workspace title sends workspace.title.set.request once and returns whether Paseo accepted it", async (t) => {
  const answer = (payload: Record<string, unknown>) => (m: Record<string, unknown>, c: FakeConnection) =>
    c.send(session({ type: "workspace.title.set.response", payload: { requestId: requestId(m), workspaceId: "wks_1", ...payload } }));
  const answers: [(message: Record<string, unknown>, connection: FakeConnection) => void, Record<string, unknown>][] = [
    [answer({ accepted: true, title: "WIDGET #1 · One", error: null }), { accepted: true, error: null }],
    [answer({ accepted: false, title: null, error: "Workspace not found" }), { accepted: false, error: "Workspace not found" }],
  ];
  for (const [respond, outcome] of answers) {
    const daemon = await fakePaseo(t, respond);
    const paseo = await openPaseo({ url: daemon.url, ...limits }) as any;
    t.after(() => paseo.close());
    assert.deepEqual(await paseo.setWorkspaceTitle("wks_1", "WIDGET #1 · One"), outcome);
    const [request] = sent(daemon);
    assert.deepEqual(request, { type: "session", message: { type: "workspace.title.set.request", requestId: requestId(request), workspaceId: "wks_1", title: "WIDGET #1 · One" } });
  }
  const other = await fakePaseo(t, (m, c) => c.send(session({ type: "workspace.title.set.response", payload: { requestId: requestId(m), workspaceId: "wks_2", accepted: true, title: "x", error: null } })));
  const paseo = await openPaseo({ url: other.url, ...limits }) as any;
  t.after(() => paseo.close());
  await assert.rejects(paseo.setWorkspaceTitle("wks_1", "x"), { message: "Paseo answered for another workspace." });
});

test("a read-only session blocks a workspace creation and a title before they are sent", async (t) => {
  const daemon = await fakePaseo(t);
  const blocked: string[] = [];
  const paseo = await openPaseo({ url: daemon.url, ...limits, readOnly: { blocked: (type: string) => blocked.push(type) } }) as any;
  t.after(() => paseo.close());
  await assert.rejects(paseo.createWorkspace(issueSpace), { message: "A read-only Paseo session does not send workspace.create.request." });
  await assert.rejects(paseo.setWorkspaceTitle("wks_1", "x"), { message: "A read-only Paseo session does not send workspace.title.set.request." });
  assert.deepEqual(blocked, ["workspace.create.request", "workspace.title.set.request"]);
  assert.deepEqual(sent(daemon), []);
});

test("a role agent's worktree path is Paseo's: the worktrees root, the hash of the repository root, and the branch's slug", async () => {
  const { worktreePath } = await import("../src/paseo.ts") as Record<string, any>;
  // Fixed SHA-256/base-36 vector for the synthetic checkout.
  assert.equal(worktreePath("/home/runner/.paseo/worktrees", "/home/runner/projects/YADA", "yada/48-product-0123456789ab"),
    "/home/runner/.paseo/worktrees/11bv0z0p/yada-48-product-0123456789ab");
  // Another repository root gives another hash, and the branch gives the slug.
  const other = worktreePath("/var/paseo", "/srv/one", "yada/1-worker-abcdef012345");
  assert.match(other, /^\/var\/paseo\/[0-9a-z]{8}\/yada-1-worker-abcdef012345$/);
  assert.notEqual(other.split("/")[3], "11bv0z0p");
});
