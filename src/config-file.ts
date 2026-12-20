import { withFileLockSync } from "./file-lock.js";
import { isRecord } from "./is-record.js";

/** One lock for every config.json writer, each re-reading under it, so none writes from a replaced snapshot. */
export function configLockPath(configPath: string): string {
  return `${configPath}.lock`;
}

export function withConfigLockSync<T>(configPath: string, fn: () => T): T {
  return withFileLockSync(configLockPath(configPath), fn);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Id sets, merged so concurrent additions on both sides survive; other arrays (an MCP server's `args`) stay atomic. */
const SET_ARRAY_KEYS = new Set(["allowlist", "passiveGroups", "groupShellAllowlist", "groupFullAccess", "telegram", "imessage", "extraRead", "extraWrite", "read", "write", "deny"]);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** theirs, minus what I removed since base, plus what I added since base. */
function mergeStringSet(base: string[], mine: string[], theirs: string[]): string[] {
  const removedByMe = new Set(base.filter((v) => !mine.includes(v)));
  const out = theirs.filter((v) => !removedByMe.has(v));
  for (const v of mine) if (!base.includes(v) && !out.includes(v)) out.push(v);
  return out;
}

/**
 * Field-level three-way merge (`base` loaded, `mine` to write, `theirs` on
 * disk): a field the editor left keeps the disk's value, so a stale snapshot
 * reverts nothing. Both changed: objects merge recursively, id sets as set
 * diffs from `base`, anything else takes the editor's value. `undefined` is
 * "absent", so deletions merge too.
 */
export function threeWayMerge(base: unknown, mine: unknown, theirs: unknown, key?: string): unknown {
  if (same(mine, base)) return theirs;
  if (same(theirs, base)) return mine;
  if (isRecord(mine) && isRecord(theirs)) {
    const b = isRecord(base) ? base : {};
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(b), ...Object.keys(mine), ...Object.keys(theirs)])) {
      const merged = threeWayMerge(b[k], mine[k], theirs[k], k);
      if (merged !== undefined) out[k] = merged;
    }
    return out;
  }
  if (key !== undefined && SET_ARRAY_KEYS.has(key) && isStringArray(mine) && isStringArray(theirs)) {
    return mergeStringSet(isStringArray(base) ? base : [], mine, theirs);
  }
  return mine;
}
