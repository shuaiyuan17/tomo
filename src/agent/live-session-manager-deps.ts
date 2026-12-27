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

/** What `LiveSessionManager` needs from the agent, and the shapes it returns. Types only, so collaborators need not import the manager. */

/** Which system-prompt variant a turn on a key needs (see LiveSessionManagerDeps.promptVariant). */
export interface PromptVariantNeed {
  /** The shared variant: the dm: prompt without private index lines and private people. */
  shared: boolean;
  /**
   * The turn may run on nothing else: true for a group-steered turn. The
   * owner's own turn moves to the wanted variant only when the session can
   * close now (a shared prompt only shows them less).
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
  /** A group's title, participants and listen mode at build, for the prompt's Group Chat Context. */
  group?: SessionContext["group"];
}

/** One OpenCode session to build: what `prepare()` and `open()` take, less what the manager itself adds. */
export interface OpencodeSessionRequest {
  prepare: Omit<OpencodePrepareRequest, "resumeId">;
  open: Omit<OpencodeOpenRequest, "prepared" | "onToolResult" | "recordUsage">;
}

/**
 * What the manager needs to run a key on OpenCode. Switch off: only
 * `getSessionLink` (a key left there keeps its conversations). On:
 * `chooseRuntime` for every build, the rest once it answers "opencode".
 */
export interface OpencodeSessionDeps {
  /** `runtimes.opencode.enabled`, read each time. */
  enabled(): boolean;
  /** `runtimes.opencode.groups`, read each time (a summoned turn on an OpenCode `dm:` gets its shared prompt). Absent: false. */
  groups?(): boolean;
  /** Retire the key's Claude conversation keeping its parked links, in one registry write; throws, unchanged, on failure. */
  retireKeepingParked(key: string): void;
  /** Which runtime a new session for `key` runs on, and on which model (runtime/select.ts), from the model chosen for the key. */
  chooseRuntime(key: string): RuntimeChoice;
  /** The OpenCode host, started on first use; rejects with an owner-facing message when missing, failing the turn. */
  runtime(key: string): Promise<OpencodeSessionRuntime>;
  buildRequest(key: string, model: ModelRef, hooks: OpencodeSessionHooks): OpencodeSessionRequest;
  /** OpenCode lost the conversation: may a new one replace it? Not for a task that finished a turn. Absent: yes. */
  mayStartOver?(key: string, sessionId: string): boolean;
  /** The key's active registry link and its runtime. */
  getSessionLink(key: string): { runtime: RuntimeId; id: string } | undefined;
  /** The OpenCode conversation the key resumes: its active link when that is an OpenCode one, else the one set aside. */
  resumeId(key: string): string | undefined;
  /**
   * Make `to` the runtime of the key's active link, setting the other aside
   * with the last seq it saw and recording the `handoff` owed, in one write.
   * Returns `to`'s active id; `startId`: the session `to` starts on.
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
  /** Transcript records with seq in [fromSeq, toSeq] across archives, the newest `limit`, and whether all were readable. */
  transcriptRange(key: string, fromSeq: number, toSeq: number, limit: number): { records: SessionMessage[]; complete: boolean };
}

