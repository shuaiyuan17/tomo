import { spawn as nodeSpawn, execFile } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describeError } from "../error-text.js";
import { DEFAULT_RPC_TIMEOUT_MS, ImsgRpcConnection, ImsgRpcResponseError, notSentError } from "./imsg-rpc-connection.js";
import { log } from "../logger.js";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import type { ImsgChannelConfig } from "./imsg-channel-config.js";
import { inheritedEnv } from "../child-env.js";

export { ImsgRpcResponseError } from "./imsg-rpc-connection.js";

const STATUS_PROBE_TIMEOUT_MS = 15_000;
// Backstop for a write parked on 'drain' (see ImsgRpcConnection.enqueueWrite).
const DEFAULT_DRAIN_WAIT_TIMEOUT_MS = 10_000;
export const DEFAULT_CHAT_DB_PATH = join(homedir(), "Library", "Messages", "chat.db");
// Backoff schedule for restarting a crashed `imsg rpc` child. The last entry
// repeats forever; the index resets once a child stays up for STABLE_CHILD_MS.
const DEFAULT_RESTART_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000];
const STABLE_CHILD_MS = 60_000;
/** A row that keeps failing is given up on after this many failures, over at least this long. */
const ROW_GIVE_UP_FAILURES = 5;
const DEFAULT_ROW_GIVE_UP_MS = 5 * 60_000;

/** SQLite result codes about the database, not the data: busy, locked, out of memory, read-only, I/O, corrupt, full, can't open, not a database. */
const SQLITE_STORAGE_CODES = new Set([5, 6, 7, 8, 10, 11, 13, 14, 26]);
const STORAGE_ERRNOS = new Set(["ENOSPC", "EDQUOT", "EIO", "EROFS", "EMFILE", "ENFILE", "EAGAIN", "EBUSY", "ENOMEM"]);

/** The database busy, the disk full, chat.db shut: would fail any row, so never counted toward giving up on one. */
function isStorageFailure(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const { name, code, errcode } = e as { name?: unknown; code?: unknown; errcode?: unknown };
    if (name === "InboxPersistError" || name === "ChatDbUnreadableError") return true;
    if (typeof errcode === "number" && SQLITE_STORAGE_CODES.has(errcode & 0xff)) return true;
    if (typeof code === "string" && STORAGE_ERRNOS.has(code)) return true;
  }
  return false;
}
// Quiet retries for a degraded startup probe: after a reboot the daemon often
// comes up before Messages relaunches with the bridge. The actionable warning
// fires only once these run out (2 to 4 minutes in); on-demand re-probes follow.
const DEFAULT_CAPABILITY_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 15_000, 30_000, 60_000];
// Gated sites fire per message, so a degraded steady state costs at most one `imsg status` per 30 s.
const DEFAULT_CAPABILITY_REPROBE_MIN_INTERVAL_MS = 30_000;
// "Mutation lane blocked": imsg refuses every later mutation on that process
// until restarted. Mutations have their own child, so only it restarts, at most
// DEFAULT_LANE_RESTART_LIMIT per window; then the owner is told.
const MUTATION_LANE_BLOCKED = -32004;
// imsg's "Delivery outcome unknown": the send may have completed or may still
// be in flight, so it must not be retried.
export const DELIVERY_OUTCOME_UNKNOWN = -32001;
const DEFAULT_LANE_RESTART_LIMIT = 3;
const DEFAULT_LANE_RESTART_WINDOW_MS = 10 * 60_000;

export interface ImsgCapabilities {
  /**
   * Compiled into the CLI: proves it can dispatch the method, nothing about the
   * bridge dylib in Messages (which may be older until Messages relaunches).
   * Never gate a bridge surface on this alone.
   */
  rpcMethods: Set<string>;
  /** IMCore bridge injected into Messages.app (advanced features live). */
  advancedFeatures: boolean;
  /**
   * The live signal, from the injected dylib. `false`: the OS lacks the surface
   * (macOS 26 edit). Absent: the running dylib predates the feature, which heals
   * only with a Messages relaunch.
   */
  selectors: Record<string, boolean>;
  typingIndicators: boolean;
  readReceipts: boolean;
}

const NO_CAPABILITIES: ImsgCapabilities = {
  rpcMethods: new Set(),
  advancedFeatures: false,
  selectors: {},
  typingIndicators: false,
  readReceipts: false,
};

/** What {@link ImsgRpcClient} needs from the channel that owns it. */
export interface ImsgRpcDeps {
  /** Handle one `watch.subscribe` row. Called on the watch FIFO, in rowid order. */
  onWatchMessage(data: Record<string, unknown>, generation: number): Promise<void>;
  /** Called once per stretch in which restarts ran out and -32004 refusals go through. */
  onLaneRestartsExhausted?(info: { restarts: number; windowMs: number }): void;
  /** chat.db's newest rowid (0 for an empty table); undefined when it cannot be read. */
  newestRowId?(): number | undefined;
}

