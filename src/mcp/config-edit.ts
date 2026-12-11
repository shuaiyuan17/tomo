/**
 * Edits of `mcpServers` in config.json from the web page: add entries, turn
 * one on or off, remove one. The daemon runs them (the web process never
 * writes config.json): under the shared config lock, re-reading the file
 * inside it, a copy to config.json.bak first, an atomic write after.
 *
 * Nothing here loads a server: a change takes effect after a restart (the
 * page says so, see `mcpEntryFingerprints`). Each edit names the entry digest
 * the page last saw, so an entry changed on disk meanwhile is refused rather
 * than overwritten. An entry that would not load (`inspectExternalMcpServers`)
 * is refused with that problem line.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withConfigLockSync } from "../config-file.js";
import { backupFileIfExistsSync, isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { inspectExternalMcpServers, mcpEntryFingerprints, SERVER_NAME_RE } from "./external-config.js";

/** At most this many entries in one paste. */
export const MAX_MCP_ADD = 16;
/** The Study lists this many entries (config-view); no edit adds past it. */
export const MAX_MCP_LISTED = 128;
/** The largest config.json the Study reads (config-view); no edit writes past it. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

export type McpConfigEdit =
  | { op: "add"; servers: Record<string, Record<string, unknown>> }
  | { op: "set-enabled"; name: string; enabled: boolean; from: string }
  | { op: "remove"; name: string; from: string };

export type McpConfigEditResult =
  | { ok: true; names: string[] }
  | { ok: false; error: "config_unreadable" | "config_too_large" | "mcp_exists" | "mcp_changed" | "mcp_not_found" | "mcp_invalid"; name?: string; problem?: string };

/**
 * Apply `edit` to the config file at `configPath`. Never throws for a refusal;
 * a write that fails (disk) throws, and nothing was changed then.
 */
export function editMcpServers(configPath: string, backupPath: string, edit: McpConfigEdit): McpConfigEditResult {
  mkdirSync(dirname(configPath), { recursive: true });
  return withConfigLockSync(configPath, () => {
    let file: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
      if (!isRecord(parsed)) return { ok: false, error: "config_unreadable" };
      file = parsed;
    } catch (err) {
      // Unreadable is not empty: only a missing file starts from nothing.
      if (!isEnoent(err) || existsSync(configPath)) return { ok: false, error: "config_unreadable" };
      file = {};
    }

    // Where the servers live: `mcpServers`, or the older `mcp.servers` when only that is used.
    // (`mcpServers: null` counts as unset, as the loader reads it.)
    const legacy = file.mcpServers == null && isRecord(file.mcp) && isRecord(file.mcp.servers);
    const current = legacy ? (file.mcp as Record<string, unknown>).servers : file.mcpServers ?? undefined;
    if (current !== undefined && !isRecord(current)) return { ok: false, error: "config_unreadable" };
    const servers: Record<string, unknown> = { ...(current ?? {}) };
    const digests = mcpEntryFingerprints(servers);

    if (edit.op === "add") {
      const names = Object.keys(edit.servers);
      // The page lists the first MAX_MCP_LISTED; one past that it could not turn off or remove.
      if (Object.keys(servers).length + names.length > MAX_MCP_LISTED) return { ok: false, error: "mcp_invalid", name: names[0], problem: `more than ${MAX_MCP_LISTED} servers` };
      for (const name of names) {
        if (Object.hasOwn(servers, name)) return { ok: false, error: "mcp_exists", name };
        if (!editableName(name)) return { ok: false, error: "mcp_invalid", name, problem: "invalid name" };
        // Checked as written (its enabled / disabled values), then as it would
        // load once enabled, so a disabled entry cannot hide a broken one.
        const problem = loadProblem(name, edit.servers[name]!) ?? loadProblem(name, withoutToggle(edit.servers[name]!));
        if (problem) return { ok: false, error: "mcp_invalid", name, problem };
      }
      for (const name of names) put(servers, name, edit.servers[name]);
    } else {
      if (!Object.hasOwn(servers, edit.name)) return { ok: false, error: "mcp_not_found", name: edit.name };
      if (!Object.hasOwn(digests, edit.name) || digests[edit.name] !== edit.from) return { ok: false, error: "mcp_changed", name: edit.name };
      if (edit.op === "remove") {
        delete servers[edit.name];
      } else {
        const entry = servers[edit.name];
        if (!isRecord(entry)) return { ok: false, error: "mcp_invalid", name: edit.name, problem: "the entry is not an object" };
        if (!editableName(edit.name)) return { ok: false, error: "mcp_invalid", name: edit.name, problem: "invalid name" };
        const rest = withoutToggle(entry);
        if (edit.enabled) {
          const problem = loadProblem(edit.name, rest);
          if (problem) return { ok: false, error: "mcp_invalid", name: edit.name, problem };
        }
        put(servers, edit.name, edit.enabled ? rest : { ...rest, enabled: false });
      }
    }

    if (legacy) file = { ...file, mcp: { ...(file.mcp as Record<string, unknown>), servers } };
    else file = { ...file, mcpServers: servers };
    // The Study reads at most MAX_CONFIG_BYTES; past that it could not show or undo this.
    if (Buffer.byteLength(`${JSON.stringify(file, null, 2)}\n`) > MAX_CONFIG_BYTES) return { ok: false, error: "config_too_large" };
    mkdirSync(dirname(backupPath), { recursive: true });
    backupFileIfExistsSync(configPath, backupPath, { mode: 0o600 });
    writeJsonAtomicSync(configPath, file, { mode: 0o600 });
    return { ok: true, names: edit.op === "add" ? Object.keys(edit.servers) : [edit.name] };
  });
}

/**
 * A name the page can add and edit: the loader's pattern, but not
 * "__proto__" (no name to keep in a plain object) nor "." / ".." (a browser
 * rewrites them out of the URL that names the entry).
 */
export function editableName(name: string): boolean {
  return SERVER_NAME_RE.test(name) && name !== "__proto__" && name !== "." && name !== "..";
}

/** Why the daemon would drop this entry, or undefined. */
function loadProblem(name: string, entry: unknown): string | undefined {
  const { problemByServer } = inspectExternalMcpServers({ [name]: entry }, {});
  return Object.hasOwn(problemByServer, name) ? problemByServer[name] : undefined;
}

/** The entry without `enabled` / `disabled`. */
function withoutToggle(entry: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...entry };
  delete rest.enabled;
  delete rest.disabled;
  return rest;
}

/** An own property even for a name like "__proto__" (plain assignment would set the prototype). */
function put(target: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
}
