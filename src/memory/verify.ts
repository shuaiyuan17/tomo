// The nightly memory check.
//
// Once a local day from VERIFY_HOUR (an hourly tick; a daemon that was down
// then runs it at its next tick), when the ledger has unverified rows, the
// harness assembles them (memory/verify-input.ts), cuts them into chunks and
// gives each chunk to its own isolated session (memory/verify-session.ts)
// whose only tools are read-only memory, recall over the owner's DM, and
// `report_checks` (mcp/verify-tools.ts). The changes a session gave every
// verdict are marked verified and its fails and holds appended to
// `memory_checks`; the rest stay unverified for one more offer. The run is
// one `memory_runs` row (job `verify`) with how many changes it checked and
// how many findings it made. A session that ends early (timeout, turn limit,
// no result) keeps what it validly reported and the next chunk still runs;
// only what would stop every session (Claude unavailable, a shutdown, the
// database) ends the night.
//
// Before the claim, one scan of the memory folder records edits made outside
// the memory tools (memory/outside.ts; the first scan of an install only
// takes a baseline). After the changes, in the same run and inside the same
// night's budget, a rotating re-check reads a few files whole through the
// temporal lens (memory/recheck.ts): only when the changes left nothing for a
// later night, all their sessions completed, and the bytes they used leave
// room. An owner correction the evidence lens recognised is attributed to the
// write that added the corrected lines (attributeCorrection).
//
// The run itself sends nothing: its findings go to the table, `tomo memory
// status` (counts), `tomo memory checks` (the owner's terminal) and one log
// line of counts. Only with `memory.verify.act` on does memory/close.ts put
// them before the owner's DM.
//
// Privacy: the session has the owner's private reach (private/ memory, the DM
// and the group chats through recall). It shares no session with anyone: no
// live session, no transcript, no prompt variant is touched, so a summoned
// group changes nothing here and it runs whatever the summon state. Its
// prompt, its tool results and its findings reach only the check's own CLI
// child and tomo.db; the log gets counts and harness-made reasons only.
import type { TomoDb } from "../db/index.js";
import { sharedTomoDb } from "../db/index.js";
import { localDateTag } from "../lcm/blocks.js";
import { log } from "../logger.js";
import { buildRecheckTools, buildVerifyTools, type VerifyRecallSource } from "../mcp/verify-tools.js";
import type { RuntimeTool } from "../runtime/types.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { groupRecallSourcesOf } from "../mcp/recall-tools.js";
import type { SessionStore } from "../sessions/store.js";
import { attributeCorrection, insertMemoryChecks } from "./checks.js";
import { hasOutsideSchema, OUTSIDE_SCAN_MAX_FILE_BYTES, outsideScanBasis, recordOutsideEdits, scanMemoryFilesAsync, type MemoryScan, type OutsideResult } from "./outside.js";
import { dueRecheckFiles, pickRecheckFiles, markRecheckOffered, readRecheckItems, RECHECK_FILES_PER_NIGHT, RECHECK_MAX_BYTES, RECHECK_SYSTEM_PROMPT, RecheckReport, recheckPrompt, recordRechecks, type RecheckCandidate, type RecheckItem } from "./recheck.js";
import type { MemoryStore } from "./store.js";
import { ageOutUnverified, chunkVerifyRows, countVerifyAttempt, giveUpUnverified, hasVerifyRows, refundVerifyAttempt, selectVerifyRows, VERIFY_CHUNK_MAX_BYTES, VERIFY_CHUNK_MAX_ROWS, VERIFY_NIGHT_MAX_BYTES, verifyRowFile, type VerifyChunk } from "./verify-input.js";
import { VERIFY_SYSTEM_PROMPT, verifyChunkPrompt } from "./verify-prompt.js";
import { VerifyReport } from "./verify-report.js";
import { VERIFY_SESSION_REASONS, VERIFY_SESSION_TIMEOUT_MS, VerifySessionError, type VerifySession, type VerifySessionFailure } from "./verify-session.js";
import { errorMessage } from "../error-text.js";

/** The check is due from this local hour. */
const VERIFY_HOUR = 3;
/**
 * A `running` verify row is live while its heartbeat (touched at the start
 * and end of each session) is newer than this: one session's limit and a
 * margin. An older one was cut off; the next claim (or the scheduler's tick)
 * records it `interrupted`. Nothing else closes a verify row: the rollup
 * runner's closeInterrupted leaves them alone, since a CLI check may be alive.
 */
