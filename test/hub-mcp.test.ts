import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The `hub` MCP server with its one tool, finish_execution (Book chapter 18), and its place in a Paseo creation. The module loads
// inside the tests, as it did while they were marked todo.
const module = () => import("../src/hub-mcp.ts");
const script = fileURLToPath(new URL("../src/hub-mcp.ts", import.meta.url));
const line = (message: unknown) => JSON.stringify(message);
const result = (id: number | string, value: unknown) => ({ jsonrpc: "2.0", id, result: value });
const error = (id: number | string | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const finished = { content: [{ type: "text", text: "Execution finished" }] };
const tools = {
  tools: [{
    name: "finish_execution",
    description: "Completes this execution and records its optional structured output.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  }],
};

test("initialize answers the client's protocol version, the tools capability, and the server's name", async () => {
  const { handle } = await module();
  const params = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.0" } };
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 0, method: "initialize", params })), result(0, {
    protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "hub", version: "1.0.0" },
  }));
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 1, method: "initialize" })), result(1, {
    protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hub", version: "1.0.0" },
  }));
});

test("tools/list gives finish_execution with the Hub's description and input schema", async () => {
  const { handle } = await module();
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })), result(2, tools));
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: "list", method: "tools/list" })), result("list", tools));
});

test("tools/call of finish_execution finishes, with or without arguments; another tool is not found", async () => {
  const { handle } = await module();
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "finish_execution", arguments: {} } })),
    result(3, finished));
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "finish_execution" } })), result(4, finished));
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "finish_execution", arguments: { result: "Plan posted" } } })),
    result(5, finished));
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "reply", arguments: {} } })),
    result(6, { content: [{ type: "text", text: "Tool reply not found" }], isError: true }));
});

test("ping answers an empty result, and an unknown method with an ID is an error", async () => {
  const { handle } = await module();
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 8, method: "ping" })), result(8, {}));
  assert.deepEqual(handle(line({ jsonrpc: "2.0", id: 9, method: "resources/list" })), error(9, -32601, "Method not found"));
});

test("notifications, the client's own replies, and blank lines get no reply", async () => {
  const { handle } = await module();
  assert.equal(handle(line({ jsonrpc: "2.0", method: "notifications/initialized" })), null);
  assert.equal(handle(line({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } })), null);
  assert.equal(handle(line({ jsonrpc: "2.0", id: 10, result: {} })), null);
  assert.equal(handle(""), null);
  assert.equal(handle("  "), null);
});

test("a line that is not JSON is a parse error, and JSON that is not a message is an invalid request", async () => {
  const { handle } = await module();
  assert.deepEqual(handle("{not json"), error(null, -32700, "Parse error"));
  assert.deepEqual(handle("[]"), error(null, -32600, "Invalid Request"));
  assert.deepEqual(handle("42"), error(null, -32600, "Invalid Request"));
  assert.deepEqual(handle("null"), error(null, -32600, "Invalid Request"));
});

test("the script answers newline-delimited messages on stdio and ends with its input", () => {
  const input = [
    line({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    line({ jsonrpc: "2.0", method: "notifications/initialized" }),
    line({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "finish_execution", arguments: {} } }),
  ].join("\n") + "\n";
  const output = execFileSync(process.execPath, [script], { input, encoding: "utf8", timeout: 10_000 });
  assert.equal(output, [
    line(result(0, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hub", version: "1.0.0" } })),
    line(result(1, tools)),
    line(result(2, finished)),
  ].join("\n") + "\n");
});

test("hubMcpConfig: the stdio server named hub, run by node from YADA's root, and finish_execution preapproved", async () => {
  const { hubMcpConfig } = await import("../src/hub-mcp-config.ts");
  assert.deepEqual(hubMcpConfig("/opt/yada/current"), {
    mcpServers: { hub: { type: "stdio", command: "node", args: ["/opt/yada/current/src/hub-mcp.ts"] } },
    toolPolicy: { preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }] },
  });
});
