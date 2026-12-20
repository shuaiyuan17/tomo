import { readFileSync, openSync, closeSync, readSync, fstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { log } from "./logger.js";

/**
 * Carrier for a line that could not be parsed as JSON. A `Symbol` key, so it
 * cannot collide with a real field and `JSON.stringify` ignores it: a raw
 * line that leaked into a plain stringify would serialize as `{}` rather than
 * as itself, which is exactly the loss this exists to prevent. Use
 * {@link serializeJsonlRecord} to write records back out.
 */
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
 * True for a value a JSONL reader may hand out as a record: a plain object,
 * not `null`, a bare number or string, or an array. Every line in the files
 * Tomo reads is an object; one that parses to anything else is corrupt (a
 * hand edit, a half-written line that happens to be valid JSON), and handing
 * it to a consumer that reads `record.role` or `evt.type` throws on the
 * message path. Read-only consumers skip such lines exactly like unparseable
 * ones; `preserveUnparseable` rewriters carry them verbatim.
 */
function isJsonlRecord(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Serialize one record from `parseJsonl(text, { preserveUnparseable: true })`.
 * Real records stringify; carried-through lines are emitted exactly as read,
 * including any leading/trailing whitespace within the line.
 *
 * This is per-line fidelity, not whole-file fidelity: `parseJsonl` skips
 * blank lines in every mode, so a file round-tripped through parse+serialize
 * loses its blank lines (JSONL has no semantics for them and the SDK never
 * writes them). Every line that carries content survives.
 */
export function serializeJsonlRecord(value: unknown): string {
  return isRawJsonlLine(value) ? value[RAW_JSONL_LINE] : JSON.stringify(value);
}

export interface ParseJsonlOptions {
  /**
   * Emit an opaque {@link RawJsonlLine} for every line that fails to parse,
   * in its original position, instead of dropping it.
   *
   * Every caller that rewrites the file it read must set this. Dropping is
   * the right tolerance for a read-only consumer, but a read-modify-rewrite
   * that emits only what parsed *deletes* the rest: a single mid-file torn
   * line (a power loss, with a later append landing behind it so `hasPartialTail`
   * no longer sees it) is silently erased by the next compact or prune, and if
   * it was an assistant `tool_use` the following `tool_result` is left with a
   * dangling `tool_use_id`.
   *
   * Carried lines have no `type`, `uuid`, `message` or `timestamp`, so the
   * normal field tests skip them; they are never archived, summarized or
   * re-stitched, only preserved.
   */
  preserveUnparseable?: boolean;
}

// The overloads are the point: asking to preserve widens the element type,
// so a caller that opts in cannot then treat entries as plain `T` without
// narrowing. A future rewriter gets a compile error instead of a `undefined`
// field read on a carrier. The plain `T[]` shape is offered only when the flag
// is absent or a literal `false`: a non-literal `boolean` (a CLI flag, a
// request field) may be true at runtime, so it resolves to the widened union
// rather than quietly to `T[]`.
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
      // A line that is valid JSON but not an object (`null`, a bare number, a
      // quoted string, an array) is not a record any caller can reason about,
      // and `null` in particular makes every `evt.type` read throw. Readers
      // skip it like a malformed line; rewriters carry it verbatim rather than
      // handing it out as a `T`.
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
  /**
   * A preview run. Logged at debug and not recorded, so the real rewrite that
   * follows still warns. The nudge check calls `pruneTools({ dryRun: true })`
   * on every turn: at warn level that would be one line per carrier per turn.
   */
  dryRun?: boolean;
  /** Injected for tests. */
  now?: () => number;
  logger?: { warn: (obj: Record<string, unknown>, msg: string) => void; debug: (obj: Record<string, unknown>, msg: string) => void };
}

/**
 * Log the carriers in a parsed record list and return how many there were.
 *
 * A preserved line is, by construction, still there on the next rewrite, so
 * without memory this would warn about the same torn line on every compact,
 * every prune and every rotation, forever. Each (file, line) pair is warned
 * about once per {@link RAW_JSONL_REWARN_MS}; repeats within that window go to
 * debug. The byte offset is what a human needs to go and look at the file.
 *
 * Rewriting callers should call this once after parsing: a line nobody can
 * read is worth surfacing even though it is being preserved rather than lost.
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
  /**
   * Optional wall-clock stop, asked before each chunk like the byte budget:
   * true means out of time. A file that yields no records (one huge line, a
   * long run of unparsable lines) never returns to the consumer's own clock
   * check, so the time budget has to be enforced here too.
   */
  outOfTime?: () => boolean;
  /** Set when a read stopped at the budget with part of a file unread. */
  cutShort?: boolean;
  /** Set when that stop was `outOfTime`, not the byte budget. */
  timedOut?: boolean;
  /**
   * Set when the file exists but could not be opened (EACCES, EISDIR, EMFILE,
   * …): the generator yields nothing either way, and a reader that must tell
   * an unreadable file from a missing or empty one asks this.
   */
  openFailed?: boolean;
}

/**
 * Yield JSONL records newest-first, reading the file backwards in fixed-size
 * chunks so consumers can early-exit without paying for the whole file.
 * Malformed lines, and lines that are not a JSON object, are skipped (same
 * tolerance as parseJsonl). A missing file yields nothing.
 *
 * The carry between chunks is kept as bytes, not text: a UTF-8 code point can
 * straddle a chunk boundary, and decoding it half-read would corrupt it.
 * Splitting at newline bytes is safe: 0x0A never appears inside a multi-byte
 * UTF-8 sequence.
 *
 * `progress`, when given, is a byte budget shared across calls: `bytesRead`
 * is advanced by every chunk read, and once it has passed `maxBytes` the
 * generator reads no further, sets `cutShort` and returns. The test sits
 * before each read rather than with the consumer, because a record is only
 * yielded once its whole line is in memory: one oversized line, or a long run
 * of lines that do not parse, would otherwise be read to the end of the file
 * before any consumer could say stop.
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
      const lines = chunk.toString("utf-8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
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

/** Read the first record (a line that parses to a JSON object) of a JSONL
 *  file, or undefined. With `maxBytes`, gives up (undefined) rather than read
 *  further than that into the file looking for one. A reader's helper:
 *  undefined also means the file could not be opened, so it is never grounds
 *  for a rewrite or a cleanup. */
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