export const VERIFY_LIVE_MS = VERIFY_SESSION_TIMEOUT_MS + 10 * 60 * 1000;
export const VERIFY_NOTHING_TO_CHECK = "nothing to check";
/** A running row whose heartbeat stopped: its process is gone. */
export const VERIFY_FOUND_STALE = "its process stopped before it finished";
/** Two sessions in a row ended with an error the harness cannot place: the night stops rather than spend on more. */
export const VERIFY_REPEATED_ERRORS = "two check sessions in a row ended with an error";
/** This run's heartbeat went stale (the machine slept, say) and another check took over: it stops and records nothing more. */
export const VERIFY_CLAIM_LOST = "another check took over (this one's heartbeat had gone stale)";
/** How often a session in progress touches the heartbeat (and finds out if it lost its claim). */
const VERIFY_HEARTBEAT_MS = 60 * 1000;
/** Another check (the daemon's or a CLI run) holds the running row: nothing is recorded or spent. */
export const VERIFY_ALREADY_RUNNING = "another check is running";
/** A scheduled run found, under the claim, that the day is no longer due: nothing is recorded or spent. */
export const VERIFY_NOT_DUE = "not due any more (another run took the day meanwhile)";
/** Today's run row could not be written: no session is started without it. */
export const VERIFY_NOT_RECORDED = "the run could not be recorded";
/** A run stopped by shutdown or Ctrl-C: recorded `interrupted`, which does not use up the day, once (memoryVerifyDue). */
export const VERIFY_STOPPED = VERIFY_SESSION_REASONS.stopped;
export const VERIFY_NO_OWNER = "no owner is configured, so there is no conversation to check against";

export interface MemoryVerifyDeps {
  dbPath: string;
  /** The connection (tests); default this process's shared one. */
  db?: () => TomoDb;
  /** The memory store the read tools use (no ledger needed: they only read). */
  memoryStore: () => MemoryStore;
  /**
   * The memory folder, for the outside-edit scan and the rotating re-check.
   * Unset: neither runs (only the changes are checked).
   */
  memoryDir?: string;
  /** The re-check's file and byte limits (default RECHECK_FILES_PER_NIGHT, RECHECK_MAX_BYTES). */
  recheckMaxFiles?: number;
  recheckMaxBytes?: number;
  /** How often the folder scan hands the event loop back (default OUTSIDE_SCAN_YIELD_MS). */
  scanYieldMs?: number;
  /** Recall over the owner's DM; undefined when there is no owner (the run is skipped). */
  recall: VerifyRecallSource | undefined;
  /** One isolated check session (sdkVerifySession; a fake in tests). */
  session: VerifySession;
  /** Why Claude cannot be used now (e.g. auth not configured), or undefined. */
  unavailable?: () => string | undefined;
  now?: () => number;
  /**
   * The daemon's scheduled run: the due rule is checked again inside the
   * claim. A manual run (`tomo memory verify`) leaves it unset: refused only
   * while another run is live.
   */
  scheduled?: boolean;
  /** How often a session in progress touches the heartbeat (default VERIFY_HEARTBEAT_MS). */
  heartbeatMs?: number;
  nightMaxBytes?: number;
  chunkMaxBytes?: number;
  chunkMaxRows?: number;
  /** Names the zone in the sessions' time line only: the local time and weekday are the process's (`currentTimeLine`, verify-prompt.ts). */
  timeZone?: string;
}

export interface MemoryVerifyResult {
  outcome: "done" | "failed" | "skipped" | "interrupted";
  reason?: string;
  /** Rows selected tonight, chunks run, rows marked verified, findings recorded. */
  rows: number;
  chunks: number;
  checked: number;
  found: number;
  /** Unverified rows left for a later night; rows given up on by age; rows given up on after their sessions. */
  left: number;
  agedOut: number;
  gaveUp: number;
  /** How often the sessions called each tool (names and counts only). */
  toolCalls: Record<string, number>;
  /** Files offered to the re-check tonight, files it judged, and its findings (also counted in `found`). */
  recheckOffered: number;
  rechecked: number;
  recheckFound: number;
  /** Corrections the evidence lens recognised tonight (attributed in the ledger). */
  corrections: number;
  /** The outside-edit scan: undefined when it did not run (no memory folder given, or it failed). */
  outside?: OutsideResult;
  /**
   * Set when the run's outcome could not be written (its row is still
   * `running`): writes it as it ended (same outcome, end time and counts);
   * true once written. The daemon's scheduler calls it at its next ticks;
   * a row never written goes stale and is recorded interrupted
   * (closeStaleVerifyRuns).
   */
  retryFinish?: () => boolean;
}

/** The heartbeat a live run has (COALESCE: a row claimed before its first beat counts from its start). */
const HEARTBEAT = "COALESCE(heartbeat_at, started_at)";

/**
 * Is a check due now? One rule: from VERIFY_HOUR, no live check running,
 * no run of today that ended done, skipped or failed (whatever its reason),
 * and fewer than two interrupted ones (a shutdown, or a process found gone,
 * does not use up the day, once: a crash or restart loop cannot spend
 * again and again). A stale running row of today counts as interrupted.
 */
export function memoryVerifyDue(db: TomoDb, now: number, hour = VERIFY_HOUR): boolean {
  const d = new Date(now);
  if (d.getHours() < hour) return false;
  if (memoryVerifyRunning(db, now)) return false;
  const r = db.get<{ ended: number | null; interrupted: number | null }>(
    `SELECT
       sum(CASE WHEN outcome IN ('done', 'skipped', 'failed', 'ran') THEN 1 ELSE 0 END) AS ended,
       sum(CASE WHEN outcome IN ('interrupted', 'running') THEN 1 ELSE 0 END) AS interrupted
     FROM memory_runs WHERE job = 'verify' AND period = ?`,
    localDateTag(d),
  );
  return Number(r?.ended ?? 0) === 0 && Number(r?.interrupted ?? 0) < 2;
}

