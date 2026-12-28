import { log } from "../logger.js";

/** How often the watchdog compares chat.db with the watch cursor. */
export const DEFAULT_INBOUND_WATCHDOG_INTERVAL_MS = 2 * 60_000;

export interface ImsgInboundWatchdogDeps {
  /** Ingestion has closed: do nothing. */
  isStopping(): boolean;
  /** The committed watch cursor: every row up to it has been handled. 0 = none yet. */
  committedRowId(): number;
  /** After `rowId`, not from this Mac: null when none, undefined when chat.db cannot be read. */
  newestInboundRowAfter(rowId: number): number | null | undefined;
  /** The longest-running watch row handler now (`since` in epoch ms), or null. */
  rowInHandling(): { rowId: number; since: number } | null;
  /** Tear the watch subscription down and resubscribe from the cursor. False when it could not (a restart already pending). */
  resubscribe(reason: string): boolean;
}

/**
 * Notices a watch stream that went quiet while messages kept arriving (the
 * child up, no error: a handler that never settles holds the FIFO). A received
 * row in chat.db past the cursor for a whole interval gets the subscription
 * rebuilt from the cursor, replaying exactly the unhandled rows (the dedupe
 * drops repeats). Only chat.db can tell "nothing came" from "not seen": imsg's
 * stream has no heartbeat.
 *
 * Never while a row is being handled: that would replay it under its own
 * handler; it is logged once instead. One rebuild per stuck row, at most one
 * per interval, so a persisting fault never spins.
 */
export class ImsgInboundWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The newest unhandled inbound row the last check saw. */
  private seen: number | null = null;
  /** The row the last rebuild was for. */
  private rebuiltFor: number | null = null;
  /** The row already reported as still stuck after its rebuild. */
  private reportedStuck: number | null = null;
  /** The row already reported as holding the queue. */
  private reportedHeld: number | null = null;

  constructor(private readonly deps: ImsgInboundWatchdogDeps, private readonly intervalMs = DEFAULT_INBOUND_WATCHDOG_INTERVAL_MS) {}

  start(): void {
    if (this.timer || this.intervalMs <= 0) return;
    this.timer = setInterval(() => this.check(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One comparison. Public for tests. */
  check(): void {
    if (this.deps.isStopping()) return;
    const cursor = this.deps.committedRowId();
    // No cursor yet: the stream has not handled a row, and a resubscribe
    // without one starts from "now", which proves nothing.
    if (cursor <= 0) {
      this.seen = null;
      return;
    }
    let newest: number | null | undefined;
    try {
      newest = this.deps.newestInboundRowAfter(cursor);
    } catch (err) {
      log.debug({ err }, "imsg inbound watchdog: could not read chat.db");
      return;
    }
    // Unreadable is not empty: keep what the last check saw.
    if (newest === undefined) return;
    const waiting = this.seen;
    this.seen = newest;
    // A row seen a whole interval ago and still past the cursor.
    if (waiting === null || waiting <= cursor) return;

    const handling = this.deps.rowInHandling();
    if (handling) {
      if (this.reportedHeld !== handling.rowId) {
        this.reportedHeld = handling.rowId;
        log.error(
          { cursor, waitingRowId: waiting, newestRowId: newest, rowId: handling.rowId, handlingForMs: Date.now() - handling.since },
          "imsg inbound held up: one row's handler has not finished, and received messages wait behind it",
        );
      }
      return;
    }
    if (this.rebuiltFor === waiting) {
      if (this.reportedStuck !== waiting) {
        this.reportedStuck = waiting;
        log.error(
          { cursor, waitingRowId: waiting, newestRowId: newest },
          "imsg inbound still stalled after rebuilding the watch subscription; this row is not getting through",
        );
      }
      return;
    }
    const rebuilt = this.deps.resubscribe("inbound stalled (chat.db is ahead of the watch cursor)");
    if (rebuilt) this.rebuiltFor = waiting;
    log.warn(
      { cursor, waitingRowId: waiting, newestRowId: newest, rebuilt, intervalMs: this.intervalMs },
      rebuilt
        ? "imsg inbound stalled: chat.db has received messages the watch stream never handled; resubscribing from the cursor to fetch them"
        : "imsg inbound stalled: chat.db has received messages the watch stream never handled; a restart is already pending",
    );
  }
}

/** Received, not sent; null when none. Read-only. */
export function newestInboundRowAfter(
  db: { prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined } },
  rowId: number,
): number | null {
  const row = db.prepare("SELECT MAX(ROWID) AS rowId FROM message WHERE is_from_me = 0 AND ROWID > ?").get(rowId);
  const value = row?.rowId;
  if (typeof value === "bigint") return Number(value);
  return typeof value === "number" ? value : null;
}

/** The newest row of any kind (Tomo's own included); 0 for an empty table. Read-only. */
export function newestRowId(db: { prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined } }): number {
  const value = db.prepare("SELECT MAX(ROWID) AS rowId FROM message").get()?.rowId;
  if (typeof value === "bigint") return Number(value);
  return typeof value === "number" ? value : 0;
}
