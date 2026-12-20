/** No dependencies: the web protocol imports it. */
export const SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Wider than `SERVER_NAME_RE`: plugins report `plugin:<plugin>:<server>`. */
export const MCP_LIVE_NAME_RE = /^[A-Za-z0-9._@-][A-Za-z0-9._:@ -]{0,159}$/;

/** A server's connection state as a live session reports it. */
export const MCP_CONNECTION_STATES = ["connected", "failed", "needs-auth", "pending", "disabled"] as const;

/** The server ends at the first `__`. */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  return server && tool ? { server, tool } : null;
}
