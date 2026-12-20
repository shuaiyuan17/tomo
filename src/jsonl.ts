import { readFileSync, openSync, closeSync, readSync, fstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { log } from "./logger.js";

/** A Symbol key: `JSON.stringify` ignores it, so a leaked carrier serializes as `{}`; write with {@link serializeJsonlRecord}. */
const RAW_JSONL_LINE = Symbol("tomo.rawJsonlLine");

export interface RawJsonlLine {
  [RAW_JSONL_LINE]: string;
}

export function isRawJsonlLine(value: unknown): value is RawJsonlLine {
  return typeof value === "object"
    && value !== null
    && typeof (value as RawJsonlLine)[RAW_JSONL_LINE] === "string";
}

/**
 * Only a plain object is a record: anything else is corrupt, and a consumer
 * reading `record.role` would throw. Readers skip such lines; rewriters carry
 * them verbatim.
 */
function isJsonlRecord(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Carried lines come back exactly as read. Blank lines are dropped (JSONL gives them no meaning). */
export function serializeJsonlRecord(value: unknown): string {
  return isRawJsonlLine(value) ? value[RAW_JSONL_LINE] : JSON.stringify(value);
}

export interface ParseJsonlOptions {
  /**
   * Required for every caller that rewrites what it read: dropping is fine for
   * a reader, but a rewrite would erase a torn mid-file line (and leave a
   * dangling `tool_use_id`). Carried lines have no usual fields, so they are
   * only ever preserved.
   */
  preserveUnparseable?: boolean;
}

// The overloads widen the type when preserving, so a rewriter must narrow
// before reading fields; a non-literal `boolean` resolves to the wide union.
export function parseJsonl<T = unknown>(
  text: string,
  opts: ParseJsonlOptions & { preserveUnparseable: true },
): (T | RawJsonlLine)[];
export function parseJsonl<T = unknown>(
  text: string,
  opts?: ParseJsonlOptions & { preserveUnparseable?: false },
): T[];
export function parseJsonl<T = unknown>(text: string, opts: ParseJsonlOptions): (T | RawJsonlLine)[];
export function parseJsonl<T = unknown>(
  text: string,
  opts?: ParseJsonlOptions,
): (T | RawJsonlLine)[] {
  const records: (T | RawJsonlLine)[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Tolerant by design: SDK JSONL files can contain partial or malformed
      // lines if inspected while another process is writing. Read-only
      // consumers skip them; rewriters carry them through verbatim.
      if (opts?.preserveUnparseable) records.push({ [RAW_JSONL_LINE]: line });
      continue;
    }
    if (!isJsonlRecord(parsed)) {
      // Valid JSON but not an object: skipped by readers, carried by rewriters.
      if (opts?.preserveUnparseable) records.push({ [RAW_JSONL_LINE]: line });
      continue;
    }
    records.push(parsed as T);
  }
  return records;
}

export function readJsonlFileSync<T = unknown>(
  path: string,
  opts: ParseJsonlOptions & { preserveUnparseable: true },
): (T | RawJsonlLine)[];
export function readJsonlFileSync<T = unknown>(
  path: string,
  opts?: ParseJsonlOptions & { preserveUnparseable?: false },
): T[];
export function readJsonlFileSync<T = unknown>(path: string, opts: ParseJsonlOptions): (T | RawJsonlLine)[];
export function readJsonlFileSync<T = unknown>(
  path: string,
  opts?: ParseJsonlOptions,
): (T | RawJsonlLine)[] {
  return parseJsonl<T>(readFileSync(path, "utf-8"), opts as ParseJsonlOptions & { preserveUnparseable: true });
}

/** How long before the same preserved line in the same file is warned about again. */
export const RAW_JSONL_REWARN_MS = 24 * 60 * 60 * 1000;
const RAW_JSONL_WARNED_MAX = 5_000;
/** `${scope}|${sha1(line)}` → last warned at. Bounded; oldest evicted. */
const rawJsonlWarnedAt = new Map<string, number>();

export interface ReportRawJsonlOptions {
  /** At debug and not recorded: the nudge check dry-runs every turn. */
  dryRun?: boolean;
  /** Injected for tests. */
  now?: () => number;
  logger?: { warn: (obj: Record<string, unknown>, msg: string) => void; debug: (obj: Record<string, unknown>, msg: string) => void };
}

/**
 * Preserved lines persist, so each (file, line) warns once per
 * {@link RAW_JSONL_REWARN_MS} (repeats at debug), with its byte offset.
 * Rewriters call it once after parsing.
 */
export function reportRawJsonlLines(
  records: readonly unknown[],
  context: Record<string, unknown>,
  opts: ReportRawJsonlOptions = {},
): number {
  const logger = opts.logger ?? log;
  const now = opts.now ?? Date.now;
  const scope = String(context.sessionId ?? context.key ?? context.file ?? "");
  let count = 0;
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!isRawJsonlLine(record)) continue;
    count++;
    const raw = record[RAW_JSONL_LINE];
    const fields = { ...context, index, bytes: Buffer.byteLength(raw, "utf-8"), preview: raw.slice(0, 120) };
    if (opts.dryRun) {
      logger.debug(fields, "Unparseable JSONL line would be preserved verbatim through a rewrite (dry run)");
      continue;
    }
    const id = `${scope}|${createHash("sha1").update(raw).digest("hex")}`;
    const last = rawJsonlWarnedAt.get(id);
    const t = now();
    if (last !== undefined && t - last < RAW_JSONL_REWARN_MS) {
      logger.debug({ ...fields, lastWarnedAt: new Date(last).toISOString() }, "Unparseable JSONL line preserved verbatim through a rewrite (already reported)");
      continue;
    }
    rawJsonlWarnedAt.delete(id);
    rawJsonlWarnedAt.set(id, t);
    while (rawJsonlWarnedAt.size > RAW_JSONL_WARNED_MAX) {
      const oldest = rawJsonlWarnedAt.keys().next().value;
      if (oldest === undefined) break;
      rawJsonlWarnedAt.delete(oldest);
    }
    logger.warn(fields, "Unparseable JSONL line preserved verbatim through a rewrite");
  }
  return count;
}