/** Is a check running now (this process or another): a running row with a recent heartbeat? */
export function memoryVerifyRunning(db: TomoDb, now: number): boolean {
  return Number(db.get<{ n: number }>(
    `SELECT count(*) AS n FROM memory_runs WHERE job = 'verify' AND outcome = 'running' AND ${HEARTBEAT} > ?`, now - VERIFY_LIVE_MS,
  )?.n ?? 0) > 0;
}

/** Record the running verify rows whose heartbeat stopped as interrupted. Returns how many. */
function closeStaleVerifyRuns(db: TomoDb, now: number): number {
  return db.transaction(() => db.run(
    `UPDATE memory_runs SET outcome = 'interrupted', reason = ?, ended_at = ?
     WHERE job = 'verify' AND outcome = 'running' AND ${HEARTBEAT} <= ?`,
    VERIFY_FOUND_STALE, now, now - VERIFY_LIVE_MS,
  ));
}

/**
 * Retire the rows no check will take any more (offered their last time, or
 * waited too long), and record stale runs interrupted: one transaction, and
 * only while no check is live, so no row a live session is judging is
 * retired. Run at every tick (and before a run), whether or not anything is
 * left to check: otherwise rows that are all ineligible would wait forever.
 */
export function tidyVerifyRows(db: TomoDb, now: number): { gaveUp: number; agedOut: number } {
  return db.transaction(() => {
    closeStaleVerifyRuns(db, now);
    if (memoryVerifyRunning(db, now)) return { gaveUp: 0, agedOut: 0 };
    return { gaveUp: giveUpUnverified(db), agedOut: ageOutUnverified(db, now) };
  });
}

/** This run's row is no longer `running`: another check found it stale and took over. */
class LostClaim extends Error {}

/**
 * Inside the caller's transaction: touch this run's heartbeat, and throw
 * LostClaim (rolling the transaction back) when its row is no longer ours.
 */
function holdClaim(db: TomoDb, runId: number, now: number): void {
  if (db.run("UPDATE memory_runs SET heartbeat_at = ? WHERE id = ? AND outcome = 'running'", now, runId) === 0) throw new LostClaim();
}

export interface VerifyClaim {
  /** This run's `running` row; undefined when the claim recorded a skip instead (see `skipped`). */
  runId?: number;
  /** The skip recorded under the claim: nothing to check, or why no check can run. */
  skipped?: string;
  /** Rows given up on inside the claim: offered their last time, or waited too long. */
  gaveUp: number;
  agedOut: number;
}

/**
 * Claim tonight's run, in one write transaction (BEGIN IMMEDIATE, so the
 * daemon and a CLI run cannot both pass). While a live check runs: "busy",
 * and nothing is written (no skip either: nothing that uses up the day while
 * another run may still be interrupted and refund). Else: record stale
 * running rows interrupted, give up on the rows that had their last offer
 * or waited too long (only here or in tidyVerifyRows, never under a live
 * run), and then either record a skip (nothing eligible is left, or
 * `unavailable` says why no check can run) or insert this run's `running`
 * row with its first heartbeat. `scheduled` (the daemon's tick): the whole
 * due rule is evaluated again in this transaction, and "not-due" (nothing
 * written) when it no longer holds. `rechecksDue`: files are due for the
 * rotating re-check, so a night without changes still runs. Undefined when
 * the database could not be written.
 */
export function claimVerifyRun(db: TomoDb, period: string, now: number, unavailable?: string, scheduled = false, rechecksDue = false): VerifyClaim | "busy" | "not-due" | undefined {
  try {
    return db.transaction(() => {
      if (memoryVerifyRunning(db, now)) return "busy" as const;
      // A scheduled run re-checks the whole due rule here, under the write
      // lock: a CLI run may have started and been interrupted since the
      // tick's own check. A manual run is refused only while one is live.
      if (scheduled && !memoryVerifyDue(db, now)) return "not-due" as const;
      closeStaleVerifyRuns(db, now);
      const retired = { gaveUp: giveUpUnverified(db), agedOut: ageOutUnverified(db, now) };
      const skip = !hasVerifyRows(db, now) && !rechecksDue ? VERIFY_NOTHING_TO_CHECK : unavailable;
      if (skip) {
        // Once per period and reason, as MemoryRuns.skipped.
        db.run(
          `INSERT INTO memory_runs (job, period, started_at, ended_at, outcome, reason)
           SELECT 'verify', ?, ?, ?, 'skipped', ?
           WHERE NOT EXISTS (SELECT 1 FROM memory_runs WHERE job = 'verify' AND period = ? AND outcome = 'skipped' AND reason = ?)`,
          period, now, now, skip, period, skip,
        );
        return { ...retired, skipped: skip };
      }
      db.run("INSERT INTO memory_runs (job, period, started_at, outcome, heartbeat_at) VALUES ('verify', ?, ?, 'running', ?)", period, now, now);
      const runId = Number(db.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id);
      if (!Number.isFinite(runId) || runId <= 0) throw new Error("no run id");
      return { ...retired, runId };
    });
  } catch (err) {
    log.warn({ err: errorMessage(err) }, "Memory check: the run could not be recorded");
    return undefined;
  }
}

