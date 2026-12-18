import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeTool } from "../runtime/types.js";

/**
 * Tomo's tools as an in-process MCP server of the Claude Agent SDK: the one
 * place under `src/mcp/` that calls into the SDK (the other two imports there
 * are types of external server configs).
 *
 * Each tool goes back through the SDK's own `tool()`, so what the SDK is handed
 * is what it built when the tool modules called it themselves: `alwaysLoad`
 * and `searchHint` become the `_meta` keys the SDK chooses, not ones spelled
 * here. Order is kept: it is the order the model is shown the tools in.
 */
export function toClaudeMcpServer(name: string, version: string, tools: readonly RuntimeTool[]): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name,
    version,
    tools: tools.map((t) => tool(t.name, t.description, t.inputSchema, t.handler, {
      alwaysLoad: t.alwaysLoad,
      searchHint: t.searchHint,
      annotations: t.annotations,
    })),
  });
}