export interface JsonlReadProgress {
  bytesRead: number;
  maxBytes: number;
  /** Asked before each chunk: a file yielding no records never returns to the consumer's own clock. */
  outOfTime?: () => boolean;
  /** Set when a read stopped at the budget with part of a file unread. */
  cutShort?: boolean;
  /** Set when that stop was `outOfTime`, not the byte budget. */
  timedOut?: boolean;
  /** Exists but would not open: tells unreadable from missing or empty. */
  openFailed?: boolean;
}

/**
 * Newest first, reading backwards in chunks, so consumers can stop early;
 * skips what parseJsonl skips. The carry is bytes (a code point can straddle
 * chunks; 0x0A never sits inside one). `progress` is a byte budget shared
 * across calls, checked before each read: one huge line would otherwise be
 * read to the end before any consumer could say stop.
 */
export function* iterateJsonlBackwardsSync<T = unknown>(
  path: string,
  chunkSize = 64 * 1024,
  progress?: JsonlReadProgress,
): Generator<T> {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if (progress && (err as NodeJS.ErrnoException).code !== "ENOENT") progress.openFailed = true;
    return;
  }
  try {
    let pos = fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      if (progress && progress.bytesRead > progress.maxBytes) {
        progress.cutShort = true;
        return;
      }
      if (progress?.outOfTime?.()) {
        progress.cutShort = true;
        progress.timedOut = true;
        return;
      }
      const readSize = Math.min(chunkSize, pos);
      pos -= readSize;
      const buf = Buffer.alloc(readSize);
      readSync(fd, buf, 0, readSize, pos);
      if (progress) progress.bytesRead += readSize;
      let chunk = Buffer.concat([buf, carry]);
      carry = Buffer.alloc(0);
      if (pos > 0) {
        // The bytes before the first newline are the tail of a line that
        // starts in an earlier chunk: hold them for the next iteration.
        const nl = chunk.indexOf(0x0a);
        if (nl === -1) {
          carry = chunk;
          continue;
        }
        carry = chunk.subarray(0, nl);
        chunk = chunk.subarray(nl + 1);
      }
      for (const line of chunk.toString("utf-8").split("\n").reverse()) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const record = parseJsonlRecord<T>(trimmed);
        if (record !== undefined) yield record;
      }
    }
  } finally {
    closeSync(fd);
  }
}

/** Read the last `maxRecords` records of a JSONL file, in file order, without
 *  loading the whole file. */
export function readJsonlTailSync<T = unknown>(path: string, maxRecords: number): T[] {
  const records: T[] = [];
  for (const record of iterateJsonlBackwardsSync<T>(path)) {
    records.push(record);
    if (records.length >= maxRecords) break;
  }
  return records.reverse();
}

/** One line as a record, or undefined when it is malformed or not an object. */
function parseJsonlRecord<T>(line: string): T | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return isJsonlRecord(parsed) ? parsed as T : undefined;
  } catch {
    return undefined;
  }
}

/** Undefined also when it could not be opened or nothing turned up within `maxBytes`: never grounds for a rewrite or cleanup. */
export function readFirstJsonlRecordSync<T = unknown>(path: string, maxBytes = Infinity): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    // Missing or unreadable alike: callers only display or skip on this.
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    const chunkSize = 64 * 1024;
    let pos = 0;
    let pending = Buffer.alloc(0);
    while (pos < size) {
      if (pos >= maxBytes) return undefined;
      const readSize = Math.min(chunkSize, size - pos, maxBytes - pos);
      const buf = Buffer.alloc(readSize);
      readSync(fd, buf, 0, readSize, pos);
      pos += readSize;
      pending = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
      // Try every complete line accumulated so far; tolerate leading junk.
      let start = 0;
      let nl: number;
      while ((nl = pending.indexOf(0x0a, start)) !== -1) {
        const line = pending.subarray(start, nl).toString("utf-8").trim();
        start = nl + 1;
        if (!line) continue;
        const record = parseJsonlRecord<T>(line);
        if (record !== undefined) return record;
      }
      pending = pending.subarray(start);
    }
    const last = pending.toString("utf-8").trim();
    return last ? parseJsonlRecord<T>(last) : undefined;
  } finally {
    closeSync(fd);
  }
}