/** True for imsg's -32004 "Mutation lane blocked" error response. */
function isMutationLaneBlocked(err: unknown): boolean {
  return err instanceof ImsgRpcResponseError && err.rpcCode === MUTATION_LANE_BLOCKED;
}

/**
 * Two `imsg rpc` children: the watch child holds only `watch.subscribe` and
 * resubscribes from the committed cursor after a crash; the mutation child
 * carries every other request and is the only one restarted on -32004, so a
 * blocked lane never touches the watch. Side by side is safe: the block is per
 * process and bridge requests are keyed by UUID.
 */
export class ImsgRpcClient {
  private readonly cliPath: string;
  private readonly dbPath: string | undefined;
  private readonly cursorStorePath: string | null;
  private readonly spawnFn: typeof nodeSpawn;
  private readonly probeCapabilitiesFn: () => Promise<ImsgCapabilities>;
  private readonly restartDelaysMs: number[];
  private readonly drainWaitTimeoutMs: number;

  /** The watch child (null while it is down and a restart is pending). */
  private watch: ImsgRpcConnection | null = null;
  private watchSpawnedAt = 0;
  /** The mutation child (null until the next request spawns one). */
  private mutation: ImsgRpcConnection | null = null;
  /** killChild ran: no child is spawned again. */
  private tornDown = false;
  private subscriptionId: number | null = null;
  private readonly laneRestartLimit: number;
  private readonly laneRestartWindowMs: number;
  /** When each lane-blocked restart started (epoch ms), pruned to the window. */
  private laneRestarts: number[] = [];
  /** The mutation-child restart in progress; requests issued meanwhile wait for it. */
  private laneRecovery: Promise<boolean> | null = null;
  /** The owner has been told the restarts ran out (reset by the next restart). */
  private laneExhaustedReported = false;
  /** Mutations wait for it, so nothing is sent before the watch can see the reply. */
  private startup: Promise<boolean> | null = null;
  private startupOk: boolean | null = null;
  private stopping = false;
  private restartAttempt = 0;
  private readonly rowGiveUpMs: number;
  /** The row whose handling keeps failing (see rowGivenUp). */
  private failingRow: { rowId: number; failures: number; since: number } | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private capabilities: ImsgCapabilities = NO_CAPABILITIES;
  private readonly capabilityRetryDelaysMs: number[];
  private readonly capabilityReprobeMinIntervalMs: number;
  /** Pending timer of the silent startup capability-retry loop. */
  private capabilityRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Single-flight: the running re-probe, shared, so a caller that needs its answer awaits it. */
  private capabilityProbeInFlight: Promise<void> | null = null;
  /** When the last capability probe completed (rate-limits on-demand re-probes). */
  private lastCapabilityProbeAt = 0;
  /** Null when the last probe answered. "Not injected" and "probe keeps failing" have different remedies. */
  private lastCapabilityProbeError: unknown = null;
  /** Exclusive chat.db rowid cursor; watch resubscribes after this row. */
  private lastRowId = 0;
  /** See firstSubscribeFloor. */
  private subscribeFloor: number | undefined;
  /** The cursor file exists and would not read: it is not written this run (see loadCursor). */
  private cursorUnreadable = false;
  private cursorPersistFailing = false;
  // The cursor never advances past this failed row; a resubscribe replays the gap.
  private failedRowId: number | null = null;
  // Rows arrive in order, but handlers await attachment IO: this keeps them in order.
  private watchChain: Promise<void> = Promise.resolve();
  // Bumped on teardown of a subscription; older chain links short-circuit.
  private watchGeneration = 0;
  /** Of any generation. For the watchdog: a row being handled is no dead stream, and must not be replayed under itself. */
  private readonly rowsInHandling = new Set<{ rowId: number; since: number }>();

  constructor(config: ImsgChannelConfig, private readonly deps: ImsgRpcDeps) {
    this.cliPath = config.cliPath ?? "imsg";
    this.dbPath = config.dbPath;
    this.cursorStorePath = config.cursorStorePath ?? null;
    this.spawnFn = config.spawnFn ?? nodeSpawn;
    this.probeCapabilitiesFn = config.probeCapabilities ?? (() => this.probeStatus());
    this.restartDelaysMs = config.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS;
    this.rowGiveUpMs = config.rowGiveUpMs ?? DEFAULT_ROW_GIVE_UP_MS;
    this.capabilityRetryDelaysMs = config.capabilityRetryDelaysMs ?? DEFAULT_CAPABILITY_RETRY_DELAYS_MS;
    this.capabilityReprobeMinIntervalMs = config.capabilityReprobeMinIntervalMs ?? DEFAULT_CAPABILITY_REPROBE_MIN_INTERVAL_MS;
    this.drainWaitTimeoutMs = config.drainWaitTimeoutMs ?? DEFAULT_DRAIN_WAIT_TIMEOUT_MS;
    this.laneRestartLimit = config.laneRestartLimit ?? DEFAULT_LANE_RESTART_LIMIT;
    this.laneRestartWindowMs = config.laneRestartWindowMs ?? DEFAULT_LANE_RESTART_WINDOW_MS;
    this.loadCursor();
  }

