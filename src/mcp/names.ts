/**
 * A server name as config.json may write it (an `mcpServers` / `mcp.servers`
 * key). No dependencies: the web protocol imports it.
 */
export const SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * A server name as a live session reports it. Wider than a config.json name
 * (`SERVER_NAME_RE` above): a plugin's server is `plugin:<plugin>:<server>`.
 */
export const MCP_LIVE_NAME_RE = /^[A-Za-z0-9._@-][A-Za-z0-9._:@ -]{0,159}$/;

/** A server's connection state as a live session reports it. */
export const MCP_CONNECTION_STATES = ["connected", "failed", "needs-auth", "pending", "disabled"] as const;

/**
 * An MCP tool's name as the CLI writes it, `mcp__<server>__<tool>`: the server
 * ends at the first `__`, the tool is the rest, neither empty. Null for any
 * other name.
 */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  return server && tool ? { server, tool } : null;
}
