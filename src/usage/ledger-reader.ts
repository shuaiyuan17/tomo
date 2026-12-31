import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { isEnoent } from "../fs-utils.js";
import { isWellFormedTaskId, taskIdFromSessionKey } from "../sessions/keys.js";
import { BACKFILL_FILE, LEDGER_FILE_RE, readLedgerStarted, USAGE_SOURCES, usageCategory, type UsageCategory, type UsageLedgerRow, type UsageSource } from "./ledger.js";

/** Without the snapshot and unshown per-model counters. */
export interface CostRow {
  ts: number;
  sessionKey: string;
  source: UsageSource;
  category: UsageCategory;
  jobId?: string;
  jobName?: string;
  /** `task` / `task-relay` rows: the sub-session the turn was for. */
  taskId?: string;
  /** `task` rows: whom the task reported to then (UsageLedgerRow.parentKey). */
  parentKey?: string;
  trigger?: string;
  costUsd: number;
  durationMs?: number;
  numTurns?: number;
  tools?: number;
  models?: Record<string, { costUsd: number; input: number; output: number; cacheRead: number; cacheCreated: number }>;
  overcounted?: true;
  backfilled?: true;
  /** A cloud task's spend, billed to the API key: never summed with the rest (UsageLedgerRow.cloud). */
  cloud?: true;
}

const SOURCES = new Set<UsageSource>(USAGE_SOURCES);

/** The relay wakes' opening words, from before relay turns had a source. */
const LEGACY_RELAY_TRIGGERS = [
  "A sub-session finished; its report is in a note above.",
  "A sub-session conversation is shown above.",
  "A sub-session handed you something for the owner;",
  "A finished sub-session could not answer what it was sent;",
];

/** Rows are never rewritten, so old ones are read into today's sources: `task:` keys as `task`, relay wakes as `task-relay`. */
function readSource(raw: Partial<UsageLedgerRow>, sessionKey: string): UsageSource {
  const written = SOURCES.has(raw.source as UsageSource) ? raw.source as UsageSource : "background";
  if (taskIdFromSessionKey(sessionKey)) return "task";
  // Only a task's own key can hold its own turns (every `task` row is in Tasks with an id).
  if (written === "task") return "background";
  if (written === "background" && typeof raw.trigger === "string" && LEGACY_RELAY_TRIGGERS.some((t) => raw.trigger!.startsWith(t))) return "task-relay";
  return written;
}
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const optNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const optStr = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const wellFormedTaskId = (v: unknown): string | undefined => (typeof v === "string" && isWellFormedTaskId(v) ? v : undefined);

/** The sub-session a row is about and, on its own turns, the conversation it worked for. */
function taskOf(raw: Partial<UsageLedgerRow>, sessionKey: string, source: UsageSource): Pick<CostRow, "taskId" | "parentKey"> {
  if (source !== "task") {
    const relayed = source === "task-relay" ? wellFormedTaskId(raw.taskId) : undefined;
    return relayed ? { taskId: relayed } : {};
  }
  const taskId = taskIdFromSessionKey(sessionKey);
  const parentKey = optStr(raw.parentKey);
  return { ...(taskId && { taskId }), ...(parentKey && { parentKey }) };
}

/** One parsed line, or undefined for a torn, corrupt or foreign one. */
export function toCostRow(line: string): CostRow | undefined {
  let raw: Partial<UsageLedgerRow>;
  try { raw = JSON.parse(line) as Partial<UsageLedgerRow>; } catch { return undefined; }
  if (!raw || typeof raw !== "object" || typeof raw.ts !== "number" || !Number.isFinite(raw.ts) || typeof raw.sessionKey !== "string") return undefined;
  const source = readSource(raw, raw.sessionKey);
  const row: CostRow = { ts: raw.ts, sessionKey: raw.sessionKey, source, category: usageCategory(source), costUsd: num(raw.costUsd) };
  Object.assign(row, taskOf(raw, raw.sessionKey, source));
  const jobId = optStr(raw.jobId); if (jobId) row.jobId = jobId;
  const jobName = optStr(raw.jobName); if (jobName) row.jobName = jobName;
  const trigger = optStr(raw.trigger); if (trigger) row.trigger = trigger;
  const durationMs = optNum(raw.durationMs); if (durationMs !== undefined) row.durationMs = durationMs;
  const numTurns = optNum(raw.numTurns); if (numTurns !== undefined) row.numTurns = numTurns;
  const tools = optNum(raw.tools); if (tools !== undefined) row.tools = tools;
  if (raw.overcounted === true) row.overcounted = true;
  if (raw.backfilled === true) row.backfilled = true;
  if (raw.cloud === true) row.cloud = true;
  if (raw.models && typeof raw.models === "object") {
    const models: NonNullable<CostRow["models"]> = {};
    for (const [model, m] of Object.entries(raw.models)) {
      if (!m || typeof m !== "object") continue;
      models[model] = { costUsd: num(m.costUsd), input: num(m.input), output: num(m.output), cacheRead: num(m.cacheRead), cacheCreated: num(m.cacheCreated) };
    }
    if (Object.keys(models).length > 0) row.models = models;
  }
  return row;
}

