// Old versions of memory files, kept before a write that loses content.
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

/** How long an old version is kept. */
export const MEMORY_HISTORY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Under harness data on purpose: no group turn can reach it, and no prompt, list or search looks there. */
export function memoryHistoryDir(tomoHome: string): string {
  return join(tomoHome, "data", "memory-history");
}

/** `20261127T164726123Z`: sortable, and free of characters a filesystem dislikes. */
function stamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:.]/g, "");
}

const STAMP_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/;

/** When a kept version was saved, from its name; undefined for a name this module did not write. */
export function keptAt(name: string): number | undefined {
  const m = STAMP_RE.exec(name);
  if (!m) return undefined;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7]));
  return Number.isNaN(t) ? undefined : t;
}

/**
 * Synchronous and throws on any failure, so the caller refuses the write and
 * nothing is lost without a copy. `wx` and fsynced; an existing name with the
 * same bytes counts as kept, otherwise the next free name is used.
 */
export function keepOldVersion(historyDir: string, relPath: string, content: Buffer, version: string, now: number): string {
  const dir = join(historyDir, ...relPath.split("/"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let path = "";
  let fd: number | undefined;
  for (let n = 1; fd === undefined; n++) {
    path = join(dir, `${stamp(now)}-${version}${n > 1 ? `-${n}` : ""}.md`);
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n >= 20) throw err;
      // Kept already only if it holds exactly these bytes: a partial copy
      // left by a failed attempt is not a copy.
      if (readFileSync(path).equals(content)) return path;
    }
  }
  try {
    let off = 0;
    while (off < content.length) off += writeSync(fd, content, off, content.length - off);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    try { unlinkSync(path); } catch { /* best effort: a partial copy is no copy */ }
    throw err;
  }
  closeSync(fd);
  return path;
}

/** Age from the name, else mtime. Never follows a symlink; best effort. */
export function sweepMemoryHistory(historyDir: string, now: number, days = MEMORY_HISTORY_DAYS): number {
  const cutoff = now - days * DAY_MS;
  let removed = 0;
  const walk = (dir: string, depth: number): boolean => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return false; }
    let left = entries.length;
    for (const name of entries) {
      const path = join(dir, name);
      let st;
      try { st = lstatSync(path); } catch { continue; }
      if (st.isDirectory()) {
        if (depth < 32 && walk(path, depth + 1)) {
          try { rmdirSync(path); left--; } catch { /* not empty after all */ }
        }
        continue;
      }
      if (!st.isFile()) continue;
      const at = keptAt(name) ?? st.mtimeMs;
      if (at >= cutoff) continue;
      try { unlinkSync(path); removed++; left--; } catch { /* next sweep */ }
    }
    return left === 0;
  };
  walk(historyDir, 0);
  return removed;
}
