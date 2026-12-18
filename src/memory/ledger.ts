// The memory write ledger: one row in tomo.db (`memory_writes`) per write the
// memory tools made. Stage 1 of the memory-loop design (§3): the record the
// nightly check and `tomo memory status` read. The Markdown files stay the
// only truth: deleting the ledger loses no memory.
//
// PRIVATE. A row holds the lines a write removed and added, private memory
// included. It lives in tomo.db under data/, which no group turn can reach
// (file tools, the Bash sandbox), nothing under src/web reads it (the web's
// Memory page gets only line numbers, times and kinds of turn for public
// files, through memory/public-marks.ts), and it enters no prompt
// (tests/memory-ledger-privacy.test.ts holds that).
//
// A LEDGER FAILURE NEVER FAILS THE WRITE. The memory write has landed by the
// time the row is recorded; a row that cannot be written is logged and
// counted in a small append-only file beside the database (the database may
// be what failed), so `tomo memory status` can say how many writes the
// ledger is missing.
import { appendFileDurableSync, isEnoent } from "../fs-utils.js";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "../logger.js";
import { sharedTomoDb, type TomoDb } from "../db/index.js";
import { isJournalMemoryPath } from "../workspace/memory-index.js";
import { MEMORY_HISTORY_DAYS } from "./history.js";

/** The write tools, by the operation the store ran. */
export type MemoryWriteTool = "write" | "str_replace" | "append" | "move" | "delete";

/** Where a row stands with the nightly check (stage 2). `not-checked`: journal/ paths, and rows the check gave up on (too old, or no full verdict after its attempts). */
export type MemoryWriteVerified = "unverified" | "verified" | "not-checked";

/** Each of `removed` and `added` is kept up to this many bytes (UTF-8). */
export const MEMORY_LEDGER_TEXT_MAX_BYTES = 16 * 1024;
/**
 * After this many days a row's `removed` / `added` text is dropped; its
 * metadata stays. The same as the old versions' (MEMORY_HISTORY_DAYS): the
 * owner is told replaced and deleted content is kept that long, not longer.
 */
export const MEMORY_LEDGER_TEXT_DAYS = MEMORY_HISTORY_DAYS;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The file that counts writes the ledger could not record: `<tomoHome>/data/memory-ledger-missed.jsonl`. */
export function memoryLedgerMissedPath(tomoHome: string): string {
  return join(tomoHome, "data", "memory-ledger-missed.jsonl");
}

/** One write, as the store hands it over after it landed. */
export interface MemoryWriteRecord {
  at: number;
  origin: string;
  tool: MemoryWriteTool;
  path: string;
  toPath?: string;
  beforeVersion?: string;
  afterVersion?: string;
  /** The file's text before the write (null: there was none). */
  before: string | null;
  /** The file's text after it (null: it is gone, or unchanged by a move). */
  after: string | null;
  /** The old version's copy, relative to the history dir. */
  kept?: string;
}

/** The non-blank lines of `text`, line endings and trailing spaces dropped. */
function contentLines(text: string | null): string[] {
  if (!text) return [];
  return text.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim() !== "");
}

/**
 * The lines a write removed and added, each in file order: a counted
 * (multiset) comparison of the non-blank lines, so a line moved within the
 * file is no change and a line copied a second time is one added.
 */
export function lineDiff(before: string | null, after: string | null): { removed: string[]; added: string[] } {
  const a = contentLines(before);
  const b = contentLines(after);
  const count = (lines: string[]) => {
    const m = new Map<string, number>();
    for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const inAfter = count(b);
  const removed: string[] = [];
  for (const l of a) {
    const n = inAfter.get(l) ?? 0;
    if (n > 0) inAfter.set(l, n - 1);
    else removed.push(l);
  }
  const inBefore = count(a);
  const added: string[] = [];
  for (const l of b) {
    const n = inBefore.get(l) ?? 0;
    if (n > 0) inBefore.set(l, n - 1);
    else added.push(l);
  }
  return { removed, added };
}

/** `lines` joined, cut to at most `max` bytes at a line (or, for one long line, a character) boundary. */
export function capLines(lines: string[], max = MEMORY_LEDGER_TEXT_MAX_BYTES): { text: string; truncated: boolean } {
  const whole = lines.join("\n");
  if (Buffer.byteLength(whole, "utf8") <= max) return { text: whole, truncated: false };
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + size > max) {
      if (kept.length === 0) {
        // One line longer than the cap: its first characters, never half a character.
        let cut = "";
        for (const ch of line) {
          if (Buffer.byteLength(cut + ch, "utf8") > max) break;
          cut += ch;
        }
        kept.push(cut);
      }
      break;
    }
    kept.push(line);
    bytes += size;
  }
  return { text: kept.join("\n"), truncated: true };
}