/** What the session lifecycle needs from the agent's collaborators. */
export interface LiveSessionManagerDeps {
  /**
   * The prompt parts whose change retires in-process-compacting sessions
   * (PromptRetirement.sweep), hashed. Not memory or roster (told as notes), not
   * per-session blocks; an array is flattened so the cache marker never counts.
   */
  buildIdentityPrompt(): string | readonly string[];
  /**
   * MEMORY.md and roster lines as a prompt built now for `key` would hold,
   * compared before each turn with those the prompt was built from.
   * `strict` throws rather than read partly. Absent: never told.
   */
  promptContextSnapshot?(key: string, opts: { strict: boolean }): PromptContextLines;
  getSdkSessionId(key: string): string | undefined;
  /**
   * `replaces`: the id stored before the conversation's first turn, when the SDK ran it under another (corrected in place).
   * `runtime`: passed for a session that is not a Claude one, and only then.
   */
  setSdkSessionId(key: string, sessionId: string, replaces?: string, runtime?: RuntimeId): void;
  clearSdkSessionId(key: string): void;
  /** The persisted usage baseline a resumed session's cumulative totals are differenced against. */
  getUsageBaseline(key: string, sdkSessionId: string): UsageBaseline | undefined | Promise<UsageBaseline | undefined>;
  updateStats(key: string, result: QueryResult): void;
  /** One result's usage-ledger row, background turns included; it carries the snapshot `getUsageBaseline` reads back. */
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
  /** A group's own session: the MCP servers its policy names now. Undefined for other keys: no limit. */
  groupMcpServers?(key: string): readonly string[] | undefined;
  /** A group's own session: does its policy give it the task tools now? Changed, an idle session is rebuilt before a turn. */
  groupTasksOn?(key: string): boolean | undefined;
  /** A group's own session: the rest of its policy fixed at build (tools off, file writes) as one string, handled like `groupTasksOn`. */
  groupSessionLimits?(key: string): string | undefined;
  /** A group's (or owner's equal's) policy `model`, null for none; changed, an idle session is resumed. */
  groupSessionModel?(key: string): string | null | undefined;
  /** Group metadata snapshot for the system prompt; undefined for non-groups. */
  buildGroupContext(key: string): SessionContext["group"];
  /** A sub-session's prompt and limits: no memory snapshot, no identity retirement. Undefined for other keys. */
  subsessionContext?(key: string): SessionContext["subsession"];
  /** A space's prompt, for a `space:` key only. */
  spaceContext?(key: string): SessionContext["space"];
  /** The prompt variant the turn on `key` needs, read at dispatch and build; only a dm: key answers `shared`. */
  promptVariant?(key: string): PromptVariantNeed;
  /**
   * Does the turn in flight on `key` belong to that session
   * (`TurnScope.isOwnAudienceTurn`)? False on a summoned group's or a mixed
   * turn. Read per tool call by the guard, so a live query.
   */
  isOwnAudienceTurn(key: string, agentId?: string): boolean;
  /** Who sent the turn in flight on `key`, when one person did (TurnScope.soleSender). Read per MCP call. */
  soleSender?(key: string, callId: string | undefined): TurnSender | undefined;
  /** Must a message not steer into what is running on `key` now (a turn routed to the app, agent/doorbell.ts)? Asked at injection. */
  refusesSteer?(key: string): boolean;
  /** Does the turn in flight on `key` belong to a `groupFullAccess` group? (`SessionAccess.fullAccessGroup`.) A live query, like the one above. */
  fullAccess?(key: string, agentId?: string): boolean;
  /** The key the turn in flight is scoped to (`TurnScope.scopedCallerKey`): the group's on a summoned turn. Live, per call. */
  scopedCallerKey(key: string, agentId?: string): string;
  /** Whose the key's subagents are (subagent-audiences.ts). Undefined for a key that needs none of it. */
  subagents?(key: string): (SubagentScope & { matched(callId: string | undefined, agentId: string): void; answered(callId: string, failed: boolean): void }) | undefined;
  /** What the guard holds a barred turn of `groupKey` to, per call (policy plus Allow-once grants); absent: the policy. */
  groupAccess?(key: string, groupKey: string, opts: { once: boolean; agentId?: string }): BarredGroupAccess;
  /** A sandboxed call on `key`, for a later permission card's trigger line. */
  noteSandboxedCall?(key: string, text: string): void;
  handleMcpElicitation(key: string, request: ElicitationRequest): Promise<ElicitationResult>;
  /** Delivery plumbing for SDK-initiated (unowned) turns. */
  createUnownedTurnRequest(key: string): TurnRequest | undefined;
  /** Observe persisted SDK tool-result events for daemon control handshakes. */
  handleToolResult?(key: string, toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall): void;
  /** Keep the pictures of a main-thread call's result for the web view (`record`: what its transcript line holds). Must return at once and not throw. */
  fileToolImages?(key: string, toolUseId: string, content: unknown, record: readonly unknown[]): void;
  /** A turn on this session just finished (successfully or with an SDK error). */
  handleTurnComplete?(key: string): void;
  /** A compact ran on the session during the turn that just ended. */
  onCompacted?(key: string): void;
  /** Post-turn context-pressure check (ContextNudger.maybeNudgeCompact). */
  maybeNudgeCompact(key: string, ctx: QueryResult | null): void;
  /** After a turn: start a forced compaction (force-compactor.ts)? True when started; the nudges are then skipped. */
  onContextOverflow?(key: string, reading: QueryResult | null, reason: "threshold" | "prompt-too-long" | "turn-failed"): boolean;
  /** The key's turns run on OpenCode: a session was built there, or a turn there ended (ForceCompactor.turnsOnOpencode). */
  turnsOnOpencode?(key: string): void;
  /** An external MCP server refused a call for authorization: refresh its OAuth token non-interactively. */
  refreshExternalMcpToken(serverName: string): Promise<McpAuthRefreshOutcome>;
  /** The owner-notice path (OwnerNotices.notifyOwner), for a server reconnects could not bring back. Absent: logged only. */
  notifyOwner?(text: OwnerText): Promise<boolean>;
  /** The last MCP state seen per server, on change (`McpHealthMonitorDeps.onServerStates`). Absent: not recorded. */
  recordMcpServerStates?(servers: Record<string, McpServerSeen>): boolean;
}