/** A failure that would end every later session the same way: the night stops, and the offer is not counted against the rows. */
function nightWide(kind: VerifySessionFailure): boolean {
  return kind === "unavailable" || kind === "provider" || kind === "stopped";
}

/** Why the re-check did not run tonight (the log's and the CLI's words). */
const RECHECK_SKIPPED = {
  backlog: "the changes left some for a later night",
  budget: "the changes used the night's budget",
  incomplete: "the changes portion did not complete",
  none: "no file is due",
} as const;

/** The outside-edit scan and the files due for the re-check, before the claim. Never throws. */
async function scanBeforeClaim(deps: MemoryVerifyDeps, db: () => TomoDb, started: number, signal: AbortSignal): Promise<{ scan?: MemoryScan; outside?: OutsideResult; due: RecheckCandidate[] }> {
  if (!deps.memoryDir) return { due: [] };
  let scan: MemoryScan;
  let basis: number;
  try {
    const conn = db();
    if (!hasOutsideSchema(conn)) return { due: [] };
    basis = outsideScanBasis(conn);
    // A walk that hands the event loop back, so chat handling goes on
    // meanwhile. A shutdown ends it early (an incomplete scan, looked at again
    // next night).
    scan = await scanMemoryFilesAsync(deps.memoryDir, started, { signal, ...(deps.scanYieldMs !== undefined ? { yieldMs: deps.scanYieldMs } : {}) });
  } catch (err) {
    log.warn({ err: errorMessage(err) }, "Memory check: the memory folder could not be scanned (no outside-edit scan, no re-check tonight)");
    return { due: [] };
  }
  let outside: OutsideResult | undefined;
  try {
    outside = recordOutsideEdits(db(), scan, started, basis);
    // Counts only: never a path.
    if (outside.superseded) log.info("Memory check: another scan of the memory folder committed first; this one's view is not recorded");
    else if (outside.partial) log.info("Memory check: the memory folder scan was incomplete; outside edits are looked for again next night");
    else if (outside.baseline) log.info({ files: scan.files.length }, "Memory check: took the first baseline of memory file versions");
    else if (outside.recorded > 0) log.info({ recorded: outside.recorded }, "Memory check: recorded edits made outside the memory tools");
    const tooLarge = scan.files.filter((f) => f.tooLarge).length;
    if (tooLarge > 0) log.info({ files: tooLarge, maxBytes: OUTSIDE_SCAN_MAX_FILE_BYTES }, "Memory check: memory files too large to scan keep their last known version");
  } catch (err) {
    log.warn({ err: errorMessage(err) }, "Memory check: edits made outside the memory tools could not be recorded");
  }
  let due: RecheckCandidate[] = [];
  try { due = dueRecheckFiles(db(), scan, started); } catch (err) {
    log.warn({ err: errorMessage(err) }, "Memory check: the files due for a re-check could not be read");
  }
  return { scan, ...(outside ? { outside } : {}), due };
}