interface CachedFile {
  /** Bytes consumed: up to and including the last newline read. */
  consumed: number;
  mtimeMs: number;
  /** Device + inode: a replaced file (restore, rename) is read again from the start. */
  identity: string;
  rows: CostRow[];
}

/**
 * Append-only, so a grown file is read from where it stopped; a shrunk or
 * replaced one whole. `strict` throws on an unreadable file (for a cap, where
 * missing rows would read as nothing spent).
 */
export class LedgerReader {
  /** Insertion order is recency: a file read is moved to the end. */
  private readonly cache = new Map<string, CachedFile>();

  /** `maxFiles`: month files kept parsed (least recently read dropped first); about two years by default. */
  constructor(private readonly dir: string, private readonly maxFiles = 26) {}

  /** Month files present, oldest first (`YYYY-MM.ndjson`). */
  files(strict = false): string[] {
    try { return readdirSync(this.dir).filter((f) => LEDGER_FILE_RE.test(f)).sort(); }
    catch (err) {
      if (strict && !isEnoent(err)) throw err;
      return [];
    }
  }

  /** Rows of the month files named (see `files`); unreadable files read as empty unless `strict`. */
  rows(files: readonly string[], strict = false): CostRow[][] {
    const present = new Set(this.files(strict));
    for (const key of this.cache.keys()) if (!present.has(key) && key !== BACKFILL_FILE) this.cache.delete(key);
    const out = files.map((file) => (present.has(file) ? this.read(file, strict) : []));
    for (const key of this.cache.keys()) {
      if (this.cache.size <= Math.max(this.maxFiles, files.length)) break;
      this.cache.delete(key);
    }
    return out;
  }

  /** Only rows before the start marker: after it every turn is the live ledger's. */
  backfillRows(strict = false): CostRow[] {
    const startedAt = readLedgerStarted(this.dir);
    if (startedAt === undefined) return [];
    const rows = this.read(BACKFILL_FILE, strict);
    return rows.every((row) => row.ts < startedAt) ? rows : rows.filter((row) => row.ts < startedAt);
  }

  private read(file: string, strict: boolean): CostRow[] {
    const path = join(this.dir, file);
    let st;
    try { st = statSync(path); } catch (err) {
      this.cache.delete(file);
      if (strict && !isEnoent(err)) throw err;
      return [];
    }
    // Opened, a directory reads as no rows.
    if (strict && !st.isFile()) throw new Error(`${path} is not a file`);
    const identity = `${st.dev}:${st.ino}`;
    let cached = this.cache.get(file);
    if (cached && cached.identity === identity && cached.mtimeMs === st.mtimeMs && st.size === cached.consumed) {
      this.cache.delete(file);
      this.cache.set(file, cached);
      return cached.rows;
    }
    if (!cached || cached.identity !== identity || st.size < cached.consumed) {
      cached = { consumed: 0, mtimeMs: 0, identity, rows: [] };
    }
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      const size = fstatSync(fd).size;
      const length = size - cached.consumed;
      if (length > 0) {
        const buffer = Buffer.allocUnsafe(length);
        let read = 0;
        while (read < length) {
          const n = readSync(fd, buffer, read, length - read, cached.consumed + read);
          if (n === 0) break;
          read += n;
        }
        const last = buffer.lastIndexOf(0x0a, read - 1);
        if (last >= 0) {
          const text = buffer.toString("utf8", 0, last + 1);
          // A fresh array: callers may still hold the previous one.
          const rows = cached.rows.slice();
          for (const line of text.split("\n")) {
            if (!line) continue;
            const row = toCostRow(line);
            if (row) rows.push(row);
          }
          cached = { ...cached, consumed: cached.consumed + last + 1, rows };
        }
      }
      cached.mtimeMs = st.mtimeMs;
      this.cache.delete(file);
      this.cache.set(file, cached);
      return cached.rows;
    } catch (err) {
      if (strict) throw err;
      return cached.rows;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}
