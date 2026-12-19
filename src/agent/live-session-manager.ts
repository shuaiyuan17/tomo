import { RewindError } from "./session-rewind.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { createHash, randomUUID } from "node:crypto";
import type {
  ElicitationRequest,
  ElicitationResult,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
} from "@anthropic-ai/claude-agent-sdk";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { McpConnection } from "../mcp/live-status.js";
import type { McpServerSeen } from "../mcp/connection-status-file.js";
import { McpHealthMonitor, MCP_PRE_TURN_WAIT_MS } from "./mcp-health.js";
import { InformationalNotices } from "./sdk-informational.js";
import { checkAndClearCompactTrigger } from "../lcm/index.js";
import { getCompactTriggerPath, pendingTriggerIsCompact } from "../lcm/compact.js";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProfileBindings } from "./profile-bindings.js";
import { CompactReservations, type BackgroundState, type ReserveResult } from "./compact-reservations.js";
import type { SubagentScope } from "./subagent-audiences.js";
import type { TurnSender } from "./audience.js";
import { SenderProxies, senderProxy } from "./sender-proxy.js";
import { getCurrentVersion } from "../version.js";
import { TOMO_INTERNAL_MCP_NAME } from "../mcp/internal-server.js";
import { getSdkSessionPath } from "../sessions/store.js";
import type { OwedHandoff, SessionMessage, UsageBaseline } from "../sessions/types.js";
import { isDmSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import { skillsDirSignature, workspaceSkillsDir, type SkillList } from "../workspace/skills-dir.js";
import type { UsageLedgerRow } from "../usage/ledger.js";
import { SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import { DELIVERY_TIMEOUT_MS, QUERY_TIMEOUT_ERROR_PREFIX, STEER_MERGED, SdkResultError, TurnInterruptedError, type McpAuthRefreshOutcome, type QueryResult, type ReplyContext, type TurnRequest } from "./live-session.js";
import { SharedPromptUnavailableError, SteerDeclinedError } from "./sdk-result.js";
import { spawnDenial } from "./spawn-gate.js";
import type { BarredGroupAccess, BarredGroupAccessFor } from "../permissions/group-policy.js";
import { usesLcmCompact, type SessionContext } from "./sdk-options.js";
import { ClaudeRuntime, type ClaudeSessionRuntime } from "./claude-runtime.js";
import type { RuntimeId } from "../runtime/ids.js";
import type { ModelRef } from "../runtime/model-ref.js";
import type { RuntimeChoice } from "../runtime/select.js";
import type { OpencodeOpenRequest, OpencodePrepareRequest, OpencodeSessionRuntime, PreparedOpencodeSession } from "../runtime/opencode/index.js";
import type { RuntimeSession, ShellCall, ToolServersUpdate } from "../runtime/session.js";
import type { RunWithRetryRequest } from "./turn-runner.js";
import { flattenSystemPrompt } from "../workspace/system-prompt-blocks.js";
import { classifyPromptContextChange, rereadNote, type PromptContextLines } from "../workspace/prompt-context-diff.js";
import { formatTomoEvent } from "../tomo-event.js";
import { assertSharedProfileHistory, profileMonitorForModel, requireAvailableProfile, subscriptionFailoverEnabled } from "./subscription-routing.js";
import type { SubscriptionProfileMonitor, SubscriptionProfile } from "./subscription-profiles.js";
import { errorMessage } from "../error-text.js";
import { isContextOverflowError } from "./api-errors.js";
import { buildHandoff, HANDOFF_MAX_AGE_MS, recentTurnsSince, seenBoundary } from "./runtime-handoff.js";

/**
 * How long a prompt-stale session may wait for its background tasks before it
 * is retired anyway. Long enough for a typical subagent run, short enough that
 * a hung task cannot pin a stale system prompt for the rest of the day.
 */
export const PROMPT_RETIRE_BACKGROUND_WAIT_MS = 2 * 60 * 60 * 1000;

/**
 * After the background set drains, how long the follow-up turn that reports
 * the finished task counts as still due: a prompt-stale retirement waits this
 * long for it, and the idle reaper, a compact reservation and the
 * prompt-variant switch hold off for this long.
 */
export const TASK_REPORT_WAIT_MS = 10 * 60 * 1000;

/**
 * Whether the session on `key` compacts inside its live process (SDK
 * auto-compaction is on for it: a group with `lcm.groupCompactStyle = "sdk"`)
 * rather than through tomo's LCM (an on-disk rewrite and a reload). Task
 * sessions compact in-process too (`/compact`), but are not counted here:
 * only the identity sweep asks, and a task's prompt has no identity parts.
 * See sweepPromptChanges.
 */
function compactsInProcess(key: string): boolean {
  return !isTaskSessionKey(key) && !usesLcmCompact(key);
}

/**
 * Structural equality for two MCP server configs. Only used to recognize a
 * redundant hot-mount, so JSON is enough: these are plain config records
 * (url/headers/args), and an SDK server carries a non-serializable `instance`
 * that stringifies to the same shape only when it is literally the same
 * object — which the identity check below already covers.
 */
function sameServerConfig(a: McpServerConfig | undefined, b: McpServerConfig): boolean {
  if (a === b) return true;
  if (!a) return false;
  // An in-process server is the same only as itself (its instance does not stringify).
  if (a.type === "sdk" || b.type === "sdk") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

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

/** Which system-prompt variant a turn on a key needs (see LiveSessionManagerDeps.promptVariant). */
export interface PromptVariantNeed {
  /** The shared variant: the dm: prompt without private index lines and private people. */
  shared: boolean;
  /**
   * The turn may run on nothing else. True for a turn a group is steering,
   * which must never see the full prompt. False for the owner's own turn: it
   * moves to the wanted variant when the session can be closed right now, and
   * otherwise runs on the one that is live (their own private context is
   * theirs to see; a shared prompt only shows them less).
   */
  required: boolean;
}

/**
 * How long a turn waits for the SDK to reload changed skills before it goes
 * ahead anyway (the reload is then left to finish on its own).
 */
export const SKILLS_RELOAD_WAIT_MS = 5_000;

/** Upper bound on how long /rewind waits for a stopped session to wind down. */
export const REWIND_SUSPEND_TIMEOUT_MS = 10_000;
/** How long a forced compaction lets a turn already running on the session finish before interrupting it. */
export const FORCE_COMPACT_IDLE_WAIT_MS = 5 * 60_000;

/** A key held for a forced compaction (`holdForForceCompact`). `release` MUST be called (finally). */
export interface ForceCompactHold {
  key: string;
  release: () => void;
  /** Set when the closed session's CLI outlived the wait: the hold is kept until it exits. */
  untilExit?: Promise<void>;
}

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

/** Resolves true if `promise` settled within `ms`, false on timeout. Never rejects. */
async function withTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

/** One change note in flight (see LiveSessionManager.takePromptContextNote). */
export interface PromptContextTicket {
  readonly session: RuntimeSession;
  /** The snapshot before the note: restored if its turn did not complete. */
  readonly before: PromptContextLines;
  /** What goes ahead of the turn's prompt: the note and a blank line. */
  readonly prefix: string;
}

/** The most transcript records a hand-off reads: far more than its budget shows. */
const HANDOFF_READ_LIMIT = 500;

function sameHandoff(a: OwedHandoff, b: OwedHandoff): boolean {
  return a.runtime === b.runtime && a.sinceSeq === b.sinceSeq && a.untilSeq === b.untilSeq;
}

/**
 * One hand-off in flight (see LiveSessionManager.handoffPrompt): the stretch
 * of the transcript the session of `runtime` did not see, put ahead of the
 * turn's prompt. Settled by the turn runner with the same rule as the memory
 * note (`settleHandoff`).
 */
export interface HandoffTicket {
  readonly key: string;
  readonly runtime: RuntimeId;
  /** What goes ahead of the turn's prompt: the hand-off and a blank line. */
  readonly prefix: string;
}

/** What the gates and the prompt of an OpenCode session read from the manager, per call. */
export interface OpencodeSessionHooks {
  /** The lines the prompt was built from (as `SessionContext.onPromptContext`). */
  onPromptContext(context: PromptContextLines): void;
  isOwnAudienceTurn(): boolean;
  fullAccess?: () => boolean;
  scopedCallerKey(): string;
  groupAccess?: BarredGroupAccessFor;
  noteSandboxedCall?: (text: string) => void;
  backgroundLaunchDenial(): string | null;
  spawnDenial(): string | null;
  resumeGate?: (taskId: string) => string | null;
  /**
   * A group's title, participants and listen mode as the session is built
   * (`buildGroupContext`, as the Claude path's `SessionContext.group`): the
   * prompt's Group Chat Context block. Absent for a key that is not a group's.
   */
  group?: SessionContext["group"];
}

/** One OpenCode session to build: what `prepare()` and `open()` take, less what the manager itself adds. */
export interface OpencodeSessionRequest {
  prepare: Omit<OpencodePrepareRequest, "resumeId">;
  open: Omit<OpencodeOpenRequest, "prepared" | "onToolResult" | "recordUsage">;
}

/**
 * What the manager needs to run a key's session on OpenCode. With the switch
 * off (`enabled()` false) the only thing asked is `getSessionLink`, for a
 * key that has no Claude conversation to resume or whose resume failed: a
 * key left on OpenCode keeps its conversations when the switch is turned off.
 * With it on, `chooseRuntime` is asked for every session built, and the rest
 * is used after it answered "opencode" or for a key linked on OpenCode.
 */
export interface OpencodeSessionDeps {
  /** `runtimes.opencode.enabled`, read each time. */
  enabled(): boolean;
  /**
   * `runtimes.opencode.groups`, read each time: a `dm:` session on OpenCode
   * serves a turn that is not the owner's own (a summoned group's) with its
   * shared prompt (`foreignTurnOnOpencode`). Absent: false.
   */
  groups?(): boolean;
  /**
   * Retire the key's Claude conversation and keep the links parked on its
   * entry with the key, in one registry write (the store's
   * `retireSdkSessionId`). Throws when the write fails, with nothing changed.
   */
  retireKeepingParked(key: string): void;
  /** Which runtime a new session for `key` runs on, and on which model (runtime/select.ts), from the model chosen for the key. */
  chooseRuntime(key: string): RuntimeChoice;
  /**
   * The OpenCode runtime, loaded on first use. Rejects, with a message the
   * owner is shown, when it is not installed or does not load: the turn
   * fails with it and nothing runs. `key`: the session it is for (the message
   * says how to switch that one back).
   */
  runtime(key: string): Promise<OpencodeSessionRuntime>;
  buildRequest(key: string, model: ModelRef, hooks: OpencodeSessionHooks): OpencodeSessionRequest;
  /**
   * OpenCode no longer has `sessionId`, the key's conversation: may a new one
   * take its place? Absent: yes. No for a task that has finished a turn: it
   * would go on without its history and could repeat what it did.
   */
  mayStartOver?(key: string, sessionId: string): boolean;
  /** The key's active registry link and its runtime. */
  getSessionLink(key: string): { runtime: RuntimeId; id: string } | undefined;
  /** The OpenCode conversation the key resumes: its active link when that is an OpenCode one, else the one set aside. */
  resumeId(key: string): string | undefined;
  /**
   * Make `to` the runtime of the key's active link, setting the other
   * runtime's link aside with `seenSeq`, the last transcript seq its session
   * has seen (SessionStore.switchRuntimeLink), and recording `handoff`, what
   * the session of `to` is owed, in the same write when it is a switch.
   * Returns the id now active for `to`, if any. `startId`: the session `to`
   * starts on.
   */
  switchRuntimeLink(key: string, to: RuntimeId, seenSeq: number, startId?: string, handoff?: { sinceSeq: number; untilSeq: number; skip?: readonly number[] }): { id: string | undefined };
  /** A turn of `key` on OpenCode completed (or failed): Tomo's context check for it (agent/opencode-context-nudger.ts). */
  afterTurn?(key: string, reading: QueryResult | null): void;
  /** The last seq the session of `runtime` set aside on the key had seen, when one is set aside. */
  parkedSeenSeq(key: string, runtime: RuntimeId): number | undefined;
  /** The hand-off the key's entry records as owed (SessionStore.owedHandoff). */
  owedHandoff(key: string): OwedHandoff | undefined;
  /** That hand-off was told (SessionStore.settleHandoff). */
  settleHandoff(key: string, told: OwedHandoff): void;
  /** The switching turn's records reached its session: that hand-off leaves them out (SessionStore.skipHandoffInput). */
  skipHandoffInput(key: string, owed: OwedHandoff, skip: readonly number[]): void;
  /** The last transcript seq before the key's current conversation began, if on record (SessionStore.conversationStartSeq). */
  conversationStartSeq(key: string): number | undefined;
  /**
   * The key's transcript records with seq in [fromSeq, toSeq], oldest first,
   * read from the whole transcript (archives included, not only the tail held
   * in memory), at most the newest `limit`, and whether every file could be
   * read (SessionStore.readTranscriptRange).
   */
  transcriptRange(key: string, fromSeq: number, toSeq: number, limit: number): { records: SessionMessage[]; complete: boolean };
}

/**
 * The narrow surface the session lifecycle needs from the Agent: the durable
 * SDK-session registry, per-session option assembly (MCP wiring, group
 * context), and the post-turn context-pressure hook.
 */
export interface LiveSessionManagerDeps {
  /**
   * The workspace prompt parts whose change retires the live sessions that
   * compact in-process (SOUL, AGENT, IDENTITY, harness rules; see
   * sweepPromptChanges) — hashed to detect a change. NOT MEMORY.md
   * or the people roster: those reach a live session as a note instead (see
   * `promptContextSnapshot` and `takePromptContextNote`). Per-session blocks
   * and the SDK cache-boundary marker do not belong here either. A block array
   * is accepted and flattened, so the marker itself never moves the hash.
   */
  buildIdentityPrompt(): string | readonly string[];
  /**
   * MEMORY.md and roster lines as a prompt built now for `key` would hold
   * (`promptContextSnapshot` in workspace/index.ts), re-read before each turn
   * and compared with the lines the session's prompt was built from (handed
   * over by the prompt build itself, `SessionContext.onPromptContext`).
   * `strict: true` throws rather than return a partial read; `strict: false`
   * reads as the prompt builder does. Optional: without it a live session is
   * never told of a memory change.
   */
  promptContextSnapshot?(key: string, opts: { strict: boolean }): PromptContextLines;
  getSdkSessionId(key: string): string | undefined;
  /**
   * `replaces`: the id stored before the conversation's first turn, when the SDK ran it under another (corrected in place).
   * `runtime`: passed for a session that is not a Claude one, and only then.
   */
  setSdkSessionId(key: string, sessionId: string, replaces?: string, runtime?: RuntimeId): void;
  clearSdkSessionId(key: string): void;
  /**
   * The persisted SDK usage baseline for the session `key` links to — what a
   * resumed session's cumulative cost/token totals are differenced against.
   */
  getUsageBaseline(key: string, sdkSessionId: string): UsageBaseline | undefined | Promise<UsageBaseline | undefined>;
  updateStats(key: string, result: QueryResult): void;
  /**
   * One SDK result's usage-ledger row (see UsageRecorder), for every result,
   * background turns included. The row also carries the cumulative snapshot
   * that `getUsageBaseline` reads back first on the next resume.
   */
  recordUsage?(key: string, build: () => UsageLedgerRow | undefined, onWritten: () => void): void;
  /** Transcript messages for pre-resume repair. */
  getSessionMessages(key: string): SessionMessage[];
  /** Per-session model override, if any. */
  getModelOverride(key: string): string | undefined;
  /**
   * The second runtime (see OpencodeSessionDeps). Absent: every session is a
   * Claude one, built exactly as before there was a second runtime, and
   * nothing of OpenCode is read, loaded or called.
   */
  opencode?: OpencodeSessionDeps;
  /** Per-session internal MCP server bound to the caller's session key. */
  createInternalMcpServer(key: string): McpSdkServerConfigWithInstance;
  /** The resume cap's SendMessage gate for a session (see sdk-options resumeGate). Undefined ⇒ not installed. */
  resumeGate?: (key: string, taskId: string) => string | null;
  /** External MCP servers with OAuth, authorize-URL forwarding bound to the key. */
  buildExternalMcpServers(key: string): Promise<Record<string, McpServerConfig>>;
  /**
   * For a group's own session: the configured MCP servers its policy names
   * now, which can change while the session is live. Undefined for every other
   * key: no limit.
   */
  groupMcpServers?(key: string): readonly string[] | undefined;
  /**
   * For a group's own session (not the owner's equal's): whether its policy
   * gives it the sub-session tools now (`subsessions`). Its tool list is fixed
   * when the session is built, so an idle session built the other way is closed
   * before a turn and resumed with the new list. Undefined for every other key.
   */
  groupTasksOn?(key: string): boolean | undefined;
  /**
   * For a group's own session (not the owner's equal's): what else of its
   * policy is fixed into the session when it is built (Tomo's tools it turns
   * off, file writes), as one comparable string. Handled like `groupTasksOn`.
   */
  groupSessionLimits?(key: string): string | undefined;
  /**
   * For a group's own session, the owner's equal's too: its policy's `model`
   * (null: none), which it is opened with. Changed, an idle session is
   * resumed as for `groupSessionLimits`. Undefined for any other key.
   */
  groupSessionModel?(key: string): string | null | undefined;
  /** Group metadata snapshot for the system prompt — undefined for non-groups. */
  buildGroupContext(key: string): SessionContext["group"];
  /**
   * A sub-session's own prompt and limits — undefined for every other key.
   * Such a session gets no MEMORY.md / roster snapshot (its prompt has
   * neither), so it never takes memory-change notes, and an identity-prompt
   * change does not retire it (its prompt does not include the identity).
   */
  subsessionContext?(key: string): SessionContext["subsession"];
  /**
   * The prompt variant the turn being dispatched on `key` needs, read at
   * dispatch (and when a session is built) from what is live then: the
   * audiences of every turn registered on the key, and whether a group is
   * summoned into it. Only a dm: key ever answers `shared`. Absent: every
   * session has the full prompt, as before.
   */
  promptVariant?(key: string): PromptVariantNeed;
  /**
   * Does the turn currently in flight on `key` belong to that session?
   * (`Agent.isOwnAudienceTurn`.) False while a summoned group is steering a
   * dm: session, and for a batch spanning several audiences. Read per tool
   * call by the private-memory PreToolUse guard, so it must be a live query
   * and not a value snapshotted at session creation.
   */
  isOwnAudienceTurn(key: string, agentId?: string): boolean;
  /** Who sent the turn in flight on `key`, when one person did (Agent.soleSender). Read per MCP call. */
  soleSender?(key: string, callId: string | undefined): TurnSender | undefined;
  /** Must a message not steer into what is running on `key` now (a turn routed to the app, agent/doorbell.ts)? Asked at injection. */
  refusesSteer?(key: string): boolean;
  /** Does the turn in flight on `key` belong to a `groupFullAccess` group? (`Agent.fullAccessGroup`.) A live query, like the one above. */
  fullAccess?(key: string, agentId?: string): boolean;
  /**
   * The key the turn in flight on `key` is scoped to (`Agent.scopedCallerKey`),
   * which is the steering group's key on a summoned turn. Read per tool call by
   * the private-memory guard so a summoned turn inherits its group's
   * access; a live query for the same reason as above.
   */
  scopedCallerKey(key: string, agentId?: string): string;
  /** Whose the key's subagents are (subagent-audiences.ts). Undefined for a key that needs none of it. */
  subagents?(key: string): (SubagentScope & { matched(callId: string | undefined, agentId: string): void; answered(callId: string, failed: boolean): void }) | undefined;
  /** What the guard holds a barred turn of `groupKey` on session `key` to, per
   *  tool call (its policy plus live Allow-once grants). Optional: absent ⇒
   *  the policy alone. */
  groupAccess?(key: string, groupKey: string, opts: { once: boolean; agentId?: string }): BarredGroupAccess;
  /** A sandboxed call on `key`, for a later permission card's trigger line. */
  noteSandboxedCall?(key: string, text: string): void;
  handleMcpElicitation(key: string, request: ElicitationRequest): Promise<ElicitationResult>;
  /** Delivery plumbing for SDK-initiated (unowned) turns. */
  createUnownedTurnRequest(key: string): TurnRequest | undefined;
  /** Observe persisted SDK tool-result events for daemon control handshakes. */
  handleToolResult?(key: string, toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall): void;
  /** A turn on this session just finished (successfully or with an SDK error). */
  handleTurnComplete?(key: string): void;
  /** A compact ran on the session during the turn that just ended. */
  onCompacted?(key: string): void;
  /** Post-turn context-pressure check (Agent.maybeNudgeCompact). */
  maybeNudgeCompact(key: string, ctx: QueryResult | null): void;
  /**
   * After a turn: is the context full enough (or did the turn end on "Prompt
   * is too long") for the harness to compact the session itself
   * (agent/force-compactor.ts)? True when a forced compaction was started —
   * then the nudge ladder is skipped for this turn. Absent: never.
   */
  onContextOverflow?(key: string, reading: QueryResult | null, reason: "threshold" | "prompt-too-long" | "turn-failed"): boolean;
  /**
   * A mounted external MCP server rejected a tool call for authorization
   * reasons: refresh its OAuth token (non-interactively) so the refreshed
   * config comes back through hotMountExternalMcpServer. The outcome feeds
   * the reporting session's retry budget.
   */
  refreshExternalMcpToken(serverName: string): Promise<McpAuthRefreshOutcome>;
  /**
   * The owner-notice path (Agent.notifyOwner), for an MCP server automatic
   * reconnects could not bring back. Absent: logged only.
   */
  notifyOwner?(text: OwnerText): Promise<boolean>;
  /** The last MCP state seen per server, on change (`McpHealthMonitorDeps.onServerStates`). Absent: not recorded. */
  recordMcpServerStates?(servers: Record<string, McpServerSeen>): boolean;
}

/** How long an explicit (web / chat) reconnect is waited for; under the web's MCP_RECONNECT_RPC_TIMEOUT_MS. */
export const MCP_MANUAL_RECONNECT_WAIT_MS = 20_000;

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
  /** Keys whose current SDK session id could not be written to the registry; retried on the next turn completion. */
  private unpersistedLinks = new Set<string>();
  /** The id each session started as a NEW conversation was given (sdkOptions newSdkSessionId). */
  private readonly plannedIds = new WeakMap<RuntimeSession, string>();
  /** The runtime each published session runs on. */
  private readonly runtimeOf = new WeakMap<RuntimeSession, RuntimeId>();
  private externalMcpServersBySession = new Map<string, ReadonlySet<string>>();
  private mcpServerConfigsBySession = new Map<string, Record<string, McpServerConfig>>();
  /** Each session's `passSender` proxies (sender-proxy.ts): what it is handed, built and pushed again alike, closed with it. */
  private senderProxiesBySession = new Map<RuntimeSession, SenderProxies>();
  private hotMountQueue: Promise<void> = Promise.resolve();
  /** The servers a group's session was last given (`groupMcpServers`), by session: compared before each of its turns. */
  private groupMcpGiven = new WeakMap<RuntimeSession, string>();
  /** Whether a group's session was built with the sub-session tools (`groupTasksOn`), by session. */
  private groupTasksGiven = new WeakMap<RuntimeSession, boolean>();
  /** What else of a group's policy its session was built with (`groupSessionLimits`), by session. */
  private groupLimitsGiven = new WeakMap<RuntimeSession, string>();
  /** The policy model each group session was opened with (`groupSessionModel`). */
  private groupModelGiven = new WeakMap<RuntimeSession, string | null>();
  // Sessions whose system prompt is out of date (workspace changed since they
  // were built). They STAY in liveSessions so in-flight conversations keep
  // their steering target; each is retired at its next idle boundary instead
  // of all at once — see sweepPromptChanges().
  private promptStale = new Set<RuntimeSession>();
  /** The memory index and roster each live session was built with (or last told about). */
  private promptContext = new WeakMap<RuntimeSession, PromptContextLines>();
  /** The change note in flight for a session, at most one: put back (its
   *  `before` restored) if the turn carrying it did not complete, so the
   *  change is told again. Keyed by the session, so a replacement session
   *  never inherits it. */
  private promptContextUntold = new WeakMap<RuntimeSession, PromptContextTicket>();
  /**
   * Per key: the hand-off in flight, at most one (see handoffPrompt): what
   * it tells, its ticket, the request carrying it and whether the prompt that
   * last reached a session had it. What is OWED lives in the registry
   * (`SessionEntry.handoff`), so it survives a restart; only this does not,
   * and a turn cut by the restart never counts as told anyway.
   */
  private handoffTaken = new Map<string, { owed: OwedHandoff; ticket: HandoffTicket; req: RunWithRetryRequest; carried: boolean }>();
  /**
   * Per key: a switch to OpenCode whose registry write failed at publish
   * (setOpencodeLink), held until the write is retried: what the session set
   * aside had seen when the switch was made, and the hand-off owed (undefined
   * once told meanwhile). The session runs regardless, so its first turn must
   * neither miss the hand-off nor move what the other session counts as seen.
   */
  private unwrittenSwitch = new Map<string, { to: RuntimeId; seen: number; owed: OwedHandoff | undefined }>();
  /**
   * Per key: the transcript records of the turn being dispatched (its
   * `transcriptSeqs`), while it is, for a turn that can take a hand-off. A
   * session built meanwhile is built for it, and a switch made by that build
   * knows exactly which records are that turn's input (see switchLink).
   */
  private turnInDispatch = new Map<string, readonly number[]>();
  /**
   * Per key: the records of the turn a switch was just made for, and the
   * hand-off that switch recorded, until that turn's prompt reaches the
   * session (skipHandedOver) or the next switch replaces it. Matched by the
   * request's own `transcriptSeqs` array, so no other turn's hand-over uses it.
   */
  private skipOnHandOver = new Map<string, { seqs: readonly number[]; owed: OwedHandoff }>();
  /**
   * Per key: a hand-off that held nothing but the input of the turn being
   * sent, and that turn's records: settled when its prompt reaches the
   * session (see handoffPrompt), matched by the same array.
   */
  private settleOnHandOver = new Map<string, { seqs: readonly number[]; owed: OwedHandoff }>();
  /** Live sessions built with the SHARED prompt variant (dm: keys only). Absent: the full prompt. */
  private sharedPrompt = new WeakSet<RuntimeSession>();
  private readonly subscriptionRoutes = new WeakMap<RuntimeSession, { profile: SubscriptionProfile; monitor: SubscriptionProfileMonitor; rejections: number; sent: boolean }>();
  /** Which subscription profile each conversation runs on. A conversation keeps its account;
   *  only a new conversation (or, with the failover flag, an exhausted account) picks again. */
  private readonly profileBinding = new ProfileBindings(config.dbPath && config.dbPath !== ":memory:" ? join(dirname(config.dbPath), "profile-bindings.json") : undefined);
  /** A first, rejected turn can return its planned id before the CLI has ever written it. */
  private readonly firstQuotaRetry = new Map<string, string>();
  /** What a dm: conversation's full prompt showed (or was last told) when its
   *  session was closed for the shared variant. The full session that resumes
   *  the same conversation sends the SDK's record of that prompt, not the
   *  files as they are by then, so it is compared against this. Dropped when
   *  the conversation is compacted: the record goes with it. */
  private fullPromptContext = new Map<string, { sdkSessionId: string; lines: PromptContextLines }>();
  private liveSessionCreates = new Map<string, Promise<RuntimeSession>>();
  private lastPromptHash: string = "";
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

  /** SDK-reported MCP health: lifecycle logs, pre-turn reconnect, owner notice. */
  private readonly mcpHealth: McpHealthMonitor;
  /** Owner notices for SDK informational warnings, deduped per tag and session. */
  private readonly informationalNotices: InformationalNotices;
  /** Keys held by an explicit MCP reconnect: a turn waits (bounded) for it to finish. */
  /** The skills-folder fingerprint each live session last loaded (preTurnSkills). */
  private readonly skillsLoaded = new WeakMap<RuntimeSession, string | null>();
  /** A reload still out (it outlived SKILLS_RELOAD_WAIT_MS): no second one meanwhile. */
  private readonly skillsReloading = new WeakMap<RuntimeSession, Promise<void>>();
  private mcpReservations = new Map<string, Promise<unknown>>();

  /**
   * `runtime`: what opens a session (runtime/session.ts). The Claude runtime
   * is the only one; a test passes its own to hand the manager a session of
   * another shape.
   */
  constructor(private readonly deps: LiveSessionManagerDeps, private readonly runtime: ClaudeSessionRuntime = new ClaudeRuntime()) {
    this.mcpHealth = new McpHealthMonitor({
      notifyOwner: async (text) => (await this.deps.notifyOwner?.(text)) === true,
      ...(deps.recordMcpServerStates ? { onServerStates: (servers: Record<string, McpServerSeen>) => deps.recordMcpServerStates?.(servers) === true } : {}),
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
   * SDK-reported MCP connection state of up to 32 live sessions (web Study).
   * Never creates a session or probes a server. Each answer also feeds the
   * health monitor, which only logs state changes (it never reconnects from a read).
   */
  async readMcpStatuses(): Promise<Array<{ key: string; connections: McpConnection[] | null }>> {
    const sessions = [...this.liveSessions].filter(([, session]) => session.isAlive()).slice(0, 32);
    return Promise.all(sessions.map(async ([key, session]) => {
      // No tooling: the state is unknown, as for a session that did not answer.
      const connections = await (session.tooling?.readMcpStatus() ?? null);
      this.observeMcpStatus(key, session, connections, "status-read");
      return { key, connections };
    }));
  }

  /**
   * One key's SDK-reported MCP connections: `undefined` when the key has no
   * live session (never creates one), `null` when it did not answer.
   */
  async readMcpStatus(key: string): Promise<McpConnection[] | null | undefined> {
    const session = this.liveSessions.get(key);
    if (!session?.isAlive()) return undefined;
    const connections = await (session.tooling?.readMcpStatus() ?? null);
    this.observeMcpStatus(key, session, connections, "status-read");
    return connections;
  }

  /**
   * Hand a status answer to the health monitor (logging only) if `session`
   * is still the key's live session: a stale answer must not speak for its
   * replacement.
   */
  private observeMcpStatus(key: string, session: RuntimeSession, connections: McpConnection[] | null, trigger: string): void {
    if (this.liveSessions.get(key) !== session || !session.isAlive()) return;
    this.mcpHealth.observe(key, connections, trigger);
  }

  /**
   * An explicit reconnect of one server on the key's live session (never
   * creates one). Only while no turn runs or is on its way: the session is
   * then reserved, and a turn that arrives waits for the reconnect (bounded
   * like the pre-turn one).
   */
  async reconnectMcpServer(key: string, server: string): Promise<"reconnected" | "failed" | "busy" | "no-live-session"> {
    const session = this.liveSessions.get(key);
    if (!session?.isAlive()) return "no-live-session";
    // No tooling: this session can reconnect nothing, so it is not reserved
    // for an attempt that could only fail ("busy" would say: try again).
    if (!session.tooling) return "failed";
    if (this.hasTurnInFlight(key) || this.mcpReservations.has(key)) return "busy";
    // Re-checked after waiting on another reconnect of the server: the session
    // must still be ours (reserved, idle, current), or we give up. Only
    // called after an await, so `reservation` below is set by then.
    const stillAllowed = () => this.mcpReservations.get(key) === reservation && this.liveSessions.get(key) === session
      && session.isAlive() && !session.isBusy();
    const run = this.mcpHealth.reconnectNow(key, server, (name) => this.reconnectOn(key, session, name), stillAllowed);
    const reservation: Promise<unknown> = run.finally(() => { if (this.mcpReservations.get(key) === reservation) this.mcpReservations.delete(key); });
    this.mcpReservations.set(key, reservation);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([run, new Promise<"failed">((resolve) => { timer = setTimeout(() => resolve("failed"), MCP_MANUAL_RECONNECT_WAIT_MS); })])
      .finally(() => clearTimeout(timer));
    return outcome;
  }

  /** Reconnect `server` on exactly `session`, if it is still the key's live session. */
  private async reconnectOn(key: string, session: RuntimeSession, server: string): Promise<void> {
    if (this.liveSessions.get(key) !== session || !session.isAlive()) throw new Error("session replaced");
    // As LiveSession on an SDK without the call: the reconnect fails.
    const tooling = session.tooling;
    if (!tooling) throw new Error("this session cannot reconnect an MCP server");
    await tooling.reconnectMcpServer(server);
  }

  /**
   * Before a turn, holding the session: wait out an explicit reconnect, then
   * read the MCP state and let the monitor reconnect failed servers — all
   * bounded (MCP_PRE_TURN_WAIT_MS) so a hung SDK call cannot hold the turn.
   * Skipped on a session's first turn (its CLI may still be starting; the
   * read would only time out). Never throws.
   */
  private async preTurnMcp(key: string, session: RuntimeSession): Promise<void> {
    try {
      const reservation = this.mcpReservations.get(key);
      if (reservation && !await withTimeout(reservation, MCP_PRE_TURN_WAIT_MS)) {
        // The turn goes ahead: the reservation is no longer the reconnect's,
        // so one still queued behind another session's gives up (busy).
        if (this.mcpReservations.get(key) === reservation) this.mcpReservations.delete(key);
        log.warn({ key }, "Explicit MCP reconnect still running; starting the turn anyway");
      }
      // No tooling: there is no state to read and nothing to reconnect.
      const tooling = session.tooling;
      if (!tooling || session.lastResult === null || this.liveSessions.get(key) !== session || !session.isAlive()) return;
      await this.syncGroupMcp(key, session);
      if (this.liveSessions.get(key) !== session || !session.isAlive()) return;
      const connections = await tooling.readMcpStatus();
      if (this.liveSessions.get(key) !== session || !session.isAlive()) return;
      await this.mcpHealth.beforeTurn(key, connections, (server) => this.reconnectOn(key, session, server));
    } catch (err) {
      log.warn({ key, err }, "Pre-turn MCP check failed; starting the turn anyway");
    }
  }

  /** A new set of `passSender` proxies for a session of `key`, each naming the turn's sender by the call (Agent.soleSender). */
  private newSenderProxies(key: string): SenderProxies {
    return new SenderProxies({
      passes: (name) => config.mcpServers?.[name]?.passSender === true,
      make: (name, server) => senderProxy(name, server, {
        sender: (callId) => this.deps.soleSender?.(key, callId),
        cwd: config.workspaceDir,
        version: getCurrentVersion(),
      }),
    });
  }

  /** Close a session's passSender proxies and forget them. */
  private closeSenderProxiesOf(session: RuntimeSession): void {
    void this.senderProxiesBySession.get(session)?.close();
    this.senderProxiesBySession.delete(session);
  }

  /** The live session's proxies (a set made now if it has none, as for a session built before them). */
  private senderProxiesOf(key: string, session: RuntimeSession): SenderProxies {
    let proxies = this.senderProxiesBySession.get(session);
    if (!proxies) this.senderProxiesBySession.set(session, proxies = this.newSenderProxies(key));
    return proxies;
  }

  /**
   * Before a group's turn: when the owner opened or closed an MCP server for
   * the group since its session got its servers, give it the new set. What a
   * group may call is decided on the call, so this is only about what the
   * model sees; a failure is logged and tried again before the next turn.
   */
  private async syncGroupMcp(key: string, session: RuntimeSession): Promise<void> {
    const wanted = JSON.stringify(this.deps.groupMcpServers?.(key));
    if (wanted === undefined || this.groupMcpGiven.get(session) === wanted) return;
    const operation = this.hotMountQueue.then(async () => {
      const raw = await this.deps.buildExternalMcpServers(key);
      const internal = this.mcpServerConfigsBySession.get(key)?.[TOMO_INTERNAL_MCP_NAME];
      if (!internal || this.stopping || this.liveSessions.get(key) !== session || !session.isAlive()) return;
      const prepared = this.senderProxiesOf(key, session).prepare(raw, true);
      const servers = prepared.servers;
      let result: Awaited<ReturnType<LiveSessionManager["pushMcpServers"]>>;
      try {
        result = await this.pushMcpServers(key, session, { ...servers, [TOMO_INTERNAL_MCP_NAME]: internal });
      } catch (err) {
        prepared.abort();
        throw err;
      }
      // Taken: the session's proxies are the new set's. Not (unsupported, or another session now): it keeps the old.
      // Re-checked after the await: the session may have closed or been replaced since the push returned.
      const current = this.liveSessions.get(key) === session && session.isAlive();
      if (typeof result === "object" && current) prepared.commit();
      else prepared.abort();
      if (result === "replaced" || !current) return;
      this.groupMcpGiven.set(session, wanted);
      log.info({ key, servers: Object.keys(servers), ...(result === "unsupported" ? { unsupported: true } : { errors: result.errors }) }, "The MCP servers open to this group changed; its session was given the new set");
    });
    this.hotMountQueue = operation.catch((err) => { log.warn({ key, err }, "Could not change a group session's MCP servers; tried again before its next turn"); });
    if (!await withTimeout(this.hotMountQueue, MCP_PRE_TURN_WAIT_MS)) log.warn({ key }, "Changing a group session's MCP servers is taking long; starting the turn anyway");
  }

  /** The workspace skills folder every session loads from (undefined without a workspace). */
  private skillsDir(): string | undefined {
    const dir = (config as { workspaceDir?: unknown }).workspaceDir;
    return typeof dir === "string" && dir ? workspaceSkillsDir(dir) : undefined;
  }

  /**
   * Before a turn, holding the session (never during one): when the skills
   * folder changed since this session last loaded it, ask the SDK to reload
   * its skills, so a skill added or edited is there from the next message
   * without a new session. Skipped on a session's first turn (its CLI may
   * still be starting; the change is caught on the next one). An unreadable
   * folder is no reason to reload. The new state counts as loaded only once
   * the SDK confirms it (or cannot reload at all): a reload that failed is
   * tried again before the next turn, never in a loop. A reload that does not
   * answer within SKILLS_RELOAD_WAIT_MS is left to finish and the turn goes
   * ahead (a hung SDK call must not hold the conversation); no second one
   * starts while it is out. Never throws.
   */
  private async preTurnSkills(key: string, session: RuntimeSession): Promise<void> {
    try {
      const dir = this.skillsDir();
      // No tooling: the runtime cannot reload skills, so a change is not looked for.
      const tooling = session.tooling;
      if (!tooling || !dir || session.lastResult === null || !this.skillsLoaded.has(session) || this.skillsReloading.has(session)) return;
      const current = skillsDirSignature(dir);
      if (current === null || current === this.skillsLoaded.get(session)) return;
      if (this.liveSessions.get(key) !== session || !session.isAlive() || session.isBusy()) return;
      const reload = tooling.reloadSkills().then((done) => {
        this.skillsLoaded.set(session, current);
        if (done) log.info({ key }, "Skills folder changed; reloaded the session's skills");
      }, (err: unknown) => {
        log.warn({ key, err }, "Reloading skills failed; the session keeps the skills it had, and it is tried again before the next turn");
      }).finally(() => { this.skillsReloading.delete(session); });
      this.skillsReloading.set(session, reload);
      if (!await withTimeout(reload, SKILLS_RELOAD_WAIT_MS)) log.warn({ key }, "Reloading skills is taking long; starting the turn anyway");
    } catch (err) {
      log.warn({ key, err }, "Pre-turn skills check failed; starting the turn anyway");
    }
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

  mountedExternalMcpServers(key: string): ReadonlySet<string> {
    return this.externalMcpServersBySession.get(key) ?? new Set();
  }

  /**
   * Add an authenticated external server to every live session that missed it
   * at spawn time, AND replace it in sessions that are already serving it with
   * a stale token — a completed `/mcp login` or a background refresh reaches a
   * running session only through here. Calls are serialized because
   * setMcpServers replaces the complete dynamic set: two simultaneous token
   * completions must compose, rather than racing and removing one another.
   */
  hotMountExternalMcpServer(serverName: string, server: McpServerConfig): Promise<void> {
    // Shutdown has already closed every session and cleared the maps; a mount
    // enqueued now would run against a dead session and could only add work
    // to a process on its way out.
    if (this.stopping) {
      log.info({ serverName }, "Ignoring an external MCP hot-mount during shutdown");
      return Promise.resolve();
    }
    const operation = this.hotMountQueue.then(() => this.applyExternalMcpHotMount(serverName, server));
    this.hotMountQueue = operation.catch((err) => {
      log.warn({ serverName, err }, "External MCP hot-mount failed; a later session will retry");
    });
    return operation;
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
      this.sweepPromptChanges();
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
    if (session && this.storeLink(key, session, "differs", (err) => {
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
    this.fullPromptContext.delete(key);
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

  /**
   * Detect changes to the prompt's IDENTITY parts (SOUL, AGENT, IDENTITY,
   * harness rules — `buildIdentityPrompt`) and mark the live sessions that
   * compact IN-PROCESS prompt-stale (`compactsInProcess`). MEMORY.md and
   * people-roster edits do not count: a live session is told about those as a
   * note before its next turn (`takePromptContextNote`).
   *
   * WHY ONLY THOSE. The SDK records a conversation's system prompt and every
   * resume sends that record, whatever prompt it is handed. A compaction
   * inside a live process (SDK auto-compaction, `/compact`) writes a new
   * record: the prompt THAT PROCESS was started with (checked on SDK
   * 0.3.337). So for a session that compacts in-process, closing a stale
   * process before its compaction is what lets the compaction record the new
   * text. A session tomo's LCM compacts (on disk, then a reload: a new process
   * built from the current files) gains nothing from a retirement — the
   * resume replays the record either way — and lost its background work, MCP
   * connections and warm process for it. Those are left alone.
   *
   * A task session (`task:`) compacts in-process too, but is left out: its
   * prompt does not include the identity parts.
   *
   * A stale session is not retired on the spot: yanking a busy one out of the
   * map orphaned its in-flight turn as a steering target. Each is retired at
   * its own next idle boundary (no turn in flight, no queued/steered work) by
   * retireWhenIdle, so active conversations finish undisturbed.
   */
  private sweepPromptChanges(): void {
    const currentHash = this.hashString(flattenSystemPrompt(this.deps.buildIdentityPrompt()));
    if (this.lastPromptHash && currentHash !== this.lastPromptHash) {
      log.info("System prompt changed; retiring live sessions that compact in-process at their next idle boundary");
      for (const [key, session] of this.liveSessions) {
        // A closing (reaped) entry is already on its way out; retiring it
        // would drop it from the map before its CLI has exited.
        if (this.promptStale.has(session) || this.closing.has(session)) continue;
        if (!compactsInProcess(key)) continue;
        this.markPromptStale(key, session);
      }
    }
    this.lastPromptHash = currentHash;
  }

  /** Retire `session` at its next idle boundary (now, if it is idle). */
  private markPromptStale(key: string, session: RuntimeSession): void {
    this.promptStale.add(session);
    void this.retireWhenIdle(key, session);
  }

  /** The key's current memory index and roster, or undefined (no dep, or unreadable). */
  private readPromptContext(key: string, strict: boolean): PromptContextLines | undefined {
    if (!this.deps.promptContextSnapshot) return undefined;
    try {
      return this.deps.promptContextSnapshot(key, { strict });
    } catch (err) {
      log.warn({ err, key }, "Could not read the memory index / people roster for the change check");
      return undefined;
    }
  }

  /**
   * Before a turn on the key's live session: what changed in MEMORY.md and the
   * people roster since its prompt was built (or since it was last told).
   *
   * - Nothing: undefined.
   * - A small change of whole lines that a note can describe exactly
   *   (classifyPromptContextChange): the note, and a ticket for
   *   settle/restorePromptContextNote. The snapshot moves on, so each change
   *   is told once.
   * - Anything else (lines reordered, a heading added or removed, too many
   *   lines): a note that lists nothing and says to read the files again.
   *   The session is NOT retired for it: a resumed conversation goes on with
   *   the system prompt the SDK recorded on its first request (`snapshot` in
   *   the SDK's `systemPrompt` option), until it is compacted, so a new
   *   session would show the old text too, and nobody would tell it.
   * - The strict re-read failed: no lines are listed, never a guess. The same
   *   "read them again" note goes out only if the lenient read the prompt
   *   builder does differs from the snapshot, so a persistently unreadable
   *   record is not told on every turn.
   *
   * Undefined too when no live session will take the turn (the next one is
   * built from the current files anyway), when it is already being retired,
   * and when the turn is not the session's own audience (below).
   *
   * ONE NOTE IN FLIGHT PER SESSION. Turns for one key overlap (a steer joins
   * the turn running), and two notes in flight could not be rolled back
   * independently: one snapshot cannot say "the first change is untold, the
   * second is told". While a note is in flight a later turn gets none; what
   * changed meanwhile is handled by the first turn after it ends.
   */
  takePromptContextNote(key: string): PromptContextTicket | undefined {
    // Only a turn of the session's own audience: a summoned group's turn (or
    // a mixed batch) on a dm: session must not be handed private index lines
    // or private people. Nothing is read and the snapshot stays, so the
    // change waits for the owner's next turn.
    if (!this.deps.isOwnAudienceTurn(key)) return undefined;
    const session = this.liveSessions.get(key);
    if (!session?.isAlive() || this.promptStale.has(session)) return undefined;
    // A session on the shared variant is told nothing and is not retired for
    // a memory change: a group is part of it, and after the switch back to
    // the full prompt the change is told from there (fullPromptContext).
    if (this.sharedPrompt.has(session)) return undefined;
    if (this.promptContextUntold.has(session)) return undefined;
    const before = this.promptContext.get(session);
    if (!before) return undefined;
    const strict = this.readPromptContext(key, true);
    const now = strict ?? this.readPromptContext(key, false);
    if (!now) return undefined;
    const change = classifyPromptContextChange(before, now);
    if (change.kind === "none") return undefined;
    const listed = strict && change.kind === "note" ? change.body : undefined;
    if (!listed) {
      log.info({ key, reason: change.kind === "reread" ? change.reason : "unreadable" }, "Memory index / roster change not listed in a note; telling the session to read it again");
    }
    const note = formatTomoEvent("memory", listed ?? rereadNote(isDmSessionKey(key)), { name: "changed" });
    const ticket: PromptContextTicket = { session, before, prefix: `${note}\n\n` };
    this.promptContextUntold.set(session, ticket);
    this.promptContext.set(session, now);
    return ticket;
  }

  /**
   * The prompt as `session` should get it. The change note is taken before
   * the turn has its session, and the session can still be replaced after
   * that (an identity change retires one that compacts in-process in
   * getOrCreateLiveSession, a session error retries on a new one). A replacement is built from the current
   * files, so a note written for its predecessor would tell it its prompt
   * shows text it does not: strip it. The ticket travels with the request
   * (`RunWithRetryRequest.contextNote`), so this never matches notes by text.
   */
  private promptForSession(key: string, ticket: PromptContextTicket | undefined, session: RuntimeSession, prompt: string): string {
    if (!ticket || ticket.session === session || !prompt.startsWith(ticket.prefix)) return prompt;
    log.info({ key }, "Dropping a memory change note written for a session that was replaced");
    return prompt.slice(ticket.prefix.length);
  }

  /** The turn that carried this change note completed: it is told. */
  settlePromptContextNote(ticket: PromptContextTicket): void {
    if (this.promptContextUntold.get(ticket.session) === ticket) this.promptContextUntold.delete(ticket.session);
  }

  /**
   * The turn that carried the last change note did not complete. The note is
   * not kept anywhere durable: it describes one session's prompt, and replayed
   * to a replacement session (built from the current files) it would claim
   * lines that may since have changed again. Instead, the same live session
   * goes back to its earlier snapshot, and its next turn describes the change
   * again from the files as they are then. A replaced session has nothing to
   * roll back.
   */
  restorePromptContextNote(ticket: PromptContextTicket): void {
    const { session } = ticket;
    if (this.promptContextUntold.get(session) !== ticket) return;
    this.promptContextUntold.delete(session);
    if (session.isAlive()) this.promptContext.set(session, ticket.before);
  }

  /**
   * Close a prompt-stale session once it is truly idle — the next message for
   * its key then starts a process with the new prompt, which the session's
   * next in-process compaction records. An already-idle
   * session closes synchronously (its idle boundary is now). Closing a busy
   * session instead would reject its in-flight turn, and runWithRetry's
   * reset-and-retry branch would re-run the whole turn, repeating side effects
   * its first half already performed — so the close waits for true idleness.
   *
   * Closed like any session whose conversation goes on (closeToResume): an
   * SDK id the registry has not stored yet is stored first (a refused write
   * is logged, and the session closes anyway), and the entry stays, closing,
   * until the CLI child has exited. Retiring used to drop the entry at once
   * and skip the store, so the next session could resume another
   * conversation than this one, next to a child still writing.
   */
  private async retireWhenIdle(key: string, session: RuntimeSession): Promise<void> {
    // waitForIdle resolves when no turn is in flight, but a queued send()
    // woken by the same turn-completion can start a new turn before this
    // continuation runs — re-check so a live conversation is never cut.
    //
    // Background tasks count too. A turn that launched a background subagent
    // ends while the subagent keeps working, and close() kills it mid-run —
    // so an edit to a prompt file (SOUL.md…) during a long agent run used to
    // cut the agent off. Wait for the SDK to report the
    // background set empty, but only up to a cap: a hung task must not keep
    // a stale prompt alive forever.
    // The cap starts at the first foreground-idle moment with background work,
    // not when retirement was scheduled: a long turn must not use it up and
    // leave a subagent it launched at the very end with no wait at all.
    let backgroundDeadline: number | null = null;
    let backgroundCapHit = false;
    // Every exit from a wait re-checks isBusy(): a new turn can start while
    // we wait on background work, and retiring then would reject it.
    // A runtime with no background tasks is never waited on: idle is idle.
    const tasks = session.tasks;
    const waitingOnBackground = () =>
      !!tasks && (tasks.hasActiveBackgroundTasks() || tasks.isAwaitingTaskReport());
    while (session.isAlive() && (session.isBusy() || (waitingOnBackground() && !backgroundCapHit))) {
      if (session.isBusy()) {
        await session.waitForIdle();
        continue;
      }
      backgroundDeadline ??= Date.now() + PROMPT_RETIRE_BACKGROUND_WAIT_MS;
      const remaining = backgroundDeadline - Date.now();
      if (remaining <= 0) {
        backgroundCapHit = true;
      } else if (tasks?.hasActiveBackgroundTasks()) {
        log.info({ key }, "Prompt-stale session has live background tasks; deferring retirement");
        if (!(await tasks.waitForBackgroundIdle(remaining))) backgroundCapHit = true;
      } else {
        // Drained: wait for the follow-up turn that reports the task's
        // result. Bounded separately, since the result may instead have been
        // folded into a turn that was already running.
        if (!(await session.waitForTurnStart(Math.min(remaining, TASK_REPORT_WAIT_MS)))) {
          backgroundCapHit = true;
        }
      }
      if (backgroundCapHit) {
        log.warn({ key }, "Prompt-stale session's background work outlasted the wait; retiring at the next idle boundary");
      }
    }
    this.promptStale.delete(session);
    // Replaced or closed by another path (error reset, compact reload,
    // shutdown) while we waited — nothing left to retire.
    if (this.liveSessions.get(key) !== session) return;
    this.closeToResume(key, session);
    log.info({ key }, "Prompt-stale session retired at idle boundary");
  }

  private async createLiveSession(key: string): Promise<RuntimeSession> {
    let session = this.liveSessions.get(key);
    if (session?.isAlive()) return session;

    const generation = this.generations.get(key) ?? 0;
    // Decided before anything of the Claude runtime is prepared. Without the
    // dep, or with the switch off, there is no choice to make and nothing is asked.
    const choice = this.deps.opencode?.enabled() ? this.deps.opencode.chooseRuntime(key) : undefined;
    if (choice?.runtime === "opencode") return this.createOpencodeSession(key, generation, choice.model);
    // Read before the first await, with the registry as the turn that asked
    // for this session left it. A turn dispatched later checks again
    // (sessionForTurn): what it needs may differ by then.
    const sharedPrompt = this.deps.promptVariant?.(key).shared === true;
    const linkedId = this.deps.getSdkSessionId(key) ?? this.backToClaudeLink(key);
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
    const skillsDir = this.skillsDir();
    const skillsAtStart = skillsDir ? skillsDirSignature(skillsDir) : null;
    const groupMcp = JSON.stringify(this.deps.groupMcpServers?.(key));
    const proxies = this.newSenderProxies(key);
    // A new session: nothing it replaces, so the set is its own at once.
    const prepared = proxies.prepare(await this.deps.buildExternalMcpServers(key), true);
    prepared.commit();
    const externalMcpServers = prepared.servers;
    // Read where the tools are: the internal server below decides from the same config.
    const groupTasks = this.deps.groupTasksOn?.(key);
    const groupLimits = this.deps.groupSessionLimits?.(key);
    const groupModel = this.deps.groupSessionModel?.(key);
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
      externalMcpServers,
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
      unownedTurnRequest: () => this.deps.createUnownedTurnRequest(key),
      ...(route ? { onSubscriptionLimit: (window: "five_hour" | "seven_day", resetsAt?: number) => {
        route.rejections++;
        route.monitor.reject(route.profile.name, window, resetsAt);
      } } : {}),
      onMcpAuthError: (serverName) => this.deps.refreshExternalMcpToken(serverName),
      onInit: () => { if (session) this.linkAtInit(key, session); },
      onMcpStatus: (connections) => {
        // Only the key's current session speaks for it.
        if (session) this.observeMcpStatus(key, session, connections, "init");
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
    if (skillsDir) this.skillsLoaded.set(session, skillsAtStart);
    const published = this.publishOrDiscard(key, session, generation, linkedId, () => {
      this.runtimeOf.set(session, "claude");
      this.senderProxiesBySession.set(session, proxies);
      if (profile) this.profileBinding.set(key, profile.name);
      if (sharedPrompt && !subsession) this.sharedPrompt.add(session);
      if (plannedId) this.plannedIds.set(session, plannedId);
      if (promptContext) {
        const kept = sharedPrompt ? undefined : this.fullPromptContext.get(key);
        if (!sharedPrompt) this.fullPromptContext.delete(key);
        this.promptContext.set(session, kept && kept.sdkSessionId === resumeId ? kept.lines : promptContext);
      }
      this.armIdleReaper();
      this.externalMcpServersBySession.set(key, new Set(Object.keys(externalMcpServers)));
      if (groupMcp !== undefined) this.groupMcpGiven.set(session!, groupMcp);
      if (groupTasks !== undefined) this.groupTasksGiven.set(session!, groupTasks);
      if (groupLimits !== undefined) this.groupLimitsGiven.set(session!, groupLimits);
      if (groupModel !== undefined) this.groupModelGiven.set(session!, groupModel);
      this.mcpServerConfigsBySession.set(key, {
        ...externalMcpServers,
        [TOMO_INTERNAL_MCP_NAME]: internalMcpServer,
      });
    });
    if (!published) {
      void proxies.close();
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
   * The key's last session ran on OpenCode and this one is a Claude one: the
   * Claude conversation set aside then becomes the active link again, and the
   * OpenCode one is set aside in its turn (a later switch back resumes it).
   * Undefined, with nothing written, for every other key. Without this the
   * first Claude link written would retire the OpenCode one with the entry.
   *
   * With no Claude conversation set aside the entry is left without an id
   * until this session's first turn stores one (linkAtInit): a new
   * conversation's id is not stored before its file exists.
   *
   * A switch that cannot be written THROWS, and the build fails with it: a
   * Claude session started regardless would begin a new conversation, and its
   * first link would retire the entry with both conversations on it.
   */
  private backToClaudeLink(key: string): string | undefined {
    const opencode = this.deps.opencode;
    if (!opencode || opencode.getSessionLink(key)?.runtime !== "opencode") return undefined;
    return this.switchLink(key, "claude").id;
  }

  /**
   * Move the key's active link to `to` (OpencodeSessionDeps.switchRuntimeLink),
   * telling the store what the session set aside has seen and, with the
   * OpenCode switch on, what the session of `to` is owed, in the same write.
   *
   * With the turn the switch is made for known (`turnInDispatch`, its own
   * transcript records):
   * - the session set aside has seen everything before that turn's first
   *   record. A record of it written earlier than the last reply (a steer
   *   declined and queued behind that reply) never reached that session, and
   *   a later switch back hands it over (with that reply, which it did see).
   * - `to` is owed everything up to that turn's last record, or the last
   *   reply when one was written after it (a declined steer's turn): a human
   *   record with no reply after it before that turn (a watch turn that stayed
   *   silent, a message never answered) is handed over too, and one written
   *   after it is the input of a later turn, which its own prompt carries:
   *   left out (`skip`) from the start, also when a reply after it ends the
   *   range (two steers declined behind one reply).
   *   That turn's records are left out (`skip`) once its prompt has reached
   *   the session (`skipHandedOver`): on this turn or on any later one that
   *   takes the hand-off. A turn that ended before that (refused, stopped,
   *   failed to start) leaves them in, so the session still hears them.
   * Not known (a session built for no such turn): both are the transcript up
   * to the human records at its end (`seenBoundary`), taken to be that
   * turn's input.
   *
   * When the session set aside was itself still owed a hand-off it never
   * took, it has seen only what it had before that one.
   *
   * What `to` is owed starts after the seq its parked session had seen or,
   * the first time the conversation runs there, at its last turns since the
   * conversation began (`recentTurnsSince`, floored by `conversationStartSeq`).
   * A switch is a move from another runtime's link, or from none to a parked
   * one of `to`'s.
   *
   * A write to OpenCode that fails is held (`unwrittenSwitch`) and written
   * as it was decided when it is retried. Throws as the store's switch does.
   */
  private switchLink(key: string, to: RuntimeId, startId?: string): { id: string | undefined } {
    const opencode = this.deps.opencode!;
    const held = this.unwrittenSwitch.get(key);
    let seen: number;
    let owed: OwedHandoff | undefined;
    if (held?.to === to) {
      ({ seen, owed } = held);
    } else {
      this.unwrittenSwitch.delete(key);
      const from = opencode.getSessionLink(key)?.runtime;
      const messages = this.deps.getSessionMessages(key);
      const before = this.owedFor(key);
      const turn = this.turnInDispatch.get(key);
      const boundary = seenBoundary(messages);
      const turnStart = turn && turn.length > 0 ? Math.min(...turn) - 1 : undefined;
      const untilSeq = turnStart !== undefined ? Math.max(boundary, ...turn!) : boundary;
      const skip = turnStart !== undefined ? [...turn!] : [];
      // Human records after the turn's own, up to the reply that ends the
      // range: inputs queued for later turns (steers declined behind that
      // reply), which their own prompts carry. Left out from the start.
      const ownLast = turnStart !== undefined ? Math.max(...turn!) : untilSeq;
      const later = messages
        .filter((m) => m.role === "user" && typeof m.seq === "number" && m.seq > ownLast && m.seq <= untilSeq)
        .map((m) => m.seq!);
      seen = from !== undefined && from !== to && before?.runtime === from ? before.sinceSeq : turnStart ?? boundary;
      const parkedSeen = opencode.parkedSeenSeq(key, to);
      const switching = from !== undefined ? from !== to : parkedSeen !== undefined;
      owed = switching && opencode.enabled()
        ? {
          runtime: to,
          sinceSeq: parkedSeen ?? recentTurnsSince(messages, { untilSeq, skip, floorSeq: opencode.conversationStartSeq(key) }),
          untilSeq,
          ...(later.length > 0 ? { skip: later } : {}),
        }
        : undefined;
      if (owed && turn && skip.length > 0) this.skipOnHandOver.set(key, { seqs: turn, owed });
      else this.skipOnHandOver.delete(key);
    }
    try {
      const moved = opencode.switchRuntimeLink(key, to, seen, startId, owed && { sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq, ...(owed.skip ? { skip: owed.skip } : {}) });
      this.unwrittenSwitch.delete(key);
      return moved;
    } catch (err) {
      if (to === "opencode") this.unwrittenSwitch.set(key, { to, seen, owed });
      throw err;
    }
  }

  /**
   * The prompt of the turn a switch was made for reached the session: its
   * records are now that session's own, and the hand-off owed (if it is
   * still the one that switch recorded) leaves them out from here on, in
   * memory or in the registry. Bookkeeping: a write that fails is logged,
   * and the records are at worst told once more.
   */
  private skipHandedOver(key: string, seqs: readonly number[]): void {
    const pending = this.skipOnHandOver.get(key);
    if (pending?.seqs !== seqs) return;
    this.skipOnHandOver.delete(key);
    const skip = [...seqs];
    const held = this.unwrittenSwitch.get(key);
    if (held) {
      if (held.owed && sameHandoff(held.owed, pending.owed)) held.owed = { ...held.owed, skip: [...new Set([...(held.owed.skip ?? []), ...skip])] };
      return;
    }
    try {
      this.deps.opencode?.skipHandoffInput(key, pending.owed, skip);
    } catch (err) {
      log.warn({ err, key }, "Could not record the switching turn's input as its session's own");
    }
  }

  /** The hand-off the key owes its session: one held with a switch not yet written, else the registry's. */
  private owedFor(key: string): OwedHandoff | undefined {
    const held = this.unwrittenSwitch.get(key);
    return held ? held.owed : this.deps.opencode?.owedHandoff(key);
  }

  /** The hand-off was told: nothing is owed any more, in memory or in the registry. */
  private settleOwed(key: string, owed: OwedHandoff): void {
    const held = this.unwrittenSwitch.get(key);
    if (held) {
      if (held.owed && sameHandoff(held.owed, owed)) held.owed = undefined;
      return;
    }
    try {
      this.deps.opencode?.settleHandoff(key, owed);
    } catch (err) {
      // Still owed: told once more on the next turn, never lost.
      log.warn({ err, key }, "Could not record the hand-off as told");
    }
  }

  /**
   * The prompt with the hand-off the session is owed put ahead of it (see
   * switchLink), or the prompt as it is. Only with the OpenCode switch on,
   * for a turn that can settle it (`onHandoff`, the turn runner's) and is not
   * a steer, on a session of the runtime it is owed to, with the full prompt,
   * and only when the turn is the session's own audience: the transcript
   * holds the owner's conversation, and a summoned group's turn must not be
   * handed it (the same rule as the memory note). One in flight per key; the
   * request that took it carries it again on its retry session. Nothing to
   * tell: it is settled.
   */
  private handoffPrompt(key: string, req: RunWithRetryRequest, session: RuntimeSession, prompt: string): string {
    if (!req.onHandoff || req.steer || !this.deps.opencode?.enabled()) return prompt;
    const owed = this.owedFor(key);
    let taken = this.handoffTaken.get(key);
    // Replaced by a switch since it was taken: that ticket tells nothing any more.
    if (taken && (!owed || !sameHandoff(taken.owed, owed))) {
      this.handoffTaken.delete(key);
      taken = undefined;
    }
    if (!owed) return prompt;
    if (!taken && owed.at !== undefined && Date.now() - owed.at > HANDOFF_MAX_AGE_MS) {
      log.info({ key, runtime: owed.runtime, sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq, at: new Date(owed.at).toISOString() }, "Dropping a hand-off owed for too long: the conversation went on without it");
      this.settleOwed(key, owed);
      return prompt;
    }
    if (taken && taken.req !== req) return prompt;
    const fits = this.runtimeOf.get(session) === owed.runtime && !this.sharedPrompt.has(session) && this.deps.isOwnAudienceTurn(key);
    if (taken) {
      taken.carried = fits;
      return fits ? taken.ticket.prefix + prompt : prompt;
    }
    if (!fits) return prompt;
    // From the transcript itself: after a restart the tail in memory may
    // start after the seq the session had seen.
    const { records, complete } = this.deps.opencode.transcriptRange(key, owed.sinceSeq + 1, owed.untilSeq, HANDOFF_READ_LIMIT);
    // Part of the transcript could not be read: what is missing cannot be
    // told from what was never said, and settling would lose it for good.
    // Not told this turn; still owed, and read again by the next one.
    if (!complete) {
      log.warn({ key, runtime: owed.runtime, sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq }, "Could not read the transcript for the hand-off; it stays owed");
      return prompt;
    }
    const text = buildHandoff(records, {
      ...owed,
      ...(req.transcriptSeqs ? { turnSeqs: req.transcriptSeqs } : {}),
      earlierMissing: records.length >= HANDOFF_READ_LIMIT,
    });
    if (text === undefined) {
      // Nothing left to tell but this turn's own input: told once its prompt
      // reaches the session (settleOnHandOver). A turn that ends before that
      // leaves it owed, and the next turn is told that input.
      const ownInput = req.transcriptSeqs !== undefined && buildHandoff(records, owed) !== undefined;
      if (ownInput) this.settleOnHandOver.set(key, { seqs: req.transcriptSeqs!, owed });
      else this.settleOwed(key, owed);
      return prompt;
    }
    const ticket: HandoffTicket = { key, runtime: owed.runtime, prefix: `${text}\n\n` };
    this.handoffTaken.set(key, { owed, ticket, req, carried: true });
    req.onHandoff(ticket);
    log.info({ key, runtime: owed.runtime, sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq, chars: text.length }, "Handing the session what was said while the conversation ran on another runtime");
    return ticket.prefix + prompt;
  }

  /**
   * The turn that carried this hand-off ended. `told`: it ran to its result
   * and was not stopped or cut by shutdown (the turn runner's rule for the
   * memory note). Told, and carried by the prompt that last reached a
   * session: settled, in the registry too. Otherwise it stays owed, and the
   * next turn renders it anew. A ticket the key no longer holds (another
   * switch replaced it, /new dropped it) changes nothing.
   */
  settleHandoff(ticket: HandoffTicket, told: boolean): void {
    const taken = this.handoffTaken.get(ticket.key);
    if (taken?.ticket !== ticket) return;
    this.handoffTaken.delete(ticket.key);
    if (told && taken.carried) this.settleOwed(ticket.key, taken.owed);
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
    const groupTasks = this.deps.groupTasksOn?.(key);
    const groupLimits = this.deps.groupSessionLimits?.(key);
    const groupModel = this.deps.groupSessionModel?.(key);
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
      if (promptContext) this.promptContext.set(session, promptContext);
      if (groupTasks !== undefined) this.groupTasksGiven.set(session, groupTasks);
      if (groupLimits !== undefined) this.groupLimitsGiven.set(session, groupLimits);
      if (groupModel !== undefined) this.groupModelGiven.set(session, groupModel);
      // What the key's last Claude session had mounted is not this session's.
      this.externalMcpServersBySession.delete(key);
      this.mcpServerConfigsBySession.delete(key);
      this.armIdleReaper();
      // The conversation exists already (prepare made or found it), so its
      // link is stored now, not at the first turn's end.
      try {
        this.setOpencodeLink(key, prepared.sessionID);
        this.unpersistedLinks.delete(key);
      } catch (err) {
        this.unpersistedLinks.add(key);
        log.error({ err, sessionId: prepared.sessionID, key }, "Could not persist the OpenCode session link; will retry after the next turn");
      }
    }, () => opencode.resumeId(key));
    if (!published) return session;
    log.info({ key, resume: prepared.resumed, runtime: "opencode", model: `${model.providerID}/${model.modelID}` }, "Live session created");
    return session;
  }

  /**
   * A KEY LINKED ON OPENCODE NEVER HAS ITS LINK CLEARED FOR A MISSING
   * CONVERSATION: `clearSdkSessionId` retires the entry, and the Claude
   * conversation parked on it would go with it. The key's next build finds
   * out itself whether the conversation is gone and replaces the id in place
   * (createOpencodeSession). Asked of the registry, not of the session that
   * failed: the error can come from a build, before there is a session.
   */
  private keepsLinkOnMissingConversation(key: string): boolean {
    return this.deps.opencode?.getSessionLink(key)?.runtime === "opencode";
  }

  /**
   * Clear the link of a Claude conversation that is gone. The mirror of the
   * rule above: an OpenCode conversation parked on the entry would be
   * retired with it by `clearSdkSessionId`. For such a key the Claude id is
   * retired and the parked conversation moved to the key's new entry in ONE
   * registry write (`retireKeepingParked`): a write that fails throws, as a
   * failed clear does, with nothing changed. The Claude session built next
   * links its new conversation on that entry, and a later switch finds the
   * OpenCode one. Every other key is cleared as it always was.
   */
  private clearLinkKeepingOpencode(key: string): void {
    const opencode = this.deps.opencode;
    if (opencode?.getSessionLink(key)?.runtime === "claude" && opencode.resumeId(key) !== undefined) {
      opencode.retireKeepingParked(key);
      log.info({ key }, "The Claude conversation is gone; the OpenCode conversation set aside on its entry stays with the key");
      return;
    }
    this.deps.clearSdkSessionId(key);
  }

  /**
   * Store an OpenCode session's id as the key's link. The switch first: it
   * sets the key's Claude link aside instead of retiring it, and gives back
   * the OpenCode id the key holds, which is replaced in place when it is
   * another one (a conversation OpenCode no longer had).
   */
  private setOpencodeLink(key: string, sid: string): void {
    const held = this.switchLink(key, "opencode", sid).id;
    if (held !== sid) this.deps.setSdkSessionId(key, sid, held, "opencode");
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
    if (prev !== undefined) this.mcpHealth.sessionClosed(key);
    if (prev !== undefined && prev !== session) this.closeSenderProxiesOf(prev);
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
   * no explicit MCP reconnect running on it (`mcpReservations`), no SDK id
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
      if (!session.isAlive() || this.promptStale.has(session)) continue;
      // The report wait is BOUNDED, as in backgroundState(): a result folded
      // into a turn that was already running never clears the flag, and an
      // unbounded check would keep such a session alive forever.
      // unpersistedLinks: the registry refused this session's id, so the live
      // session holds the only usable one until a later turn stores it.
      // Not variantSwitchBlocker: see there for how the two differ.
      if (this.hasTurnInFlight(key) || this.unpersistedLinks.has(key) || this.workBlocker(key, session)) {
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
    this.storeLink(key, session, "owed", (err) => {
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
    this.promptStale.delete(session);
    this.closeSenderProxiesOf(session);
    this.externalMcpServersBySession.delete(key);
    this.mcpServerConfigsBySession.delete(key);
    this.mcpHealth.sessionClosed(key);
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
    // A new conversation is not owed the old one's hand-off: the registry's
    // goes with the entry /new retires, and one held with an unwritten
    // switch goes here.
    this.unwrittenSwitch.delete(key);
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

  private async applyExternalMcpHotMount(serverName: string, server: McpServerConfig): Promise<void> {
    // Re-checked here as well as at admission: a mount queued before shutdown
    // can reach the front of the queue after it.
    if (this.stopping) return;
    // If auth won the race just after a zero-wait build omitted the server,
    // allow those already-started creations to publish their LiveSession
    // before taking the target snapshot. The OAuth notification is detached
    // from its build promise, so this cannot deadlock session creation.
    const creating = [...this.liveSessionCreates.values()];
    if (creating.length > 0) await Promise.allSettled(creating);

    let mounted = 0;
    let unsupported = 0;
    const failures: Array<{ key: string; error: string }> = [];

    for (const [key, session] of [...this.liveSessions]) {
      // A sub-session runs with no external MCP server (see sdk-options.ts),
      // and a login or token refresh while it is live must not add one.
      if (isTaskSessionKey(key)) continue;
      // Nor one a group was not given.
      if (this.deps.groupMcpServers?.(key)?.includes(serverName) === false) continue;
      if (!session.isAlive()) continue;
      const current = this.mcpServerConfigsBySession.get(key);
      if (!current) continue;
      const mountedHere = this.externalMcpServersBySession.get(key)?.has(serverName) ?? false;
      const prepared = this.senderProxiesOf(key, session).prepare({ [serverName]: server }, false);
      const pushed = prepared.servers[serverName]!;
      // Already serving this exact config — a duplicate notification, not a
      // new credential. Anything else (in particular a re-authenticated
      // server whose only change is its Authorization header) MUST go
      // through, or the session keeps using the token that just expired.
      if (mountedHere && sameServerConfig(current[serverName], pushed)) { prepared.abort(); continue; }

      try {
        // ONE call, whether this is a first mount or a re-authentication.
        // The CLI's reconcile (2.1.251) diffs the pushed map against the live
        // one by name AND by config fingerprint: a name present in both whose
        // config hash changed goes on its "will replace" list, where the old
        // client is cleaned up and reconnected inside this same call. The
        // fingerprint covers `headers`, so a new Bearer token is a real
        // reconnect — no remove-then-add, and therefore no window in which an
        // active turn's tool call finds the server missing.
        let result: Awaited<ReturnType<LiveSessionManager["pushMcpServers"]>>;
        try {
          result = await this.pushMcpServers(key, session, { ...current, [serverName]: pushed });
        } catch (err) {
          prepared.abort();
          throw err;
        }
        if (typeof result === "object" && this.liveSessions.get(key) === session && session.isAlive()) prepared.commit();
        else prepared.abort();
        // Re-checked after the await: the session can be replaced or closed
        // between pushMcpServers' bookkeeping and this continuation.
        if (result === "replaced" || this.liveSessions.get(key) !== session || !session.isAlive()) continue;
        if (result === "unsupported") {
          unsupported++;
          continue;
        }

        if (!result.errors[serverName] && !result.removed.includes(serverName)) {
          const mountedNames = new Set(this.externalMcpServersBySession.get(key) ?? []);
          mountedNames.add(serverName);
          this.externalMcpServersBySession.set(key, mountedNames);
          mounted++;
        } else {
          failures.push({ key, error: result.errors[serverName] ?? "server was removed" });
        }
      } catch (err) {
        failures.push({ key, error: errorMessage(err) });
      }
    }

    if (mounted > 0) {
      log.info({ serverName, sessions: mounted }, "External MCP server hot-mounted into live sessions");
    }
    if (unsupported > 0) {
      log.warn(
        { serverName, sessions: unsupported },
        "Agent SDK does not support live MCP updates; a later session will mount the server",
      );
    }
    if (failures.length > 0) {
      log.warn(
        { serverName, failures },
        "External MCP hot-mount failed for live sessions; a later session will retry",
      );
    }
  }

  /**
   * Push a COMPLETE MCP map to one live session and reconcile the mounted-name
   * bookkeeping from what the runtime reports. `"unsupported"` means the SDK
   * has no live-update capability; `"replaced"` means the session was swapped
   * out or closed while the call was in flight, so its result must be
   * discarded. Closed counts too: a closing entry stays in the map until its
   * CLI has exited, and its state was already cleared.
   */
  private async pushMcpServers(
    key: string,
    session: RuntimeSession,
    desired: Record<string, McpServerConfig>,
  ): Promise<ToolServersUpdate | "unsupported" | "replaced"> {
    // No tooling is "unsupported" below, as an SDK without live MCP updates.
    const result = await (session.tooling?.setMcpServers(desired) ?? null);
    if (this.liveSessions.get(key) !== session || !session.isAlive()) return "replaced";
    if (!result) return "unsupported";

    this.mcpServerConfigsBySession.set(key, desired);
    const mountedNames = new Set(this.externalMcpServersBySession.get(key) ?? []);
    // Dropped by omission: a name absent from the pushed map is gone whether
    // or not the runtime bothered to list it under `removed`.
    for (const name of mountedNames) if (!(name in desired)) mountedNames.delete(name);
    for (const name of result.removed) mountedNames.delete(name);
    for (const name of result.added) {
      if (name !== TOMO_INTERNAL_MCP_NAME && !result.errors[name]) mountedNames.add(name);
    }
    for (const name of Object.keys(result.errors)) mountedNames.delete(name);
    this.externalMcpServersBySession.set(key, mountedNames);
    return result;
  }

  private hashString(s: string): string {
    return createHash("sha256").update(s).digest("hex");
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
    const seqs = req.onHandoff && !req.steer ? req.transcriptSeqs : undefined;
    if (seqs) this.turnInDispatch.set(req.key, seqs);
    try {
      return await this.dispatchTurnOnce(req, token);
    } catch (err) {
      // Only suspendForRewind and closeForNewSession mark the token: a forced compaction's
      // interrupt raises the same error, and is not the owner's stop.
      if (token.interrupted && err instanceof TurnInterruptedError) req.onRewound?.();
      throw err;
    } finally {
      if (seqs && this.turnInDispatch.get(req.key) === seqs) this.turnInDispatch.delete(req.key);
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
      if (req.transcriptSeqs) {
        this.skipHandedOver(key, req.transcriptSeqs);
        const pending = this.settleOnHandOver.get(key);
        if (pending?.seqs === req.transcriptSeqs) {
          this.settleOnHandOver.delete(key);
          this.settleOwed(key, pending.owed);
        }
      }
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
          await this.preTurnMcp(key, session);
          await this.preTurnSkills(key, session);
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
        if (!bound.sent) firstPlannedId = this.plannedIds.get(session);
        bound.sent = true;
      }
      const sessionPrompt = this.handoffPrompt(key, req, session, this.promptForSession(key, req.contextNote, session, prompt));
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
        if (errMsg.includes("No conversation found") && !this.keepsLinkOnMissingConversation(key)) {
          this.closeLiveSession(key);
          this.clearLinkKeepingOpencode(key);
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
        const retryPrompt = this.handoffPrompt(key, req, retrySession, this.promptForSession(key, req.contextNote, retrySession, prompt));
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
        if (need.shared) this.keepFullPromptContext(key, session);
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
  /** An idle group session was built with the sub-session tools and its policy no longer gives them, or the other way round. */
  private groupToolsChanged(key: string, session: RuntimeSession): boolean {
    if (this.stopping || this.liveSessions.get(key) !== session || !session.isAlive() || session.isBusy()) return false;
    if (this.groupTasksGiven.has(session)) {
      const now = this.deps.groupTasksOn?.(key);
      if (now !== undefined && now !== this.groupTasksGiven.get(session)) return true;
    }
    if (this.groupLimitsGiven.has(session)) {
      const now = this.deps.groupSessionLimits?.(key);
      if (now !== undefined && now !== this.groupLimitsGiven.get(session)) return true;
    }
    if (this.groupModelGiven.has(session)) {
      const now = this.deps.groupSessionModel?.(key);
      if (now !== undefined && now !== this.groupModelGiven.get(session)) return true;
    }
    return false;
  }

  private reloadDueBeforeTurn(key: string, session: RuntimeSession): boolean {
    if (this.stopping || this.liveSessions.get(key) !== session || !session.isAlive() || session.isBusy()) return false;
    const sid = this.sdkIdOf(key, session);
    return !!sid && existsSync(getCompactTriggerPath(sid, config.sdkSessionsDir));
  }

  /** Take the reload trigger a rewrite left for `sid`, with what a compact means for the key. True if there was one. */
  private consumeReloadTrigger(key: string, sid: string | null): boolean {
    if (!sid) return false;
    if (pendingTriggerIsCompact(sid, config.sdkSessionsDir)) this.deps.onCompacted?.(key);
    if (!checkAndClearCompactTrigger(sid, config.sdkSessionsDir)) return false;
    this.fullPromptContext.delete(key);
    return true;
  }

  /** See `fullPromptContext`. A note in flight is dropped by the switch (promptForSession), so it counts as untold. */
  private keepFullPromptContext(key: string, session: RuntimeSession): void {
    const lines = this.promptContextUntold.get(session)?.before ?? this.promptContext.get(session);
    const sdkSessionId = session.getSessionId() ?? this.deps.getSdkSessionId(key);
    if (lines && sdkSessionId) this.fullPromptContext.set(key, { sdkSessionId, lines });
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
    if (this.storeLink(key, session, "differs", (err) => {
      this.unpersistedLinks.add(key);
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
    if (this.mcpReservations.has(key)) return "an MCP reconnect is running";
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
   * Store a new conversation's link when the SDK's `init` event of its first
   * turn arrives. Until then the registry learned the id only from that
   * turn's result, so a daemon that died in the middle of a first turn
   * started the next one on a blank conversation, and what the lost turn had
   * already done could be done again. The id is ours (createLiveSession).
   *
   * At `init`, not at the send: the CLI has written the transcript by then
   * (checked here), and no tool call has run yet. A link stored earlier
   * could point at a conversation that was never written.
   *
   * A registry that cannot be written must not fail the turn: the result's
   * capture (recordTurnCompletion) is still there.
   */
  private linkAtInit(key: string, session: RuntimeSession): void {
    const planned = this.plannedIds.get(session);
    if (!planned || this.liveSessions.get(key) !== session) return;
    try {
      if (this.deps.getSdkSessionId(key)) return;
      if (!existsSync(getSdkSessionPath(planned, config.sdkSessionsDir))) return;
      this.deps.setSdkSessionId(key, planned);
      log.info({ sessionId: planned, key }, "Session ID stored at the first turn's start");
    } catch (err) {
      log.warn({ err, sessionId: planned, key }, "Could not store the SDK session link at the first turn's start; the turn's result stores it");
    }
  }

  /**
   * Store the session's id. When the registry holds the id this conversation
   * was given (stored at its first turn's start) and the SDK ran it under
   * another, that entry is corrected in place.
   */
  private setLink(key: string, session: RuntimeSession, sid: string): void {
    const planned = this.plannedIds.get(session);
    if (planned !== undefined && planned !== sid && this.deps.getSdkSessionId(key) === planned) {
      log.warn({ key, planned, sessionId: sid }, "The SDK ran a new conversation under another id than the one it was given; storing the SDK's");
      this.deps.setSdkSessionId(key, sid, planned);
    } else {
      this.deps.setSdkSessionId(key, sid);
    }
  }

  /**
   * Whether the registry still has to learn this session's id: it has none,
   * an earlier write failed, or it holds the id stored at the first turn's
   * start and the SDK ran the conversation under another (the SDK's is the
   * one that can be resumed).
   */
  private linkOwed(key: string, session: RuntimeSession, sid: string): boolean {
    if (this.unpersistedLinks.has(key)) return true;
    const linked = this.deps.getSdkSessionId(key);
    if (!linked) return true;
    const planned = this.plannedIds.get(session);
    return planned !== undefined && linked === planned && sid !== planned;
  }

  /**
   * Store the session's SDK id in the registry when `due` says it still
   * lacks it. The one place the link is written for a session about to be
   * closed or after a turn; WHAT A REFUSED WRITE MEANS IS THE CALLER'S, in
   * `onFailure`: forced compaction and the prompt-variant switch refuse to
   * go on, a close to resume logs and closes anyway, a turn's completion
   * remembers it for the next one. Success takes the key out of
   * `unpersistedLinks`; a failure leaves the set to `onFailure`.
   *
   * `due`:
   * - "owed" (`linkOwed`): the registry has no id, an earlier write failed,
   *   or it holds the id the conversation was planned with and the SDK ran
   *   it under another. A different id the registry holds is left alone.
   * - "differs": an earlier write failed, or the registry holds anything but
   *   this id. For a path whose next step reads the registry's id (the
   *   compaction's file, the session that resumes the other prompt variant).
   */
  private storeLink(key: string, session: RuntimeSession, due: "owed" | "differs", onFailure: (err: unknown) => void): "not-due" | "stored" | "failed" {
    const sid = session.getSessionId();
    if (!sid) return "not-due";
    // An OpenCode session's link is stored when it is published; this is the retry of a write that failed.
    const opencode = this.runtimeOf.get(session) === "opencode";
    const owed = opencode
      ? this.unpersistedLinks.has(key) || this.deps.opencode?.resumeId(key) !== sid
      : due === "owed"
        ? this.linkOwed(key, session, sid)
        : this.unpersistedLinks.has(key) || this.deps.getSdkSessionId(key) !== sid;
    if (!owed) return "not-due";
    try {
      if (opencode) this.setOpencodeLink(key, sid);
      else this.setLink(key, session, sid);
    } catch (err) {
      onFailure(err);
      return "failed";
    }
    this.unpersistedLinks.delete(key);
    return "stored";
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
    const retry = this.unpersistedLinks.has(key);
    const link = this.storeLink(key, session, "owed", (err) => {
      this.unpersistedLinks.add(key);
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
    await this.awaitHotMountQueue();

    // Prompt-stale sessions stay in the map until their idle-boundary
    // retirement, so this loop covers them too.
    for (const [key, s] of [...this.liveSessions]) {
      s.close();
      this.dropSession(key, s);
    }
    // Also a mark a waiting retirement still holds on a session no longer mapped.
    this.promptStale.clear();
    await this.awaitInFlightFlush();
  }

  /** Drain whatever is already on the hot-mount queue, bounded. */
  private async awaitHotMountQueue(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log.warn("Timed out draining the external MCP hot-mount queue during shutdown");
        resolve();
      }, SHUTDOWN_FLUSH_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.hotMountQueue, expiry]);
    } finally {
      if (timer) clearTimeout(timer);
    }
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
