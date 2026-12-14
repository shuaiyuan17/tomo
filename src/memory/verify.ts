// The nightly memory check (§4 of the memory-loop design), stage 2: SHADOW.
//
// Once a local day from VERIFY_HOUR (an hourly tick; a daemon that was down
// then runs it at its next tick), when the ledger has unverified rows, the
// harness assembles them (memory/verify-input.ts), cuts them into chunks and
// gives each chunk to its own isolated session (memory/verify-session.ts)
// whose only tools are read-only memory, recall over the owner's DM, and
// `report_checks` (mcp/verify-tools.ts). A chunk whose session completes has
// its covered rows marked verified and its fails and holds appended to
// `memory_checks`; a chunk whose session fails or times out leaves its rows
// unverified for the next night. The run is one `memory_runs` row (job
// `verify`) with how many changes it checked and how many findings it made.
//
// SHADOW: the findings go nowhere but the table, `tomo memory status`
// (counts), `tomo memory checks` (the owner's terminal) and one log line of
// counts. No message, no note, no nudge.
//
// PRIVACY: the session has the owner's private reach (private/ memory, the DM
// and the group chats through recall). It shares no session with anyone: no
// live session, no transcript, no prompt variant is touched, so a summoned
// group changes nothing here and it runs whatever the summon state. Its
// prompt, its tool results and its findings reach only the check's own CLI
// child and tomo.db; the log gets counts and harness-made reasons only.
import type { TomoDb } from "../db/index.js";
import { sharedTomoDb } from "../db/index.js";
import { localDateTag } from "../lcm/blocks.js";
import { log } from "../logger.js";
import { buildVerifyTools, type VerifyRecallSource } from "../mcp/verify-tools.js";
import type { RuntimeTool } from "../runtime/types.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { groupRecallSourcesOf } from "../mcp/recall-tools.js";
import type { SessionStore } from "../sessions/store.js";
import { insertMemoryChecks } from "./checks.js";
import { MemoryRuns } from "./runs.js";
import type { MemoryStore } from "./store.js";
import { ageOutUnverified, chunkVerifyRows, selectVerifyRows, VERIFY_CHUNK_MAX_BYTES, VERIFY_NIGHT_MAX_BYTES, type VerifyChunk } from "./verify-input.js";
import { VERIFY_SYSTEM_PROMPT, verifyChunkPrompt } from "./verify-prompt.js";
import { VerifyReport } from "./verify-report.js";
import { VerifyUnavailableError, type VerifySession } from "./verify-session.js";

/** The check is due from this local hour. */
export const VERIFY_HOUR = 3;
/**
 * A `running` verify row younger than this is a check still going (in this
 * process or another). An older one was cut off: the daemon's start fails it
 * (the rollup runner's closeInterrupted, by row id: a check the CLI began
 * after the daemon started is left alone; one begun before a restart is
 * failed), and until then this grace keeps it from blocking the next night.
 */
const RUNNING_GRACE_MS = 3 * 60 * 60 * 1000;
export const VERIFY_NOTHING_TO_CHECK = "nothing to check";
export const VERIFY_NO_OWNER = "no owner is configured, so there is no conversation to check against";

export interface MemoryVerifyDeps {
  dbPath: string;
  /** The connection (tests); default this process's shared one. */
  db?: () => TomoDb;
  /** The memory store the read tools use (no ledger needed: they only read). */
  memoryStore: () => MemoryStore;
  /** Recall over the owner's DM; undefined when there is no owner (the run is skipped). */
  recall: VerifyRecallSource | undefined;
  /** One isolated check session (sdkVerifySession; a fake in tests). */
  session: VerifySession;
  /** Why Claude cannot be used now (e.g. auth not configured), or undefined. */
  unavailable?: () => string | undefined;
  now?: () => number;
  nightMaxBytes?: number;
  chunkMaxBytes?: number;
  timeZone?: string;
}

