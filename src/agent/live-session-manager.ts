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
import { AutoBackground } from "./auto-background.js";
import { CompactReservations, type BackgroundState } from "./compact-reservations.js";
import type { CompactReservation, UntriggeredRewrite } from "../lcm/background-gate.js";
import { getSdkSessionPath } from "../sessions/store.js";
import { isDmSessionKey } from "../sessions/keys.js";
import type { SkillList } from "../workspace/skills-dir.js";
import type { UsageLedgerRow } from "../usage/ledger.js";
import { SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import { DELIVERY_TIMEOUT_MS } from "./turn-timeouts.js";
import { STEER_MERGED, SdkResultError, SharedPromptUnavailableError, SteerDeclinedError, TurnInterruptedError, type QueryResult } from "./sdk-result.js";
import { spawnDenial } from "./spawn-gate.js";
import { usesLcmCompact } from "./sdk-options.js";
import { ClaudeRuntime, type ClaudeSessionRuntime } from "./claude-runtime.js";
import type { RuntimeId } from "../runtime/ids.js";
import type { ModelRef } from "../runtime/model-ref.js";
import type { PreparedOpencodeSession } from "../runtime/opencode/index.js";
import type { RuntimeSession, StopOutcome } from "../runtime/session.js";
import type { RunWithRetryRequest } from "./turn-runner.js";
import type { TurnAttempt } from "./turn-request.js";
import { transcriptHoldsMessage } from "./folded-steer.js";
import { withRetryNote } from "./retry-note.js";
import {
  Attempt, RequestDispatch, classifyAttemptError, retryDiedWith, type AttemptOutcome, type DispatchToken, type FoldInto, type RetryDecision, type SessionErrorOutcome,
} from "./turn-attempts.js";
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
import { sleep } from "../sleep.js";

import type { ForceCompactHold, LiveSessionManagerDeps } from "./live-session-manager-deps.js";

/**
 * How long a turn that needs the shared prompt waits at the queue head for a
 * full-prompt `dm:` session to become closable before it is refused. The
 * owner's messages wait behind it: long enough for a turn or a short subagent.
 */
export const PROMPT_VARIANT_SWITCH_WAIT_MS = 5 * 60_000;
/** How often that wait looks again when nothing it can listen for will wake it. */
export const PROMPT_VARIANT_SWITCH_POLL_MS = 1_000;

/** Upper bound on how long /rewind waits for a stopped session to wind down. */
const REWIND_SUSPEND_TIMEOUT_MS = 10_000;
/** How often stopTurnsForGood looks whether the stopped turns have ended. */
const STOP_POLL_MS = 250;

/** How long a forced compaction lets a turn already running on the session finish before interrupting it. */
const FORCE_COMPACT_IDLE_WAIT_MS = 5 * 60_000;

/** How often the idle reaper looks (capped by the timeout itself). */
export const IDLE_REAP_SWEEP_MS = 60_000;

/**
 * How long the SDK can take to end a closed CLI child (stdin end, ~2s, SIGTERM,
 * SIGKILL ~5s later): the child may still write its transcript meanwhile.
 */
export const SDK_CLI_KILL_MS = 7_000;

/** How long a message or /rewind for a reaped key waits for the old child to exit; above SDK_CLI_KILL_MS. */
export const IDLE_REAP_CLOSE_WAIT_MS = 10_000;

/**
 * How long shutdown waits for in-flight turns to flush their block transcripts.
 * Insurance (close() settles turns synchronously): under the per-block delivery
 * timeout and the ~10s SIGTERM grace, past which SIGKILL loses those entries.
 */
export const SHUTDOWN_FLUSH_TIMEOUT_MS = Math.min(DELIVERY_TIMEOUT_MS, 5_000);
/** How long shutdown waits for a hot-mount already inside `setMcpServers` before closing its session. */
export const SHUTDOWN_MCP_DRAIN_TIMEOUT_MS = 2_000;

/** A session bound to a subscription profile: its account, the monitor, the rejections seen, whether it sent a turn. */
type SubscriptionRoute = { profile: SubscriptionProfile; monitor: SubscriptionProfileMonitor; rejections: number; sent: boolean };

/** What `endingOf` makes of an attempt's outcome: the request's answer, an error raised, or the R1 retry. */
type AttemptEnding =
  | { kind: "answer"; value: string }
  | { kind: "raise"; error: unknown }
  | { kind: "retry"; outcome: SessionErrorOutcome };

/**
 * Owns the live-session lifecycle: creation (resume and pre-resume repair), the
 * prompt-hash sweep that retires sessions compacting in-process, the send/steer
 * retry policy, and shutdown.
 */
export class LiveSessionManager {
  private liveSessions = new Map<string, RuntimeSession>();
  /** Sessions with a compact approved and not yet reloaded (rollup gate). */
  private compactReservations = new CompactReservations((key, sdkSessionId) => {
    if (!this.reloadSignalled(sdkSessionId)) return false;
    // A key that has moved on to another SDK session (reset, fork) will never
    // consume the old session's trigger, so it no longer has a reload pending.
    const currentId = this.liveSessions.get(key)?.getSessionId() ?? this.deps.getSdkSessionId(key);
    return !currentId || currentId === sdkSessionId;
  });
  /**
   * SDK sessions a rewrite in this process published without leaving their
   * reload trigger (the append failed): reloaded as if the trigger were on
   * disk, and taken with it (`consumeReloadTrigger`).
   */
  private readonly untriggeredReloads = new Map<string, UntriggeredRewrite["kind"]>();
  /** Per key: web "move to background" requests still waiting on the SDK. */
  private backgroundingInFlight = new Map<string, number>();
  /** Moves what an owner's message waits for to the background (auto-background.ts). */
  readonly autoBackground = new AutoBackground({
    session: (key) => this.liveSessions.get(key),
    move: (key, toolUseId) => this.backgroundTask(key, toolUseId),
  });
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
  private readonly subscriptionRoutes = new WeakMap<RuntimeSession, SubscriptionRoute>();
  /** Which subscription profile each conversation runs on. A conversation keeps its account;
   *  only a new conversation (or, with the failover flag, an exhausted account) picks again. */
  private readonly profileBinding = new ProfileBindings(config.dbPath && config.dbPath !== ":memory:" ? join(dirname(config.dbPath), "profile-bindings.json") : undefined);
  /** A first, rejected turn can return its planned id before the CLI has ever written it. */
  private readonly firstQuotaRetry = new Map<string, string>();
  private liveSessionCreates = new Map<string, Promise<RuntimeSession>>();
  private stopping = false;
  /**
   * Shutdown has begun upstream (Agent.stop, before its first await), though
   * stop() may not run for seconds: a CLI that dies meanwhile (a terminal's
   * Ctrl-C or SIGHUP reaches the CLI children in the daemon's process group)
   * is not retried on a fresh CLI that would only be cut short.
   */
  private shuttingDown = false;
  /** Turns inside runWithRetry: shutdown waits (bounded) for them to flush their transcripts. */
  private inFlightTurns = new Set<Promise<string>>();
  /** Keys a /rewind holds: no session is created or handed out; arriving turns wait, then run on the rewound conversation. */
  private sessionHolds = new Map<string, Promise<void>>();
  /**
   * Turns inside dispatchTurn, per key, from dispatch on (wider than isBusy()).
   * suspendForRewind, /new and stopTurnsForGood mark each so it ends at its next step.
   */
  private dispatches = new Map<string, Set<DispatchToken>>();
  /**
   * Per-key generation, bumped by suspendForRewind, a forced compaction's
   * hold, /new and retirePrompt. A build that sees it (or the SDK id it resumes) changed
   * refuses to publish a session from before.
   */
  private generations = new Map<string, number>();
  /** Release for each hold in `sessionHolds`; stop() releases them all. */
  private holdReleases = new Map<string, () => void>();
  /** The idle reaper's timer; armed with the first live session, cleared by stop(). */
  private idleReapTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * Reaped sessions still closing: kept in `liveSessions` until their child
   * exits (it may append to the transcript); resolves when removed (`closingWait`).
   */
  private closing = new WeakMap<RuntimeSession, Promise<void>>();

  readonly mcp: SessionMcp;
  /** Owner notices for SDK informational warnings, deduped per tag and session. */
  private readonly informationalNotices: InformationalNotices;

  /** `runtime`: what opens a session; a test passes its own. */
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
   * Could a group's turn run on the owner's session now, on the shared prompt?
   * Advice for deferred-group-turns.ts; the turn is checked again at dispatch.
   * `never`: the live session's runtime has no shared prompt.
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

  /**
   * Soft-stop the key's running turn. A stop the CLI did not answer becomes
   * the hard stop: the session is then kept closing until its child exits, so
   * the next turn does not resume beside a live writer. A turn dispatched but
   * not yet on the session (its build, the pre-turn reads) is one Stop cannot
   * reach and that will still run: `still-running`, never `nothing-running`.
   */
  async stopTurn(key: string): Promise<StopOutcome> {
    this.autoBackground.cancel(key);
    const live = this.liveSessions.get(key);
    if (!live?.isAlive() || !live.isBusy()) return this.hasTurnToRun(key) ? "still-running" : "nothing-running";
    const outcome = await live.stop();
    if (!live.isAlive()) this.closeToResume(key, live);
    // The session died under the Stop: a turn on the key nothing ended goes
    // on to its R1 retry. Only then: right after a result arrives its token
    // is still there, and that turn has nothing left to run.
    if (outcome === "nothing-running" && !live.isAlive() && !this.stopping && this.hasTurnToRun(key)) return "still-running";
    return outcome;
  }

  /** A dispatched turn on the key that nothing has ended (no /rewind, /new or task stop marked it). */
  private hasTurnToRun(key: string): boolean {
    for (const token of this.dispatches.get(key) ?? []) if (!token.interrupted) return true;
    return false;
  }

  /**
   * Is a turn on this key in any phase: dispatched, building, answering, or
   * held by a /rewind? Wider than isBusy().
   */
  hasTurnInFlight(key: string): boolean {
    return this.isBusy(key) || (this.dispatches.get(key)?.size ?? 0) > 0
      || this.liveSessionCreates.has(key) || this.sessionHolds.has(key);
  }

  /**
   * Background work a compact reload would cut: live non-ambient tasks, and a
   * task report still due (bounded by TASK_REPORT_WAIT_MS).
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

  /** Does the key's live session have background work a compact reload would cut? */
  hasBackgroundWork(key: string): boolean {
    const state = this.backgroundState(key);
    return state.activeBackgroundTasks > 0 || state.awaitingTaskReport;
  }

  /**
   * The session key whose live session (or registry link) is this SDK
   * session id: what `tomo lcm` is given.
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
   * Approve a session-file rewrite and mark the compact pending in one
   * synchronous step (compact-reservations.ts): refused while background work
   * runs; once approved, new launches are denied until the reload or the TTL.
   */
  reserveCompact(key: string, sdkSessionId: string): CompactReservation {
    // A reaped session's CLI may still be writing the file a rewrite would
    // rename: refused like any other "not now", and the next nudge retries.
    if (this.closingWait(key)) return { ok: false, key, reason: "session-closing", state: this.backgroundState(key) };
    return { ...this.compactReservations.reserve(key, sdkSessionId, this.backgroundState(key)), key };
  }

  /** The approved rewrite is over; see CompactReservations.finish. One approved with no live session holds no mark. */
  finishCompact(reservation: CompactReservation, untriggered?: UntriggeredRewrite): void {
    // Before `finish`: it holds the mark only while a reload is due.
    if (untriggered) this.untriggeredReloads.set(untriggered.sdkSessionId, untriggered.kind);
    if (reservation.ok && reservation.key && reservation.reservationId) this.compactReservations.finish(reservation.key, reservation.reservationId);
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

  /** The skills the live session loaded: `undefined` without one (never creates one), null when it did not answer. */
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
   * The spawn gate's context reading, unless the SDK compacted since: a
   * pre-compact number would keep the gate shut, so it is unknown until the
   * next turn ends.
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

  /** `abandon`: asked after a discarded build; true returns the dead session (the rewind stopped this turn). */
  async getOrCreateLiveSession(key: string, abandon?: () => boolean): Promise<RuntimeSession> {
    for (;;) {
      // A rewind holds this key (wait, then use the rewound conversation), or
      // a reaped session is still exiting (resume only once it is gone). One
      // loop re-checks both after every wake: a rewind can begin during a wait
      // on a close, and a single pass would walk past its hold.
      for (let wait = this.keyWait(key); wait; wait = this.keyWait(key)) await wait;

      // Checked on every message, not only on creation: a session that is only
      // ever reused would otherwise never notice a workspace change.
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
      // createLiveSession returns a dead session only when it discarded it (a
      // rewind began or finished meanwhile): build again on the current
      // conversation, after the rewind if it still holds the key.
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
   * Take a key away from every turn so /rewind can fork its transcript: hold
   * it, interrupt what runs (TurnInterruptedError, never retried), and wait
   * (bounded) for the SDK loop to end; a reaped session's child too. The
   * caller waits for the transcript to go quiet, and must `release()` in a finally.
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
      for (const token of dispatched) token.interrupted = "rewound";
      // A session still being built finishes first (bounded): createLiveSession
      // re-checks the hold before publishing and closes it, so its CLI child
      // is already exiting when the caller waits for the transcript to go
      // quiet, instead of spawning in the middle of the snapshot.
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
        session.interrupt(new TurnInterruptedError("Turn stopped by /rewind."));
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
   * The account `key`'s conversation is bound to, while still configured (one
   * removed from config is adopted like an unbound conversation). A forced
   * compaction's summary must run on the same account.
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
   * Forced compaction, step 0 (force-compactor.ts): reserve the session's one
   * rewrite slot and hold the key like a /rewind, synchronously. Null when
   * another rewrite or a rewind holds it, or shutdown began.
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
   * Forced compaction, step 1: let the live session finish (bounded, then
   * interrupted), call `beforeClose` (false aborts, session untouched), close
   * it, and wait (bounded) for its child to exit. Returns the SDK id to
   * compact, or null when aborted or the child did not exit: nothing is
   * rewritten under a live writer.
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
      session.interrupt(new TurnInterruptedError("Turn stopped for a forced compaction."));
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
    let linkedId = this.deps.getSdkSessionId(key) ?? this.links.backToClaudeLink(key);
    // The R1 retry of a new conversation's first turn whose CLI died before it
    // wrote the conversation down: nothing to resume, and the CLI will not start a new
    // one under that id. The link is dropped, as for a conversation the CLI
    // reports missing, and the retry starts a new one.
    if (this.linkStore.nothingToResume(key, linkedId)) {
      log.warn({ key, sessionId: linkedId }, "The CLI died before writing the new conversation down; the retry starts a new one");
      this.links.clearLinkKeepingOpencode(key);
      linkedId = undefined;
    }
    const firstQuotaId = this.firstQuotaRetry.get(key);
    this.firstQuotaRetry.delete(key);
    // Only this exact, newly planned first turn may reuse an unwritten id.
    // Inspect after its child exits; unreadable files must fail, not be treated as missing.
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
    // A new conversation gets its id from here, so its link can be stored when
    // its first turn starts, not only once that turn's result is in
    // (linkAtInit).
    const plannedId = resumeId ? undefined : linkedId ?? randomUUID();
    // The selector's answer when there is one: a `provider/model` id it turned down is not handed to Claude.
    const model = choice ? choice.model : this.deps.getModelOverride(key);
    const monitor = profileMonitorForModel(model);
    if (monitor) assertSharedProfileHistory(config.auth.profiles!, config.sdkSessionsDir);
    // With the experiment off a binding is neither read nor written: one left
    // from when it was on is stale.
    const boundProfile = linkedId && monitor ? this.boundProfile(key) : undefined;
    const profile = monitor ? await requireAvailableProfile(monitor, boundProfile) : undefined;
    // Only a conversation with no known account (first run after upgrade) may be moved by the CLI without failover.
    const allowAccountSwitch = !!profile && !!resumeId && (subscriptionFailoverEnabled() || boundProfile === undefined);
    // What the CLI about to start will find in the skills folder; a later
    // change is reloaded between turns (`SessionSkills.preTurn`).
    const skillsAtStart = this.skills.signatureAtStart();
    const mcp = await this.mcp.prepare(key);
    // Read where the tools are: the internal server below decides from the same config.
    const groupBuilt = this.groupBuild.now(key);
    const resumeBaseline = resumeId ? await this.deps.getUsageBaseline(key, resumeId) : undefined;
    // Per session: binds the caller's key so tool handlers (send_message) can
    // attribute cross-session sends.
    const internalMcpServer = this.deps.createInternalMcpServer(key);
    // The lines the prompt is built from, from the build itself: a second
    // read could see other files than the prompt did.
    let promptContext: PromptContextLines | undefined;
    const subsession = this.deps.subsessionContext?.(key);
    const space = this.deps.spaceContext?.(key);
    const group = this.deps.buildGroupContext(key);
    // The model the runtime's options name, for the log line below.
    let builtModel: string | undefined;
    const subagents = this.deps.subagents?.(key);
    // Synchronous from here, and `session` stays this method's variable: the
    // late-bound callbacks below read it, and it is assigned from open()'s
    // return with no yield before the re-checks that follow.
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
      ...(space ? { space } : {}),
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
      movedToBackground: (calls) => this.autoBackground.takeNote(key, calls),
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
      ...(this.deps.fileToolImages ? { onToolContent: (callId: string, content: unknown, record: readonly unknown[]) => this.deps.fileToolImages?.(key, callId, content, record) } : {}),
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
   * Build the key's session on OpenCode, shaped like the Claude branch: all
   * awaits in `prepare`, then `open()` and `publishOrDiscard` with no yield.
   * Never falls back to Claude: a turn answered by a model the owner did not
   * choose is worse than one that says why it failed. A conversation OpenCode
   * lost starts a new one once, its id replacing the dead one in place (not
   * `clearSdkSessionId`, which would retire the parked Claude link).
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
    // Synchronous from here to the end of publishOrDiscard, as on the Claude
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
    this.turnsOnOpencode(key);
    log.info({ key, resume: prepared.resumed, runtime: "opencode", model: `${model.providerID}/${model.modelID}` }, "Live session created");
    return session;
  }

  /**
   * A turn not the owner's own never runs on an OpenCode session: it has the
   * full prompt and no shared variant, so such a turn is refused with no model
   * call (a steer declined, else SharedPromptUnavailableError; the caller keeps
   * it). The backstop behind refusing `/summon`. The owner's own turn during a
   * summon runs. Exception: with `runtimes.opencode.groups` on, a `dm:` session
   * serves it with the shared prompt per model call. Never refuses Claude.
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
   * The last step of any build: discard if the key moved on meanwhile, else
   * publish into the map. Synchronous, straight from `open()`.
   */
  private publishOrDiscard(
    key: string, session: RuntimeSession, generation: number, resumeId: string | undefined, publish: () => void,
    /** The id the key resumes now, on the session's runtime. */
    linkedId: () => string | undefined = () => this.deps.getSdkSessionId(key),
  ): boolean {
    // Re-checked after the build's awaits: stop() may have swept the map
    // meanwhile, and a session published now would die at exit unflushed.
    if (this.stopping) {
      session.close();
      log.info({ key }, "Discarding a live session that finished building after shutdown began");
      return false;
    }
    // Same for a /rewind that began during the build: this session resumes
    // the conversation being rewound. getOrCreateLiveSession builds again once
    // the rewind is done.
    if (this.sessionHolds.has(key)) {
      session.close();
      log.info({ key }, "Discarding a live session that finished building after a rewind began");
      return false;
    }
    // Or one that began and finished during the build (it outlived the
    // rewind's wait), or anything else relinked the key (/new, a timeout
    // retirement): this session resumes a conversation the key no longer
    // points at.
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
   * Close idle sessions: each is a CLI child plus its stdio MCP servers, and
   * resuming from disk is cheap (the prompt cache is server-side). Which
   * sessions qualify: `src/agent/AGENTS.md`, plus none a prompt-stale
   * retirement already owns. A reaped one stays in the map, closing, until its
   * child exits; a compact reservation is meanwhile refused ("session-closing").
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
      // The report wait is bounded: a result folded into a running turn never
      // clears the flag. isUnpersisted: the live session holds the only usable id.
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
    // No live session, not an empty map: a session that died on its own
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
   * Close a timed-out session like a reaped one, so the resume does not start a
   * second child on a transcript the first may write. Only the first rejected
   * request finds it open; the conversation stays linked.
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

  /** Clear the manager's per-session state a closed session leaves (prompt-stale mark, MCP lists and health). */
  private forgetSessionState(key: string, session: RuntimeSession): void {
    this.promptRetirement.forget(session);
    this.mcp.sessionClosed(key, session);
  }

  /**
   * Close "drop now": the entry leaves at once. For paths holding the key
   * themselves (rewind, forced compaction), ending the conversation, and
   * shutdown. The caller ends the session.
   */
  private dropSession(key: string, session: RuntimeSession): void {
    this.liveSessions.delete(key);
    this.forgetSessionState(key, session);
  }

  /**
   * Close "keep until exit": the entry stays, closing, until the child exits
   * (bounded). For the reaper, a timeout, closeToResume and the variant switch.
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
   * Close the key's session for one that resumes it (a model switch, a retry):
   * its id stored first if missing. `session`: only while still the open entry,
   * since another retry may have replaced it, and after /new it must not relink.
   */
  closeToResume(key: string, session = this.liveSessions.get(key)): void {
    if (session && this.liveSessions.get(key) === session && !this.closingWait(key)) this.closeTimedOut(key, session);
  }

  /** The key's prompt changed: its live session is closed at its next idle boundary, and the conversation resumes on the new prompt. */
  retirePrompt(key: string): void {
    // A build under way read the old prompt: it is discarded and built again.
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.promptRetirement.retireKey(key);
  }

  /** /new: close the session and end every dispatched turn, none retried (it would run in the new conversation). */
  closeForNewSession(key: string): void {
    // A build under way (its prompt already read) must not publish into the new conversation.
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.links.discardUnwrittenSwitch(key);
    for (const token of this.dispatches.get(key) ?? []) token.interrupted = "rewound";
    if (!this.closingWait(key)) this.liveSessions.get(key)?.interrupt(new TurnInterruptedError("Turn stopped by /new."));
    this.closeLiveSession(key);
  }

  /**
   * End every turn on the key for good (a stopped task): each ends stopped
   * and none is retried (R1). Every dispatched turn is marked (its token) and
   * ends at its next step wherever it is: its session's build, the pre-turn
   * reads, waiting in acquireTurn, a retry, or a session error. The running
   * one gets the soft Stop first; whatever is still in flight after
   * `timeoutMs` (at once, when the soft Stop could not end it) gets the hard
   * stop, the session's close, marked again first so a turn dispatched
   * meanwhile is not retried on a new CLI either.
   */
  async stopTurnsForGood(key: string, timeoutMs: number): Promise<void> {
    this.markStoppedForGood(key);
    const outcome = await this.stopTurn(key).catch((): StopOutcome => "still-running");
    // A turn the soft Stop could not end gets the close at once.
    const deadline = outcome === "still-running" ? Date.now() : Date.now() + timeoutMs;
    let stoppedCliTurn = false;
    while (this.hasTurnInFlight(key) && Date.now() < deadline) {
      // The owner's Stop leaves a turn the CLI started itself running (F9);
      // a stopped task ends it too, once no turn of its own is left.
      if (!stoppedCliTurn && outcome === "stopped" && !this.dispatches.get(key)?.size && this.isBusy(key)) {
        stoppedCliTurn = true;
        await this.stopTurn(key).catch(() => {});
        continue;
      }
      await sleep(STOP_POLL_MS);
    }
    if (this.hasTurnInFlight(key)) log.warn({ key }, "A stopped turn did not end in time; closing its session");
    this.markStoppedForGood(key);
    // A build still under way is discarded when it finishes (createLiveSession), as for /new: no CLI is left on the key.
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.closeLiveSession(key);
  }

  /** A /rewind or /new already marking a token keeps its own ending. */
  private markStoppedForGood(key: string): void {
    for (const token of this.dispatches.get(key) ?? []) if (!token.interrupted) token.interrupted = "stopped";
  }

  /**
   * A turn the manager ends stopped: by stopTurnsForGood's mark (I2), or as
   * its CLI died with the owner's Stop pending (P2). Never retried, also once
   * shutdown began (the stop was asked for). Not run when no attempt's prompt
   * was taken. What it delivered is flushed first: NO_REPLY is a success to
   * TurnRunner, whose success path would record nothing over it.
   */
  private endStopped(req: RunWithRetryRequest, handedOff: boolean, why: string): string {
    req.flushOnShutdown?.();
    if (req.replyContext) {
      req.replyContext.stopped = true;
      if (!handedOff) req.replyContext.notRun = true;
    }
    log.info({ key: req.key, handedOff }, why);
    return "NO_REPLY";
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

  /** Run one turn with the retry and shutdown policy, registered in `inFlightTurns` for its whole life. */
  async runWithRetry(req: RunWithRetryRequest): Promise<string> {
    // Admission closes with stop(): channels stop only after this manager, and
    // a session built after the sweep would die at exit unflushed. The
    // `finally` signals completion on every exit (refusal, timeout, error), so
    // a deferred restart waiting for the turn's end is never stranded.
    let merged = false;
    try {
      if (this.stopping) return this.refuseForShutdown(req, "admitted after stop()");

      const turn = this.dispatchTurn(req);
      this.inFlightTurns.add(turn);
      try {
        const response = await turn;
        // A steered message that merged into a running turn is the one exit
        // that is not a turn ending: the owning turn is still going, and
        // signalling here would let a restart kill it mid-flight. The owning
        // turn's exit reports for both.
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
   * Decline a turn shutdown will never process, flushing what it delivered: a
   * turn admitted before stop() may have shipped a block.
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
    // Flush first: resolving with NO_REPLY makes this a success to TurnRunner,
    // whose success path would record "silent" over a block the owner has.
    const recorded = req.flushOnShutdown?.() ?? false;
    req.onShutdownInterrupted?.();
    log.info(
      { key: req.key, flushedBlocks: recorded },
      "Session closed during shutdown; preserving SDK session link",
    );
    return "NO_REPLY";
  }

  /** X1 for a turn that met shutdown: cut short if the SDK pulled its prompt, in any attempt, else refused. */
  private endByShutdown(req: RunWithRetryRequest, handedOff: boolean, reason: string): string {
    return handedOff ? this.cutShortByShutdown(req) : this.refuseForShutdown(req, reason);
  }

  /** A session error once shutdown began, upstream (beginShutdown) or here: X1's ending, never a retry. */
  private shutdownBegan(): boolean {
    return this.stopping || this.shuttingDown;
  }

  private async dispatchTurn(req: RunWithRetryRequest): Promise<string> {
    const token: DispatchToken = { interrupted: false };
    let tokens = this.dispatches.get(req.key);
    if (!tokens) this.dispatches.set(req.key, tokens = new Set());
    tokens.add(token);
    const endHandoffTurn = this.links.beginTurn(req);
    const turn = new RequestDispatch(req, token, (sent) => {
      if (req.transcriptSeqs) this.links.promptHandedOff(req.key, req.transcriptSeqs);
      req.onPromptHandedOff?.(sent);
    });
    try {
      // The request's attempts: the first, then at most one R1 retry (settleAttempt).
      return await this.runFirstAttempt(turn, turn.begin());
    } catch (err) {
      // Only a mark on the token is the owner's: a forced compaction's
      // interrupt raises the same error.
      if (token.interrupted === "stopped" && err instanceof TurnInterruptedError) return this.endStopped(req, turn.handOffs > 0, "Turn ended for good by its key's stop; not retried");
      if (token.interrupted === "rewound" && err instanceof TurnInterruptedError) req.onRewound?.();
      throw err;
    } finally {
      // Every way this dispatch ends: no retry for what was folded in; a retry that ran, ended.
      turn.close();
      endHandoffTurn?.();
      tokens.delete(token);
      if (tokens.size === 0 && this.dispatches.get(req.key) === tokens) this.dispatches.delete(req.key);
    }
  }

  /**
   * The first attempt: its session found here (a failure finding it ends the
   * attempt like any other), then `runAttempt`. Everything from the last
   * await to the hand-over is checked with no await: a compact may have
   * rewritten the file, and a group's turn may have registered on the key,
   * during the waits.
   */
  private async runFirstAttempt(turn: RequestDispatch, attempt: Attempt): Promise<string> {
    const { key } = turn.req;
    let text: string;
    try {
      for (;;) {
        const session = attempt.session = await this.sessionForTurn(key, attempt.steer, turn.token);
        // Stopped by /rewind while it was still getting its session.
        if (turn.abandoned()) throw new TurnInterruptedError();
        // Shutdown closed the session mid-build: refuse, or the "Session is
        // closed" from send() would record this prompt as a silent turn.
        if (this.stopping && !session.isAlive()) return await this.settleAttempt(turn, attempt, { kind: "shutdown-at-build" });
        // A steer joins a turn already running; a fresh turn first settles MCP.
        if (!attempt.steer && session.isAlive() && !session.isBusy()) {
          await this.mcp.beforeTurn(key, session);
          await this.skills.preTurn(key, session);
        }
        if (this.readyForPrompt(turn, attempt, session)) break;
      }
      this.noteAccountSend(attempt, attempt.session);
      text = this.attemptPrompt(turn.req, attempt, attempt.session);
    } catch (err) {
      return await this.attemptFailed(turn, attempt, err);
    }
    return await this.runAttempt(turn, attempt, text);
  }

  /**
   * The first attempt's session, after its waits: throws what refuses the
   * turn, false to look again (another account, a reload due), true to send.
   */
  private readyForPrompt(turn: RequestDispatch, attempt: Attempt, session: RuntimeSession): boolean {
    const { key } = turn.req;
    const { steer } = attempt;
    if (turn.abandoned()) throw new TurnInterruptedError();
    this.refuseForeignTurn(key, session, steer);
    if (steer && this.deps.refusesSteer?.(key)) throw new SteerDeclinedError();
    const route = this.subscriptionRoutes.get(session);
    // Re-checked at most twice: a busy session that cannot switch right now must not spin here.
    if (route && attempt.profileRechecks < 2 && route.monitor.choose(route.profile.name, subscriptionFailoverEnabled())?.name !== route.profile.name) {
      attempt.profileRechecks++;
      if (steer) throw new SteerDeclinedError();
      return false;
    }
    if (this.reloadDueBeforeTurn(key, session)) return false; // getOrCreateLiveSession reloads it
    if (!this.lacksRequiredSharedPrompt(key, session)) return true;
    if (steer) throw new SteerDeclinedError();
    return false;
  }

  /** The first attempt's send on an account-routed session: the rejections so far, and a first send's unwritten planned id (the quota retry may reuse it). */
  private noteAccountSend(attempt: Attempt, session: RuntimeSession): void {
    const bound = this.subscriptionRoutes.get(session);
    if (!bound) return;
    attempt.rejectionsAtSend = bound.rejections;
    if (!bound.sent) attempt.firstPlannedId = this.linkStore.plannedId(session);
    bound.sent = true;
  }

  /**
   * The prompt as it goes to this session: its memory note and any runtime
   * hand-off, and on a retry, ahead of them, what Tomo saw of the dead
   * attempt's tool calls (`Attempt.retryNote`).
   */
  private attemptPrompt(req: RunWithRetryRequest, attempt: Attempt, session: RuntimeSession): string {
    return withRetryNote(attempt.retryNote(), this.links.handoffPrompt(req, session, this.promptNotes.promptFor(req.key, req.contextNote, session, req.prompt)));
  }

  /**
   * One attempt on its session (`attempt.session`): the send (or, a first
   * attempt of a steer, the steer) through `runTurnOnSession`, its outcome,
   * and what that means (`settleAttempt`). The first attempt and the retry
   * differ here only in the `Attempt`'s data.
   */
  private async runAttempt(turn: RequestDispatch, attempt: Attempt, text: string): Promise<string> {
    const { req } = turn;
    const session = attempt.session!;
    const { key, images, documents, steerAudience, onBlockAbandoned, origin, silentDelivery, onModelHolds } = req;
    const { onBlock, onPromptHandedOff } = turn;
    const onBlockRetract = attempt.onBlockRetract();
    const { onNotRun, toolCalls } = attempt;
    attempt.sent = true;
    let outcome: AttemptOutcome;
    try {
      outcome = await this.runTurnOnSession(key, session, attempt.steer, attempt.ran, () => (attempt.steer
        ? session.steer({ text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, onModelHolds, audience: steerAudience, join: {
          replyContext: req.replyContext, onJoined: req.onJoined, onHandedOff: req.onHandedOff,
          onPromptHandedOff, onFolded: turn.onFolded, onNotRun,
          canJoin: () => this.deps.isOwnAudienceTurn(key) }, attempt: attempt.folds, toolCalls })
        : session.send({ text, images, documents, onBlock, onBlockAbandoned, onBlockRetract, origin, silentDelivery, replyContext: req.replyContext, onPromptHandedOff, onModelHolds, attempt: attempt.folds, toolCalls, onNotRun, abandoned: turn.abandoned })));
    } catch (err) {
      return await this.attemptFailed(turn, attempt, err);
    }
    return await this.settleAttempt(turn, attempt, outcome);
  }

  /**
   * A failed attempt: its outcome (`classifyAttemptError`), settled. Only a first
   * attempt, not a steer, on an exhausted account another can take is a
   * quota retry: some CLI failures end before a rate_limit_event arrives, and
   * a generic 429 alone is not enough, so this account's windows are asked
   * first. The token is read after that read: an interruption landing during
   * it ends the turn (F12).
   */
  private async attemptFailed(turn: RequestDispatch, attempt: Attempt, err: unknown): Promise<string> {
    const route = attempt.session && this.subscriptionRoutes.get(attempt.session);
    const emptyLimitError = !attempt.retry && !attempt.steer && !turn.abandoned() && err instanceof SdkResultError && err.apiError?.kind === "rate_limit" && err.apiError.nothingRan;
    if (route && emptyLimitError && route.rejections === attempt.rejectionsAtSend && subscriptionFailoverEnabled()) await route.monitor.refresh();
    const alternative = emptyLimitError && route?.monitor.choose(route.profile.name, subscriptionFailoverEnabled());
    const quotaRetry = !!route && !!alternative && alternative.name !== route.profile.name
      && route.monitor.rows().some((row) => row.profile.name === route.profile.name && row.state === "exhausted");
    return await this.settleAttempt(turn, attempt, classifyAttemptError(err, { retry: attempt.retry, interrupted: turn.abandoned(), stopping: this.stopping, quotaRetry }));
  }

  /**
   * What an attempt's outcome means, given the request's history (`endingOf`,
   * the one switch): an answer, an error raised, or the R1 retry.
   */
  private async settleAttempt(turn: RequestDispatch, attempt: Attempt, outcome: AttemptOutcome): Promise<string> {
    // A retry that was sent and died tells the steers merged into it first,
    // with what it died of (R3); one that ended before it was sent has none.
    const died = attempt.earlier && attempt.sent ? retryDiedWith(outcome) : undefined;
    if (died) attempt.earlier!.folds.endRetry(died);
    const ending = this.endingOf(turn, attempt, outcome);
    switch (ending.kind) {
      case "answer": return ending.value;
      case "raise": throw ending.error;
      case "retry": return await this.retryAfterSessionError(turn, attempt, ending.outcome);
      default: {
        const unplaced: never = ending;
        throw new Error(`unplaced attempt ending ${JSON.stringify(unplaced)}`);
      }
    }
  }

  /** Every way an attempt ends, in one exhaustive switch over its outcome. */
  private endingOf(turn: RequestDispatch, attempt: Attempt, outcome: AttemptOutcome): AttemptEnding {
    const { req } = turn;
    switch (outcome.kind) {
      case "replied":
      case "merged":
      case "not-run":
        return { kind: "answer", value: outcome.response };
      case "shutdown-at-build":
        // Refused if the SDK never took the prompt (always, for a first
        // attempt: its build comes before its send); otherwise cut short.
        return { kind: "answer", value: this.endByShutdown(req, turn.handOffs > 0, attempt.retry ? "retry session built after stop() began" : "session built after stop() began") };
      case "not-retried":
        // A group's turn never runs on the full prompt: the original error,
        // since the first attempt may have reached the model.
        if (outcome.why === "full-prompt") log.warn({ key: req.key }, "Not retrying a group's turn: the replacement session has the full prompt");
        return { kind: "raise", error: outcome.error };
      case "interrupted":
        // Never retried: the turn may already have run tools, and re-running
        // it from the top would repeat them.
        return { kind: "raise", error: outcome.raised };
      case "stop-outlived":
        // Before its dispatch's close: a steer folded into it waits for this (`foldEnding`).
        attempt.folds.settle("stopped");
        return { kind: "answer", value: this.endStopped(req, turn.handOffs > 0, "The CLI died with the owner's Stop pending on the turn; ended stopped, not retried") };
      case "declined":
      case "shared-prompt-unavailable":
      case "error-result":
      case "thrown":
        return { kind: "raise", error: outcome.error };
      case "closed-by-shutdown":
        return this.shutdownEnding(turn, attempt, "session closed before it took the prompt");
      case "session-error":
        // A steer folded into another request's turn follows that turn, shutdown or not (`retryAfterSessionError` asks it first).
        if (attempt.retry || !turn.fold) {
          if (this.shutdownEnded(req.key, outcome)) return this.shutdownEnding(turn, attempt, "session error after shutdown began");
          // Exactly one retry (R1).
          if (attempt.retry) return { kind: "raise", error: outcome.error };
        }
        return { kind: "retry", outcome };
      case "timed-out":
        // Keep the conversation: closing kills the child, the next turn resumes.
        // Retiring it would turn one slow turn into a lost one. Repeats are
        // bounded where turns start (MAX_FAIL_STREAK for a task).
        log.warn({ err: outcome.error, key: req.key }, attempt.retry
          ? "Retried query timed out; closed the live session, the conversation stays linked"
          : "Query timed out; closed the live session, the conversation stays linked and resumes on the next turn");
        this.closeTimedOut(req.key, attempt.session);
        return { kind: "raise", error: outcome.error };
      default: {
        const unplaced: never = outcome;
        throw new Error(`unplaced attempt outcome ${JSON.stringify(unplaced)}`);
      }
    }
  }

  /** X1's ending: cut short if the SDK pulled the prompt, in any attempt, else refused. */
  private shutdownEnding(turn: RequestDispatch, attempt: Attempt, firstAttemptReason: string): AttemptEnding {
    const reason = attempt.retry ? "retry's session ended after shutdown began" : firstAttemptReason;
    return { kind: "answer", value: this.endByShutdown(turn.req, turn.handOffs > 0, reason) };
  }

  /**
   * X1's rule for a failure, shared with a steer merged into a retry: its
   * session closed by stop(), or a session error once shutdown began
   * (upstream, too), ends it by shutdown, never a retry nor a reset (that
   * would unlink the resume id and start the owner over).
   */
  private shutdownEnded(key: string, outcome: AttemptOutcome): boolean {
    if (outcome.kind === "closed-by-shutdown") return true;
    if (outcome.kind !== "session-error" || !this.shutdownBegan()) return false;
    log.warn({ err: outcome.error, key }, "Session error after shutdown began; not retrying");
    return true;
  }

  /**
   * R1 after the first attempt's session error. First whether there is a
   * retry (`RetryDecision`): a steer the CLI folded into another request's
   * turn goes with that turn's retry when it holds the steer; nothing is
   * retried once a block shipped, as a re-run is a new sampling that would
   * repeat or swallow blocks (skipping by index is unsound). Else the key is
   * reset and the request runs once more, as a turn of its own, on a session
   * that resumes the conversation (or another account's, for a quota retry).
   * From its build on the retry is an attempt: how it ends is `endingOf`'s.
   */
  private async retryAfterSessionError(turn: RequestDispatch, first: Attempt, outcome: SessionErrorOutcome): Promise<string> {
    const { req, token } = turn;
    const { key } = req;
    const err = outcome.error;
    // Awaited only for a fold: the retry's build races other turns of the key.
    const decision: RetryDecision = (turn.fold && await this.foldEnding(key, turn.fold))
      || (turn.fold && this.shutdownEnded(key, outcome) ? "shutdown" : undefined)
      || (req.hasShipped?.() ? "shipped" : "retry");
    switch (decision) {
      case "merge-into-retry": return await this.mergedIntoRetry(req, turn.fold!.into);
      case "merge-into-stopped":
        log.info({ key }, "A folded steer's turn ended stopped as its CLI died; merged into it");
        return STEER_MERGED;
      case "shutdown":
        return this.endByShutdown(req, turn.handOffs > 0, "session error after shutdown began");
      case "shipped":
        log.warn({ err, key }, "Session error after a block already shipped; refusing to retry (a retry would re-send delivered blocks)");
        throw err;
      case "retry": break;
      default: {
        const unplaced: never = decision;
        throw new Error(`unplaced retry decision ${String(unplaced)}`);
      }
    }
    log.warn({ err, key }, outcome.quota ? "Subscription exhausted before any work; retrying on the available profile" : "Session error, resetting and retrying");
    const resumes = this.resetForRetry(key, first.session, outcome.message, outcome.quota);
    const route = first.session && this.subscriptionRoutes.get(first.session);
    const retry = turn.begin();
    try {
      retry.session = route
        ? await this.sessionForTurn(key, false, token, outcome.quota && first.session ? { session: first.session, firstPlannedId: first.firstPlannedId } : undefined)
        : await this.getOrCreateLiveSession(key, turn.abandoned);
    } catch (buildErr) {
      return await this.settleAttempt(turn, retry, { kind: "thrown", error: buildErr });
    }
    const unsent = this.retryUnsent(turn, outcome, route, retry.session);
    if (unsent) return await this.settleAttempt(turn, retry, unsent);
    // The same sink is safe to reuse: the decision above proved it shipped
    // nothing. Same bookkeeping as the first attempt: a retry that ends on
    // an SDK error result still ran, and its new session id must be kept.
    let text: string;
    try {
      text = this.attemptPrompt(req, retry, retry.session);
    } catch (promptErr) {
      // Raised as is, unclassified: composing the prompt is not the session's failure.
      return await this.settleAttempt(turn, retry, { kind: "thrown", error: promptErr });
    }
    first.folds.settle(resumes ? "retried" : "other");
    return await this.runAttempt(turn, retry, text);
  }

  /** How the retry ends before it sends, once its session is built; none when it sends. */
  private retryUnsent(turn: RequestDispatch, outcome: SessionErrorOutcome, route: SubscriptionRoute | undefined, session: RuntimeSession): AttemptOutcome | undefined {
    const { key } = turn.req;
    // Stopped by /rewind, or by shutdown, while it was getting its session
    // (begun upstream, too: the CLI on a fresh session would only be cut short).
    if (turn.abandoned()) {
      const raised = new TurnInterruptedError();
      return { kind: "interrupted", error: raised, raised };
    }
    if (this.shutdownBegan()) return { kind: "shutdown-at-build" };
    if (outcome.quota && !this.movesAccount(route!, session)) return { kind: "not-retried", error: outcome.error, why: "account-not-moved" };
    if (this.lacksRequiredSharedPrompt(key, session) || this.foreignTurnOnOpencode(key, session)) return { kind: "not-retried", error: outcome.error, why: "full-prompt" };
    return undefined;
  }

  /** A quota retry's session is on another account, one the monitor keeps it on. */
  private movesAccount(route: { profile: SubscriptionProfile }, retrySession: RuntimeSession): boolean {
    const retryRoute = this.subscriptionRoutes.get(retrySession);
    return !!retryRoute && retryRoute.profile.name !== route.profile.name
      && retryRoute.monitor.choose(retryRoute.profile.name, subscriptionFailoverEnabled())?.name === retryRoute.profile.name;
  }

  /**
   * Readies the key for a turn's retry; true when the retry resumes the
   * conversation the first attempt ran in. Only a true resume failure
   * invalidates the persisted SDK session id: "Session is closed" means the
   * child went away, the JSONL is intact and the retry resumes it. Except a
   * new conversation's first turn the CLI never wrote down: the build finds nothing to
   * resume and starts a new one (`noteRetryOfNew`), whose file holds no steer
   * folded into the dead attempt, so such a steer still runs on its own.
   */
  private resetForRetry(key: string, session: RuntimeSession | undefined, errMsg: string, quotaRetry: boolean): boolean {
    if (errMsg.includes("No conversation found") && !this.links.keepsLinkOnMissingConversation(key)) {
      // A steer that died with its turn gets here after the owner reset
      // the key and built its retry: that session and its link are not its to drop.
      if (!session || this.liveSessions.get(key) === session) {
        this.closeLiveSession(key);
        this.links.clearLinkKeepingOpencode(key);
      }
      return false;
    }
    if (session && !quotaRetry) {
      this.linkStore.noteRetryOfNew(key, session);
      this.closeToResume(key, session);
    }
    return !quotaRetry;
  }

  /**
   * A steer the CLI folded into another request's turn, whose CLI then died
   * (R3, ST1): merged into that turn's retry when there is one and the CLI
   * had written the steer down (the retry resumes a conversation holding it);
   * merged into that turn when it ended stopped (P2), as a steer merged into
   * a turn the owner's Stop reached is. Otherwise none: it runs as a turn of
   * its own, once, so it is answered.
   */
  private async foldEnding(key: string, fold: FoldInto): Promise<"merge-into-retry" | "merge-into-stopped" | undefined> {
    const ended = fold.into ? await fold.into.ended : "other";
    if (ended === "stopped") return "merge-into-stopped";
    // The conversation that retry resumes (closeToResume keeps the link).
    const sdkSessionId = ended === "retried" ? this.deps.getSdkSessionId(key) : undefined;
    const held = !!sdkSessionId && transcriptHoldsMessage(getSdkSessionPath(sdkSessionId, config.sdkSessionsDir), fold.uuid);
    log.info({ key, retried: ended === "retried", held }, held
      ? "A folded steer's turn is retried on a conversation that holds it; it is answered there"
      : "A folded steer's turn ended with no retry that holds it; running it as a turn of its own");
    return held ? "merge-into-retry" : undefined;
  }

  /**
   * A steer merged into its turn's retry is answered there. A retry Tomo
   * ended ends it as a steer merged into a first attempt so ended: rewound by
   * /rewind or /new, cut short by shutdown (`shutdownEnded`: taken by the CLI
   * with that turn, never refused). A retry that died otherwise ends it as a
   * steer merged into a failed turn: a web steer fails, a chat steer resolves
   * merged with the failure, so its sender is told it went unanswered.
   */
  private async mergedIntoRetry(req: RunWithRetryRequest, into: TurnAttempt | undefined): Promise<string> {
    const err = into ? await into.retryFailed : undefined;
    if (!err || !into) return STEER_MERGED;
    const failed = classifyAttemptError(err, { retry: true, interrupted: false, stopping: this.stopping, quotaRetry: false });
    // dispatchTurn tells it rewound: /rewind and /new mark its token too.
    if (failed.kind === "interrupted") throw failed.raised;
    if (this.shutdownEnded(req.key, failed)) return this.cutShortByShutdown(req);
    if (req.onJoined) throw err;
    if (req.replyContext) req.replyContext.joinedFailure = { error: err, shown: into.claimFailureShown() };
    return STEER_MERGED;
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
   * The live session a turn runs on, with the prompt variant it needs
   * (`deps.promptVariant`, read at dispatch). Rules: `src/agent/AGENTS.md`
   * ("two variants"). A steer never closes a session: it would cut the turn it
   * means to join; one needing the shared prompt is declined (SteerDeclinedError).
   */
  private async sessionForTurn(
    key: string, steer: boolean, token: DispatchToken, retry?: { session: RuntimeSession; firstPlannedId?: string },
  ): Promise<RuntimeSession> {
    let deadline: number | undefined;
    for (;;) {
      const session = await this.getOrCreateLiveSession(key, () => token.interrupted !== false);
      // A dead session (discarded by a rewind or by shutdown) and a turn a
      // rewind stopped are the caller's to end. Not `stopping` with a live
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
          // The same barriers as a prompt switch: do not kill background work,
          // race a compact, or lose an SDK id that failed to persist. A busy
          // session stays where it is: its turn runs on the current account
          // (and reports the limit if it is really full), never failing to switch.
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
   * Was this idle session's file rewritten since it loaded (a compact run
   * elsewhere)? Else the turn would run on the pre-compact context. A busy
   * session reloads at its turn's end.
   */
  private reloadDueBeforeTurn(key: string, session: RuntimeSession): boolean {
    if (this.stopping || this.liveSessions.get(key) !== session || !session.isAlive() || session.isBusy()) return false;
    const sid = this.sdkIdOf(key, session);
    return !!sid && this.reloadSignalled(sid);
  }

  /** A rewrite of this SDK session's file asked for a reload: its trigger is on disk, or it published here without one. */
  private reloadSignalled(sid: string): boolean {
    return this.untriggeredReloads.has(sid) || existsSync(getCompactTriggerPath(sid, config.sdkSessionsDir));
  }

  /** An idle group session was built with the sub-session tools and its policy no longer gives them, or the other way round. */
  private groupToolsChanged(key: string, session: RuntimeSession): boolean {
    if (this.stopping || this.liveSessions.get(key) !== session || !session.isAlive() || session.isBusy()) return false;
    return this.groupBuild.changed(key, session);
  }

  /** Take the reload trigger a rewrite left for `sid`, with what a compact means for the key. True if there was one. */
  private consumeReloadTrigger(key: string, sid: string | null): boolean {
    if (!sid) return false;
    const untriggered = this.untriggeredReloads.get(sid);
    this.untriggeredReloads.delete(sid);
    if (untriggered === "compact" || pendingTriggerIsCompact(sid, config.sdkSessionsDir)) this.deps.onCompacted?.(key);
    if (!checkAndClearCompactTrigger(sid, config.sdkSessionsDir) && !untriggered) return false;
    this.promptNotes.forgetFull(key);
    return true;
  }

  /**
   * Why the live session cannot be closed and resumed now, or undefined. Unlike
   * the reaper's check it ignores its own turn's dispatch, names a rewind or
   * compaction hold, and stores a missing id now instead of waiting.
   */
  private variantSwitchBlocker(key: string, session: RuntimeSession, own: DispatchToken): string | undefined {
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
   * Work closing the session would cut, shared by the reaper and the variant
   * switch: an MCP reconnect, a live task, a task report due (bounded), a task
   * moving to the background, a compact awaiting its reload.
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
   * Run one attempt and do its bookkeeping whenever the turn happened: a
   * response or an SDK error result (its id and stats are kept, or it could not
   * resume). A steer merged into another turn records nothing, and neither
   * does a turn Stop ended before any of it ran (`ran` false: before the SDK
   * took its prompt, or cancelled in the CLI's queue: `onNotRun`): the
   * session's last result is still the previous turn's, and publishing it
   * would count that turn's cost again. Every other rejection is a session
   * error for the retry logic.
   */
  private async runTurnOnSession(
    key: string,
    session: RuntimeSession,
    steer: boolean,
    ran: () => boolean,
    attempt: () => Promise<string>,
  ): Promise<Extract<AttemptOutcome, { response: string }>> {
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
    if (steer && response === STEER_MERGED) return { kind: "merged", response };
    if (!ran()) return { kind: "not-run", response };
    this.recordTurnCompletion(key, session);
    return { kind: "replied", response };
  }

  /** Post-turn bookkeeping: capture a new SDK id, persist stats, reload after an external compact, check context pressure. */
  private recordTurnCompletion(key: string, session: RuntimeSession, outcome: "threshold" | "prompt-too-long" | "turn-failed" = "threshold"): void {
    // Capture a new or not-yet-persisted id. A refused registry write must not
    // fail an answered turn: it is retried after the next turn.
    const sid = session.getSessionId();
    const retry = this.linkStore.isUnpersisted(key);
    const link = this.linkStore.storeLink(key, session, "owed", (err) => {
      this.linkStore.setUnpersisted(key, true);
      log.error({ err, sessionId: sid, key }, "Could not persist the SDK session link; will retry after the next turn");
    });
    if (link === "stored") log.info({ sessionId: sid, key }, retry ? "Session ID persisted on retry" : "Session ID captured");

    if (session.lastResult) {
      this.deps.updateStats(key, session.lastResult);
    }

    // A compact during this turn reloads the session. A promoted steered turn
    // may already be running on it, and closing now would kill it, so the
    // reload waits until the session is idle.
    if (this.consumeReloadTrigger(key, sid ?? null)) {
      // The trigger is consumed now; keep background launches denied until
      // the close below has happened.
      this.compactReservations.holdForReload(key);
      // Only a rewrite that bypassed the gate (--no-daemon-check) gets here.
      // The reload is still due: the in-memory chain is pre-compact.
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
      // No pressure check: this reading is pre-compact, stale and high; the
      // next turn gives a fresh one.
      return;
    }

    // Both checks below drive Tomo's compaction of the Claude SDK's own file.
    // A session on OpenCode has its own (its overflow is recovered inside the
    // turn, runtime/opencode/session.ts).
    if (this.runtimeOf.get(session) === "opencode") {
      this.deps.opencode?.afterTurn?.(key, session.lastResult);
      this.turnsOnOpencode(key);
      return;
    }

    // Past lcm.forceCompactAtPct the harness compacts the session itself;
    // the nudge would only ask a model that has no room left.
    if (this.deps.onContextOverflow?.(key, session.lastResult, outcome)) return;

    // Fire-and-forget: the reply does not wait on the nudge.
    this.deps.maybeNudgeCompact(key, session.lastResult);
  }

  private turnsOnOpencode(key: string): void {
    try {
      this.deps.turnsOnOpencode?.(key);
    } catch (err) {
      log.warn({ err, key }, "Could not tell the forced compactor that the session runs on OpenCode");
    }
  }

  /**
   * Close every live session for shutdown; no retries from here. Awaited: a
   * turn must still observe its rejection and flush what it delivered.
   */
  /** False when an in-flight turn did not settle in time. */
  /** No session error is retried from here on (shuttingDown). Synchronous; stop() follows. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async stop(): Promise<boolean> {
    // Set before any await: it is the admission gate (runWithRetry), the
    // don't-publish flag for a session still being built (publishOrDiscard)
    // and the refusal gate for new hot-mounts, so nothing is added behind the
    // one-time sweep below, though the hot-mount drain yields first.
    this.stopping = true;
    this.compactReservations.dispose();
    if (this.idleReapTimer) { clearInterval(this.idleReapTimer); this.idleReapTimer = undefined; }

    // No hold outlives shutdown: released turns find `stopping` and are refused.
    for (const release of [...this.holdReleases.values()]) release();

    // Before closing sessions: this waits only on an operation already inside
    // `setMcpServers`, whose control request would otherwise hang.
    await this.mcp.drain(SHUTDOWN_MCP_DRAIN_TIMEOUT_MS);

    // Prompt-stale sessions stay in the map until their idle-boundary
    // retirement, so this loop covers them too.
    for (const [key, s] of [...this.liveSessions]) {
      s.close();
      this.dropSession(key, s);
    }
    // Also a mark a waiting retirement still holds on a session no longer mapped.
    this.promptRetirement.clear();
    return await this.awaitInFlightFlush();
  }

  /**
   * Wait (bounded) for in-flight turns to settle, re-snapshotting so a turn
   * joining meanwhile is not abandoned. Each pass awaits at least one new
   * promise, so the loop cannot starve the timeout timer.
   */
  private async awaitInFlightFlush(): Promise<boolean> {
    if (this.inFlightTurns.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), SHUTDOWN_FLUSH_TIMEOUT_MS);
    });
    const awaited = new Set<Promise<string>>();
    try {
      for (;;) {
        const pending = [...this.inFlightTurns].filter((turn) => !awaited.has(turn));
        if (pending.length === 0) return true;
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
          return false;
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