  /** What the last capability probe reported. */
  get currentCapabilities(): ImsgCapabilities {
    return this.capabilities;
  }

  /** True once ingestion has closed (or teardown began). */
  get isStopping(): boolean {
    return this.stopping;
  }

  /** The current watch-subscription generation (see `watchGeneration`). */
  get generation(): number {
    return this.watchGeneration;
  }

  /** The tail of the watch FIFO, for awaiting the rows already on it. */
  get watchChainTail(): Promise<void> {
    return this.watchChain;
  }

  /** Append one link to the watch FIFO; `build` receives the current tail. */
  appendToWatchChain(build: (tail: Promise<void>) => Promise<void>): Promise<void> {
    this.watchChain = build(this.watchChain);
    return this.watchChain;
  }

  /** Probe, spawn and subscribe (must succeed), then arm the quiet probe retries. */
  async start(): Promise<void> {
    const run = this.startOnce();
    this.startup = run.then(() => true, () => false).then((ok) => { this.startupOk = ok; return ok; });
    await run;
  }

  private async startOnce(): Promise<void> {
    // Non-fatal: without the bridge the channel degrades to plain send and
    // watch, and a later bridge is picked up without a restart.
    try {
      this.capabilities = await this.probeCapabilitiesFn();
      this.lastCapabilityProbeError = null;
    } catch (err) {
      this.capabilities = NO_CAPABILITIES;
      this.lastCapabilityProbeError = err;
      log.info({ err }, "imsg status probe failed; assuming basic features until a re-probe succeeds");
    }
    this.lastCapabilityProbeAt = Date.now();
    log.info({
      advancedFeatures: this.capabilities.advancedFeatures,
      typing: this.capabilities.typingIndicators,
      readReceipts: this.capabilities.readReceipts,
      editSupported: this.isEditSupported(),
    }, "imsg capabilities probed");

    // First spawn + subscribe must succeed or daemon startup should fail
    // loudly (missing binary, missing Full Disk Access, ...).
    await this.spawnChildAndSubscribe();

    // Only after subscribing: a channel that never started must not warn about a bridge.
    if (!this.capabilities.advancedFeatures) {
      log.info({ retryDelaysMs: this.capabilityRetryDelaysMs }, "imsg bridge not available yet (advanced_features=false); re-probing quietly with backoff");
      this.scheduleCapabilityRetry(0);
    }
  }