export interface MemoryVerifyResult {
  outcome: "done" | "failed" | "skipped";
  reason?: string;
  /** Rows selected tonight, chunks run, rows marked verified, findings recorded. */
  rows: number;
  chunks: number;
  checked: number;
  found: number;
  /** Unverified rows left for a later night; rows given up on by age. */
  left: number;
  agedOut: number;
  /** How often the sessions called each tool (names and counts only). */
  toolCalls: Record<string, number>;
  /**
   * Set when the run's outcome could not be written (its row is still
   * `running`): writes it as it ended (same outcome, end time and counts);
   * true once written. The daemon's scheduler calls it at its next ticks;
   * a row never written is failed by the next daemon start (closeInterrupted).
   */
  retryFinish?: () => boolean;
}

/** Is a check due now? From VERIFY_HOUR, when no check of today is recorded and none is running. */
export function memoryVerifyDue(db: TomoDb, now: number, hour = VERIFY_HOUR): boolean {
  const d = new Date(now);
  if (d.getHours() < hour) return false;
  const today = localDateTag(d);
  const n = Number(db.get<{ n: number }>(
    "SELECT count(*) AS n FROM memory_runs WHERE job = 'verify' AND (period = ? OR (outcome = 'running' AND started_at > ?))",
    today, now - RUNNING_GRACE_MS,
  )?.n ?? 0);
  return n === 0;
}

