/**
 * Edits of `mcpServers` from the web page, run by the daemon under the config
 * lock (re-read inside, `.bak` first, atomic write). Effective after a
 * restart. Each edit names the entry digest the page saw, so an entry changed
 * meanwhile is refused; an entry that would not load is refused too.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { withConfigLockSync } from "../config-file.js";
import { backupFileIfExistsSync, readJsonObjectForRewriteSync, rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { inspectExternalMcpServers, mcpEntryFingerprints } from "./external-config.js";
import { SERVER_NAME_RE } from "./names.js";

/** The Study lists this many entries (config-view); no edit adds past it. */
export const MAX_MCP_LISTED = 128;
/** The largest config.json the Study reads (config-view); no edit writes past it. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

type McpAddEdit = { op: "add"; servers: Record<string, Record<string, unknown>> };
/** An edit of one entry, from the version (digest) the page saw. */
type McpEntryEdit =
  | { op: "set-enabled"; name: string; enabled: boolean; from: string }
  | { op: "remove"; name: string; from: string };
export type McpConfigEdit = McpAddEdit | McpEntryEdit;

type McpRefusal = { ok: false; error: "config_unreadable" | "config_too_large" | "mcp_exists" | "mcp_changed" | "mcp_not_found" | "mcp_invalid"; name?: string; problem?: string };
export type McpConfigEditResult = { ok: true; names: string[] } | McpRefusal;

/** A refusal is a result; a failed write throws with nothing changed. */
export function editMcpServers(configPath: string, backupPath: string, edit: McpConfigEdit): McpConfigEditResult {
  mkdirSync(dirname(configPath), { recursive: true });
  return withConfigLockSync(configPath, () => {
    let file: Record<string, unknown>;
    try {
      file = readJsonObjectForRewriteSync(configPath);
    } catch {
      return { ok: false, error: "config_unreadable" };
    }

    // Where the servers live: `mcpServers`, or the older `mcp.servers` when only that is used.
    // (`mcpServers: null` counts as unset, as the loader reads it.)
    const legacy = file.mcpServers == null && isRecord(file.mcp) && isRecord(file.mcp.servers);
    const current = legacy ? (file.mcp as Record<string, unknown>).servers : file.mcpServers ?? undefined;
    if (current !== undefined && !isRecord(current)) return { ok: false, error: "config_unreadable" };
    const servers: Record<string, unknown> = { ...(current ?? {}) };
    const refused = edit.op === "add" ? addServers(servers, edit) : changeServer(servers, edit);
    if (refused) return refused;

    if (legacy) file = { ...file, mcp: { ...(file.mcp as Record<string, unknown>), servers } };
    else file = { ...file, mcpServers: servers };
    // The Study reads at most MAX_CONFIG_BYTES; past that it could not show or undo this.
    if (Buffer.byteLength(`${JSON.stringify(file, null, 2)}\n`) > MAX_CONFIG_BYTES) return { ok: false, error: "config_too_large" };
    mkdirSync(dirname(backupPath), { recursive: true });
    backupFileIfExistsSync(configPath, backupPath, { mode: 0o600 });
    writeJsonAtomicSync(rewriteTargetSync(configPath), file, { mode: 0o600 });
    return { ok: true, names: edit.op === "add" ? Object.keys(edit.servers) : [edit.name] };
  });
}

/** Adds the entries to `servers`, all of them or none: the refusal when one may not be added. */
function addServers(servers: Record<string, unknown>, edit: McpAddEdit): McpRefusal | undefined {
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
  return undefined;
}

/** Removes the entry from `servers`, or turns it on or off: the refusal when it changed since the page saw it, or may not be changed. */
function changeServer(servers: Record<string, unknown>, edit: McpEntryEdit): McpRefusal | undefined {
  const digests = mcpEntryFingerprints(servers);
  if (!Object.hasOwn(servers, edit.name)) return { ok: false, error: "mcp_not_found", name: edit.name };
  if (!Object.hasOwn(digests, edit.name) || digests[edit.name] !== edit.from) return { ok: false, error: "mcp_changed", name: edit.name };
  if (edit.op === "remove") {
    delete servers[edit.name];
    return undefined;
  }
  const entry = servers[edit.name];
  if (!isRecord(entry)) return { ok: false, error: "mcp_invalid", name: edit.name, problem: "the entry is not an object" };
  if (!editableName(edit.name)) return { ok: false, error: "mcp_invalid", name: edit.name, problem: "invalid name" };
  const rest = withoutToggle(entry);
  if (edit.enabled) {
    const problem = loadProblem(edit.name, rest);
    if (problem) return { ok: false, error: "mcp_invalid", name: edit.name, problem };
  }
  put(servers, edit.name, edit.enabled ? rest : { ...rest, enabled: false });
  return undefined;
}

/** Not "__proto__" (plain-object key) nor "." / ".." (browsers rewrite them out of URLs). */
function editableName(name: string): boolean {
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
