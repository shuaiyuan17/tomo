import type { RuntimeId } from "../runtime/ids.js";

export interface SessionMessage {
  /** Web ingress correlation; absent in older/provider transcript records. */
  requestId?: string;
  /** Canonical reply shared by web messages that joined the same SDK turn. */
  turnId?: string;
  /** A non-web reply's attachments, filed for the web view under this id (Channel.mirrorMedia). */
  mediaRef?: string;
  role: "user" | "assistant" | "tool_summary";
  content: string;
  channel: string;
  senderName?: string;
  timestamp: number;
  /** Monotonic sequence number within this transcript */
  seq?: number;
  /** UUID of the corresponding SDK session event */
  sdkMessageUuid?: string;
  /** For tool_summary: names of tools used in this segment */
  toolsUsed?: string[];
  /** For tool_summary: number of tool calls summarized */
  toolCallCount?: number;
}

export interface Session {
  key: string;
  messages: SessionMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface ContextCategory {
  name: string;
  tokens: number;
}

export interface SessionStats {
  /** Total number of queries in this session */
  totalQueries: number;
  /** Cumulative cost in USD */
  totalCostUsd: number;
  /** Cumulative input tokens */
  totalInputTokens: number;
  /** Cumulative output tokens */
  totalOutputTokens: number;
  /** Cumulative cache read tokens */
  totalCacheReadTokens: number;
  /** Cumulative cache creation tokens */
  totalCacheCreationTokens: number;
  /** Current context window usage */
  contextUsed: number;
  /** Context window max */
  contextMax: number;
  contextEstimated?: boolean;
  /** Context window breakdown by category */
  contextBreakdown?: ContextCategory[];
}

/** Cost and tokens to add to a session's totals (one usage-ledger row, or a
 *  model call made for the session outside it). */
export interface UsageDelta {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * The SDK's cumulative usage counters as of the last result tomo recorded for
 * one SDK session — the baseline per-turn deltas are computed from.
 *
 * WHY IT IS PERSISTED. `result.total_cost_usd` and `result.modelUsage` are
 * cumulative per query(), and a RESUMED session continues from the totals its
 * transcript saved, so the first result after a resume already carries every
 * earlier turn. A new LiveSession (process restart, /model switch, prompt-stale
 * retirement, compact reload) resumes the same SDK session id; without this
 * baseline its first turn was charged the session's whole lifetime.
 *
 * Tied to `sdkSessionId` so a baseline can never be applied to a different SDK
 * session than the one it was measured on.
 */
export interface UsageBaseline {
  sdkSessionId: string;
  /** Last cumulative `total_cost_usd`. */
  totalCostUsd: number;
  /** Last cumulative `modelUsage` token totals, summed across models. */
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreated: number;
  };
  /**
   * Last cumulative `modelUsage`, per model — what the first result after a
   * resume differences against to split its turn by model. Absent on
   * baselines written before per-model usage was recorded; that resume's
   * first turn then has no per-model split (its totals are still exact).
   */
  models?: Record<string, ModelCounters>;
}

/**
 * One model's cumulative `modelUsage` counters (or one turn's delta of them).
 * The optional fields are absent when the CLI did not report them.
 */
export interface ModelCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreated: number;
  /** 5-minute / 1-hour cache writes, already inside `cacheCreated`. */
  cacheCreated5m?: number;
  cacheCreated1h?: number;
  /** Thinking tokens, already inside `output`. */
  thinking?: number;
  webSearch: number;
  costUsd: number;
}

export interface ReplyTarget {
  channelName: string;
  chatId: string;
}

/**
 * A runtime's link set aside while the session runs on another runtime (see
 * `SessionEntry.parked`).
 */
export interface ParkedLink {
  /** That runtime's session id. */
  id: string;
  /** The last transcript `seq` that session had seen when it was set aside:
   *  what came after is what it has to be told when it is taken up again. */
  seenSeq: number;
  /** The usage baseline the link had (see UsageBaseline), restored with it. */
  usageBaseline?: UsageBaseline;
}

/**
 * What the session of `runtime` has to be told when it next takes a turn: the
 * transcript records after `sinceSeq` up to `untilSeq`, said while the
 * conversation ran on another runtime (see `SessionEntry.handoff`).
 */
