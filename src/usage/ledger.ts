import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { scrubSecretValues } from "../redact.js";
import { appendLineSerial } from "./append.js";
import type { ModelTurnUsage } from "../agent/sdk-result.js";
import type { ForceSummaryUsage } from "../lcm/force-summarizer.js";
import { isTaskSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import type { UsageBaseline } from "../sessions/types.js";
import { parseTomoEvent } from "../tomo-event.js";
import { errorMessage } from "../error-text.js";

/**
 * One NDJSON line per SDK result in `<dir>/YYYY-MM.ndjson`. Always on, never
 * rotated (the Cost page's history). A failed write only warns. Appends to a
 * file are serial, so concurrent rows land whole and in order. Values as the
 * SDK reported them.
 */
export const USAGE_LEDGER_VERSION = 1;

/**
 * Who started the turn: owner, group, cron (job set), system (harness turns
 * with no job), delegate, heartbeat / restart, background (the CLI's own),
 * task (a sub-session's turn, `taskId` set), task-relay (the owning session
 * working for its tasks; `taskId` when one task caused it).
 */
export const USAGE_SOURCES = ["owner", "group", "cron", "system", "delegate", "heartbeat", "restart", "background", "task", "task-relay"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

/** The Cost page's four buckets ("You" / "Background" / "Scheduled" / "Tasks"). */
export type UsageCategory = "you" | "background" | "scheduled" | "tasks";

export function usageCategory(source: UsageSource): UsageCategory {
  switch (source) {
    case "owner":
    case "group":
      return "you";
    case "cron":
    case "system":
    case "delegate":
      return "scheduled";
    case "task":
    case "task-relay":
      return "tasks";
    default:
      return "background";
  }
}

/** What the turn's caller knows about it; rides on ReplyContext into LiveSession. */
export interface UsageAttribution {
  source: UsageSource;
  jobId?: string;
  jobName?: string;
  /** Start of the message that triggered the turn (see triggerSnippet). */
  trigger?: string;
  /** `task` / `task-relay`: the sub-session the turn was for (`s3`). */
  taskId?: string;
}

export interface UsageLedgerRow {
  v: typeof USAGE_LEDGER_VERSION;
  /** ms epoch when the result arrived. */
  ts: number;
  sessionKey: string;
  source: UsageSource;
  jobId?: string;
  jobName?: string;
  /** `task` / `task-relay`: the sub-session the turn was for (see UsageSource). */
  taskId?: string;
  /** A task's own rows: the conversation it reported to when the row was written. Absent on rows from before it was recorded. */
  parentKey?: string;
  /** Web request id, when the turn answers one. */
  requestId?: string;
  trigger?: string;
  /** Result subtype when it was not `success`. */
  subtype?: string;
  /** This turn's estimated cost (delta of the SDK's cumulative total). */
  costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheCreated: number };
  durationMs?: number;
  durationApiMs?: number;
  numTurns?: number;
  /**
   * First result after a resume with no usable baseline: `costUsd` is 0 and
   * `tokens` are the main loop's only, an undercount, not a measurement.
   */
  noBaseline?: true;
  /** Absent when it cannot be split. */
  models?: Record<string, ModelTurnUsage>;
  /** Main-loop `tool_use` blocks only. */
  tools?: number;
  /** Rebuilt from the activity log: no tokens, models or snapshot. */
  backfilled?: true;
  /** Charged a resume's whole history; shown marked, never compared. */
  overcounted?: true;
  /** API list cost on the API key; never added to subscription estimates. */
  cloud?: true;
  /** `cloud`: the task's whole spend up to and including this row, in US cents (see lastCloudCents). */
  cloudCents?: number;
  /** The SDK session the result belongs to. */
  sdkSessionId?: string;
  /** Not Claude: `sdkSessionId` is that runtime's id, `costUsd` what it reported, no snapshot. */
  runtime?: "opencode";
  /** The baseline a resume starts from; absent when untrustworthy, which sends the resume down the no-baseline path. */
  snapshot?: UsageBaseline;
}

/** Charged to the compacted session (a task's to `task`), split per model. */
export function forceSummaryLedgerRow(sessionKey: string, u: ForceSummaryUsage, ts: number): UsageLedgerRow {
  const taskId = taskIdFromSessionKey(sessionKey);
  return {
    v: USAGE_LEDGER_VERSION, ts, sessionKey,
    ...(taskId ? { source: "task" as const, taskId } : { source: "background" as const }),
    trigger: "force-compact",
    ...(u.subtype !== "success" ? { subtype: u.subtype } : {}),
    costUsd: u.costUsd, tokens: u.tokens,
    ...(u.durationMs !== undefined ? { durationMs: u.durationMs } : {}),
    ...(u.numTurns !== undefined ? { numTurns: u.numTurns } : {}),
    ...(u.models ? { models: u.models } : {}),
  };
}

/** Charged as the owner's background work; the DM session's totals are not touched. */
export function memoryVerifyLedgerRow(ownerKey: string, u: ForceSummaryUsage, ts: number): UsageLedgerRow {
  return {
    v: USAGE_LEDGER_VERSION, ts, sessionKey: ownerKey, source: "background", trigger: "memory-verify",
    ...(u.subtype !== "success" ? { subtype: u.subtype } : {}),
    costUsd: u.costUsd, tokens: u.tokens,
    ...(u.durationMs !== undefined ? { durationMs: u.durationMs } : {}),
    ...(u.numTurns !== undefined ? { numTurns: u.numTurns } : {}),
    ...(u.models ? { models: u.models } : {}),
  };
}

export const TRIGGER_MAX_CHARS = 80;

/** Envelopes unwrapped; credentials scrubbed, since the ledger holds every session's snippets in one file. */
export function triggerSnippet(prompt: string): string | undefined {
  // Scrubbed before clipping: a credential cut in half at the 80th character
  // no longer has the shape the scrubber recognises.
  const text = scrubSecretValues((parseTomoEvent(prompt)?.body ?? prompt).replace(/\s+/g, " ").trim());
  if (!text) return undefined;
  const chars = Array.from(text);
  return chars.length > TRIGGER_MAX_CHARS ? chars.slice(0, TRIGGER_MAX_CHARS).join("") : text;
}

/** `YYYY-MM.ndjson` for the local month of `ts`. */
export function ledgerFileName(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}.ndjson`;
}

/** Owner-only: the ledger mixes every session's trigger snippets. */
const LEDGER_FILE_MODE = 0o600;
const LEDGER_DIR_MODE = 0o700;

/** `build` runs at its turn in the session's queue; `onWritten` once on disk, before the next `build`. */
export type UsageRecorder = (build: () => UsageLedgerRow | undefined, onWritten: () => void) => void;

/** How many month files a baseline lookup reads back before giving up. */
const SNAPSHOT_LOOKBACK_FILES = 3;

export class UsageLedger {
  /** After a failure, warn once until a write succeeds again. */
  private failing = false;
  /** The directory's mode has been tightened (it may predate the ledger). */
  private dirSecured = false;
  /** Appends not yet settled (see idle). */
  private readonly pending = new Set<Promise<void>>();

  /** `dir`: the usage data directory (`usageDataDir`). `parentOf`: whom a task reports to now, written on each of its rows, since the task can move and its record is deleted later. */
  constructor(private readonly dir: string, private readonly parentOf?: (taskSessionKey: string) => string | undefined) {}

  /** Each session's rows, written one after another. */
  private readonly sessionChains = new Map<string, Promise<void>>();
  /** sessionKey + sdkSessionId → the snapshot of the last row that landed this process. */
  private readonly landed = new Map<string, UsageBaseline | null>();

  /**
   * Once ever, at daemon start: backfilled history counts only from before it.
   * Never throws.
   */
  markStarted(now = Date.now()): void {
    try {
      writeLedgerStarted(this.dir, now);
    } catch (err) {
      log.warn({ err: errorMessage(err), dir: this.dir }, "Could not record when the usage ledger started");
    }
  }

  /** Queue a ready row. See appendFor. */
  append(row: UsageLedgerRow, onWritten?: () => void): Promise<void> {
    return this.appendFor(row.sessionKey, () => row, onWritten);
  }

  /** One session's rows strictly in order. Never throws or rejects. */
  appendFor(sessionKey: string, build: () => UsageLedgerRow | undefined, onWritten?: (row: UsageLedgerRow) => void): Promise<void> {
    const previous = this.sessionChains.get(sessionKey) ?? Promise.resolve();
    const write = previous.then(() => this.writeOne(build, onWritten));
    this.sessionChains.set(sessionKey, write);
    this.pending.add(write);
    void write.finally(() => {
      this.pending.delete(write);
      if (this.sessionChains.get(sessionKey) === write) this.sessionChains.delete(sessionKey);
    });
    return write;
  }

  private async writeOne(build: () => UsageLedgerRow | undefined, onWritten?: (row: UsageLedgerRow) => void): Promise<void> {
    let row: UsageLedgerRow | undefined;
    let line: string;
    try {
      row = build();
      if (!row) return;
      const parentKey = isTaskSessionKey(row.sessionKey) ? this.parentOf?.(row.sessionKey) : undefined;
      if (parentKey !== undefined) row = { ...row, parentKey };
      line = JSON.stringify(row);
    } catch (err) {
      this.warn(err, row?.sessionKey);
      return;
    }
    const landedRow = row;
    const path = join(this.dir, ledgerFileName(row.ts));
    try {
      await appendLineSerial(path, () => line, () => {
        this.failing = false;
        if (landedRow.sdkSessionId) this.landed.set(snapshotKey(landedRow.sessionKey, landedRow.sdkSessionId), landedRow.snapshot ?? null);
        onWritten?.(landedRow);
      }, { fileMode: LEDGER_FILE_MODE, dirMode: LEDGER_DIR_MODE });
      await this.secureDir();
    } catch (err) {
      this.warn(err, row.sessionKey);
    }
  }

  /**
   * A cloud task's spend as of its last row, in US cents; 0 with none in the
   * newest month files. Throws when one can't be read: the row may be in it.
   */
  lastCloudCents(sessionKey: string): number {
    let last = 0;
    if (!existsSync(this.dir)) return last;
    for (const file of readdirSync(this.dir).filter((f) => LEDGER_FILE_RE.test(f)).sort().slice(-SNAPSHOT_LOOKBACK_FILES)) {
      for (const line of readFileSync(join(this.dir, file), "utf8").split("\n")) {
        if (!line.includes('"cloudCents"')) continue;
        try {
          const row = JSON.parse(line) as Partial<UsageLedgerRow>;
          if (row.sessionKey === sessionKey && typeof row.cloudCents === "number") last = Math.max(last, row.cloudCents);
        } catch { /* torn by a crash mid-append: it never landed */ }
      }
    }
    return last;
  }

  /**
   * The last parseable row's snapshot. `null`: untrustworthy counters.
   * `undefined`: no row within the look-back, or an unreadable month file
   * (never a step back to an older baseline). Torn lines are skipped. Call
   * after `idle()`.
   */
  lastSnapshot(sessionKey: string, sdkSessionId: string): UsageBaseline | null | undefined {
    const key = snapshotKey(sessionKey, sdkSessionId);
    if (this.landed.has(key)) return this.landed.get(key) ?? null;
    let files: string[];
    try {
      files = readdirSync(this.dir).filter((f) => LEDGER_FILE_RE.test(f)).sort().reverse().slice(0, SNAPSHOT_LOOKBACK_FILES);
    } catch (err) {
      if (!isEnoent(err)) log.warn({ err, dir: this.dir }, "Cannot list the usage ledger; a resume takes its baseline from the session registry");
      return undefined;
    }
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(join(this.dir, file), "utf8");
      } catch (err) {
        if (isEnoent(err)) continue;
        log.warn({ err, file }, "Cannot read a usage ledger file; a resume takes its baseline from the session registry");
        return undefined;
      }
      for (const line of text.split("\n").reverse()) {
        if (!line.includes(sdkSessionId)) continue;
        let row: Partial<UsageLedgerRow>;
        try {
          row = JSON.parse(line) as Partial<UsageLedgerRow>;
        } catch {
          continue;
        }
        if (row.sessionKey !== sessionKey || row.sdkSessionId !== sdkSessionId) continue;
        const snap = row.snapshot;
        return snap && snap.sdkSessionId === sdkSessionId && typeof snap.totalCostUsd === "number" && snap.tokens ? snap : null;
      }
    }
    return undefined;
  }

  /** Shared with limits-log and maybe made 0755 earlier: tightened once. */
  private async secureDir(): Promise<void> {
    if (!this.dirSecured) {
      await chmod(this.dir, LEDGER_DIR_MODE);
      this.dirSecured = true;
    }
  }

  /** Resolves once every row appended so far has landed (or failed). Shutdown waits on it. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private warn(err: unknown, sessionKey: string | undefined): void {
    if (this.failing) return;
    this.failing = true;
    log.warn(
      { err: errorMessage(err), dir: this.dir, sessionKey },
      "Could not write the usage ledger; this turn's usage is not recorded",
    );
  }
}

/** `<usage dir>/backfill.ndjson`: history from before the ledger, rebuilt by 0.17 and older (`tomo usage backfill`). Read only; nothing writes it. */
export const BACKFILL_FILE = "backfill.ndjson";

/** `<usage dir>/ledger-started.json`: `{ v: 1, startedAt: <ms epoch> }`, written once ever. */
export const LEDGER_STARTED_FILE = "ledger-started.json";

/** O_EXCL, never moved; a ledger with rows is dated by its earliest. */
export function writeLedgerStarted(dir: string, now: number): number {
  const existing = readLedgerStarted(dir);
  if (existing !== undefined) return existing;
  let startedAt = now;
  try {
    for (const file of readdirSync(dir).filter((f) => LEDGER_FILE_RE.test(f)).sort().slice(0, 1)) {
      for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
        try {
          const ts = (JSON.parse(line) as { ts?: unknown }).ts;
          if (typeof ts === "number" && Number.isFinite(ts) && ts < startedAt) startedAt = ts;
        } catch { /* torn line */ }
      }
    }
  } catch (err) {
    // The marker is written once and never moved: dated from a ledger that
    // could not be read, it would hide that ledger's history for good.
    if (!isEnoent(err)) throw err;
  }
  mkdirSync(dir, { recursive: true, mode: LEDGER_DIR_MODE });
  // Whole or absent: written and synced under a temporary name, then linked
  // into place; link(2) fails if the marker exists, so the first writer wins.
  const marker = join(dir, LEDGER_STARTED_FILE);
  const tmp = `${marker}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", LEDGER_FILE_MODE);
  try {
    writeSync(fd, `${JSON.stringify({ v: 1, startedAt })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, marker);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return readLedgerStarted(dir) ?? startedAt;
  } finally {
    rmSync(tmp, { force: true });
  }
  return startedAt;
}

/** When the ledger first started (ms epoch); undefined: never, or the marker is unreadable (logged). */
export function readLedgerStarted(dir: string): number | undefined {
  try {
    const value = (JSON.parse(readFileSync(join(dir, LEDGER_STARTED_FILE), "utf8")) as { startedAt?: unknown }).startedAt;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    throw new Error("no startedAt time in it");
  } catch (err) {
    // Costs from before the marker are then left out of every total.
    if (!isEnoent(err)) log.warn({ err }, "Could not read the usage ledger's start marker");
    return undefined;
  }
}

/** A month file of the ledger (`YYYY-MM.ndjson`). */
export const LEDGER_FILE_RE = /^\d{4}-\d{2}\.ndjson$/;

function snapshotKey(sessionKey: string, sdkSessionId: string): string {
  return `${sessionKey}\u0000${sdkSessionId}`;
}
