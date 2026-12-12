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