/** Is a check running now (this process or another)? */
export function memoryVerifyRunning(db: TomoDb, now: number): boolean {
  return Number(db.get<{ n: number }>("SELECT count(*) AS n FROM memory_runs WHERE job = 'verify' AND outcome = 'running' AND started_at > ?", now - RUNNING_GRACE_MS)?.n ?? 0) > 0;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Run one check now. Never throws: what went wrong is the result (and the run row). */
export async function runMemoryVerify(deps: MemoryVerifyDeps, signal: AbortSignal = new AbortController().signal): Promise<MemoryVerifyResult> {
  const now = deps.now ?? Date.now;
  const db = () => (deps.db ? deps.db() : sharedTomoDb(deps.dbPath));
  const runs = new MemoryRuns({ dbPath: deps.dbPath, ...(deps.db ? { db: deps.db } : {}), now });
  const started = now();
  const period = localDateTag(new Date(started));
  const empty = { rows: 0, chunks: 0, checked: 0, found: 0, left: 0, agedOut: 0, toolCalls: {} };
  const toolCalls: Record<string, number> = {};
  /** The tools with their calls counted (for the log and the CLI: names and counts, never arguments). */
  const counted = (tools: RuntimeTool[]): RuntimeTool[] => tools.map((t) => ({
    ...t,
    handler: (args: Parameters<RuntimeTool["handler"]>[0], extra: unknown) => {
      toolCalls[t.name] = (toolCalls[t.name] ?? 0) + 1;
      return t.handler(args, extra);
    },
  }));

  let agedOut: number;
  let chunks: VerifyChunk[];
  let rows: number;
  let left: number;
  try {
    const conn = db();
    agedOut = conn.transaction(() => ageOutUnverified(conn, started));
    const selection = selectVerifyRows(conn, started, deps.nightMaxBytes ?? VERIFY_NIGHT_MAX_BYTES);
    rows = selection.rows.length;
    left = selection.left;
    chunks = chunkVerifyRows(selection.rows, deps.chunkMaxBytes ?? VERIFY_CHUNK_MAX_BYTES);
  } catch (err) {
    log.warn({ err: errorText(err) }, "Memory check: the ledger could not be read");
    return { ...empty, outcome: "failed", reason: `the ledger could not be read (${errorText(err)})` };
  }
  if (rows === 0) {
    runs.skipped("verify", period, VERIFY_NOTHING_TO_CHECK);
    return { ...empty, agedOut, outcome: "skipped", reason: VERIFY_NOTHING_TO_CHECK };
  }
  const unavailable = deps.recall === undefined ? VERIFY_NO_OWNER : deps.unavailable?.();
  if (unavailable) {
    runs.skipped("verify", period, unavailable);
    log.info({ rows, left, agedOut, reason: unavailable }, "Memory check skipped");
    return { ...empty, rows, left, agedOut, outcome: "skipped", reason: unavailable };
  }

  const runId = runs.begin("verify", period);
  let checked = 0;
  let found = 0;
  let ran = 0;
  let outcome: MemoryVerifyResult["outcome"] = "done";
  let reason: string | undefined;
  for (const [i, chunk] of chunks.entries()) {
    if (signal.aborted) {
      outcome = "failed";
      reason = "the check was stopped";
      break;
    }
    const part = chunks.length > 1 ? `part ${i + 1} of ${chunks.length}: ` : "";
    const report = new VerifyReport(chunk.rows);
    try {
      await deps.session({
        systemPrompt: VERIFY_SYSTEM_PROMPT,
        prompt: verifyChunkPrompt(chunk, { now: started, part: i + 1, parts: chunks.length, ...(deps.timeZone ? { timeZone: deps.timeZone } : {}) }),
        tools: counted(buildVerifyTools({ store: deps.memoryStore, recall: deps.recall!, report })),
        signal,
      });
    } catch (err) {
      // The chunk's rows stay unverified, and what its session reported is dropped.
      outcome = err instanceof VerifyUnavailableError ? "skipped" : "failed";
      reason = `${part}${errorText(err)}`;
      break;
    }
    ran++;
    const covered = report.covered();
    const findings = report.findings();
    try {
      const conn = db();
      conn.transaction(() => {
        for (const id of covered) conn.run("UPDATE memory_writes SET verified = 'verified' WHERE id = ? AND verified = 'unverified'", id);
        insertMemoryChecks(conn, runId ?? null, now(), findings);
      });
      checked += covered.length;
      found += findings.length;
    } catch (err) {
      outcome = "failed";
      reason = `${part}its results could not be saved (${errorText(err)})`;
      break;
    }
  }
  const endedAt = now();
  const counts = { checked, found };
  const finish = () => runs.finish(runId, outcome, reason, endedAt, counts);
  const result: MemoryVerifyResult = {
    outcome, ...(reason ? { reason } : {}), rows, chunks: ran, checked, found, left, agedOut, toolCalls,
    ...(finish() ? {} : { retryFinish: finish }),
  };
  // Counts only: never a path, a line or a finding's text.
  log.info({ outcome, rows, chunks: chunks.length, ran, checked, found, left, agedOut, toolCalls, ...(reason ? { reason } : {}) },
    "Memory check ran (shadow: findings recorded, nothing sent)");
  return result;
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
  intervalMs?: number;
  initialDelayMs?: number;
}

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
    this.initial = setTimeout(() => this.tick(), this.deps.initialDelayMs ?? 5 * 60 * 1000);
    this.timer = setInterval(() => this.tick(), this.deps.intervalMs ?? 60 * 60 * 1000);
  }

  stop(): void {
    if (this.initial) clearTimeout(this.initial);
    if (this.timer) clearInterval(this.timer);
    this.initial = null;
    this.timer = null;
    this.abort.abort();
  }

  /** One tick: run the check when it is on, due and not already running. Returns the run, if one started. */
  tick(): Promise<unknown> | undefined {
    if (this.running || this.abort.signal.aborted) return undefined;
    // Before the enabled and due checks: a finish that failed is written whatever they say.
    if (this.unfinished?.()) this.unfinished = undefined;
    let due: boolean;
    try {
      due = this.deps.enabled() && this.deps.due();
    } catch (err) {
      log.warn({ err: errorText(err) }, "Memory check: could not tell whether it is due");
      return undefined;
    }
    if (!due) return undefined;
    const run = this.deps.run(this.abort.signal)
      .then((r) => { if (r?.retryFinish) this.unfinished = r.retryFinish; })
      .catch((err) => log.warn({ err: errorText(err) }, "Memory check failed"))
      .finally(() => { this.running = null; });
    this.running = run;
    return run;
  }
}
