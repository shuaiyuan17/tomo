import type { RuntimeId } from "../runtime/ids.js";

export interface SaidBlock { start: number; at: number }

/** What the owner picked of a question put to them (`id`: its row in `owner_questions`, tomo.db): the options' indexes, and their labels as stored with it. */
export interface PickedAnswer { id: number; question: string; options: number[]; labels: string[] }

export interface SessionMessage {
  /** Web ingress correlation; absent in older/provider transcript records. */
  requestId?: string;
  /** A user entry's durable-inbox row (`DurableInbox.idFor`): a replay finds it and does not write the entry again. */
  inboxId?: string;
  /** The owner answered a question by picking an option: `content` is the harness's line about it. Of the pick, only the label counts as said by them (owner-said.ts). */
  picked?: PickedAnswer;
  /** An assistant record that put a question with options to the owner: which (owner-questions/store.ts). `content` is it as a chat shows it. */
  asks?: number;
  /** Canonical reply shared by web messages that joined the same SDK turn. */
  turnId?: string;
  /** A non-web reply's attachments, filed for the web view under this id (Channel.mirrorMedia). */
  mediaRef?: string;
  /**
   * An assistant record's blocks: where in `content` each starts, and when the model finished writing it.
   * The record is written once the turn is over, so its own `timestamp` cannot place them among the turn's
   * tool calls. Absent on older records, and when the blocks cannot be found in `content`.
   */
  said?: SaidBlock[];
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
  /** A summoned group's message in the owner's conversation (`dm:` keys only). */
  groupOrigin?: SummonedGroupOrigin;
  /** What the owner's main conversation left a project (a project's record only): Tomo's words there, not the coordinator's (sessions/main-conversation-line.ts). */
  fromMain?: true;
  /** Another project's coordinator left it (a project's record only): that project, neither the owner nor this one's coordinator (sessions/main-conversation-line.ts). */
  fromProject?: LeftByProject;
}

/** The project whose coordinator left a message: `title` is what it was called then. */
export interface LeftByProject { id: string; title: string }

/**
 * Where a summoned group's message recorded in the owner's transcript was
 * said: the group's title and the sender's people-registry name exactly as
 * its `[group …] <name> (<canonical>): ` head shows them (absent when the
 * head has none), `owner` when the channel verified the owner sent it, and
 * `chat`, the group's own session key (whose files its attachments are).
 */
export interface SummonedGroupOrigin {
  title?: string;
  canonical?: string;
  owner?: true;
  chat?: string;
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
  totalQueries: number;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  contextUsed: number;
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
 * The SDK's cumulative usage as of the last recorded result of one SDK
 * session. A resumed session's first result carries every earlier turn, so
 * without this a new LiveSession would charge its first turn the session's
 * whole lifetime. Keyed by `sdkSessionId`, never applied to another.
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
  /** Per model; absent, that turn has no per-model split (totals still exact). */
  models?: Record<string, ModelCounters>;
}

/** Optional fields are absent when the CLI did not report them. */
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

/** Where the owner wrote from, when not a chat: Tomo for iOS or the web UI. */
export type LastSource = "ios" | "web";

export interface ReplyTarget {
  channelName: string;
  chatId: string;
}

/** A runtime's link set aside while the session runs on another. */
export interface ParkedLink {
  /** That runtime's session id. */
  id: string;
  /** The last transcript `seq` that session had seen when it was set aside:
   *  what came after is what it has to be told when it is taken up again. */
  seenSeq: number;
  /** The usage baseline the link had (see UsageBaseline), restored with it. */
  usageBaseline?: UsageBaseline;
}

/** Records after `sinceSeq` up to `untilSeq`, said on another runtime, for `runtime`'s session to be told next turn. */
export interface OwedHandoff {
  runtime: RuntimeId;
  /** The last seq that session had seen. */
  sinceSeq: number;
  /** The last seq when the conversation moved to it: what comes after, it sees itself. */
  untilSeq: number;
  /** The switching turn's input, already in that session's own prompt. */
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
  /** The id on this entry's `runtime`; empty on a stub. The name predates other runtimes; renaming needs a file migration. */
  sdkSessionId: string;
  /** Only through `entryRuntime`. Never written for the default (older builds read the file), nor on a stub. */
  runtime?: RuntimeId;
  /** Links of the other runtimes this conversation ran on, so a switch back resumes. Only `switchRuntimeLink` writes it; read through `parkedLink`. */
  parked?: Partial<Record<RuntimeId, ParkedLink>>;
  /** Owed to the session switched to until a turn carried it (`switchRuntimeLink`, `settleHandoff`, `owedHandoff`). */
  handoff?: OwedHandoff;
  /** The last seq before `/new`: a first switch hands over nothing up to it. Read through `conversationStartSeq`. */
  startSeq?: number;
  /** The session key, e.g. "telegram:12345" or "dm:alex". */
  channelKey: string;
  createdAt: number;
  lastActiveAt: number;
  /**
   * When Tomo last said something this conversation's history shows (ms): a web block's `at`, else its
   * record's last `said` time or timestamp. Not for what the main conversation or another project left there. Of the key, not the link: a new active entry carries it on.
   * Only `noteReply` moves it, and only forward. Absent: nothing said yet, or said before this was kept.
   */
  lastReplyAt?: number;
  /** Null while active. */
  unlinkedAt: number | null;
  /** When the entry is deleted (unlinkedAt + TTL). Null while active. */
  expiresAt: number | null;
  stats: SessionStats;
  /** Absent on old entries, after a reset of the SDK's totals, and on fresh, cleared or retired links. */
  usageBaseline?: UsageBaseline;
  /** Reply routing target for unified multi-channel sessions */
  replyTarget?: ReplyTarget;
  /** The owner's last message came from Tomo for iOS or the web UI, not `replyTarget`'s chat (absent). */
  lastSource?: LastSource;
  /** The raw `<channel>:<chatId>` key before a re-key to `dm:`; for iMessage the GUID key cron jobs go back to, which the handle cannot rebuild. */
  migratedFrom?: string;
  /** Display title for groups (or any session that has a friendly name). */
  chatTitle?: string;
  /** Sender names seen; used to tell groups apart. */
  participants?: string[];
  /** Sender id → names seen (oldest first): joins a renamed profile to one human. Names without an id only appear in `participants`. */
  participantIds?: Record<string, string[]>;
}

export interface SessionRegistry {
  version: number;
  sessions: SessionEntry[];
}
