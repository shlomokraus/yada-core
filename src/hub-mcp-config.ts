import { join } from "node:path";

// The configuration of the `hub` MCP server of a role agent (Book chapter 18). The server itself, src/hub-mcp.ts, is an adapter.

// The one tool of the server.
export const hubToolName = "finish_execution";

// The `mcpServers` and `toolPolicy` of a Paseo creation: src/hub-mcp.ts as the stdio server `hub`, and finish_execution preapproved.
export function hubMcpConfig(root: string) {
  return {
    mcpServers: { hub: { type: "stdio", command: "node", args: [join(root, "src", "hub-mcp.ts")] } },
    toolPolicy: { preapproved: [{ kind: "mcp", server: "hub", tool: hubToolName }] },
  } as const;
}
