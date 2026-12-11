/**
 * A server name as a live session reports it. Wider than a config.json name
 * (`SERVER_NAME_RE` in external-config.ts): a plugin's server is
 * `plugin:<plugin>:<server>`. No dependencies: the web protocol imports it.
 */
export const MCP_LIVE_NAME_RE = /^[A-Za-z0-9._@-][A-Za-z0-9._:@ -]{0,159}$/;
