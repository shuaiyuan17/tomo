import type {
  ElicitationRequest,
  ElicitationResult,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
} from "@anthropic-ai/claude-agent-sdk";
import type { OwnerText } from "../i18n/index.js";
import type { McpServerSeen } from "../mcp/connection-status-file.js";
import type { BarredGroupAccess, BarredGroupAccessFor } from "../permissions/group-policy.js";
import type { RuntimeId } from "../runtime/ids.js";
import type { ModelRef } from "../runtime/model-ref.js";
import type { OpencodeOpenRequest, OpencodePrepareRequest, OpencodeSessionRuntime } from "../runtime/opencode/index.js";
import type { RuntimeChoice } from "../runtime/select.js";
import type { RuntimeSession, ShellCall } from "../runtime/session.js";
import type { OwedHandoff, SessionMessage, UsageBaseline } from "../sessions/types.js";
import type { UsageLedgerRow } from "../usage/ledger.js";
import type { PromptContextLines } from "../workspace/prompt-context-diff.js";
import type { TurnSender } from "./audience.js";
import type { McpAuthRefreshOutcome } from "./mcp-auth-refresh.js";
import type { QueryResult } from "./sdk-result.js";
import type { ReplyContext, TurnRequest } from "./turn-request.js";
import type { SessionContext } from "./sdk-options.js";
import type { SubagentScope } from "./subagent-audiences.js";

/**
 * What `LiveSessionManager` (live-session-manager.ts) needs from the rest of
 * the agent, and the few shapes it hands back. Types only: the manager's own
 * collaborators (session-links.ts, session-mcp.ts, ...) and its callers
 * depend on this contract, not on the manager module.
 */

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

/** A key held for a forced compaction (`holdForForceCompact`). `release` must be called (finally). */
export interface ForceCompactHold {
  key: string;
  release: () => void;
  /** Set when the closed session's CLI outlived the wait: the hold is kept until it exits. */
  untilExit?: Promise<void>;
}

/** One change note in flight (see PromptContextNotes.take). */
export interface PromptContextTicket {
  readonly session: RuntimeSession;
  /** The snapshot before the note: restored if its turn did not complete. */
  readonly before: PromptContextLines;
  /** What goes ahead of the turn's prompt: the note and a blank line. */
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
   * The OpenCode host, started on first use. Rejects, with a message the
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
   * PromptRetirement.sweep), hashed to detect a change. Not MEMORY.md or the
   * people roster: those reach a live session as a note instead (see
   * `promptContextSnapshot` and PromptContextNotes.take). Per-session blocks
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
   * The persisted SDK usage baseline for the session `key` links to: what a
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
  /** Without this dependency all sessions run on Claude. */
  opencode?: OpencodeSessionDeps;
  /** Per-session internal MCP server bound to the caller's session key. */
  createInternalMcpServer(key: string): McpSdkServerConfigWithInstance;
  /** The resume cap's SendMessage gate for a session (see sdk-options resumeGate). Undefined ⇒ not installed. */
  resumeGate?: (key: string, taskId: string) => string | null;
  /** Is this agent id one of the key's resumable subagents from an earlier process (sdk-options subagentFromBefore)? Undefined ⇒ none is. */
  subagentFromBefore?: (key: string, agentId: string) => boolean;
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
  /** Group metadata snapshot for the system prompt; undefined for non-groups. */
  buildGroupContext(key: string): SessionContext["group"];
  /**
   * A sub-session's own prompt and limits; undefined for every other key.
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
   * session has the full prompt.
   */
  promptVariant?(key: string): PromptVariantNeed;
  /**
   * Does the turn currently in flight on `key` belong to that session?
   * (`TurnScope.isOwnAudienceTurn`.) False while a summoned group is steering a
   * dm: session, and for a batch spanning several audiences. Read per tool
   * call by the private-memory PreToolUse guard, so it must be a live query
   * and not a value snapshotted at session creation.
   */
  isOwnAudienceTurn(key: string, agentId?: string): boolean;
  /** Who sent the turn in flight on `key`, when one person did (TurnScope.soleSender). Read per MCP call. */
  soleSender?(key: string, callId: string | undefined): TurnSender | undefined;
  /** Must a message not steer into what is running on `key` now (a turn routed to the app, agent/doorbell.ts)? Asked at injection. */
  refusesSteer?(key: string): boolean;
  /** Does the turn in flight on `key` belong to a `groupFullAccess` group? (`SessionAccess.fullAccessGroup`.) A live query, like the one above. */
  fullAccess?(key: string, agentId?: string): boolean;
  /**
   * The key the turn in flight on `key` is scoped to (`TurnScope.scopedCallerKey`),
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
  /** Post-turn context-pressure check (ContextNudger.maybeNudgeCompact). */
  maybeNudgeCompact(key: string, ctx: QueryResult | null): void;
  /**
   * After a turn: is the context full enough (or did the turn end on "Prompt
   * is too long") for the harness to compact the session itself
   * (agent/force-compactor.ts)? True when a forced compaction was started;
   * the nudge ladder is then skipped for this turn. Absent: never.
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
   * The owner-notice path (OwnerNotices.notifyOwner), for an MCP server automatic
   * reconnects could not bring back. Absent: logged only.
   */
  notifyOwner?(text: OwnerText): Promise<boolean>;
  /** The last MCP state seen per server, on change (`McpHealthMonitorDeps.onServerStates`). Absent: not recorded. */
  recordMcpServerStates?(servers: Record<string, McpServerSeen>): boolean;
}
