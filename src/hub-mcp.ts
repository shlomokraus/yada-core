// The `hub` MCP server (Book chapter 18): the Paseo Hub's one tool, finish_execution, which every Hub prompt calls at its end. It
// speaks JSON-RPC 2.0 over stdio, one message per line, and records nothing. Dispatch does not use it yet.
import { createInterface } from "node:readline";
import { hubToolName } from "./hub-mcp-config.ts";

type Id = string | number;
export type Reply = Readonly<{ jsonrpc: "2.0"; id: Id | null; result: unknown } | { jsonrpc: "2.0"; id: Id | null; error: { code: number; message: string } }>;

const tool = {
  name: hubToolName,
  description: "Completes this execution and records its optional structured output.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const text = (value: string) => [{ type: "text", text: value }];
const error = (id: Id | null, code: number, message: string): Reply => ({ jsonrpc: "2.0", id, error: { code, message } });

// The reply to one line, or null for a notification, the client's own reply, and a blank line. finish_execution takes any arguments.
export function handle(line: string): Reply | null {
  if (line.trim() === "") return null;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return error(null, -32700, "Parse error");
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) return error(null, -32600, "Invalid Request");
  const { id, method, params } = message as { id?: Id; method?: unknown; params?: { protocolVersion?: unknown; name?: unknown } };
  if (id === undefined || typeof method !== "string") return null;
  const result = (value: unknown): Reply => ({ jsonrpc: "2.0", id, result: value });
  if (method === "initialize") {
    const protocolVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18";
    return result({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hub", version: "1.0.0" } });
  }
  if (method === "ping") return result({});
  if (method === "tools/list") return result({ tools: [tool] });
  if (method === "tools/call") {
    return params?.name === tool.name
      ? result({ content: text("Execution finished") })
      : result({ content: text(`Tool ${String(params?.name)} not found`), isError: true });
  }
  return error(id, -32601, "Method not found");
}

if (import.meta.main) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const reply = handle(line);
    if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
}