/** Run one check now. Never throws: what went wrong is the result (and the run row). */
export async function runMemoryVerify(deps: MemoryVerifyDeps, signal: AbortSignal = new AbortController().signal): Promise<MemoryVerifyResult> {
  const now = deps.now ?? Date.now;
  const db = () => (deps.db ? deps.db() : sharedTomoDb(deps.dbPath));
  const started = now();
  const period = localDateTag(new Date(started));
  const empty = { rows: 0, chunks: 0, checked: 0, found: 0, left: 0, agedOut: 0, gaveUp: 0, toolCalls: {}, recheckOffered: 0, rechecked: 0, recheckFound: 0, corrections: 0 };
  const toolCalls: Record<string, number> = {};
  /** The tools with their calls counted (for the log and the CLI: names and counts, never arguments). */
  const counted = (tools: RuntimeTool[]): RuntimeTool[] => tools.map((t) => ({
    ...t,
    handler: (args: Parameters<RuntimeTool["handler"]>[0], extra: unknown) => {
      toolCalls[t.name] = (toolCalls[t.name] ?? 0) + 1;
      return t.handler(args, extra);
    },
  }));

  // Before the input is built: edits made outside the memory tools go into
  // the ledger (never checked: recorded not-checked), and the files due for
  // the re-check are known, so a night with no change but files due runs.
  const { scan, outside, due } = await scanBeforeClaim(deps, db, started, signal);
  const withOutside = outside ? { outside } : {};
  // Stopped during the scan: no claim, so no row, and the day is not used up
  // (a row claimed now would end as "nothing to check" or spend an
  // interrupted allowance with no work done).
  if (signal.aborted) return { ...empty, ...withOutside, outcome: "interrupted", reason: VERIFY_STOPPED };

  // One write transaction decides it all (claimVerifyRun). No model call
  // without this run's row.
  const unavailable = deps.recall === undefined ? VERIFY_NO_OWNER : deps.unavailable?.();
  let claim: ReturnType<typeof claimVerifyRun>;
  try { claim = claimVerifyRun(db(), period, started, unavailable, deps.scheduled === true, due.length > 0); } catch (err) {
    // claimVerifyRun logs its own failures; this is the database not opening.
    log.warn({ err: errorMessage(err) }, "Memory check: the database could not be opened to record the run");
    claim = undefined;
  }
  if (claim === "busy") return { ...empty, ...withOutside, outcome: "skipped", reason: VERIFY_ALREADY_RUNNING };
  if (claim === "not-due") return { ...empty, ...withOutside, outcome: "skipped", reason: VERIFY_NOT_DUE };
  if (claim === undefined) return { ...empty, ...withOutside, outcome: "failed", reason: VERIFY_NOT_RECORDED };
  const { gaveUp: claimGaveUp, agedOut } = claim;
  let gaveUp = claimGaveUp;
  if (claim.runId === undefined) {
    const skip = claim.skipped ?? VERIFY_NOTHING_TO_CHECK;
    if (skip !== VERIFY_NOTHING_TO_CHECK) log.info({ agedOut, gaveUp, reason: skip }, "Memory check skipped");
    return { ...empty, ...withOutside, agedOut, gaveUp, outcome: "skipped", reason: skip };
  }
  const runId = claim.runId;

  let chunks: VerifyChunk[];
  let rows: number;
  let left: number;
  let usedBytes: number;
  let changedFiles: Set<string>;
  try {
    const selection = selectVerifyRows(db(), started, deps.nightMaxBytes ?? VERIFY_NIGHT_MAX_BYTES);
    rows = selection.rows.length;
    left = selection.left;
    usedBytes = selection.bytes;
    changedFiles = new Set(selection.rows.flatMap((r) => [r.path, verifyRowFile(r)]));
    chunks = chunkVerifyRows(selection.rows, deps.chunkMaxBytes ?? VERIFY_CHUNK_MAX_BYTES, deps.chunkMaxRows ?? VERIFY_CHUNK_MAX_ROWS);
  } catch (err) {
    log.warn({ err: errorMessage(err) }, "Memory check: the ledger could not be read");
    const result = finishRun(db, runId, now(), "failed", "the ledger could not be read", { checked: 0, found: 0, rechecked: 0 });
    return { ...empty, ...withOutside, agedOut, gaveUp, outcome: "failed", reason: "the ledger could not be read", ...result };
  }

  let checked = 0;
  let found = 0;
  let ran = 0;
  let corrections = 0;
  let outcome: MemoryVerifyResult["outcome"] = rows === 0 ? "skipped" : "done";
  let reason: string | undefined = rows === 0 ? VERIFY_NOTHING_TO_CHECK : undefined;
  /** Sessions that ended without completing for a reason of their own: the night goes on. */
  const incomplete: string[] = [];
  /** The rows the last session left, when it ended with an unplaced error (for the two-in-a-row backstop). */
  let lastErrorLeft: number[] | undefined;
  const stop = (o: MemoryVerifyResult["outcome"], r: string) => { outcome = o; reason = r; };
  /** Set when another check took this run's row over: nothing more is saved or recorded. */
  let lost = false;
  /** Set when a session ended in a way that ends the night (stopped, unavailable, provider, a save that failed, two errors). */
  let ended = false;
  const lose = (err: unknown): boolean => {
    if (!(err instanceof LostClaim)) return false;
    lost = true;
    stop("interrupted", VERIFY_CLAIM_LOST);
    return true;
  };

  /**
   * One isolated session, with this run's heartbeat while it works (a lost
   * claim aborts it). Returns how it failed, or undefined when it completed.
   */
  const session = async (systemPrompt: string, prompt: string, tools: RuntimeTool[]): Promise<VerifySessionFailure | undefined> => {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const beat = setInterval(() => {
      try {
        const conn = db();
        conn.transaction(() => holdClaim(conn, runId, now()));
      } catch (err) {
        if (err instanceof LostClaim) ctl.abort();
        else log.warn({ err: errorMessage(err) }, "Memory check: the heartbeat could not be written");
      }
    }, deps.heartbeatMs ?? VERIFY_HEARTBEAT_MS);
    try {
      await deps.session({ systemPrompt, prompt, tools: counted(tools), signal: ctl.signal });
      ran++;
      return undefined;
    } catch (err) {
      return err instanceof VerifySessionError ? err.kind : ctl.signal.aborted ? "stopped" : "error";
    } finally {
      clearInterval(beat);
      signal.removeEventListener("abort", onAbort);
    }
  };

  /** A failure that ends the night: recorded as the run's outcome. True when it ended it. */
  const endsNight = (failure: VerifySessionFailure, part: string): boolean => {
    if (failure === "stopped") { stop("interrupted", VERIFY_STOPPED); return true; }
    if (failure === "unavailable") { stop("skipped", VERIFY_SESSION_REASONS.unavailable); return true; }
    if (failure === "provider") { stop("failed", `${part}${VERIFY_SESSION_REASONS.provider}`); return true; }
    return false;
  };

  for (const [i, chunk] of chunks.entries()) {
    const part = chunks.length > 1 ? `part ${i + 1} of ${chunks.length}: ` : "";
    if (signal.aborted) {
      stop("interrupted", VERIFY_STOPPED);
      ended = true;
      break;
    }
    const ids = chunk.rows.map((r) => r.id);
    try {
      const conn = db();
      conn.transaction(() => {
        holdClaim(conn, runId, now());
        countVerifyAttempt(conn, ids);
      });
    } catch (err) {
      ended = true;
      if (lose(err)) break;
      log.warn({ err: errorMessage(err) }, "Memory check: the ledger could not be written");
      stop("failed", `${part}the ledger could not be written`);
      break;
    }
    const report = new VerifyReport(chunk.rows);
    const failure = await session(
      VERIFY_SYSTEM_PROMPT,
      verifyChunkPrompt(chunk, { now: started, part: i + 1, parts: chunks.length, ...(deps.timeZone ? { timeZone: deps.timeZone } : {}) }),
      buildVerifyTools({ store: deps.memoryStore, recall: deps.recall!, report }),
    );
    const repeatedError = failure === "error" && lastErrorLeft !== undefined;
    // What was validly reported is kept however the session ended: the
    // changes with every lens judged are marked verified with their findings
    // (only for rows this transaction really changed: another run may have
    // got there first); the rest stay unverified. An offer that never got a
    // fair run (night-wide trouble, or the second error in a row, with the
    // one before it) is not counted against the rows. All of it only while
    // this run still holds its row (checked first, in the same transaction).
    try {
      const conn = db();
      const saved = conn.transaction(() => {
        holdClaim(conn, runId, now());
        const changed = new Set<number>();
        for (const id of report.covered()) {
          if (conn.run("UPDATE memory_writes SET verified = 'verified' WHERE id = ? AND verified = 'unverified'", id) > 0) changed.add(id);
        }
        const findings = report.findings(changed);
        insertMemoryChecks(conn, runId, now(), findings);
        // The owner's corrections the evidence lens recognised: attributed to the write that added the corrected lines.
        const corrected = report.corrections(changed);
        for (const id of corrected) attributeCorrection(conn, id);
        const left = ids.filter((id) => !changed.has(id));
        if (failure && nightWide(failure)) refundVerifyAttempt(conn, left);
        if (repeatedError) refundVerifyAttempt(conn, [...lastErrorLeft!, ...left]);
        return { checked: changed.size, found: findings.length, left, corrections: corrected.length };
      });
      checked += saved.checked;
      found += saved.found;
      corrections += saved.corrections;
      lastErrorLeft = failure === "error" ? saved.left : undefined;
    } catch (err) {
      ended = true;
      if (lose(err)) break;
      log.warn({ err: errorMessage(err) }, "Memory check: results could not be saved");
      stop("failed", `${part}its results could not be saved`);
      break;
    }
    if (failure === undefined) continue;
    if (endsNight(failure, part)) { ended = true; break; }
    if (repeatedError) {
      // The one before is part of this reason (its rows were refunded with these).
      incomplete.pop();
      stop("failed", `${part}${VERIFY_REPEATED_ERRORS}`);
      ended = true;
      break;
    }
    incomplete.push(`${part}${VERIFY_SESSION_REASONS[failure]}`);
  }

  // The rotating re-check: after the changes, inside what they left of the
  // night's budget, and only when they completed and left nothing behind.
  let recheckOffered = 0;
  let rechecked = 0;
  let recheckFound = 0;
  const nightMax = deps.nightMaxBytes ?? VERIFY_NIGHT_MAX_BYTES;
  const recheckBudget = Math.min(deps.recheckMaxBytes ?? RECHECK_MAX_BYTES, nightMax - usedBytes);
  let recheckSkip: string | undefined;
  if (!scan || due.length === 0) recheckSkip = RECHECK_SKIPPED.none;
  else if (ended || lost || incomplete.length > 0 || signal.aborted) {
    recheckSkip = RECHECK_SKIPPED.incomplete;
    // Only the stop kept the due re-check from running: the night is
    // interrupted, not done, nor "nothing to check" (which would use up the day).
    if (signal.aborted && !ended && !lost && incomplete.length === 0) stop("interrupted", VERIFY_STOPPED);
  }
  else if (left > 0) recheckSkip = RECHECK_SKIPPED.backlog;
  const picked = recheckSkip ? [] : pickRecheckFiles(due.filter((f) => !changedFiles.has(f.path)), recheckBudget, deps.recheckMaxFiles ?? RECHECK_FILES_PER_NIGHT);
  if (!recheckSkip && picked.length === 0) recheckSkip = due.some((f) => !changedFiles.has(f.path)) ? RECHECK_SKIPPED.budget : RECHECK_SKIPPED.none;
  if (!recheckSkip) {
    let items: RecheckItem[] = [];
    try {
      const read = readRecheckItems(deps.memoryDir!, picked);
      items = read.items;
      // A picked file gone or blank since the scan still takes its turn: to the back of the line.
      if (read.dropped.length > 0) {
        const conn = db();
        conn.transaction(() => {
          holdClaim(conn, runId, now());
          markRecheckOffered(conn, read.dropped, now());
        });
      }
    } catch (err) {
      if (!lose(err)) {
        log.warn({ err: errorMessage(err) }, "Memory check: the re-check could not read the memory folder");
        stop("failed", "the re-check: the memory folder could not be read");
      }
      items = [];
    }
    if (items.length > 0 && !lost) {
      const part = "the re-check: ";
      const report = new RecheckReport(items);
      const failure = await session(
        RECHECK_SYSTEM_PROMPT,
        recheckPrompt(items, { now: started, ...(deps.timeZone ? { timeZone: deps.timeZone } : {}) }),
        buildRecheckTools({ store: deps.memoryStore, recall: deps.recall!, report }),
      );
      try {
        const conn = db();
        const saved = conn.transaction(() => {
          holdClaim(conn, runId, now());
          const at = now();
          const covered = report.covered();
          recordRechecks(conn, items, covered, at, failure !== undefined && nightWide(failure));
          const findings = report.findings(at);
          insertMemoryChecks(conn, runId, at, findings);
          return { judged: covered.length, found: findings.length };
        });
        recheckOffered = items.length;
        rechecked = saved.judged;
        recheckFound = saved.found;
        found += saved.found;
      } catch (err) {
        if (!lose(err)) {
          log.warn({ err: errorMessage(err) }, "Memory check: the re-check's results could not be saved");
          stop("failed", `${part}its results could not be saved`);
        }
      }
      if (!lost && failure !== undefined && !endsNight(failure, part)) incomplete.push(`${part}${VERIFY_SESSION_REASONS[failure]}`);
      // A night with no change to check that re-checked files did work.
      if (!lost && rows === 0 && outcome === "skipped" && reason === VERIFY_NOTHING_TO_CHECK) {
        outcome = "done";
        reason = undefined;
      }
    }
  }

  if (incomplete.length > 0 && outcome === "done") {
    outcome = "failed";
    reason = `incomplete: ${incomplete.join("; ")}`;
  } else if (incomplete.length > 0) {
    reason = `${reason}; earlier, ${incomplete.join("; ")}`;
  }
  const recheck = { recheckOffered, rechecked, recheckFound, corrections };
  if (lost) {
    // The row is the other check's now: nothing is written over its state.
    log.info({ rows, chunks: chunks.length, ran, checked, found, rechecked }, "Memory check stopped: another check took over its run");
    return { outcome, ...(reason ? { reason } : {}), rows, chunks: ran, checked, found, left, agedOut, gaveUp, toolCalls, ...recheck, ...withOutside };
  }
  // The rows that had their last offer tonight are given up on now (after
  // any refund above); still under this run's claim.
  try {
    const conn = db();
    gaveUp += conn.transaction(() => {
      holdClaim(conn, runId, now());
      return giveUpUnverified(conn);
    });
  } catch (err) {
    if (!(err instanceof LostClaim)) log.warn({ err: errorMessage(err) }, "Memory check: rows could not be given up on (the next claim will)");
  }
  const recorded = finishRun(db, runId, now(), outcome, reason, { checked, found, rechecked });
  const result: MemoryVerifyResult = { outcome, ...(reason ? { reason } : {}), rows, chunks: ran, checked, found, left, agedOut, gaveUp, toolCalls, ...recheck, ...withOutside, ...recorded };
  // Counts only and harness-written reasons: never a path, a line, a finding's or the SDK's text.
  log.info({
    outcome, rows, chunks: chunks.length, ran, checked, found, left, agedOut, gaveUp, toolCalls,
    recheckOffered, rechecked, recheckFound, corrections,
    ...(recheckSkip && recheckSkip !== RECHECK_SKIPPED.none ? { recheckSkipped: recheckSkip } : {}),
    ...(outside ? { outsideRecorded: outside.recorded } : {}),
    ...(reason ? { reason } : {}),
  }, "Memory check ran (shadow: findings recorded, nothing sent)");
  return result;
}


