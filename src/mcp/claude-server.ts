import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeTool } from "../runtime/types.js";

/**
 * The only place under `src/mcp/` that calls into the SDK (other imports
 * are types). Each tool goes through the SDK's `tool()`, so `alwaysLoad` and
 * `searchHint` get the SDK's own `_meta` keys. Order is the order the model
 * sees.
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