/** A row's check state at write time: journal/ entries are not checked. */
export function initialVerified(path: string, toPath?: string): MemoryWriteVerified {
  return isJournalMemoryPath(path) && (toPath === undefined || isJournalMemoryPath(toPath)) ? "not-checked" : "unverified";
}

export interface MemoryLedgerOptions {
  dbPath: string;
  /** See {@link memoryLedgerMissedPath}. */
  missedPath: string;
  /** The connection (tests); default this process's shared one. */
  db?: () => TomoDb;
}

/** Records memory writes in `memory_writes`. `record` never throws. */
export class MemoryLedger {
  constructor(private readonly opts: MemoryLedgerOptions) {}

  private db(): TomoDb {
    return this.opts.db ? this.opts.db() : sharedTomoDb(this.opts.dbPath);
  }

  /** Record one write that landed. A failure is logged and counted (see {@link countMissedWrites}), never thrown. */
  record(w: MemoryWriteRecord): void {
    try {
      const { removed, added } = lineDiff(w.before, w.after);
      const r = capLines(removed);
      const a = capLines(added);
      const db = this.db();
      db.transaction(() => db.run(
        `INSERT INTO memory_writes (at, origin, tool, path, to_path, before_version, after_version, removed, added, truncated, kept, verified)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        w.at, w.origin, w.tool, w.path, w.toPath ?? null, w.beforeVersion ?? null, w.afterVersion ?? null,
        r.text, a.text, r.truncated || a.truncated ? 1 : 0, w.kept ?? null, initialVerified(w.path, w.toPath),
      ));
    } catch (err) {
      this.missed(w, err);
    }
  }

  /** A write the ledger lost: one line in the missed file (no memory text, only what identifies the write). */
  private missed(w: MemoryWriteRecord, err: unknown): void {
    const reason = (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.message ?? String(err);
    log.warn({ err, tool: w.tool, origin: w.origin }, "Memory write not recorded in the ledger");
    try {
      mkdirSync(dirname(this.opts.missedPath), { recursive: true });
      appendFileDurableSync(this.opts.missedPath, `${JSON.stringify({ at: w.at, tool: w.tool, origin: w.origin, path: w.path, ...(w.toPath ? { toPath: w.toPath } : {}), reason: String(reason).slice(0, 200) })}\n`);
    } catch (e) {
      log.error({ err: e, tool: w.tool, origin: w.origin }, "Memory write not recorded in the ledger, and not counted either");
    }
  }
}

/**
 * How many writes the ledger is missing, from the missed file: every line
 * counts, a line that does not parse too. `since` (unix ms): only the lines
 * at or after it (a line without a readable time counts). 0 when the file
 * does not exist; throws when it exists and cannot be read.
 */
export function countMissedWrites(missedPath: string, since?: number): number {
  let text: string;
  try { text = readFileSync(missedPath, "utf8"); } catch (err) {
    if (isEnoent(err)) return 0;
    throw err;
  }
  let n = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (since !== undefined) {
      let at: unknown;
      try { at = (JSON.parse(line) as { at?: unknown }).at; } catch { at = undefined; }
      if (typeof at === "number" && at < since) continue;
    }
    n++;
  }
  return n;
}

/**
 * Drop the `removed` / `added` text of rows older than
 * {@link MEMORY_LEDGER_TEXT_DAYS} days (metadata stays). Returns how many
 * rows it emptied. Throws on a database error (the caller logs it).
 */
export function pruneMemoryLedgerText(db: TomoDb, now: number, days = MEMORY_LEDGER_TEXT_DAYS): number {
  const cutoff = now - days * DAY_MS;
  return db.transaction(() => db.run(
    "UPDATE memory_writes SET removed = NULL, added = NULL WHERE at < ? AND (removed IS NOT NULL OR added IS NOT NULL)",
    cutoff,
  ));
}