export interface OwedHandoff {
  runtime: RuntimeId;
  /** The last seq that session had seen. */
  sinceSeq: number;
  /** The last seq when the conversation moved to it: what comes after, it sees itself. */
  untilSeq: number;
  /**
   * Records of the range that are not told: the input of the turn the switch
   * was made for, which went to that session in its own prompt.
   */
  skip?: number[];
  /** When it was recorded (ms): a hand-off owed for too long is dropped (see HANDOFF_MAX_AGE_MS). */
  at?: number;
}

/** The session a key resumes, and the runtime that session belongs to. */
export interface SessionLink {
  runtime: RuntimeId;
  id: string;
}

export interface SessionEntry {
  /** The session id of this entry's runtime (see `runtime`). Empty on a
   *  metadata-only stub. The name predates runtimes; renaming it would need a
   *  file migration. */
  sdkSessionId: string;
  /**
   * The runtime `sdkSessionId` belongs to. Read it only through
   * `entryRuntime`: absent means the default, and the file can hold a value
   * this build does not know (written by a newer build). Never written for the
   * default, so files stay readable by older builds. Written only next to a
   * non-empty `sdkSessionId`: a metadata-only stub has no id for it to describe.
   */
  runtime?: RuntimeId;
  /**
   * The links of the OTHER runtimes this conversation has run on, one per
   * runtime, kept so a switch back resumes that session instead of starting a
   * new one. Written only by `switchRuntimeLink`; read only through
   * `parkedLink`. Absent on every entry that never switched, so files from
   * before it do not change. An older build keeps the field as it finds it.
   */
  parked?: Partial<Record<RuntimeId, ParkedLink>>;
  /**
   * The hand-off owed to the session the key moved to on its last runtime
   * switch, until a turn that carried it completed. Written only by
   * `switchRuntimeLink` (set or removed with the move) and removed by
   * `settleHandoff`; read only through `owedHandoff`. Absent on every entry
   * that never switched, so files from before it do not change.
   */
  handoff?: OwedHandoff;
  /**
   * The last transcript seq before the key's current conversation began
   * (`/new`): a first switch to another runtime hands over nothing at or
   * before it. Written by `markConversationStart` only while the OpenCode
   * runtime is on, and carried by every write that moves the key's
   * conversation to a new entry; read only through `conversationStartSeq`.
   * Absent otherwise, so files from before it do not change.
   */
  startSeq?: number;
  /** Channel session key (e.g. "telegram:12345" or "dm:shuai") */
  channelKey: string;
  /** When this session was created */
  createdAt: number;
  /** When this session was last used */
  lastActiveAt: number;
  /** If unlinked, when it was unlinked. Null if active. */
  unlinkedAt: number | null;
  /** When this session should be deleted (unlinkedAt + TTL). Null if active. */
  expiresAt: number | null;
  /** Cumulative session statistics */
  stats: SessionStats;
  /**
   * SDK cumulative-usage baseline for `sdkSessionId` (see UsageBaseline).
   * Absent on entries written before it existed, after a result that reset
   * the SDK's totals, and on fresh/cleared/retired links.
   */
  usageBaseline?: UsageBaseline;
  /** Reply routing target for unified multi-channel sessions */
  replyTarget?: ReplyTarget;
  /**
   * The raw `<channel>:<chatId>` key this entry lived under before it was
   * re-keyed to a `dm:` identity key (kept across chained migrations). The
   * identity's removal hands cron jobs back to this key — for iMessage it is
   * the GUID-shaped key inbound traffic uses, which cannot be rebuilt from
   * the configured handle.
   */
  migratedFrom?: string;
  /** Display title for groups (or any session that has a friendly name). */
  chatTitle?: string;
  /** Known participants (sender names seen) — used to disambiguate groups. */
  participants?: string[];
  /**
   * Stable sender id → display names seen for that id (oldest first). Joins
   * a renamed profile back to the same human and keys people-registry
   * resolution. Names arriving without a sender id only appear in
   * `participants`.
   */
  participantIds?: Record<string, string[]>;
}

export interface SessionRegistry {
  version: number;
  sessions: SessionEntry[];
}
