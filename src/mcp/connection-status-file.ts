/**
 * The last MCP connection state the running daemon saw per server, for
 * `tomo doctor` (a separate process that cannot ask the SDK). Written by the
 * daemon when a server's state changes (`McpHealthMonitor`), merged across
 * live sessions (the worst state wins), and kept after the last session that
 * reported it closes, marked `live: false`: "last seen", not "now".
 *
 * Holds only server names, states and times: no config, error text or
 * tokens. One small JSON file under `<tomoHome>/data`, rewritten whole
 * (atomic rename). Readers ignore a record whose `pid` is not the running
 * daemon's, and treat anything unreadable as "no record".
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { readFileBoundedSync, writeJsonAtomicSync } from "../fs-utils.js";
import type { McpConnectionState } from "./live-status.js";
import { MCP_CONNECTION_STATES, MCP_LIVE_NAME_RE, SERVER_NAME_RE } from "./names.js";

export interface McpServerSeen {
  state: McpConnectionState;
  /** When the server entered this state, as the daemon saw it. */
  since: number;
  /** A live session reports it now; false once the last one that did has closed. */
  live: boolean;
  /** When `live` became false: the last time any session reported the server. */
  until?: number;
}

export interface McpConnectionStatusRecord {
  pid: number;
  updatedAt: number;
  servers: Record<string, McpServerSeen>;
}

/** No more servers than this are written or read. */
export const MCP_STATUS_MAX_SERVERS = 128;
/** A larger file is not read: a record this daemon wrote never comes close. */
const MAX_FILE_BYTES = 64 * 1024;

const STATES: ReadonlySet<string> = new Set<McpConnectionState>(MCP_CONNECTION_STATES);

export function mcpConnectionStatusPath(tomoHome: string): string {
  return join(tomoHome, "data", "mcp-status.json");
}

/** Never throws: a record that cannot be written only costs doctor one detail. */
export function writeMcpConnectionStatus(path: string, record: McpConnectionStatusRecord): boolean {
  try {
    const servers = Object.fromEntries(Object.entries(record.servers).slice(0, MCP_STATUS_MAX_SERVERS)
      .map(([name, seen]) => [name, { state: seen.state, since: seen.since, live: seen.live === true, ...(seen.live !== true && typeof seen.until === "number" ? { until: seen.until } : {}) }]));
    mkdirSync(dirname(path), { recursive: true });
    writeJsonAtomicSync(path, { pid: record.pid, updatedAt: record.updatedAt, servers }, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** The record, validated and bounded; null when missing, unreadable or malformed. */
export function readMcpConnectionStatus(path: string): McpConnectionStatusRecord | null {
  try {
    const read = readFileBoundedSync(path, MAX_FILE_BYTES);
    if (read.truncated) return null;
    const raw = JSON.parse(read.text) as Partial<McpConnectionStatusRecord> | null;
    if (!raw || typeof raw !== "object" || typeof raw.pid !== "number" || typeof raw.updatedAt !== "number"
      || !raw.servers || typeof raw.servers !== "object" || Array.isArray(raw.servers)) return null;
    // fromEntries, not assignment: a server named "__proto__" stays a plain key.
    const servers = Object.fromEntries(Object.entries(raw.servers).slice(0, MCP_STATUS_MAX_SERVERS).flatMap(([name, seen]): Array<[string, McpServerSeen]> => {
      const { state, since, live, until } = (seen ?? {}) as Partial<McpServerSeen>;
      if (!SERVER_NAME_RE.test(name) || typeof state !== "string" || !STATES.has(state) || typeof since !== "number") return [];
      return [[name, { state, since, live: live === true, ...(live !== true && typeof until === "number" ? { until } : {}) }]];
    }));
    return { pid: raw.pid, updatedAt: raw.updatedAt, servers };
  } catch {
    return null;
  }
}

/** Every server name in the record, a plugin's and a claude.ai connector's included (`readMcpConnectionStatus` leaves those out). Empty when there is none. */
export function seenMcpServerNames(path: string): string[] {
  try {
    const read = readFileBoundedSync(path, MAX_FILE_BYTES);
    const servers = read.truncated ? undefined : (JSON.parse(read.text) as { servers?: unknown } | null)?.servers;
    return servers && typeof servers === "object" ? Object.keys(servers).filter((name) => MCP_LIVE_NAME_RE.test(name)).slice(0, MCP_STATUS_MAX_SERVERS) : [];
  } catch {
    return [];
  }
}