  /** Ingestion is closing: refuse new rows and stop every restart/retry timer. */
  closeIngestion(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.capabilityRetryTimer) {
      clearTimeout(this.capabilityRetryTimer);
      this.capabilityRetryTimer = null;
    }
  }

  /** First step of teardown: mark stopping and unsubscribe (best-effort). */
  async beginTeardown(): Promise<void> {
    this.stopping = true;
    if (this.watch && this.subscriptionId !== null) {
      try {
        await this.watch.request("watch.unsubscribe", { subscription: this.subscriptionId }, 3_000);
      } catch {
        // Best-effort; the child is about to be killed anyway.
      }
    }
  }

  /** Bridge injected, `message.edit` advertised and an edit selector probed: a partial set never reaches `message.edit`. */
  isEditSupported(): boolean {
    return this.capabilities.advancedFeatures
      && this.capabilities.rpcMethods.has("message.edit")
      && (this.capabilities.selectors.editMessageItem === true
        || this.capabilities.selectors.editMessage === true
        // The macOS 26 translation-aware selector.
        || this.capabilities.selectors.editMessageItemTranslation === true);
  }

  // --- imsg rpc child lifecycle ---

  private spawnConnection(onNotification: (conn: ImsgRpcConnection, payload: Record<string, unknown>) => void,
    onDown: (conn: ImsgRpcConnection, reason: string) => void): ImsgRpcConnection {
    const args = ["rpc", ...(this.dbPath ? ["--db", this.dbPath] : [])];
    const child = this.spawnFn(this.cliPath, args, { stdio: ["pipe", "pipe", "pipe"], env: inheritedEnv() });
    const conn: ImsgRpcConnection = new ImsgRpcConnection(child, this.drainWaitTimeoutMs, {
      onNotification: (payload) => onNotification(conn, payload),
      onDown: (reason) => onDown(conn, reason),
    });
    return conn;
  }

  private async spawnChildAndSubscribe(): Promise<void> {
    const conn = this.spawnConnection(
      (c, payload) => { if (this.watch === c) this.handleWatchNotification(c, payload); },
      (c, reason) => this.handleChildDown(c, reason),
    );
    this.watch = conn;
    this.watchSpawnedAt = Date.now();

    // From the persisted cursor, so rows that arrived while down replay (the dedupe drops repeats).
    const since = this.lastRowId > 0 ? this.lastRowId : this.firstSubscribeFloor();
    try {
      const result = await conn.request("watch.subscribe", {
        attachments: true,
        convert_attachments: true,
        include_reactions: true,
        ...(since !== undefined ? { since_rowid: since } : {}),
      });
      const subscription = result.subscription;
      this.subscriptionId = typeof subscription === "number" ? subscription : null;
      log.info({ subscription: this.subscriptionId, sinceRowId: since }, "imsg watch subscribed");
    } catch (err) {
      // The subscribe failed (FDA missing, startup error, ...): kill the child
      // before propagating, or it leaks as a live `imsg rpc` process.
      if (this.watch === conn) {
        this.watch = null;
        this.subscriptionId = null;
      }
      conn.kill("subscribe failed");
      throw err;
    }
  }

  /**
   * With no cursor yet (no row handled, or a cursor file that would not read):
   * chat.db's newest row as read at the first subscribe, kept, not imsg's own
   * "now" at each subscribe, so a child restart before the first row replays
   * what arrived meanwhile. Persisted as the cursor when there is a row, which
   * covers a daemon restart too. Undefined (imsg's "now") while chat.db cannot
   * be read; imsg takes 0, its minimum, for an empty table.
   */
  private firstSubscribeFloor(): number | undefined {
    if (this.subscribeFloor === undefined) {
      this.subscribeFloor = this.deps.newestRowId?.();
      if (this.subscribeFloor !== undefined && this.subscribeFloor > this.lastRowId) {
        this.lastRowId = this.subscribeFloor;
        this.persistCursor();
      }
    }
    return this.subscribeFloor;
  }

  private handleChildDown(conn: ImsgRpcConnection, reason: string): void {
    if (this.watch !== conn) return; // stale event from an already-replaced child
    this.watch = null;
    this.subscriptionId = null;
    // Abandon the current watch chain: queued rows belong to the dead
    // subscription and will replay in order after resubscribe.
    this.watchGeneration++;
    this.watchChain = Promise.resolve();
    this.scheduleRestart(reason);
  }

  /** Schedule a backoff restart of the watch child (no-op once stopping). */
  private scheduleRestart(reason: string): void {
    if (this.stopping || this.restartTimer) return;

    // A child that survived a while earns a fresh backoff schedule.
    if (Date.now() - this.watchSpawnedAt >= STABLE_CHILD_MS) {
      this.restartAttempt = 0;
    }
    const delay = this.restartDelaysMs[Math.min(this.restartAttempt, this.restartDelaysMs.length - 1)];
    this.restartAttempt++;
    log.warn({ reason, delayMs: delay, attempt: this.restartAttempt }, "imsg rpc child down; restarting with backoff");

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping) return;
      this.spawnChildAndSubscribe().catch((err) => {
        // spawnChildAndSubscribe already killed the failed child; just queue
        // another attempt (its own exit event is ignored as stale).
        log.error({ err }, "imsg rpc child restart failed");
        this.scheduleRestart("restart failed");
      });
    }, delay);
    this.restartTimer.unref?.();
  }

  /** Kill both children; in-flight requests are rejected. Nothing respawns. */
  killChild(): void {
    this.tornDown = true;
    const watch = this.watch;
    this.watch = null;
    this.subscriptionId = null;
    // Killing settles in-flight requests: a send awaited during shutdown would
    // otherwise never resolve (its unref'd timeout may never fire).
    watch?.kill("stopped");
    const mutation = this.mutation;
    this.mutation = null;
    mutation?.kill("stopped");
  }

  // --- The mutation child ---

  /** The live mutation child, spawning one if there is none (null after teardown). */
  private mutationChild(): ImsgRpcConnection | null {
    if (this.tornDown) return null;
    if (this.mutation?.alive) return this.mutation;
    const conn = this.spawnConnection(
      () => { /* the mutation child never subscribes; nothing to notify */ },
      (c, reason) => {
        if (this.mutation !== c) return;
        this.mutation = null;
        log.warn({ reason }, "imsg rpc mutation child down; the next request starts a new one");
      },
    );
    this.mutation = conn;
    return conn;
  }

  private mutationRequest(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const conn = this.mutationChild();
    if (!conn) return Promise.reject(notSentError(method, "the iMessage channel has stopped"));
    return conn.request(method, params, timeoutMs);
  }

  /**
   * On -32004, restart the mutation child and send once more: imsg refuses a
   * request on a blocked lane before queueing it, so this cannot double-deliver.
   * Nothing else is retried, nor the retry itself.
   */
  private async requestWithLaneRetry(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    try {
      return await this.mutationRequest(method, params, timeoutMs);
    } catch (err) {
      if (!isMutationLaneBlocked(err)) throw err;
      if (!(await this.recoverFromLaneBlocked())) throw err;
      return await this.mutationRequest(method, params, timeoutMs);
    }
  }

  /** Requests refused together share one restart. False when the window's restarts are used up or the channel tore down. */
  private recoverFromLaneBlocked(): Promise<boolean> {
    if (this.laneRecovery) return this.laneRecovery;
    if (this.tornDown) return Promise.resolve(false);
    const now = Date.now();
    this.laneRestarts = this.laneRestarts.filter((at) => now - at < this.laneRestartWindowMs);
    if (this.laneRestarts.length >= this.laneRestartLimit) {
      log.error(
        { restarts: this.laneRestarts.length, windowMs: this.laneRestartWindowMs },
        "imsg mutation lane still blocked (-32004) after the restart limit; not restarting the mutation child again in this window",
      );
      if (!this.laneExhaustedReported) {
        this.laneExhaustedReported = true;
        try {
          this.deps.onLaneRestartsExhausted?.({ restarts: this.laneRestarts.length, windowMs: this.laneRestartWindowMs });
        } catch (err) {
          log.warn({ err }, "imsg lane-blocked owner notice failed");
        }
      }
      return Promise.resolve(false);
    }
    this.laneRestarts.push(now);
    this.laneExhaustedReported = false;
    const recovery = this.restartMutationChild(this.laneRestarts.length).finally(() => {
      if (this.laneRecovery === recovery) this.laneRecovery = null;
    });
    this.laneRecovery = recovery;
    return recovery;
  }

  private async restartMutationChild(attempt: number): Promise<boolean> {
    const old = this.mutation;
    if (old) {
      // Let requests on the wire settle first: killing the child under them
      // would turn a known outcome into an unknown one.
      const others = old.inFlightRequests();
      if (others.length > 0) {
        let backstop: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(others),
          new Promise<void>((resolve) => {
            backstop = setTimeout(resolve, DEFAULT_RPC_TIMEOUT_MS * 2);
            backstop.unref?.();
          }),
        ]);
        clearTimeout(backstop);
      }
      log.warn(
        { attempt, limit: this.laneRestartLimit, windowMs: this.laneRestartWindowMs },
        "imsg mutation lane blocked (-32004); restarting the mutation child (the watch stream is untouched)",
      );
      if (this.mutation === old) this.mutation = null;
      old.kill("restarted (mutation lane blocked)");
    }
    if (this.tornDown) return false;
    this.mutationChild();
    return true;
  }

  // --- Requests ---

  /** During a lane restart a request waits for the new child, and fails as not sent if the channel tears down. */
  request(method: string, params: Record<string, unknown>, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<Record<string, unknown>> {
    // Not before the watch is subscribed: a reply arriving earlier would be missed.
    if (!this.startup) return Promise.reject(notSentError(method, "the iMessage channel has not started"));
    if (this.startupOk === null) {
      return this.startup.then((ok) => ok
        ? this.request(method, params, timeoutMs)
        : Promise.reject(notSentError(method, "the iMessage channel failed to start")));
    }
    if (!this.startupOk) return Promise.reject(notSentError(method, "the iMessage channel failed to start"));
    const recovery = this.laneRecovery;
    if (recovery) {
      return recovery.then(() => this.tornDown
        ? Promise.reject(notSentError(method, "the iMessage channel stopped while the mutation child restarted"))
        : this.requestWithLaneRetry(method, params, timeoutMs));
    }
    return this.requestWithLaneRetry(method, params, timeoutMs);
  }

  private handleWatchNotification(conn: ImsgRpcConnection, payload: Record<string, unknown>): void {
    if (payload.method === "message") {
      const params = payload.params as Record<string, unknown> | undefined;
      const message = params?.message as Record<string, unknown> | undefined;
      if (!message) return;
      // See `watchChain` and `watchGeneration`.
      const generation = this.watchGeneration;
      this.watchChain = this.watchChain.then(() => {
        if (generation !== this.watchGeneration) return;
        const busy = { rowId: typeof message.id === "number" ? message.id : 0, since: Date.now() };
        this.rowsInHandling.add(busy);
        // One reaction: no extra microtask turns per row.
        return this.deps.onWatchMessage(message, generation).then(() => {
          this.rowsInHandling.delete(busy);
        }, (err: unknown) => {
          this.rowsInHandling.delete(busy);
          log.error({ err }, "Error processing imsg watch message");
        });
      });
      return;
    }

    if (payload.method === "error") {
      // The watch stream died server-side; the subscription will not recover
      // on its own. Restart the child to rebuild it from the rowid cursor.
      log.error({ params: payload.params }, "imsg watch stream errored; restarting rpc child");
      // Kill first (no onDown from a killed child), then restart ourselves.
      conn.kill("watch stream error");
      this.handleChildDown(conn, "watch stream error");
    }
  }

  /** The longest-running watch row handler now, or null when none is running. */
  get rowInHandling(): { rowId: number; since: number } | null {
    let oldest: { rowId: number; since: number } | null = null;
    for (const row of this.rowsInHandling) if (!oldest || row.since < oldest.since) oldest = row;
    return oldest;
  }

  /** The committed watch cursor: every row up to it has been handled (0 = none yet). */
  get committedRowId(): number {
    return this.lastRowId;
  }

  /** Kill the watch child and resubscribe from the cursor; queued rows replay in order. False when stopping or already pending. */
  resubscribe(reason: string): boolean {
    if (this.stopping || this.tornDown) return false;
    const watch = this.watch;
    if (!watch) return false;
    watch.kill(reason);
    this.handleChildDown(watch, reason);
    return true;
  }

  /** True (with a log) when a row's generation has been superseded by a replay. */
  isStaleGeneration(generation: number, rowId: number): boolean {
    if (generation === this.watchGeneration) return false;
    log.debug({ rowId, generation, current: this.watchGeneration }, "imsg abandoning stale-generation row (superseded by replay)");
    return true;
  }

  /** Never past an unresolved failed row; reaching it again clears the floor. */
  advanceCursor(rowId: number): void {
    if (this.failedRowId !== null) {
      if (rowId > this.failedRowId) return; // never commit past the gap
      if (rowId >= this.failedRowId) this.failedRowId = null; // gap re-handled
    }
    if (rowId > this.lastRowId) {
      this.lastRowId = rowId;
      this.persistCursor();
    }
  }

  /** True once it has failed often and long enough to skip. */
  rowGivenUp(rowId: number, err: unknown): boolean {
    if (rowId <= 0 || isStorageFailure(err)) return false;
    if (this.failingRow?.rowId !== rowId) this.failingRow = { rowId, failures: 0, since: Date.now() };
    this.failingRow.failures++;
    return this.failingRow.failures >= ROW_GIVE_UP_FAILURES && Date.now() - this.failingRow.since >= this.rowGiveUpMs;
  }

  /**
   * Floor the cursor at the failed row and resubscribe, replaying it and what
   * follows in order; the generation bump abandons rows queued behind it.
   */
  recoverFromGap(rowId: number, err: unknown): void {
    // Rowid 0 cannot be replayed, and a floor at 0 would block every commit for good.
    if (rowId <= 0) {
      log.error({ err }, "imsg dispatch failed for a row with no rowid; cannot replay — skipping");
      return;
    }
    if (this.failedRowId === null || rowId < this.failedRowId) this.failedRowId = rowId;
    log.error({ err, rowId, sinceRowId: this.lastRowId }, "imsg dispatch failed; resubscribing to replay the gap");
    const watch = this.watch;
    if (watch) {
      watch.kill("dispatch gap recovery");
      this.handleChildDown(watch, "dispatch gap recovery");
    } else {
      // A restart is already in flight: it resubscribes from the un-advanced
      // committed cursor and replays the failed row.
      this.scheduleRestart("dispatch gap recovery");
    }
  }

  // --- Capability probe ---

  /**
   * A retry that finds the bridge ends the loop; exhausted, it logs once and
   * on-demand re-probes take over. Armed only after start() succeeded. Never
   * runs `imsg launch`: relaunching Messages stays a human decision.
   */
  private scheduleCapabilityRetry(attempt: number): void {
    if (this.stopping || this.capabilityRetryTimer) return;
    if (attempt >= this.capabilityRetryDelaysMs.length) {
      // Running without the bridge is supported (info, not warn). The wording
      // differs: advanced_features=false means `imsg launch` is the remedy; a
      // probe that kept throwing means capabilities are unknown and it likely
      // won't help.
      if (this.lastCapabilityProbeError == null) {
        log.info(
          { retriesExhausted: this.capabilityRetryDelaysMs.length },
          "imsg bridge not injected (advanced_features=false): running without the optional extras. Plain sends and inbound work; tapbacks, unsend, group rename, typing and threaded replies are off. To turn them on, disable SIP and run `imsg launch`. The channel keeps re-probing in the background and picks the bridge up once it is injected.",
        );
      } else {
        log.warn(
          { err: this.lastCapabilityProbeError, retriesExhausted: this.capabilityRetryDelaysMs.length },
          "imsg status probe still failing after startup retries — capabilities UNKNOWN, assuming basic features. This is a probe failure, not (necessarily) a missing bridge: check the imsg binary first (`imsg status --json`) before reaching for `imsg launch`. Until a probe answers, the bridge features (tapback, unsend, rename, typing, threaded replies) are refused or skipped rather than attempted. The channel keeps re-probing in the background.",
        );
      }
      return;
    }
    const timer = setTimeout(() => {
      this.capabilityRetryTimer = null;
      if (this.stopping) return;
      void this.reprobeCapabilities("startup retry").then(() => {
        if (this.stopping || this.capabilities.advancedFeatures) return; // healed, or shutting down
        this.scheduleCapabilityRetry(attempt + 1);
      });
    }, this.capabilityRetryDelaysMs[attempt]);
    timer.unref?.();
    this.capabilityRetryTimer = timer;
  }

  /**
   * What a closed gate read and which link broke, logged at every refusal so an
   * absent key and a probed-false one can be told apart. Checks mirror the gate
   * order; `rpcMethod: null` for gates that do not read rpc_methods.
   */
  capabilityGateDiagnosis(
    rpcMethod: string | null,
    selectorKeys: string[],
  ): { checked: Record<string, string | boolean>; verdict: string } {
    const caps = this.capabilities;
    const checked: Record<string, string | boolean> = { advancedFeatures: caps.advancedFeatures };
    if (rpcMethod !== null) checked[`rpcMethods.${rpcMethod}`] = caps.rpcMethods.has(rpcMethod);
    const absent: string[] = [];
    const probedFalse: string[] = [];
    for (const key of selectorKeys) {
      const value = caps.selectors[key];
      checked[`selectors.${key}`] = value === undefined ? "absent" : value;
      if (value === undefined) absent.push(key);
      else if (value !== true) probedFalse.push(key);
    }
    let verdict: string;
    if (!caps.advancedFeatures) {
      verdict = "bridge not injected (advanced_features=false): run `imsg launch`";
    } else if (rpcMethod !== null && !caps.rpcMethods.has(rpcMethod)) {
      verdict = `installed imsg CLI does not implement ${rpcMethod} `
        + "(rpc_methods is a static list compiled into the CLI, not a bridge probe): upgrade imsg";
    } else if (absent.length > 0) {
      verdict = Object.keys(caps.selectors).length === 0
        ? "bridge is up but reported no selectors (its status probe failed or predates selector reporting); "
          + "a background re-probe may heal this"
        : `selector(s) ${absent.join(", ")} ABSENT from the bridge's probe output: the dylib running inside `
          + "Messages.app predates this feature (0.13+ dylibs report every selector they know as explicit "
          + "true/false). Heals only via a real relaunch: quit Messages.app, then `imsg launch` — "
          + "launch alone silently no-ops while the old bridge still answers ping";
    } else {
      verdict = `selector(s) ${probedFalse.join(", ")} probed FALSE by the live bridge: the IMCore surface `
        + "is missing on this macOS; no relaunch or upgrade changes this";
    }
    return { checked, verdict };
  }

  /**
   * Background re-probe after a gate found the cache false; the gated call
   * still skips. No-op while the bridge is up (a selector false is an OS limit)
   * unless `evenIfBridged`, for selectors whose absence heals on a Messages
   * relaunch; also while the startup loop owns probing, or within the interval.
   */
  maybeReprobeCapabilities(options: { evenIfBridged?: boolean } = {}): void {
    if (this.stopping) return;
    if (this.capabilities.advancedFeatures && !options.evenIfBridged) return;
    if (this.capabilityRetryTimer) return;
    if (Date.now() - this.lastCapabilityProbeAt < this.capabilityReprobeMinIntervalMs) return;
    // reprobeCapabilities guards single-flight synchronously, so same-tick callers coalesce.
    void this.reprobeCapabilities("on-demand");
  }

  /**
   * A cached false is not trusted alone: unless a probe answered within the
   * interval, one runs now. A throwing probe keeps the cache. `known: false`:
   * capabilities are unknown.
   */
  async confirmBridge(): Promise<{ available: boolean; known: boolean }> {
    if (this.capabilities.advancedFeatures) return { available: true, known: true };
    const answeredRecently = this.lastCapabilityProbeError == null
      && Date.now() - this.lastCapabilityProbeAt < this.capabilityReprobeMinIntervalMs;
    if (this.capabilityProbeInFlight) await this.capabilityProbeInFlight;
    else if (!this.stopping && !answeredRecently) await this.reprobeCapabilities("bridge action");
    return { available: this.capabilities.advancedFeatures, known: this.lastCapabilityProbeError == null };
  }

  /** Single-flight; a failure keeps the snapshot at debug level, so a boot race that resolves never warns. */
  private reprobeCapabilities(reason: string): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.capabilityProbeInFlight) return this.capabilityProbeInFlight;
    const run = this.runCapabilityReprobe(reason).finally(() => {
      this.capabilityProbeInFlight = null;
    });
    this.capabilityProbeInFlight = run;
    return run;
  }

  private async runCapabilityReprobe(reason: string): Promise<void> {
    try {
      const caps = await this.probeCapabilitiesFn();
      // A channel stopped while the probe was in flight must not mutate its
      // snapshot (or log an upgrade it can't honor).
      if (this.stopping) return;
      this.lastCapabilityProbeError = null;
      const hadBridge = this.capabilities.advancedFeatures;
      this.capabilities = caps;
      if (!hadBridge && caps.advancedFeatures) {
        log.info({
          reason,
          advancedFeatures: caps.advancedFeatures,
          typing: caps.typingIndicators,
          readReceipts: caps.readReceipts,
          editSupported: this.isEditSupported(),
        }, "imsg bridge is now available; capabilities upgraded");
      }
    } catch (err) {
      if (this.stopping) return;
      this.lastCapabilityProbeError = err;
      log.debug({ err, reason }, "imsg capability re-probe failed; keeping cached capabilities");
    } finally {
      if (!this.stopping) this.lastCapabilityProbeAt = Date.now();
    }
  }

  /** Run `imsg status --json` and normalize the capability surface. */
  private probeStatus(): Promise<ImsgCapabilities> {
    return new Promise((resolve, reject) => {
      execFile(this.cliPath, ["status", "--json"], { timeout: STATUS_PROBE_TIMEOUT_MS, env: inheritedEnv() }, (err, stdout, stderr) => {
        if (err) {
          // execFile hands stderr to the callback, not to the error.
          const withStderr = Object.assign(err, { stderr: (err as { stderr?: unknown }).stderr ?? stderr });
          reject(new Error(`imsg status probe failed: ${describeError(withStderr)}`, { cause: err }));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          resolve({
            rpcMethods: new Set(Array.isArray(parsed.rpc_methods) ? parsed.rpc_methods.filter((m): m is string => typeof m === "string") : []),
            advancedFeatures: parsed.advanced_features === true,
            selectors: (parsed.selectors ?? {}) as Record<string, boolean>,
            typingIndicators: parsed.typing_indicators === true,
            readReceipts: parsed.read_receipts === true,
          });
        } catch (parseErr) {
          reject(new Error(`imsg status probe returned invalid JSON: ${describeError(parseErr)}`, { cause: parseErr }));
        }
      });
    });
  }

  // --- Watch cursor persistence ---

  /**
   * Only ENOENT is a first start. An unreadable cursor also starts from now but
   * is never written over: its rowid is the only record of where the missed
   * rows begin, and repaired by hand the next start replays them.
   */
  private loadCursor(): void {
    if (!this.cursorStorePath) return;
    let text: string;
    try {
      text = readFileSync(this.cursorStorePath, "utf-8");
    } catch (err) {
      if (!isEnoent(err)) this.markCursorUnreadable(err);
      return;
    }
    let lastRowId: unknown;
    try {
      lastRowId = (JSON.parse(text) as { lastRowId?: unknown } | null)?.lastRowId;
    } catch (err) {
      this.markCursorUnreadable(err);
      return;
    }
    if (typeof lastRowId === "number" && Number.isFinite(lastRowId)) this.lastRowId = lastRowId;
    else this.markCursorUnreadable(new Error("no numeric lastRowId"));
  }

  private markCursorUnreadable(err: unknown): void {
    this.cursorUnreadable = true;
    log.error({ err, file: this.cursorStorePath },
      "Could not read the imsg watch cursor: starting from now, so messages that arrived while Tomo was down are not replayed. "
      + "The file is not written over; repair it (or remove it) and restart to replay them");
  }

  private persistCursor(): void {
    if (!this.cursorStorePath || this.cursorUnreadable) return;
    try {
      mkdirSync(dirname(this.cursorStorePath), { recursive: true });
      writeJsonAtomicSync(this.cursorStorePath, { lastRowId: this.lastRowId });
      this.cursorPersistFailing = false;
    } catch (err) {
      // Each committed row tries again; one warning per failing stretch.
      if (!this.cursorPersistFailing) log.warn({ err, file: this.cursorStorePath }, "Could not persist the imsg watch cursor");
      this.cursorPersistFailing = true;
    }
  }
}
