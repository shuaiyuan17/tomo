import { RewindError } from "./session-rewind.js";
import { ownerT } from "../i18n/index.js";
import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { log } from "../logger.js";
import { SessionMcp } from "./session-mcp.js";
import { withTimeout } from "./with-timeout.js";
import { InformationalNotices } from "./sdk-informational.js";
import { checkAndClearCompactTrigger } from "../lcm/index.js";
import { getCompactTriggerPath, pendingTriggerIsCompact } from "../lcm/compact.js";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProfileBindings } from "./profile-bindings.js";
import { CompactReservations, type BackgroundState, type ReserveResult } from "./compact-reservations.js";
import { getSdkSessionPath } from "../sessions/store.js";
import { isDmSessionKey } from "../sessions/keys.js";
import type { SkillList } from "../workspace/skills-dir.js";
import type { UsageLedgerRow } from "../usage/ledger.js";
import { SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import { DELIVERY_TIMEOUT_MS, QUERY_TIMEOUT_ERROR_PREFIX, STEER_MERGED, SdkResultError, TurnInterruptedError, type QueryResult } from "./live-session.js";
import { SharedPromptUnavailableError, SteerDeclinedError } from "./sdk-result.js";
import { spawnDenial } from "./spawn-gate.js";
import { usesLcmCompact } from "./sdk-options.js";
import { ClaudeRuntime, type ClaudeSessionRuntime } from "./claude-runtime.js";
import type { RuntimeId } from "../runtime/ids.js";
import type { ModelRef } from "../runtime/model-ref.js";
import type { PreparedOpencodeSession } from "../runtime/opencode/index.js";
import type { RuntimeSession } from "../runtime/session.js";
import type { RunWithRetryRequest } from "./turn-runner.js";
import type { PromptContextLines } from "../workspace/prompt-context-diff.js";
import { assertSharedProfileHistory, profileMonitorForModel, requireAvailableProfile, subscriptionFailoverEnabled } from "./subscription-routing.js";
import type { SubscriptionProfileMonitor, SubscriptionProfile } from "./subscription-profiles.js";
import { errorMessage } from "../error-text.js";
import { isContextOverflowError } from "./api-errors.js";
import { SessionLinks } from "./session-links.js";
import { GroupSessionBuild } from "./group-session-build.js";
import { PromptContextNotes } from "./prompt-context-notes.js";
import { PromptRetirement, TASK_REPORT_WAIT_MS } from "./prompt-retirement.js";
import { SessionLinkStore } from "./session-link-store.js";
import { SessionSkills } from "./session-skills.js";

export type { ForceCompactHold, LiveSessionManagerDeps, OpencodeSessionDeps, OpencodeSessionHooks, OpencodeSessionRequest, PromptContextTicket, PromptVariantNeed } from "./live-session-manager-deps.js";
import type { ForceCompactHold, LiveSessionManagerDeps } from "./live-session-manager-deps.js";

export { PROMPT_RETIRE_BACKGROUND_WAIT_MS, TASK_REPORT_WAIT_MS } from "./prompt-retirement.js";
export { SKILLS_RELOAD_WAIT_MS } from "./session-skills.js";

/**
 * How long a turn that MUST run on the shared prompt variant (a group is
 * steering it) waits for a dm: session built with the full prompt to become
 * closable — its running turn to end, its background work to finish — before
 * it is refused. It waits at the head of the session's queue, so the owner's
 * own messages wait behind it: short enough not to hold them long, long
 * enough for a turn or a short subagent run to finish.
 */
export const PROMPT_VARIANT_SWITCH_WAIT_MS = 5 * 60_000;
/** How often that wait looks again when nothing it can listen for will wake it. */
export const PROMPT_VARIANT_SWITCH_POLL_MS = 1_000;

/** Upper bound on how long /rewind waits for a stopped session to wind down. */
export const REWIND_SUSPEND_TIMEOUT_MS = 10_000;
/** How long a forced compaction lets a turn already running on the session finish before interrupting it. */
export const FORCE_COMPACT_IDLE_WAIT_MS = 5 * 60_000;

/** How often the idle reaper looks (capped by the timeout itself). */
export const IDLE_REAP_SWEEP_MS = 60_000;

/**
 * How long the SDK can take to get rid of a closed CLI child: it ends stdin,
 * waits ~2s, sends SIGTERM, and SIGKILLs ~5s after that (ProcessTransport's
 * close() in @anthropic-ai/claude-agent-sdk). A child can be alive, and
 * writing its transcript, for about this long after close().
 */
export const SDK_CLI_KILL_MS = 7_000;

/**
 * Upper bound on how long a message (or a /rewind) for a reaped key waits for
 * the old CLI child to exit before resuming. Above SDK_CLI_KILL_MS, so it
 * only gives up on a child the SDK's own SIGKILL did not end.
 */
export const IDLE_REAP_CLOSE_WAIT_MS = 10_000;

/**
 * Session-lifecycle failures that a reset-and-retry can genuinely fix:
 * a broken resume chain ("No conversation found") or the SDK child going
 * away ("Session is closed", process exit). Matched narrowly on purpose —
 * a retry re-runs the WHOLE turn, so a broad match (any error merely
 * mentioning "session", e.g. from an MCP tool or the API) would duplicate
 * side effects the turn's first attempt already performed.
 */
function isRecoverableSessionError(errMsg: string): boolean {
  return errMsg.includes("No conversation found")
    || /session (?:is )?closed/i.test(errMsg)
    || /process exited/i.test(errMsg);
}

/**
 * Upper bound on how long shutdown waits for in-flight turns to flush their
 * block transcripts before the daemon exits.
 *
 * `min(DELIVERY_TIMEOUT_MS, 5s)` — 5s, the short cap. The flush itself is
 * synchronous once a turn's promise settles, and `LiveSession.close()` now
 * settles it synchronously, so this is insurance and not a budget we expect to
 * spend. It has to stay well under the per-block delivery timeout, or one
 * wedged channel send could hold the daemon open for a minute; and well under
 * the ~10s SIGTERM grace period init systems allow, or shutdown gets SIGKILLed
 * and we lose the very entries this wait exists to write.
 */
export const SHUTDOWN_FLUSH_TIMEOUT_MS = Math.min(DELIVERY_TIMEOUT_MS, 5_000);

/** Re-exported so shutdown policy reads in one place; defined with the other
 *  transcript markers (block-transcript.ts) to keep this module import-cycle
 *  free. */
export { SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";

/**
 * Owns the LiveSession lifecycle: creation (with SDK-session resume and
 * pre-resume repair), the system-prompt-hash sweep that retires stale
 * sessions that compact in-process, the send/steer retry policy, and shutdown. This is the
 * concurrency-sensitive core moved verbatim out of Agent.
 */
export class LiveSessionManager {
  private liveSessions = new Map<string, RuntimeSession>();
  /** Sessions with a compact approved and not yet reloaded (rollup gate). */
  private compactReservations = new CompactReservations((key, sdkSessionId) => {
    if (!existsSync(getCompactTriggerPath(sdkSessionId, config.sdkSessionsDir))) return false;
    // A key that has moved on to another SDK session (reset, fork) will never
    // consume the old session's trigger, so it no longer has a reload pending.
    const currentId = this.liveSessions.get(key)?.getSessionId() ?? this.deps.getSdkSessionId(key);
    return !currentId || currentId === sdkSessionId;
  });
  /** Per key: web "move to background" requests still waiting on the SDK. */
  private backgroundingInFlight = new Map<string, number>();
  /** The runtime each published session runs on. */
  private readonly runtimeOf = new WeakMap<RuntimeSession, RuntimeId>();
  /** Which sessions run on an out-of-date identity prompt, and their retirement (prompt-retirement.ts). */
  private readonly promptRetirement: PromptRetirement;
  /** What each session's prompt showed of the memory index and roster, and the change notes (prompt-context-notes.ts). */
  readonly promptNotes: PromptContextNotes;
  /** What of its group's policy each group session was built with (group-session-build.ts). */
  private readonly groupBuild: GroupSessionBuild;
  /** Getting a session's id into the registry (session-link-store.ts). */
  private readonly linkStore: SessionLinkStore;
  /** The skills folder each session has loaded, and its reload between turns (session-skills.ts). */
  private readonly skills: SessionSkills;
  readonly links: SessionLinks;
  /** Live sessions built with the SHARED prompt variant (dm: keys only). Absent: the full prompt. */
  private sharedPrompt = new WeakSet<RuntimeSession>();
  private readonly subscriptionRoutes = new WeakMap<RuntimeSession, { profile: SubscriptionProfile; monitor: SubscriptionProfileMonitor; rejections: number; sent: boolean }>();
  /** Which subscription profile each conversation runs on. A conversation keeps its account;
   *  only a new conversation (or, with the failover flag, an exhausted account) picks again. */
  private readonly profileBinding = new ProfileBindings(config.dbPath && config.dbPath !== ":memory:" ? join(dirname(config.dbPath), "profile-bindings.json") : undefined);
  /** A first, rejected turn can return its planned id before the CLI has ever written it. */
  private readonly firstQuotaRetry = new Map<string, string>();
  private liveSessionCreates = new Map<string, Promise<RuntimeSession>>();
  private stopping = false;
  /**
   * Turns currently inside runWithRetry. Shutdown waits on these (bounded) so
   * the process does not exit between a turn's session dying and its block
   * transcript being flushed.
   */
  private inFlightTurns = new Set<Promise<string>>();
  /**
   * Keys a /rewind is working on (see suspendForRewind). While a key is held,
   * no live session is created or handed out for it: turns that arrive in the
   * meantime — queued user messages, steered drains, crons, heartbeats — wait
   * here and then run on the rewound conversation.
   */
  private sessionHolds = new Map<string, Promise<void>>();
  /**
   * Turns inside dispatchTurn, per key. A turn is "running" from the moment it
   * is dispatched — still building its session (slow external-MCP setup), or
   * built but not yet claimed — not only once LiveSession.isBusy() says so.
   * suspendForRewind marks every one present as interrupted, which makes it
   * end with TurnInterruptedError at its next step instead of running later.
   */
  private dispatches = new Map<string, Set<{ interrupted: boolean }>>();
  /**
   * Per-key generation, bumped by suspendForRewind. A session build captures
   * it (and the SDK id it resumes) at start and refuses to publish if either
   * changed — so a build that outlived a rewind's wait budget cannot publish a
   * session resuming the pre-rewind conversation after the rewind finished.
   */
  private generations = new Map<string, number>();
  /** Release for each hold in `sessionHolds` — stop() releases them all. */
  private holdReleases = new Map<string, () => void>();
  /** The idle reaper's timer; armed with the first live session, cleared by stop(). */
  private idleReapTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * The CLOSING state of a reaped session. The reaper closes the session but
   * leaves it in `liveSessions` until its CLI child has exited (bounded by
   * IDLE_REAP_CLOSE_WAIT_MS), because that child may still append exit-time
   * records to the transcript. Every path that looks the key up therefore
   * still finds the entry and handles it (see `closingWait`); this marks
   * which dead entry is closing and holds the promise its removal rides on.
   */
  private closing = new WeakMap<RuntimeSession, Promise<void>>();

  readonly mcp: SessionMcp;
  /** Owner notices for SDK informational warnings, deduped per tag and session. */
  private readonly informationalNotices: InformationalNotices;

  /**
   * `runtime`: what opens a session (runtime/session.ts). The Claude runtime
   * is the only one; a test passes its own to hand the manager a session of
   * another shape.
   */
  constructor(private readonly deps: LiveSessionManagerDeps, private readonly runtime: ClaudeSessionRuntime = new ClaudeRuntime()) {
    this.links = new SessionLinks(deps, (session) => this.sharedPrompt.has(session) ? undefined : this.runtimeOf.get(session));
    const isCurrent = (key: string, session: RuntimeSession): boolean => this.liveSessions.get(key) === session;
    this.promptRetirement = new PromptRetirement(deps, {
      sessions: () => this.liveSessions,
      isClosing: (session) => this.closing.has(session),
      isCurrent,
      closeToResume: (key, session) => this.closeToResume(key, session),
    });
    this.promptNotes = new PromptContextNotes(deps, {
      liveSession: (key) => this.liveSessions.get(key),
      isPromptStale: (session) => this.promptRetirement.has(session),
      hasSharedPrompt: (session) => this.sharedPrompt.has(session),
    });
    this.groupBuild = new GroupSessionBuild(deps);
    this.linkStore = new SessionLinkStore(deps, {
      setOpencodeLink: (key, sessionId) => this.links.setOpencodeLink(key, sessionId),
      runtimeOf: (session) => this.runtimeOf.get(session),
      isCurrent,
    });
    this.skills = new SessionSkills({ isCurrent });
    this.mcp = new SessionMcp(deps, {
      liveSessions: this.liveSessions,
      liveSessionCreates: this.liveSessionCreates,
      hasTurnInFlight: (key) => this.hasTurnInFlight(key),
      stopping: () => this.stopping,
    });
    this.informationalNotices = new InformationalNotices({
      notifyOwner: async (text) => (await this.deps.notifyOwner?.(text)) === true,
    });
  }

  /** The key has a live session in memory (its history is there; nothing to resume). */
  hasLiveSession(key: string): boolean {
    return this.liveSessions.get(key)?.isAlive() === true;
  }

  /**
   * Was the key's live session built with the shared prompt variant?
   * Undefined with no live session (the next one is built for its turn).
   */
  hasSharedPrompt(key: string): boolean | undefined {
    const live = this.liveSessions.get(key);
    return live?.isAlive() ? this.sharedPrompt.has(live) : undefined;
  }

  /**
   * Could a group's turn run on the owner's session `key` now, on the shared
   * prompt? For the turns waiting until it can (deferred-group-turns.ts).
   * Advice only: the turn itself is checked again where it is dispatched.
   * `never`: the live session is on a runtime that has no shared prompt.
   */
  sharedTurnReadiness(key: string): "ready" | "busy" | "never" {
    const live = this.liveSessions.get(key);
    if (!live?.isAlive() || this.sharedPrompt.has(live)) return "ready";
    if (this.runtimeOf.get(live) === "opencode") {
      return this.deps.opencode?.groups?.() === true && isDmSessionKey(key) ? "ready" : "never";
    }
    return this.variantSwitchBlocker(key, live, { interrupted: false }) === undefined ? "ready" : "busy";
  }

  /** Is a live turn currently in flight on this session? (steering target check) */
  isBusy(key: string): boolean {
    const live = this.liveSessions.get(key);
    return !!live?.isAlive() && live.isBusy();
  }

  /** Soft-stop the key's running turn (SDK interrupt); the session stays. False when nothing runs. */
  async stopTurn(key: string): Promise<boolean> {
    const live = this.liveSessions.get(key);
    return live?.isAlive() && live.isBusy() ? live.stop() : false;
  }

  /**
   * Is a turn running on this key in any phase: dispatched (still building
   * its session, or built and not yet claimed), being answered, or held by a
   * /rewind? Wider than isBusy(), which only sees the answering phase. Used to
   * refuse a model switch from the web rather than close a session under a turn.
   */
  hasTurnInFlight(key: string): boolean {
    return this.isBusy(key) || (this.dispatches.get(key)?.size ?? 0) > 0
      || this.liveSessionCreates.has(key) || this.sessionHolds.has(key);
  }

  /**
   * Background work on the key's live session that a compact reload would
   * cut: live non-ambient tasks, and a drained task whose report turn is
   * still due (bounded by TASK_REPORT_WAIT_MS). Nothing without a
   * live session.
   */
  backgroundState(key: string): BackgroundState {
    const live = this.liveSessions.get(key);
    const backgroundingInFlight = this.backgroundingInFlight.get(key) ?? 0;
    if (!live?.isAlive()) return { activeBackgroundTasks: 0, awaitingTaskReport: false, backgroundingInFlight };
    return {
      // A runtime with no background tasks has none running and no report due.
      activeBackgroundTasks: live.tasks?.activeBackgroundTaskCount() ?? 0,
      awaitingTaskReport: live.tasks?.isAwaitingTaskReportWithin(TASK_REPORT_WAIT_MS) ?? false,
      backgroundingInFlight,
    };
  }

  /**
   * The session key whose live session (or registry link) is this SDK
   * session id — what `tomo lcm` is given.
   */
  keyForSdkSession(sdkSessionId: string): string | undefined {
    for (const [key, live] of this.liveSessions) {
      // A closing (reaped) session still owns its file until its CLI exits.
      if ((live.isAlive() || this.closing.has(live)) && live.getSessionId() === sdkSessionId) return key;
    }
    for (const key of this.liveSessions.keys()) {
      if (this.deps.getSdkSessionId(key) === sdkSessionId) return key;
    }
    return undefined;
  }

  /**
   * Approve a session-file rewrite and mark the compact pending, in one
   * synchronous step (see compact-reservations.ts): refused while background
   * work runs; once approved, new background launches on the session are
   * denied until it reloads, the rewrite reports no reload pending, or the
   * reservation's TTL runs out.
   */
  reserveCompact(key: string, sdkSessionId: string): ReserveResult {
    // A reaped session's CLI may still be writing the file a rewrite would
    // rename: refused like any other "not now", and the next nudge retries.
    if (this.closingWait(key)) return { ok: false, reason: "session-closing", state: this.backgroundState(key) };
    return this.compactReservations.reserve(key, sdkSessionId, this.backgroundState(key));
  }

  /** The approved rewrite is over; see CompactReservations.finish. */
  finishCompact(key: string, reservationId: string): void {
    this.compactReservations.finish(key, reservationId);
  }

  isCompactPending(key: string): boolean {
    return this.compactReservations.isPending(key);
  }

  /** Stop one task of the key's live session (never creates one). */
  async stopTask(key: string, taskId: string): Promise<boolean> {
    const live = this.liveSessions.get(key);
    // No tasks on this runtime: nothing could be asked to stop.
    return live?.isAlive() ? (live.tasks?.stopTask(taskId) ?? false) : false;
  }

  /** Move the foreground task a tool call started to the background (never creates a session). */
  async backgroundTask(key: string, toolUseId: string): Promise<boolean> {
    // A backgrounded task would be killed by the pending compact's reload.
    if (this.compactReservations.isPending(key)) return false;
    const live = this.liveSessions.get(key);
    if (!live?.isAlive()) return false;
    // No tasks on this runtime: no foreground task to move. Before the
    // in-flight count, which exists only for a move the runtime was asked for.
    const tasks = live.tasks;
    if (!tasks) return false;
    // In flight from here until the SDK answers: a reservation arriving in
    // between is refused (backgroundState), and a successful move starts the
    // settle window that covers the lag before the SDK reports the task.
    this.backgroundingInFlight.set(key, (this.backgroundingInFlight.get(key) ?? 0) + 1);
    try {
      const moved = await tasks.backgroundTask(toolUseId);
      if (moved) this.compactReservations.noteLaunch(key);
      return moved;
    } finally {
      const left = (this.backgroundingInFlight.get(key) ?? 1) - 1;
      if (left > 0) this.backgroundingInFlight.set(key, left);
      else this.backgroundingInFlight.delete(key);
    }
  }

  /** A shell/Monitor task's output tail from the key's live session; never creates one. */
  async taskOutput(key: string, taskId: string): Promise<{ output: string; size: number } | undefined> {
    const live = this.liveSessions.get(key);
    return live?.isAlive() ? live.tasks?.getTaskOutput(taskId) : undefined;
  }

  /** A Bash tool call's full command from the key's live session (never creates one). */
  toolCommand(key: string, toolUseId: string): string | undefined {
    return this.liveSessions.get(key)?.tasks?.getToolCommand(toolUseId);
  }

  isAlive(key: string): boolean {
    return this.liveSessions.get(key)?.isAlive() ?? false;
  }

  /**
   * The skills the key's live session has loaded (web Study): `undefined`
   * when it has no live session (never creates one), null when it did not
   * answer.
   */
  async readSkills(key: string): Promise<SkillList | null | undefined> {
    const session = this.liveSessions.get(key);
    if (!session?.isAlive()) return undefined;
    // No tooling: unknown, as for a session that did not answer.
    return session.tooling?.readSkills() ?? null;
  }

  isInteractiveTurn(key: string): boolean {
    return this.liveSessions.get(key)?.isInteractiveTurn() ?? false;
  }

  /** Read-and-clear: see LiveSession.takeUndeliveredReply. False when not live. */
  takeUndeliveredReply(key: string): boolean {
    return this.liveSessions.get(key)?.takeUndeliveredReply() ?? false;
  }

  /**
   * The spawn gate's context reading: the nudger's (`lastResult`), unless the
   * SDK compacted the session since it was taken — a pre-compact number would
   * keep the gate shut on context that is gone, so that counts as unknown
   * until the next turn ends with a fresh reading.
   */
  spawnGateReading(key: string): QueryResult | null {
    const session = this.liveSessions.get(key);
    if (!session || session.compactedSinceLastResult) return null;
    return session.lastResult;
  }

  /** Last turn result for a session still in the map (context-nudge default). */
  lastResult(key: string): QueryResult | null {
    return this.liveSessions.get(key)?.lastResult ?? null;
  }

  /**
   * `abandon`: asked when a build was discarded (rewind/stale id); true makes
   * this return the dead session instead of building again — for a turn that
   * was itself stopped by the rewind.
   */
  async getOrCreateLiveSession(key: string, abandon?: () => boolean): Promise<RuntimeSession> {
    for (;;) {
      // A rewind holds this key (wait, then use the rewound conversation), or
      // a reaped session is still exiting (resume only once it is gone).
      // ONE loop, re-checking BOTH after every wake: a rewind can begin while
      // we wait on a close, and a single pass would walk past its hold.
      for (let wait = this.keyWait(key); wait; wait = this.keyWait(key)) await wait;

      // Checked on every message (not just on creation): a lone session that is
      // only ever reused would otherwise never notice a workspace change and
      // serve a stale prompt indefinitely.
      this.promptRetirement.sweep();
      // The sweep retired this key's own idle session: it is closing now,
      // so wait for its CLI to exit like any other closing entry.
      if (this.closingWait(key)) continue;

      const session = this.liveSessions.get(key);
      if (session && this.reloadDueBeforeTurn(key, session)) {
        this.consumeReloadTrigger(key, this.sdkIdOf(key, session));
        this.closeToResume(key, session);
        this.compactReservations.clear(key);
        log.info({ key }, "Session file was rewritten while the session was idle; reloading it before this turn");
        continue;
      }
      if (session && this.groupToolsChanged(key, session)) {
        this.closeToResume(key, session);
        log.info({ key }, "This group's policy changed what its session is built with (its tools); resuming its conversation with the new tool list");
        continue;
      }
      if (session?.isAlive()) { session.noteActivity(); return session; }

      const created = await (this.liveSessionCreates.get(key) ?? this.startCreate(key));
      // Built for the pre-rewind conversation and discarded by createLiveSession
      // (a rewind began or finished meanwhile): build again on the current
      // conversation — after the rewind, if it is still holding the key.
      // createLiveSession returns a dead session only when it discarded it.
      if (!created.isAlive() && !this.stopping && !abandon?.()) continue;
      return created;
    }
  }

  /** What a new session for `key` must wait on first, if anything. */
  private keyWait(key: string): Promise<void> | undefined {
    return this.sessionHolds.get(key) ?? this.closingWait(key);
  }

  /**
   * The key's map entry is a reaped session whose CLI child is still exiting:
   * resolves once it is gone (and out of the map). Undefined otherwise.
   */
  private closingWait(key: string): Promise<void> | undefined {
    const session = this.liveSessions.get(key);
    return session && !session.isAlive() ? this.closing.get(session) : undefined;
  }

  private async startCreate(key: string): Promise<RuntimeSession> {
    const create = this.createLiveSession(key);
    this.liveSessionCreates.set(key, create);
    try {
      return await create;
    } finally {
      if (this.liveSessionCreates.get(key) === create) {
        this.liveSessionCreates.delete(key);
      }
    }
  }

  /**
   * Take a key away from every turn so /rewind can fork its transcript.
   *
   * Holds the key first (no live session is created or handed out for it),
   * then interrupts whatever is running: its
   * requests reject with TurnInterruptedError, which is never retried. Waits,
   * bounded, for the session's SDK event loop to end so nothing more is
   * handled or delivered from it. The CLI child can still be appending its
   * exit-time records after that — the caller waits for the transcript itself
   * to go quiet. A session the idle reaper already closed is waited for here
   * (its child's exit, bounded) before returning.
   *
   * `release()` MUST be called (finally) — held turns are waiting on it.
   */
  async suspendForRewind(key: string, timeoutMs = REWIND_SUSPEND_TIMEOUT_MS): Promise<{ stoppedTurn: boolean; droppedMessages: number; release: () => void }> {
    if (this.stopping) throw new RewindError({ kind: "stopping" });
    if (this.sessionHolds.has(key)) throw new RewindError({ kind: "in_progress" });
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
    this.sessionHolds.set(key, hold);
    const release = () => {
      if (this.sessionHolds.get(key) === hold) {
        this.sessionHolds.delete(key);
        this.holdReleases.delete(key);
      }
      releaseHold();
    };
    this.holdReleases.set(key, release);
    try {
      // Every turn already dispatched for this key is stopped, whether or not
      // its session exists or has claimed it yet. Turns dispatched from here
      // on are untouched: they wait for the hold and run afterwards.
      this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
      const deadline = Date.now() + timeoutMs;
      const dispatched = [...(this.dispatches.get(key) ?? [])];
      for (const token of dispatched) token.interrupted = true;
      // A session still being built finishes first (bounded): createLiveSession
      // re-checks the hold before publishing and closes it, so its CLI child
      // has started exiting before the caller waits for the transcript to go
      // quiet — rather than spawning in the middle of the snapshot.
      const creating = this.liveSessionCreates.get(key);
      if (creating && !await withTimeout(creating, timeoutMs)) {
        log.warn({ key, timeoutMs }, "Rewind: a session still being built did not finish in time; continuing");
      }
      // The key's entry is a reaped session still closing: its CLI child may
      // be appending to the very transcript the rewind is about to snapshot
      // and fork. Wait for it first (bounded by IDLE_REAP_CLOSE_WAIT_MS).
      // Only the closing wait: the key's other wait is this rewind's own hold.
      const closing = this.closingWait(key);
      if (closing) await closing;
      const session = this.liveSessions.get(key);
      let stoppedTurn = dispatched.length > 0;
      let droppedMessages = 0;
      if (session) {
        const busy = session.isAlive() && session.isBusy();
        stoppedTurn ||= busy;
        droppedMessages = busy ? session.steeredRequestCount() : 0;
        this.dropSession(key, session);
        session.interrupt(new TurnInterruptedError());
        if (!await withTimeout(session.whenEventLoopDone(), Math.max(0, deadline - Date.now()))) {
          log.warn({ key, timeoutMs }, "Rewind: the stopped session's event loop did not end in time; continuing");
        }
      }
      if (stoppedTurn) log.info({ key, droppedMessages }, "Rewind stopped the running turn");
      return { stoppedTurn, droppedMessages, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  /**
   * The Claude account `key`'s conversation is bound to, while that account is
   * still configured: one removed or renamed in config no longer exists, and
   * such a conversation is adopted like an unbound one. Read when a session is
   * built, and by a forced compaction's summary call, which must run on the
   * same account. Both ask only with subscription profiles on.
   */
  boundProfile(key: string): string | undefined {
    const bound = this.profileBinding.get(key);
    if (bound && !config.auth?.profiles?.some((p) => p.name === bound)) {
      log.warn({ key, profile: bound }, "The conversation's Claude account is no longer configured; choosing another");
      return undefined;
    }
    return bound;
  }

  /**
   * FORCED COMPACTION, step 0 (agent/force-compactor.ts): take the key away
   * from every turn, synchronously. Reserves the session's one rewrite slot
   * (`reserveForced`: refused while another compact holds it) and holds the
   * key like a /rewind does: from here no live session is handed out or
   * built for it, so a queued message, a steered drain, a cron or heartbeat
   * waits and then runs on the compacted session. Null when refused (another
   * rewrite or a rewind holds the key, or shutdown began).
   */
  holdForForceCompact(key: string): ForceCompactHold | null {
    if (this.stopping || this.sessionHolds.has(key)) return null;
    const reservation = this.compactReservations.reserveForced(key);
    if (!reservation.ok) return null;
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
    this.sessionHolds.set(key, hold);
    // A session build already under way must not publish a session resuming
    // the pre-compaction file (createLiveSession re-checks the generation).
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    let released = false;
    const handle: ForceCompactHold = { key, release: () => {} };
    const release = () => {
      if (released) return;
      released = true;
      // A CLI child that outlived the close wait keeps the key held until it is gone.
      if (handle.untilExit) void handle.untilExit.then(releaseNow);
      else releaseNow();
    };
    const releaseNow = () => {
      if (this.sessionHolds.get(key) === hold) {
        this.sessionHolds.delete(key);
        this.holdReleases.delete(key);
      }
      this.compactReservations.finish(key, reservation.reservationId);
      releaseHold();
    };
    handle.release = release;
    // Shutdown releases at once: the process is exiting, the child with it.
    this.holdReleases.set(key, releaseNow);
    return handle;
  }

  /**
   * FORCED COMPACTION, step 1: with the key held, let the live session
   * finish what it is doing (a steered turn already promoted, bounded by
   * `idleTimeoutMs`, then interrupted), call `beforeClose` (the compactor
   * records the background work as interrupted there; false aborts with the
   * session untouched), then close it — which stops its background agents
   * and commands — and wait (bounded) for its CLI child to exit, so nothing
   * appends to the file the compaction is about to rewrite. Returns the SDK
   * session id to compact, or null when aborted (also when the closed CLI did
   * not exit in time: nothing is rewritten under a live writer). A key with no live session
   * goes straight to `beforeClose`.
   */
  async quiesceForForceCompact(
    hold: ForceCompactHold,
    beforeClose: () => boolean,
    idleTimeoutMs = FORCE_COMPACT_IDLE_WAIT_MS,
  ): Promise<string | null> {
    const { key } = hold;
    if (this.sessionHolds.get(key) === undefined) return null;
    const creating = this.liveSessionCreates.get(key);
    if (creating) await withTimeout(creating, REWIND_SUSPEND_TIMEOUT_MS);
    const closing = this.closingWait(key);
    if (closing) await closing;
    const session = this.liveSessions.get(key);
    const stillBusy = !!session?.isAlive() && session.isBusy() && !await withTimeout(session.waitForIdle(), idleTimeoutMs);
    // The compacted file must be the one the next session resumes: an SDK id
    // the registry has not stored yet is stored now, or nothing is rewritten.
    if (session && this.linkStore.storeLink(key, session, "differs", (err) => {
      log.error({ err, key }, "Forced compaction: the session's SDK id is not stored in the registry; not compacting");
    }) === "failed") return null;
    // Recorded while the session (and so its task set) is still intact:
    // interrupting or closing it empties the set the ledger mirrors.
    if (!beforeClose()) return null;
    if (stillBusy && session?.isAlive()) {
      log.warn({ key, idleTimeoutMs }, "Forced compaction: the running turn did not end in time; interrupting it");
      session.interrupt(new TurnInterruptedError());
    }
    const sdkSessionId = session?.getSessionId() ?? this.deps.getSdkSessionId(key) ?? null;
    this.promptNotes.forgetFull(key);
    if (session) {
      // Dropped now: the hold, not a closing entry, keeps the key until the CLI has exited.
      this.dropSession(key, session);
      if (session.isAlive()) session.close();
      if (!await withTimeout(session.whenClosed(), IDLE_REAP_CLOSE_WAIT_MS)) {
        // A CLI that is still alive can append after the rewrite's drain
        // (orphaned parents, a fresh uncapped usage anchor): fail closed.
        log.warn({ key }, "Forced compaction: the closed session's CLI did not exit in time; not rewriting its file");
        hold.untilExit = session.whenClosed();
        return null;
      }
    }
    return sdkSessionId;
  }

  private async createLiveSession(key: string): Promise<RuntimeSession> {
    let session = this.liveSessions.get(key);
    if (session?.isAlive()) return session;

    const generation = this.generations.get(key) ?? 0;
    // Select before preparing any Claude resources.
    const choice = this.deps.opencode?.enabled() ? this.deps.opencode.chooseRuntime(key) : undefined;
    if (choice?.runtime === "opencode") return this.createOpencodeSession(key, generation, choice.model);
    // Read before the first await, with the registry as the turn that asked
    // for this session left it. A turn dispatched later checks again
    // (sessionForTurn): what it needs may differ by then.
    const sharedPrompt = this.deps.promptVariant?.(key).shared === true;
    const linkedId = this.deps.getSdkSessionId(key) ?? this.links.backToClaudeLink(key);
    const firstQuotaId = this.firstQuotaRetry.get(key);
    this.firstQuotaRetry.delete(key);
    // Only this exact, newly planned first turn may reuse an unwritten id.
    // Inspect AFTER its child exits; unreadable files must fail, not be treated as missing.
    const newWithLinkedId = linkedId && firstQuotaId === linkedId
      && !lstatSync(getSdkSessionPath(linkedId, config.sdkSessionsDir), { throwIfNoEntry: false });
    const resumeId = newWithLinkedId ? undefined : linkedId;
    if (resumeId) {
      // This session reads the rewritten file: no reload is due any more.
      this.consumeReloadTrigger(key, resumeId);
      // The runtime's own record of the conversation, made loadable before
      // the awaits below (the Claude runtime: relink, then repair).
      this.runtime.prepareResume({ key, resumeId, getSessionMessages: () => this.deps.getSessionMessages(key) });
    }
    // A new conversation gets its id from us, so its link can be stored
    // when its first turn starts, not only once that turn's result is in
    // (linkAtInit).
    const plannedId = resumeId ? undefined : linkedId ?? randomUUID();
    // The selector's answer when there is one: a `provider/model` id it turned down is not handed to Claude.
    const model = choice ? choice.model : this.deps.getModelOverride(key);
    const monitor = profileMonitorForModel(model);
    if (monitor) assertSharedProfileHistory(config.auth.profiles!, config.sdkSessionsDir);
    // With the experiment off a binding is neither read nor written: a stale one
    // (left from when it was on) is not this session's business.
    const boundProfile = linkedId && monitor ? this.boundProfile(key) : undefined;
    const profile = monitor ? await requireAvailableProfile(monitor, boundProfile) : undefined;
    // Only a conversation with no known account (first run after upgrade) may be moved by the CLI without failover.
    const allowAccountSwitch = !!profile && !!resumeId && (subscriptionFailoverEnabled() || boundProfile === undefined);
    // What the CLI about to start will find in the skills folder; a later
    // change is reloaded between turns (preTurnSkills).
    const skillsAtStart = this.skills.signatureAtStart();
    const mcp = await this.mcp.prepare(key);
    // Read where the tools are: the internal server below decides from the same config.
    const groupBuilt = this.groupBuild.now(key);
    const resumeBaseline = resumeId ? await this.deps.getUsageBaseline(key, resumeId) : undefined;
    // Per-session server instance: binds the caller's session key so tool
    // handlers (e.g. send_message) can attribute cross-session sends.
    const internalMcpServer = this.deps.createInternalMcpServer(key);
    // The lines the prompt is built from, from the build itself: a second
    // read could see other files than the prompt did.
    let promptContext: PromptContextLines | undefined;
    const subsession = this.deps.subsessionContext?.(key);
    const group = this.deps.buildGroupContext(key);
    // The model the runtime's options name, for the log line below.
    let builtModel: string | undefined;
    const subagents = this.deps.subagents?.(key);
    // SYNCHRONOUS, and `session` stays this method's variable: the late-bound
    // callbacks below read it, and it is assigned from open()'s return with no
    // yield before the re-checks that follow.
    const route = profile && monitor ? { profile, monitor, rejections: 0, sent: false } : undefined;
    session = this.runtime.open({
      key,
      ...(profile ? { subscriptionProfile: profile, allowAccountSwitch } : {}),
      resumeId,
      plannedId,
      model,
      externalMcpServers: mcp.external,
      internalMcpServer,
      resumeBaseline,
      subsession,
      sharedPrompt,
      group,
      onPromptContext: (context: PromptContextLines) => { promptContext = context; },
      isOwnAudienceTurn: (agentId?: string) => this.deps.isOwnAudienceTurn(key, agentId),
      ...(this.deps.fullAccess ? { fullAccess: (agentId?: string) => this.deps.fullAccess!(key, agentId) } : {}),
      scopedCallerKey: (agentId?: string) => this.deps.scopedCallerKey(key, agentId),
      ...(this.deps.groupAccess ? { groupAccess: (groupKey: string, opts: { once: boolean; agentId?: string }) => this.deps.groupAccess!(key, groupKey, opts) } : {}),
      ...(this.deps.noteSandboxedCall ? { noteSandboxedCall: (text: string) => this.deps.noteSandboxedCall!(key, text) } : {}),
      onMcpElicitation: (request) => this.deps.handleMcpElicitation(key, request),
      // Late-bound on purpose: the options are built before the session that
      // owns the flag exists. Until it does, nothing was dropped.
      undeliveredReply: () => session?.takeUndeliveredReply() ?? false,
      backgroundLaunchDenial: () => this.compactReservations.launchDenial(key),
      // The nudger's reading (lastResult), against the threshold read per call
      // so a config reload applies at once. Late-bound like the flag above.
      spawnDenial: () => spawnDenial(this.spawnGateReading(key), config.lcm.blockSpawnAtPct, usesLcmCompact(key)),
      onCompacted: () => { if (session) session.compactedSinceLastResult = true; },
      ...(this.deps.resumeGate ? { resumeGate: (taskId: string) => this.deps.resumeGate!(key, taskId) } : {}),
      ...(this.deps.subagentFromBefore ? { subagentFromBefore: (agentId: string) => this.deps.subagentFromBefore!(key, agentId) } : {}),
      unownedTurnRequest: () => this.deps.createUnownedTurnRequest(key),
      ...(route ? { onSubscriptionLimit: (window: "five_hour" | "seven_day", resetsAt?: number) => {
        route.rejections++;
        route.monitor.reject(route.profile.name, window, resetsAt);
      } } : {}),
      onMcpAuthError: (serverName) => this.deps.refreshExternalMcpToken(serverName),
      onInit: () => { if (session) this.linkStore.linkAtInit(key, session); },
      onMcpStatus: (connections) => {
        // Only the key's current session speaks for it.
        if (session) this.mcp.observeMcpStatus(key, session, connections, "init");
      },
      onInformational: (message) => this.informationalNotices.observe(key, message),
      ...(subagents ? { subagents, onAgentStarted: (callId: string | undefined, agentId: string) => subagents.matched(callId, agentId), onToolAnswered: (callId: string, failed: boolean) => subagents.answered(callId, failed) } : {}),
      onToolResult: (toolName, content, isError, turn, call) => {
        this.deps.handleToolResult?.(key, toolName, content, isError, turn, call);
      },
      ...(this.deps.recordUsage
        ? { recordUsage: (build: () => UsageLedgerRow | undefined, onWritten: () => void) => this.deps.recordUsage?.(key, build, onWritten) }
        : {}),
      onModel: (resolved) => { builtModel = resolved; },
    });
    if (route) this.subscriptionRoutes.set(session, route);
    this.skills.loadedAtStart(session, skillsAtStart);
    const published = this.publishOrDiscard(key, session, generation, linkedId, () => {
      this.runtimeOf.set(session, "claude");
      this.mcp.published(key, session, mcp, internalMcpServer);
      if (profile) this.profileBinding.set(key, profile.name);
      if (sharedPrompt && !subsession) this.sharedPrompt.add(session);
      if (plannedId) this.linkStore.plan(session, plannedId);
      if (promptContext) this.promptNotes.rememberResumed(key, session, promptContext, { sharedPrompt, resumeId });
      this.armIdleReaper();
      this.groupBuild.record(session!, groupBuilt);
    });
    if (!published) {
      void mcp.proxies.close();
      return session;
    }
    log.info(
      {
        key,
        resume: !!resumeId,
        ...(sharedPrompt && !subsession ? { prompt: "shared" } : {}),
        model: builtModel,
      },
      "Live session created",
    );
    return session;
  }

  /**
   * Build the key's session on OpenCode (`chooseRuntime` said so: the owner's
   * own conversation, on a listed model). The same shape as the Claude branch:
   * everything asynchronous first (`prepare`: the host, the model, the
   * conversation created or found), then `open()` and the re-checks of
   * `publishOrDiscard` with no yield in between.
   *
   * NOTHING HERE FALLS BACK TO CLAUDE. A runtime that is not installed or
   * does not load, a model the host does not list, a host that does not
   * start: the build rejects and the turn fails with that message. A
   * `provider/model` id means nothing to Claude, and a turn quietly answered
   * by another model than the owner chose is worse than one that says why it
   * did not run.
   *
   * A `dm:` session has both prompts and picks one per model call; any other
   * has one. A turn that is not the session's own is refused before it
   * reaches such a session unless `runtimes.opencode.groups` is on and the
   * session is a `dm:` one (`refuseForeignTurn`).
   *
   * A CONVERSATION OPENCODE NO LONGER HAS ("No conversation found") starts a
   * new one here, once, and its id replaces the dead one in place when the
   * session is published. Not `clearSdkSessionId` as for Claude: that retires
   * the key's whole entry, and with it the Claude conversation set aside on
   * it (or, when the dead id was the one set aside, the active Claude link).
   */
  private async createOpencodeSession(key: string, generation: number, model: ModelRef): Promise<RuntimeSession> {
    const opencode = this.deps.opencode!;
    const linkedId = opencode.resumeId(key);
    // As on the Claude branch: the tool list built below follows the same config.
    const groupBuilt = this.groupBuild.now(key);
    const runtime = await opencode.runtime(key);
    let promptContext: PromptContextLines | undefined;
    const group = this.deps.buildGroupContext(key);
    const request = opencode.buildRequest(key, model, {
      onPromptContext: (context) => { promptContext = context; },
      isOwnAudienceTurn: () => this.deps.isOwnAudienceTurn(key),
      ...(this.deps.fullAccess ? { fullAccess: () => this.deps.fullAccess!(key) } : {}),
      scopedCallerKey: () => this.deps.scopedCallerKey(key),
      ...(this.deps.groupAccess ? { groupAccess: (groupKey: string, opts: { once: boolean }) => this.deps.groupAccess!(key, groupKey, opts) } : {}),
      ...(this.deps.noteSandboxedCall ? { noteSandboxedCall: (text: string) => this.deps.noteSandboxedCall!(key, text) } : {}),
      backgroundLaunchDenial: () => this.compactReservations.launchDenial(key),
      spawnDenial: () => spawnDenial(this.spawnGateReading(key), config.lcm.blockSpawnAtPct, usesLcmCompact(key)),
      ...(this.deps.resumeGate ? { resumeGate: (taskId: string) => this.deps.resumeGate!(key, taskId) } : {}),
      // The same snapshot the Claude branch hands its runtime (createLiveSession).
      ...(group ? { group } : {}),
    });
    let prepared: PreparedOpencodeSession;
    try {
      prepared = await runtime.prepare({ ...request.prepare, resumeId: linkedId });
    } catch (err) {
      if (linkedId === undefined || !errorMessage(err).includes("No conversation found")) throw err;
      if (opencode.mayStartOver?.(key, linkedId) === false) {
        log.error({ err, key, sessionId: linkedId }, "OpenCode no longer has this conversation, and it is not replaced by a new one");
        // Not "No conversation found": nothing here is retried on a new conversation.
        throw new Error(`OpenCode no longer has this conversation (${linkedId}), and it is not started over without its history.`, { cause: err });
      }
      log.warn({ err, key, sessionId: linkedId }, "OpenCode no longer has this conversation; starting a new one in its place");
      prepared = await runtime.prepare({ ...request.prepare, resumeId: undefined });
    }
    // SYNCHRONOUS from here to the end of publishOrDiscard, as on the Claude
    // branch. A prepared session that is not opened is given back.
    let session: RuntimeSession;
    try {
      session = runtime.open({
        ...request.open,
        prepared,
        onToolResult: (toolName, content, isError, turn, call) => {
          this.deps.handleToolResult?.(key, toolName, content, isError, turn, call);
        },
        ...(this.deps.recordUsage
          ? { recordUsage: (build: () => UsageLedgerRow | undefined, onWritten: () => void) => this.deps.recordUsage?.(key, build, onWritten) }
          : {}),
      });
    } catch (err) {
      prepared.discard();
      throw err;
    }
    // A session that is discarded is closed, which also takes its binding away.
    const published = this.publishOrDiscard(key, session, generation, linkedId, () => {
      this.runtimeOf.set(session, "opencode");
      if (promptContext) this.promptNotes.remember(session, promptContext);
      this.groupBuild.record(session, groupBuilt);
      this.armIdleReaper();
      // The conversation exists already (prepare made or found it), so its
      // link is stored now, not at the first turn's end.
      try {
        this.links.setOpencodeLink(key, prepared.sessionID);
        this.linkStore.setUnpersisted(key, false);
      } catch (err) {
        this.linkStore.setUnpersisted(key, true);
        log.error({ err, sessionId: prepared.sessionID, key }, "Could not persist the OpenCode session link; will retry after the next turn");
      }
    }, () => opencode.resumeId(key));
    if (!published) return session;
    log.info({ key, resume: prepared.resumed, runtime: "opencode", model: `${model.providerID}/${model.modelID}` }, "Live session created");
    return session;
  }

  /**
   * A TURN THAT IS NOT THE OWNER'S OWN NEVER RUNS ON AN OPENCODE SESSION.
   * Such a session has the owner's full prompt (private memory index, private
   * people) and no shared variant to reload as, so a turn a summoned group is
   * steering, or a mixed batch, is refused here with no model call: a steer
   * is declined (it runs as its own turn, and is refused then), anything else
   * gets SharedPromptUnavailableError, and the caller keeps the turn until the
   * session can run it (deferred-group-turns.ts), telling only the owner. `/summon` is refused
   * up front while the owner's conversation is on OpenCode, so this is the
   * backstop (a summon that was active before the model was switched in the
   * config file, a race). The tool gate bars such a turn as well
   * (`barred` in the session's binding).
   *
   * The owner's own turn while a group is summoned runs: nothing private is
   * shown to anyone but the owner, as on a Claude session that could not be
   * reloaded. Nothing for a Claude session.
   *
   * WITH `runtimes.opencode.groups` ON, a `dm:` session serves such a turn:
   * it is built with both prompts and picks one per model call, the shared
   * one and no instruction files on a turn that is not the owner's own, with
   * the gates judging each tool call for that turn (buildOpencodeRequest,
   * BARRED TURNS). Any other session (a task's) has no shared prompt, and
   * the rule above stands for it.
   */
  private foreignTurnOnOpencode(key: string, session: RuntimeSession): boolean {
    if (this.runtimeOf.get(session) !== "opencode" || this.deps.isOwnAudienceTurn(key)) return false;
    return !(this.deps.opencode?.groups?.() === true && isDmSessionKey(key));
  }

  /** See foreignTurnOnOpencode's rule above: throws for such a turn, nothing for any other. */
  private refuseForeignTurn(key: string, session: RuntimeSession, steer: boolean): void {
    if (!this.foreignTurnOnOpencode(key, session)) return;
    if (steer) throw new SteerDeclinedError();
    log.warn({ key }, "Turn refused: it is not the owner's own, and the session runs on OpenCode with the owner's full prompt");
    throw new SharedPromptUnavailableError("it runs on a model that has no prompt without the owner's private context");
  }

  /**
   * The last step of building a session, whatever runtime it is on: discard it
   * if the key moved on while it was being built, else put it in the map and
   * run `publish` (what only its runtime's branch keeps about it). Returns
   * whether it was published. SYNCHRONOUS: the caller comes here straight from
   * `open()`, with no yield in between.
   */
  private publishOrDiscard(
    key: string, session: RuntimeSession, generation: number, resumeId: string | undefined, publish: () => void,
    /** The id the key resumes now, on the session's runtime. */
    linkedId: () => string | undefined = () => this.deps.getSdkSessionId(key),
  ): boolean {
    // RE-CHECKED AFTER THE AWAIT, NOT ONLY BEFORE IT. `buildExternalMcpServers`
    // yields — it can spend real time on OAuth — and stop() may have run its
    // one-time sweep of `liveSessions` while we were in there. Publishing now
    // would put an ALIVE session into a map shutdown has already emptied and
    // will never look at again: it would outlive the sweep, keep an SDK child
    // running, and be killed at process exit with its turn's transcript
    // unflushed. Closing it here settles that turn synchronously instead, and
    // dispatchTurn turns it into a refusal.
    if (this.stopping) {
      session.close();
      log.info({ key }, "Discarding a live session that finished building after shutdown began");
      return false;
    }
    // Same for a /rewind that began while we were building: this session
    // resumes the conversation being rewound. getOrCreateLiveSession builds
    // again once the rewind is done.
    if (this.sessionHolds.has(key)) {
      session.close();
      log.info({ key }, "Discarding a live session that finished building after a rewind began");
      return false;
    }
    // ...or that began AND finished while this build was parked (it outlived
    // the rewind's wait budget), or anything else relinked the key (/new, a
    // timeout retirement): this session resumes a conversation the key no
    // longer points at.
    if ((this.generations.get(key) ?? 0) !== generation || (linkedId() ?? null) !== (resumeId ?? null)) {
      session.close();
      log.info({ key }, "Discarding a live session built for a conversation the key no longer points at");
      return false;
    }
    // A dead predecessor's connections went with it; its passSender proxies go now.
    const prev = this.liveSessions.get(key);
    if (prev) this.mcp.sessionClosed(key, prev, session);
    this.liveSessions.set(key, session);
    publish();
    return true;
  }

  /**
   * IDLE SESSIONS ARE CLOSED, NOT KEPT FOREVER. Every live session is a CLI
   * child process (plus one process per stdio MCP server), and before this a
   * group that spoke once kept its whole tree resident until the next prompt
   * change or shutdown. Closing one costs little: the next message resumes it
   * from disk, and the prompt cache is server-side, so it outlives the child
   * up to its own TTL either way.
   *
   * Only a session with NOTHING going on is closed: no turn in any phase
   * (`hasTurnInFlight`), no live task, ambient watchers included (closing
   * kills them), no task report still due, no compact waiting on its reload,
   * no explicit MCP reconnect running on it, no SDK id
   * the registry has not stored yet (`unpersistedLinks`), and no
   * prompt-stale retirement already in charge of it.
   *
   * The CLI child is still exiting after close() (and may append exit-time
   * records to the transcript), so the reaped session STAYS in the map, marked
   * closing, until the child has exited (bounded). Whatever finds it there
   * follows its usual rule for a key with a session: a message waits before
   * resuming, a /rewind waits before its snapshot, a compact reservation is
   * refused ("session-closing", retried later like any other refusal).
   */
  private armIdleReaper(): void {
    const timeoutMs = config.liveSessionIdleTimeoutMs;
    if (this.idleReapTimer || this.stopping || !timeoutMs || timeoutMs <= 0) return;
    this.idleReapTimer = setInterval(() => this.reapIdleSessions(), Math.min(IDLE_REAP_SWEEP_MS, timeoutMs));
    this.idleReapTimer.unref?.();
  }

  /** One reaper pass; public for tests. Returns the keys it closed. */
  reapIdleSessions(now = Date.now()): string[] {
    const timeoutMs = config.liveSessionIdleTimeoutMs;
    if (this.stopping || !timeoutMs || timeoutMs <= 0) return [];
    const reaped: string[] = [];
    for (const [key, session] of [...this.liveSessions]) {
      if (!session.isAlive() || this.promptRetirement.has(session)) continue;
      // The report wait is BOUNDED, as in backgroundState(): a result folded
      // into a turn that was already running never clears the flag, and an
      // unbounded check would keep such a session alive forever.
      // unpersistedLinks: the registry refused this session's id, so the live
      // session holds the only usable one until a later turn stores it.
      // Not variantSwitchBlocker: see there for how the two differ.
      if (this.hasTurnInFlight(key) || this.linkStore.isUnpersisted(key) || this.workBlocker(key, session)) {
        session.noteActivity();
        continue;
      }
      const idleMs = now - session.lastActivityAt();
      if (idleMs < timeoutMs) continue;
      this.closeUntilExit(key, session);
      reaped.push(key);
      log.info({ key, idleMinutes: Math.round(idleMs / 60_000) }, "Closed idle live session; the next message resumes it");
    }
    // "No LIVE session", not "empty map": a session that died on its own
    // stays in the map (lastResult, keyForSdkSession and createLiveSession's
    // predecessor check read it), and must not keep the timer running. The
    // next session built re-arms it.
    if (this.idleReapTimer && ![...this.liveSessions.values()].some((s) => s.isAlive())) {
      clearInterval(this.idleReapTimer);
      this.idleReapTimer = undefined;
    }
    return reaped;
  }

  /**
   * Close a session whose query timed out, like a reaped one: its entry stays
   * (closing) until the CLI child has exited, so the resume that follows does
   * not start a second child on a transcript the first may still be writing.
   * Every request the timeout rejected (the owner, merged and steered
   * messages) lands here; only the first finds the session still the key's
   * open entry. The conversation stays linked: nothing here unlinks it.
   */
  private closeTimedOut(key: string, session: RuntimeSession | undefined): void {
    if (!session) return;
    // The live session may hold the only usable id (a link the registry
    // refused after an earlier turn). Persist it before the session goes;
    // a refused write is logged and the session closes anyway.
    this.linkStore.storeLink(key, session, "owed", (err) => {
      log.error({ err, sessionId: session.getSessionId(), key }, "Could not persist the SDK session link of a session being closed");
    });
    // Only the key's current entry: a session already replaced is not closed
    // through the key (that would close its successor).
    if (this.liveSessions.get(key) === session && !this.closingWait(key)) this.closeUntilExit(key, session);
  }

  /**
   * The manager's per-session state a closed session leaves behind: its
   * prompt-stale mark, its MCP server lists, its MCP health. Every close
   * path clears it here, through one of the two strategies below (stop()
   * drops every session).
   */
  private forgetSessionState(key: string, session: RuntimeSession): void {
    this.promptRetirement.forget(session);
    this.mcp.sessionClosed(key, session);
  }

  /**
   * Close strategy DROP NOW: the entry leaves the map at once, so the key's
   * next session can start before this one's CLI child has exited. For a
   * path that holds the key itself (rewind, forced compaction), one that
   * ends the conversation (/new, a lost conversation), and shutdown. The
   * caller ends the session (close() or interrupt()).
   */
  private dropSession(key: string, session: RuntimeSession): void {
    this.liveSessions.delete(key);
    this.forgetSessionState(key, session);
  }

  /**
   * Close strategy KEEP UNTIL EXIT: close the session but keep its entry,
   * marked closing, until its CLI child has exited (bounded by
   * IDLE_REAP_CLOSE_WAIT_MS), so the session that resumes the conversation
   * does not start a second child on a transcript the first may still be
   * writing (#591). The idle reaper, a timeout, closeToResume and the
   * prompt-variant switch.
   */
  private closeUntilExit(key: string, session: RuntimeSession, switchingProfile = false): void {
    session.close();
    this.forgetSessionState(key, session);
    const release = () => {
      this.closing.delete(session);
      if (this.liveSessions.get(key) === session) this.liveSessions.delete(key);
    };
    const childExit = session.whenClosed();
    const gone = withTimeout(childExit, IDLE_REAP_CLOSE_WAIT_MS).then((exited) => {
      if (!exited && switchingProfile) {
        // Do not let a second account open the transcript beside a CLI that
        // can still append. Refuse waiting turns; the real exit releases the key.
        void childExit.then(release, release);
        throw new Error(ownerT("usage")("routeBusy"));
      }
      if (!exited) log.warn({ key, timeoutMs: IDLE_REAP_CLOSE_WAIT_MS }, "Closed session's CLI did not exit in time; resuming anyway");
      release();
    });
    if (switchingProfile) void gone.catch(() => {}); // a caller may have stopped waiting
    this.closing.set(session, gone);
  }

  /**
   * Close the key's session for one that resumes its conversation (a model
   * switch, the retry after a session error): like a timed-out one, its id is
   * stored first if the registry still lacks it, and the next session waits
   * for its CLI to exit. `session`: only if it is still the key's open entry.
   * Another request's retry may already have replaced it, and after /new its
   * id must not be linked again.
   */
  closeToResume(key: string, session = this.liveSessions.get(key)): void {
    if (session && this.liveSessions.get(key) === session && !this.closingWait(key)) this.closeTimedOut(key, session);
  }

  /**
   * /new: close the key's session and end every turn already dispatched for
   * the key, as a /rewind does. None of them is retried: the retry would run
   * the old conversation's message in the new one.
   */
  closeForNewSession(key: string): void {
    this.links.discardUnwrittenSwitch(key);
    for (const token of this.dispatches.get(key) ?? []) token.interrupted = true;
    if (!this.closingWait(key)) this.liveSessions.get(key)?.interrupt(new TurnInterruptedError("Turn stopped by /new."));
    this.closeLiveSession(key);
  }

  /** Close the key's session and drop it at once (/new, a stopped task). */
  closeLiveSession(key: string): void {
    const session = this.liveSessions.get(key);
    // Already closing (reaped): its own exit removes it, and until then it
    // must stay where the key's next session will look for it.
    if (session && this.closingWait(key)) return;
    if (session) {
      session.close();
      this.dropSession(key, session);
    }
  }

  /**
   * Run one turn, with the retry and shutdown policy below. Registered in
   * `inFlightTurns` for its whole life so `stop()` can wait for it to finish
   * flushing before the daemon exits.
   */
  async runWithRetry(req: RunWithRetryRequest): Promise<string> {
    // ADMISSION CLOSES WITH stop(). Not a formality: `Agent.stop()` stops the
    // CHANNELS only after this manager finishes, so inbound messages keep
    // arriving throughout shutdown. Without this gate they built a brand-new
    // LiveSession — a live SDK child — after stop() had already swept the map,
    // and that session was invisible to the sweep that just ran. It would ship
    // blocks to the owner and then die at process exit with its deferred block
    // transcript unflushed: exactly the hole the previous commit closed for
    // pre-existing sessions, reopened for late ones.
    // EVERY EXIT FROM A TURN SIGNALS COMPLETION, which is why this is a
    // `finally` around the whole dispatch rather than a call inside
    // `recordTurnCompletion`. That hook only runs on the two paths that end
    // with a usable response; a turn can also leave via a shutdown refusal, a
    // session closed during shutdown, a query
    // timeout, or an unrecoverable session error — and a deferred restart
    // waiting on the end of the turn must not be stranded by whichever exit
    // the turn happened to take.
    let merged = false;
    try {
      if (this.stopping) return this.refuseForShutdown(req, "admitted after stop()");

      const turn = this.dispatchTurn(req);
      this.inFlightTurns.add(turn);
      try {
        const response = await turn;
        // A steered message that MERGED into a running turn is the one exit
        // that is not a turn ending: the owning turn is still going, and
        // firing the signal here would let a restart claim its request and
        // kill it mid-flight. The owner's own exit reports for both.
        merged = req.steer === true && response === STEER_MERGED;
        return response;
      } catch (err) {
        // Not a turn ending either: it never started, and is re-queued.
        if (err instanceof SteerDeclinedError) merged = true;
        throw err;
      } finally {
        this.inFlightTurns.delete(turn);
      }
    } finally {
      if (!merged) this.deps.handleTurnComplete?.(req.key);
    }
  }

  /**
   * Decline a turn shutdown will never process, without losing anything it
   * managed to deliver first.
   *
   * The flush is not theatre even though a refused turn has usually shipped
   * nothing: `refuseForShutdown` is also the landing point for a turn that was
   * admitted before stop() and only got as far as session construction, and
   * the sink is the one thing that knows whether a block escaped. Flushing an
   * empty sink is a no-op; not flushing a non-empty one loses the record of a
   * message the owner is already holding.
   */
  private refuseForShutdown(req: RunWithRetryRequest, reason: string): string {
    const recorded = req.flushOnShutdown?.() ?? false;
    log.info(
      { key: req.key, reason, flushedBlocks: recorded },
      "Turn refused during shutdown; it was never processed",
    );
    return SHUTDOWN_NOT_PROCESSED;
  }

  /** A turn whose session shutdown closed under it. */
  private cutShortByShutdown(req: RunWithRetryRequest): string {
    // FLUSH BEFORE CONVERTING, NOT AFTER — there is no after. Resolving
    // with NO_REPLY makes this a SUCCESSFUL turn as far as TurnRunner is
    // concerned, so its rejection path (which is what normally flushes a
    // turn's per-block transcript slots) never runs, and its success path
    // records the joined response — this fabricated "NO_REPLY" — as the
    // turn's outcome. A block already on the owner's phone would be
    // replaced in the transcript by an assertion that the turn was silent.
    // So the sink writes what it delivered first; the sink also tells
    // TurnRunner it has recorded, which suppresses the NO_REPLY entry.
    const recorded = req.flushOnShutdown?.() ?? false;
    req.onShutdownInterrupted?.();
    log.info(
      { key: req.key, flushedBlocks: recorded },
      "Session closed during shutdown; preserving SDK session link",
    );
    return "NO_REPLY";
  }

  private async dispatchTurn(req: RunWithRetryRequest): Promise<string> {
    const token = { interrupted: false };
    let tokens = this.dispatches.get(req.key);
    if (!tokens) this.dispatches.set(req.key, tokens = new Set());
    tokens.add(token);
    const endHandoffTurn = this.links.beginTurn(req);
    try {
      return await this.dispatchTurnOnce(req, token);
    } catch (err) {
      // Only suspendForRewind and closeForNewSession mark the token: a forced compaction's
      // interrupt raises the same error, and is not the owner's stop.
      if (token.interrupted && err instanceof TurnInterruptedError) req.onRewound?.();
      throw err;
    } finally {
      endHandoffTurn?.();
      tokens.delete(token);
      if (tokens.size === 0 && this.dispatches.get(req.key) === tokens) this.dispatches.delete(req.key);
    }
  }

  private async dispatchTurnOnce(req: RunWithRetryRequest, token: { interrupted: boolean }): Promise<string> {
    const { key, prompt, images, documents, steer = false, steerAudience, onBlockAbandoned, hasShipped, origin, silentDelivery } = req;
    // onBlockRetract's `seq` indexes the sink's onBlock calls for the whole
    // request, but a retry's session counts its own from zero. Counted here
    // so the retry's are shifted past the first attempt's (blocks it handed
    // over and the sink filtered, so nothing shipped and the retry was allowed).
    let blockCalls = 0;
    const onBlock = req.onBlock && (async (block: string, outgoing?: string): Promise<void> => {
      blockCalls++;
      await req.onBlock!(block, outgoing);
    });
    const onBlockRetract = req.onBlockRetract;

    // Did the SDK take the prompt, in any attempt?
    let handedOff = false;
    const onPromptHandedOff = () => {
      handedOff = true;
      if (req.transcriptSeqs) this.links.promptHandedOff(key, req.transcriptSeqs);
      req.onPromptHandedOff?.();
    };

    let session: RuntimeSession | undefined;
    let profileRechecks = 0;
    let rejectionsAtSend = 0;
    let firstPlannedId: string | undefined;
    try {
      for (;;) {
        session = await this.sessionForTurn(key, steer, token);
        // Stopped by /rewind while it was still getting its session.
        if (token.interrupted) throw new TurnInterruptedError();
        // The session was built while we were parked in buildExternalMcpServers
        // and shutdown began in the meantime, so createLiveSession closed it
        // rather than publishing it (see there). Refuse rather than call send()
        // on it: the "Session is closed" that would come back is
        // indistinguishable from a session that ran and died mid-turn, and would
        // record this never-processed prompt as a silent turn.
        if (this.stopping && !session.isAlive()) {
          return this.refuseForShutdown(req, "session built after stop() began");
        }
        // A steer joins a turn already running; a fresh turn first settles MCP.
        if (!steer && session.isAlive() && !session.isBusy()) {
          await this.mcp.beforeTurn(key, session);
          await this.skills.preTurn(key, session);
        }
        if (token.interrupted) throw new TurnInterruptedError();
        // Both checked again with NO await before the prompt is handed over: a
        // compact may have rewritten the file, and a group's turn may have
        // registered on the key, during the waits above.
        // With the two below: checked with no await before the prompt is handed over.
        this.refuseForeignTurn(key, session, steer);
        if (steer && this.deps.refusesSteer?.(key)) throw new SteerDeclinedError();
        const route = this.subscriptionRoutes.get(session);
        // Re-checked at most twice: a busy session that cannot switch right now must not spin here.
        if (route && profileRechecks < 2 && route.monitor.choose(route.profile.name, subscriptionFailoverEnabled())?.name !== route.profile.name) {
          profileRechecks++;
          if (steer) throw new SteerDeclinedError();
          continue;
        }
        if (this.reloadDueBeforeTurn(key, session)) continue; // getOrCreateLiveSession reloads it
        if (!this.lacksRequiredSharedPrompt(key, session)) break;
        if (steer) throw new SteerDeclinedError();
      }
      const bound = this.subscriptionRoutes.get(session);
      if (bound) {
        rejectionsAtSend = bound.rejections;
        if (!bound.sent) firstPlannedId = this.linkStore.plannedId(session);
        bound.sent = true;
      }
      const sessionPrompt = this.links.handoffPrompt(req, session, this.promptNotes.promptFor(key, req.contextNote, session, prompt));
      return await this.runTurnOnSession(key, session, steer, () => (steer
        ? session!.steer({ text: sessionPrompt, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, audience: steerAudience, join: {
          replyContext: req.replyContext, onJoined: req.onJoined, onHandedOff: req.onHandedOff,
          onPromptHandedOff,
          canJoin: () => this.deps.isOwnAudienceTurn(key) } })
        : session!.send({ text: sessionPrompt, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, silentDelivery, replyContext: req.replyContext, onPromptHandedOff })));
    } catch (err) {
      // Declined before injection: nothing ran. The caller re-queues it.
      if (err instanceof SteerDeclinedError) throw err;
      // Stopped on purpose by /rewind. Never retried: the turn may already
      // have run tools, and re-running it from the top would repeat them.
      // Whatever it failed with (a "Session is closed" from a send that had
      // not yet claimed the session included), it ends as interrupted.
      if (err instanceof TurnInterruptedError) throw err;
      if (token.interrupted) throw new TurnInterruptedError();
      // Refused before anything reached the model. The caller answers it.
      if (err instanceof SharedPromptUnavailableError) throw err;
      // A turn the CLI ended on an error result is NOT a session error:
      // runTurnOnSession already recorded it; let it through to TurnRunner's
      // error policy untouched. Never retried — the conversation is intact,
      // and a re-run would re-send any blocks that already shipped.
      // One exception: a resume that can't find its conversation. Current SDKs
      // report it as a zero-turn error result instead of throwing, so nothing
      // ran and the reset-and-retry below must still fire (see isResumeMissing).
      const route = session && this.subscriptionRoutes.get(session);
      const emptyLimitError = !steer && err instanceof SdkResultError && err.apiError?.kind === "rate_limit" && err.apiError.nothingRan;
      if (route && emptyLimitError && route.rejections === rejectionsAtSend && subscriptionFailoverEnabled()) {
        // Some CLI failures end before a rate_limit_event arrives. A generic
        // 429 alone is not enough: ask for this account's actual windows.
        await route.monitor.refresh();
      }
      const alternative = emptyLimitError && route?.monitor.choose(route.profile.name, subscriptionFailoverEnabled());
      const quotaRetry = route && alternative && alternative.name !== route.profile.name
        && route.monitor.rows().some((row) => row.profile.name === route.profile.name && row.state === "exhausted");
      if (err instanceof SdkResultError && !err.isResumeMissing && !quotaRetry) throw err;

      // A missing-conversation result reaches here only with every error saying
      // so (isResumeMissing); give it the phrase the retry path matches on.
      const errMsg = err instanceof SdkResultError && err.isResumeMissing ? "No conversation found" : err instanceof Error ? err.message : "";

      if (this.stopping && errMsg.includes("closed")) {
        return this.cutShortByShutdown(req);
      }

      if (errMsg.includes(QUERY_TIMEOUT_ERROR_PREFIX)) {
        // KEEP THE CONVERSATION. Closing the live session kills the SDK child,
        // so nothing stale keeps running; the transcript and its link stay,
        // and the next turn (a task report, a message, a wake) resumes it.
        // Retiring it here is what turned one slow turn into a sub-session
        // that "could not find its conversation" and gave up (s58, s62), and
        // started a chat over on a blank session. Repeats are bounded where
        // turns start: a sub-session pauses after MAX_FAIL_STREAK failed turns
        // in a row, and a chat runs a turn only when something arrives for it.
        log.warn({ err, key }, "Query timed out; closed the live session, the conversation stays linked and resumes on the next turn");
        this.closeTimedOut(key, session);
        throw err;
      }

      // Session error — reset and retry once
      if (quotaRetry || isRecoverableSessionError(errMsg)) {
        // Shutdown closes live sessions while turns may still be in flight
        // (e.g. the agent restarting itself via Bash). That "Session is
        // closed" is not corruption — resetting here is what used to unlink
        // the resume id and silently start the user over on a blank session.
        if (this.stopping) throw err;

        // NO RETRY ONCE ANYTHING HAS SHIPPED.
        //
        // Under end-of-turn delivery a retry was free: nothing had left the
        // machine, so re-running the prompt could only produce the one message
        // the owner ever saw. Per-block delivery breaks that. If block A
        // reached the phone and the SDK child then died, resuming the same
        // prompt regenerates the turn from the top — and the model, asked the
        // same question again, says A again. The owner gets A twice.
        //
        // The alternative considered was a fresh sink that skips the first N
        // blocks by index. Rejected: it is not sound. The retry is a NEW
        // sampling of a resumed conversation, not a replay — it can produce
        // different text, in a different order, in a different number of
        // blocks. Skipping by index would silently swallow genuinely new
        // content when the retry says less, and would still re-send A when the
        // retry reorders. Index equality is not identity.
        //
        // So we refuse instead, and surface the failure. This cannot
        // double-send by construction, which is the property that matters: the
        // owner already has A, and an error note telling him the turn died is
        // strictly better than a second copy of A with no way to tell which is
        // real. Turns that have shipped nothing — every housekeeping turn with
        // suppressDelivery, and every turn that fails while the child is still
        // starting or resuming, which is where these errors overwhelmingly
        // occur — still retry exactly as before.
        if (hasShipped?.()) {
          log.warn(
            { err, key },
            "Session error after a block already shipped; refusing to retry (a retry would re-send delivered blocks)",
          );
          throw err;
        }

        log.warn({ err, key }, quotaRetry ? "Subscription exhausted before any work; retrying on the available profile" : "Session error, resetting and retrying");
        // Only a true resume failure invalidates the persisted SDK session
        // id. "Session is closed"-style errors just mean the child process
        // went away; the JSONL history is intact and MUST be kept so the
        // retry resumes it instead of discarding the conversation.
        if (errMsg.includes("No conversation found") && !this.links.keepsLinkOnMissingConversation(key)) {
          this.closeLiveSession(key);
          this.links.clearLinkKeepingOpencode(key);
        } else if (session && !quotaRetry) {
          this.closeToResume(key, session);
        }

        const retrySession = route
          ? await this.sessionForTurn(key, false, token, quotaRetry && session ? { session, firstPlannedId } : undefined)
          : await this.getOrCreateLiveSession(key, () => token.interrupted);
        // Stopped by /rewind, or by shutdown, while it was getting its session.
        if (token.interrupted) throw new TurnInterruptedError();
        if (this.stopping) {
          // Nothing ran if the SDK never took the prompt; otherwise it was cut short.
          return handedOff ? this.cutShortByShutdown(req) : this.refuseForShutdown(req, "retry session built after stop() began");
        }
        // Built just now for this turn, so it has the variant the turn needs;
        // one somebody else built meanwhile may not. Never the full prompt
        // for a group's turn: no retry then. The ORIGINAL error, not a
        // refusal: the first attempt may already have reached the model, and
        // a refusal says nothing ran (and would queue its messages again).
        if (quotaRetry) {
          const retryRoute = this.subscriptionRoutes.get(retrySession);
          if (!retryRoute || retryRoute.profile.name === route.profile.name
            || retryRoute.monitor.choose(retryRoute.profile.name, subscriptionFailoverEnabled())?.name !== retryRoute.profile.name) throw err;
        }
        if (this.lacksRequiredSharedPrompt(key, retrySession) || this.foreignTurnOnOpencode(key, retrySession)) {
          log.warn({ key }, "Not retrying a group's turn: the replacement session has the full prompt");
          throw err;
        }
        // Safe to reuse the same sink: the guard above proved it has shipped
        // nothing, so this retry is the first and only delivery of the turn.
        // Same bookkeeping as the first attempt — a retry that ends on an SDK
        // error result still ran, and its (new) session id must be kept.
        const retryPrompt = this.links.handoffPrompt(req, retrySession, this.promptNotes.promptFor(key, req.contextNote, retrySession, prompt));
        const earlierCalls = blockCalls;
        const retryRetract = onBlockRetract && ((block: string, outgoing: string, seq: number) => onBlockRetract(block, outgoing, seq + earlierCalls));
        try {
          return await this.runTurnOnSession(key, retrySession, false, () =>
            retrySession.send({ text: retryPrompt, images, documents, onBlock, onBlockAbandoned, onBlockRetract: retryRetract, origin, silentDelivery, replyContext: req.replyContext, onPromptHandedOff }));
        } catch (retryErr) {
          // Ended as a first attempt would be: by /rewind, by shutdown, or by
          // its own timeout (closed the same way, so the turn after it waits
          // for this child too).
          if (token.interrupted) throw new TurnInterruptedError();
          if (this.stopping && retryErr instanceof Error && !(retryErr instanceof SdkResultError) && retryErr.message.includes("closed")) {
            return handedOff ? this.cutShortByShutdown(req) : this.refuseForShutdown(req, "retry session closed before it took the prompt");
          }
          if (retryErr instanceof Error && retryErr.message.includes(QUERY_TIMEOUT_ERROR_PREFIX)) {
            log.warn({ err: retryErr, key }, "Retried query timed out; closed the live session, the conversation stays linked");
            this.closeTimedOut(key, retrySession);
          }
          throw retryErr;
        }
      }

      throw err;
    }
  }

  /** A live session with the full prompt, on a key whose turn in flight may only run on the shared one. */
  private lacksRequiredSharedPrompt(key: string, session: RuntimeSession): boolean {
    if (!this.deps.promptVariant || !session.isAlive() || this.sharedPrompt.has(session)) return false;
    // An OpenCode session picks its prompt per model call: there is nothing
    // to reload it as (sessionForTurn). Whether the turn may run on it is
    // `refuseForeignTurn`'s, checked just before this.
    if (this.runtimeOf.get(session) === "opencode") return false;
    const need = this.deps.promptVariant(key);
    return need.shared && need.required;
  }

  /**
   * The live session a turn runs on, built with the prompt variant the turn
   * needs (`deps.promptVariant`, read here: at dispatch, not when the message
   * was queued — a summon or a second audience can arrive in between).
   *
   * A dm: session has two variants, and a live session keeps the one it was
   * built with. When that is not the one this turn needs, the session is
   * closed and resumed from disk as the other — but only when it can be
   * closed without cutting anything (`variantSwitchBlocker`, the idle
   * reaper's conditions). NOT `retireWhenIdle`: that waits for the queue to
   * empty, and the turn waiting here would run on the old prompt first.
   *
   * When it cannot be closed right now:
   * - the owner's own turn (`required` false) runs on the live session as it
   *   is. Nothing private is shown to anyone but the owner.
   * - a turn a group is steering waits, up to PROMPT_VARIANT_SWITCH_WAIT_MS,
   *   and is then refused (SharedPromptUnavailableError; the caller keeps it
   *   for later, deferred-group-turns.ts). Background work is
   *   never stopped to make room for it.
   * - a steer is never the one to close a session: it would cut the turn it
   *   meant to join. One that must have the shared prompt is declined
   *   (SteerDeclinedError: back to the queue as its own turn); any other joins.
   */
  private async sessionForTurn(
    key: string, steer: boolean, token: { interrupted: boolean }, retry?: { session: RuntimeSession; firstPlannedId?: string },
  ): Promise<RuntimeSession> {
    let deadline: number | undefined;
    for (;;) {
      const session = await this.getOrCreateLiveSession(key, () => token.interrupted);
      // A dead session (discarded by a rewind or by shutdown) and a turn a
      // rewind stopped are the caller's to end. NOT `stopping` with a live
      // session: the caller comes back here for as long as a group's turn has
      // the full prompt, and handing that session back unchanged would spin.
      if (token.interrupted || !session.isAlive()) return session;
      const route = this.subscriptionRoutes.get(session);
      if (route) {
        // Stays on the conversation's own account unless it is exhausted and failover is on.
        const next = await requireAvailableProfile(route.monitor, route.profile.name);
        if (token.interrupted || !session.isAlive()) return session;
        if (next.name !== route.profile.name) {
          if (steer) throw new SteerDeclinedError();
          // Reuse the same barriers as a prompt switch: do not kill background
          // work, race a compact, or lose an SDK id that failed to persist.
          // A busy session just stays where it is: its turn runs on the current account
          // (and reports the limit if it is really full). A turn never fails to switch.
          const blocker = this.variantSwitchBlocker(key, session, token);
          if (blocker) return session;
          if (session === retry?.session && retry.firstPlannedId && this.deps.getSdkSessionId(key) === retry.firstPlannedId) {
            this.firstQuotaRetry.set(key, retry.firstPlannedId);
          }
          this.closeUntilExit(key, session, true);
          log.info({ key, from: route.profile.name, to: next.name }, "Resuming the conversation with the available Claude subscription");
          continue;
        }
      }
      if (!this.deps.promptVariant) return session;
      // One prompt only on OpenCode: nothing to reload it as, and closing it
      // to try would never end. Whether this turn may run on it at all is
      // decided where the prompt is handed over (refuseForeignTurn).
      if (this.runtimeOf.get(session) === "opencode") return session;
      const need = this.deps.promptVariant(key);
      if (need.shared === this.sharedPrompt.has(session)) return session;
      const mustSwitch = need.shared && need.required;
      if (steer) {
        if (mustSwitch) throw new SteerDeclinedError();
        return session;
      }
      const blocker = this.variantSwitchBlocker(key, session, token);
      if (!blocker) {
        log.info({ key, to: need.shared ? "shared" : "full" }, "Reloading the live session with the other prompt variant for this turn");
        if (need.shared) this.promptNotes.keepFull(key, session);
        this.closeUntilExit(key, session);
        continue;
      }
      if (!mustSwitch) {
        log.info({ key, wanted: need.shared ? "shared" : "full", blocker }, "Live session cannot be reloaded right now; the owner's turn runs on the prompt variant it has");
        return session;
      }
      deadline ??= Date.now() + PROMPT_VARIANT_SWITCH_WAIT_MS;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        log.warn({ key, blocker }, "Live session could not be reloaded with the shared prompt in time; refusing the group's turn");
        throw new SharedPromptUnavailableError(blocker);
      }
      const wait = Math.min(remaining, PROMPT_VARIANT_SWITCH_POLL_MS);
      if (session.isBusy()) await withTimeout(session.waitForIdle(), wait);
      else await new Promise<void>((resolve) => { setTimeout(resolve, wait); });
    }
  }

  private sdkIdOf(key: string, session: RuntimeSession): string | null {
    return session.getSessionId() ?? this.deps.getSdkSessionId(key) ?? null;
  }

  /**
   * Was the file of this IDLE session rewritten since it was loaded (a
   * compact, rollup or prune run from another session or a terminal)? The
   * reload otherwise waits for the end of a turn, and that turn would run on
   * the pre-compact context: "Prompt is too long" again, and its records
   * parented on uuids the compact removed (#665). A busy session is left to
   * the end of its turn (recordTurnCompletion).
   */
  private reloadDueBeforeTurn(key: string, session: RuntimeSession): boolean {
    if (this.stopping || this.liveSessions.get(key) !== session || !session.isAlive() || session.isBusy()) return false;
    const sid = this.sdkIdOf(key, session);
    return !!sid && existsSync(getCompactTriggerPath(sid, config.sdkSessionsDir));
  }

  /** An idle group session was built with the sub-session tools and its policy no longer gives them, or the other way round. */
  private groupToolsChanged(key: string, session: RuntimeSession): boolean {
    if (this.stopping || this.liveSessions.get(key) !== session || !session.isAlive() || session.isBusy()) return false;
    return this.groupBuild.changed(key, session);
  }

  /** Take the reload trigger a rewrite left for `sid`, with what a compact means for the key. True if there was one. */
  private consumeReloadTrigger(key: string, sid: string | null): boolean {
    if (!sid) return false;
    if (pendingTriggerIsCompact(sid, config.sdkSessionsDir)) this.deps.onCompacted?.(key);
    if (!checkAndClearCompactTrigger(sid, config.sdkSessionsDir)) return false;
    this.promptNotes.forgetFull(key);
    return true;
  }

  /**
   * Why the key's live session cannot be closed and resumed right now, or
   * undefined when it can. The idle reaper's conditions (reapIdleSessions),
   * minus idleness itself and counting every dispatch but the asking one.
   *
   * NOT the reaper's check, though they share `workBlocker`. The reaper
   * counts every dispatch and session build (`hasTurnInFlight`), this one
   * every dispatch but its own turn's; this one names a rewind or compaction
   * hold, which the reaper sees through `hasTurnInFlight`; and on an id the
   * registry lacks the reaper waits (`unpersistedLinks` only), while this
   * one stores it now (also when the registry holds another id) and is
   * blocked only if that write fails.
   */
  private variantSwitchBlocker(key: string, session: RuntimeSession, own: { interrupted: boolean }): string | undefined {
    if (session.isBusy()) return "a turn is running";
    // No prompt-stale check: only a dm: session switches variants, and it is
    // compacted by LCM, so the identity sweep never retires it.
    for (const other of this.dispatches.get(key) ?? []) if (other !== own) return "another turn is starting";
    if (this.sessionHolds.has(key)) return "a rewind or compaction holds the session";
    const work = this.workBlocker(key, session);
    if (work) return work;
    // The next session resumes from the registry's id: it must be this one's.
    if (this.linkStore.storeLink(key, session, "differs", (err) => {
      this.linkStore.setUnpersisted(key, true);
      log.error({ err, key }, "The session's SDK id is not stored in the registry; not reloading it for a prompt variant");
    }) === "failed") return "its SDK session id is not stored yet";
    return undefined;
  }

  /**
   * Work on the key's session that closing it would cut, the part the idle
   * reaper and the prompt-variant switch both check: an explicit MCP
   * reconnect, a live task (ambient watchers included), a task report still
   * due (bounded: a result folded into a running turn never clears the
   * flag), a task moving to the background, a compact waiting on its reload.
   */
  private workBlocker(key: string, session: RuntimeSession): string | undefined {
    if (this.mcp.isReconnecting(key)) return "an MCP reconnect is running";
    // A runtime with no background tasks has none to cut and no report due.
    if (session.tasks?.hasAnyLiveTasks()) return "background tasks are running";
    if (session.tasks?.isAwaitingTaskReportWithin(TASK_REPORT_WAIT_MS)) return "a background task's report is due";
    if ((this.backgroundingInFlight.get(key) ?? 0) > 0) return "a task is moving to the background";
    if (this.isCompactPending(key)) return "a compact is waiting on its reload";
    return undefined;
  }

  /**
   * Run one attempt of a turn on a session and do its completion bookkeeping
   * on EVERY outcome that means the turn happened: a response, or an SDK
   * error result (budget, an execution or API error — the session
   * is intact, the turn is over, and its session id and stats must be kept,
   * a first turn that fails included, or it could never be resumed). A
   * steered message that merged into another request's turn records nothing;
   * that turn's owner does the bookkeeping. Every other rejection is a
   * session error and propagates untouched for the caller's retry logic.
   */
  private async runTurnOnSession(
    key: string,
    session: RuntimeSession,
    steer: boolean,
    attempt: () => Promise<string>,
  ): Promise<string> {
    let response: string;
    try {
      response = await attempt();
    } catch (err) {
      // A failed resume ran nothing and is about to be retried: recording it
      // would count one turn twice and persist nothing useful.
      if (err instanceof SdkResultError && !err.isResumeMissing) {
        // The CLI refused the turn for size (often locally, with no API call):
        // the session cannot run another one, at any usage reading. Any other
        // error result is told as such: neither may pass for a normal end.
        const overflow = isContextOverflowError(err.message) || err.errors.some(isContextOverflowError);
        this.recordTurnCompletion(key, session, overflow ? "prompt-too-long" : "turn-failed");
      }
      throw err;
    }
    if (steer && response === STEER_MERGED) return response;
    this.recordTurnCompletion(key, session);
    return response;
  }

  /**
   * Post-turn bookkeeping shared by runWithRetry's first attempt and its
   * session-error retry: capture a new SDK session id, persist stats,
   * reload after an external compact, and run the context-pressure check.
   */
  private recordTurnCompletion(key: string, session: RuntimeSession, outcome: "threshold" | "prompt-too-long" | "turn-failed" = "threshold"): void {
    // Capture session ID if new — or if an earlier capture could not be
    // persisted. The registry may refuse a link change while its file is
    // unreadable (SessionRegistryReadError); by the time we are here the model
    // has already answered, so that must not fail the turn. Remember the key
    // and try again after the next turn; until then the live session keeps
    // working and only the durable link is missing.
    const sid = session.getSessionId();
    const retry = this.linkStore.isUnpersisted(key);
    const link = this.linkStore.storeLink(key, session, "owed", (err) => {
      this.linkStore.setUnpersisted(key, true);
      log.error({ err, sessionId: sid, key }, "Could not persist the SDK session link; will retry after the next turn");
    });
    if (link === "stored") log.info({ sessionId: sid, key }, retry ? "Session ID persisted on retry" : "Session ID captured");

    // Save stats
    if (session.lastResult) {
      this.deps.updateStats(key, session.lastResult);
    }

    // If compact happened during this turn, reload the session on next
    // turn. With steering, a promoted steered turn may already be running
    // on this session — closing now would kill it, so defer the reload
    // until the session is truly idle.
    if (this.consumeReloadTrigger(key, sid ?? null)) {
      // The trigger is consumed now; keep background launches denied until
      // the close below has actually happened.
      this.compactReservations.holdForReload(key);
      // The rollup paths refuse while background tasks run and deny new
      // launches until this reload (compact-reservations.ts), so this only
      // fires for a rewrite that bypassed the gate (e.g. --no-daemon-check).
      // The reload still has to happen now: the in-memory
      // session holds the pre-compact chain, and any turn it runs would
      // append events parented on uuids the compact removed.
      if (session.tasks?.hasActiveBackgroundTasks()) {
        log.warn({ key }, "Compact reload closes a session with background tasks still running");
      }
      if (session.isBusy()) {
        void session.waitForIdle().then(() => {
          if (this.liveSessions.get(key) === session) {
            this.closeToResume(key, session);
            log.info({ key }, "Session reloaded after compact (deferred past steered turn)");
          }
          this.compactReservations.clear(key);
        });
      } else {
        // Closed like any session that is resumed: the next one waits for
        // this CLI to exit before it reads (and may re-link) the file.
        this.closeToResume(key, session);
        this.compactReservations.clear(key);
        log.info({ key }, "Session reloaded after compact");
      }
      // Skip the context-pressure check for this turn: the compact/prune
      // rewrote the file mid-turn, but this turn's QueryResult was measured
      // against the OLD in-memory context, so its usage reading is stale-high.
      // Deciding on it would falsely escalate the nudge ladder (e.g. queue a
      // daily rollup right after a prune that already freed enough space).
      // Staleness only ever reads high, so skipping can't miss a legitimate
      // latch reset either — the next turn runs on the reloaded session and
      // provides a fresh reading for both escalation and reset.
      return;
    }

    // Both checks below drive Tomo's compaction of the Claude SDK's own file.
    // A session on OpenCode has its own (its overflow is recovered inside the
    // turn, runtime/opencode/session.ts).
    if (this.runtimeOf.get(session) === "opencode") {
      this.deps.opencode?.afterTurn?.(key, session.lastResult);
      return;
    }

    // Past lcm.forceCompactAtPct the harness compacts the session itself;
    // the nudge would only ask a model that has no room left.
    if (this.deps.onContextOverflow?.(key, session.lastResult, outcome)) return;

    // Fire-and-forget context-pressure check — don't block the current
    // reply on the nudge. Pass this turn's result explicitly.
    this.deps.maybeNudgeCompact(key, session.lastResult);
  }

  /**
   * Close every live session for shutdown; retries are disabled from here on.
   *
   * Awaited, because closing a session is only half of shutting a turn down:
   * the turn still has to observe its rejection and flush what it delivered
   * into the transcript. Exiting the process before that resolves loses the
   * record of messages the owner is already holding.
   */
  async stop(): Promise<void> {
    // `stopping` is set synchronously, before ANY await: it is the admission
    // gate from here on (runWithRetry), the don't-publish flag for a session
    // still under construction (createLiveSession) and the refusal gate for
    // new hot-mounts — so nothing may be added behind this one-time sweep,
    // even though the hot-mount drain below yields before the sessions are
    // closed.
    this.stopping = true;
    this.compactReservations.dispose();
    if (this.idleReapTimer) { clearInterval(this.idleReapTimer); this.idleReapTimer = undefined; }

    // NO HOLD OUTLIVES SHUTDOWN. The Agent awaits (bounded) and aborts any
    // rewind before calling this; a rewind still stalled past that budget must
    // not leave turns parked on its hold. Released turns find `stopping` set
    // and are refused (createLiveSession), and the rewind itself can no longer
    // publish (its publish step checks the Agent's stopping flag).
    for (const release of [...this.holdReleases.values()]) release();

    // BEFORE the sessions are closed. `stopping` is already the admission
    // gate, so nothing new joins the queue and anything queued-but-unstarted
    // bails at the top of applyExternalMcpHotMount — this waits only on an
    // operation that is already inside `setMcpServers`. Closing its session
    // first would invalidate that in-flight control request and leave the
    // call hanging until the drain budget expired. Bounded by the same budget
    // as the turn flush; the queue never rejects (hotMountExternalMcpServer
    // installs a catch), so this cannot throw.
    await this.mcp.drain(SHUTDOWN_FLUSH_TIMEOUT_MS);

    // Prompt-stale sessions stay in the map until their idle-boundary
    // retirement, so this loop covers them too.
    for (const [key, s] of [...this.liveSessions]) {
      s.close();
      this.dropSession(key, s);
    }
    // Also a mark a waiting retirement still holds on a session no longer mapped.
    this.promptRetirement.clear();
    await this.awaitInFlightFlush();
  }

  /**
   * Wait for in-flight turns to settle (and so to flush), bounded.
   *
   * Re-snapshots until nothing is left, rather than taking the set ONCE: a
   * single snapshot silently abandons anything that joins while we wait, and
   * an abandoned turn is precisely a turn whose delivered blocks never reach
   * the transcript. Admission is closed by the time we get here, so a late
   * arrival should be unreachable — this is the belt to that braces, and it
   * costs one extra pass over an empty set.
   *
   * `awaited` makes termination structural: every pass must consume at least
   * one promise never seen before, so the loop cannot spin on a settled-but-
   * not-yet-removed entry and starve the timeout timer (a macrotask) in a
   * microtask loop.
   */
  private async awaitInFlightFlush(): Promise<void> {
    if (this.inFlightTurns.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), SHUTDOWN_FLUSH_TIMEOUT_MS);
    });
    const awaited = new Set<Promise<string>>();
    try {
      for (;;) {
        const pending = [...this.inFlightTurns].filter((turn) => !awaited.has(turn));
        if (pending.length === 0) return;
        for (const turn of pending) awaited.add(turn);

        const outcome = await Promise.race([
          Promise.allSettled(pending).then(() => "flushed" as const),
          expiry,
        ]);
        if (outcome === "timeout") {
          log.warn(
            { turns: this.inFlightTurns.size, timeoutMs: SHUTDOWN_FLUSH_TIMEOUT_MS },
            "Gave up waiting for in-flight turns to flush their block transcripts",
          );
          return;
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
