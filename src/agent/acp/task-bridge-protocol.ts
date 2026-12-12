/**
 * The wire between `tomo task-bridge` (a stdio MCP server another vendor's
 * agent CLI starts) and the daemon's per-task socket
 * (task-bridge-server.ts). One JSON object per line, both ways.
 *
 * Kept free of imports: the bridge process loads this and node built-ins
 * only, so it starts fast and prints nothing but MCP on stdout.
 */

/** Env var naming the task's socket, set by the daemon in the MCP server spec. */
export const TASK_SOCKET_ENV = "TOMO_TASK_SOCKET";
/** Env var holding the task's random token. */
export const TASK_TOKEN_ENV = "TOMO_TASK_TOKEN";

/** A request from the bridge. Every request carries the token. */
export type BridgeRequest =
  | { id: number; token: string; op: "list" }
  | { id: number; token: string; op: "call"; name: string; input: unknown };

/** One tool as MCP's tools/list shows it. */
export interface BridgeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The daemon's answer to one request. */
export type BridgeResponse =
  | { id: number; ok: true; tools: BridgeTool[] }
  | { id: number; ok: true; text: string; isError?: boolean }
  | { id: number; ok: false; error: string };