/**
 * Write a run's outcome, only over its own `running` row (another check may
 * have taken it over meanwhile: then nothing is written, and that is done);
 * when the write fails, hand it back to retry.
 */
function finishRun(db: () => TomoDb, runId: number, endedAt: number, outcome: MemoryVerifyResult["outcome"], reason: string | undefined, counts: { checked: number; found: number; rechecked: number }): Pick<MemoryVerifyResult, "retryFinish"> {
  const finish = (): boolean => {
    try {
      const conn = db();
      conn.transaction(() => conn.run(
        "UPDATE memory_runs SET ended_at = ?, outcome = ?, reason = ?, writes = NULL, checked = ?, found = ?, rechecked = ? WHERE id = ? AND outcome = 'running'",
        endedAt, outcome, reason ?? null, counts.checked, counts.found, counts.rechecked, runId,
      ));
      return true;
    } catch (err) {
      log.warn({ err: errorMessage(err) }, "Memory check: the run's outcome could not be recorded");
      return false;
    }
  };
  return finish() ? {} : { retryFinish: finish };
}

/** Recall over the owner's DM from a session store (the CLI's read-only one). */
export function storeRecallSource(store: SessionStore, ownerKey: string): VerifyRecallSource {
  return {
    search: (opts) => store.searchTranscript(ownerKey, opts),
    recall: (opts) => store.recallTranscript(ownerKey, opts),
    groups: () => groupRecallSourcesOf(store.listAllSessions()),
    recallGroup: (key, opts) => (isGroupSessionKey(key) ? store.recallTranscript(key, opts) : { hits: [], matched: 0, scanned: 0 }),
  };
}

export interface MemoryVerifySchedulerDeps {
  /** config memory.verify.enabled, read each tick. */
  enabled: () => boolean;
  /** Is a check due now (memoryVerifyDue on the daemon's database)? */
  due: () => boolean;
  /** One check (runMemoryVerify); a result with `retryFinish` is retried at the next ticks. */
  run: (signal: AbortSignal) => Promise<Pick<MemoryVerifyResult, "retryFinish"> | void>;
  /** Record stale runs interrupted and retire ineligible rows (tidyVerifyRows), each tick before the due check. */
  tidy?: () => void;
  /**
   * memory/close.ts notifyUrgentFindings: queue the owner's note for urgent
   * findings no note covers yet. Each tick that is not mid-run,
   * whether or not a check is due, and after each run; it reads state, so
   * whatever a stop interrupted is picked up next time. Does nothing in
   * shadow (it asks memory.verify.act itself).
   */
  notify?: () => void;
  /** How long stop() waits for an aborted run to save what it has (default VERIFY_SETTLE_MS). */
  settleMs?: number;
  intervalMs?: number;
  initialDelayMs?: number;
}

/** How long a shutdown waits for an aborted check to save its verdicts and record itself interrupted. */
export const VERIFY_SETTLE_MS = 3_000;

/** The daemon's hourly tick for the nightly check. */
export class MemoryVerifyScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private initial: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<unknown> | null = null;
  private readonly abort = new AbortController();
  /** A run's outcome its row could not take yet: written at the next ticks, once per tick (never a loop). */
  private unfinished: (() => boolean) | undefined;

  constructor(private readonly deps: MemoryVerifySchedulerDeps) {}

  start(): void {
    // The run tick() returns already logs its own failure, so a timer drops it.
    const tick = () => { void this.tick(); };
    this.initial = setTimeout(tick, this.deps.initialDelayMs ?? 5 * 60 * 1000);
    this.timer = setInterval(tick, this.deps.intervalMs ?? 60 * 60 * 1000);
  }

  /**
   * Stop ticking and abort a running check, then wait (at most settleMs) for
   * it to settle: the verdicts already reported are saved and the run is
   * recorded interrupted before the daemon exits.
   */
  async stop(): Promise<void> {
    if (this.initial) clearTimeout(this.initial);
    if (this.timer) clearInterval(this.timer);
    this.initial = null;
    this.timer = null;
    this.abort.abort();
    const running = this.running;
    if (!running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      running.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), this.deps.settleMs ?? VERIFY_SETTLE_MS); }),
    ]);
    clearTimeout(timer);
    if (!settled) log.warn("Memory check: did not settle before shutdown (its row is found stale and recorded interrupted by the next check)");
  }

  /** One tick: run the check when it is on, due and not already running. Returns the run, if one started. */
  tick(): Promise<unknown> | undefined {
    if (this.running || this.abort.signal.aborted) return undefined;
    // Before the enabled and due checks: a finish that failed is written whatever they say.
    if (this.unfinished?.()) this.unfinished = undefined;
    try {
      this.deps.tidy?.();
    } catch (err) {
      log.warn({ err: errorMessage(err) }, "Memory check: stale runs and ineligible rows could not be tidied");
    }
    this.notify();
    let due: boolean;
    try {
      due = this.deps.enabled() && this.deps.due();
    } catch (err) {
      log.warn({ err: errorMessage(err) }, "Memory check: could not tell whether it is due");
      return undefined;
    }
    if (!due) return undefined;
    const run = this.deps.run(this.abort.signal)
      .then((r) => { if (r?.retryFinish) this.unfinished = r.retryFinish; })
      .catch((err) => log.warn({ err: errorMessage(err) }, "Memory check failed"))
      .finally(() => {
        this.running = null;
        if (!this.abort.signal.aborted) this.notify();
      });
    this.running = run;
    return run;
  }

  private notify(): void {
    try {
      this.deps.notify?.();
    } catch (err) {
      log.warn({ err: errorMessage(err) }, "Memory check: the urgent findings note could not be queued");
    }
  }
}
