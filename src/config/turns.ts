import { z } from "zod";
import { boolLike, envVar, nonNegativeInt, positiveInt, validated } from "./validate.js";

const DEFAULT_LIVE_SESSION_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_LIVE_SESSION_IDLE_TIMEOUT_MS = 60 * 60 * 1000;

/** `proactiveDelivery` (src/agent/doorbell.ts): where a message Tomo sends the owner on its own goes. */
export const PROACTIVE_DELIVERY_MODES = ["chat", "app", "app-only"] as const;
export type ProactiveDeliveryMode = (typeof PROACTIVE_DELIVERY_MODES)[number];

/** How turns run and how their replies are delivered. */
export interface TurnSettings {
  /** Steer messages that arrive while a turn is in flight into that turn at the
   *  next tool-call boundary, instead of queueing them behind it. Default true. */
  steering: boolean;
  /** Where a message Tomo sends the owner on its own goes (scheduled jobs,
   *  heartbeats, sub-session reports, notices; src/agent/doorbell.ts):
   *  "chat" (default) the last active private chat, full text; "app" the
   *  web/app conversation plus one fixed line in that chat; "app-only" the
   *  conversation alone. Falls back to "chat" while the web UI is not serving. */
  proactiveDelivery: ProactiveDeliveryMode;
  /** Persist inbound messages to a durable inbox before acknowledging them, so
   *  messages waiting behind a turn survive a crash or restart and are
   *  replayed on the next start. Default true. */
  inbox: boolean;
  /** Oldest unprocessed inbox message the next start still answers, in
   *  minutes. Older ones are recorded in the transcript as not processed
   *  instead of being answered late. Default 360 (6 hours). */
  inboxReplayMaxAgeMinutes: number;
  /** Keep a running list of each session's subagents and background commands
   *  on disk (~/.tomo/data/running-agents.json), and on the next start tell
   *  each session which ones a restart or crash cut off. Default true.
   *  File key: `interruptedAgents: true|false`, or an object
   *  `{ enabled?, autoResume? }`. */
  interruptedAgents: boolean;
  /** With `interruptedAgents` on: the startup notice tells the session to
   *  resume each resumable subagent right away (unless the owner said not
   *  to), up to a per-agent cap of consecutive automatic resumes. Off: the
   *  model is only told, and decides. File key `interruptedAgents.autoResume`.
   *  Default true. */
  interruptedAgentsAutoResume: boolean;
  /** Deliver the model's `thinking` content blocks to the chat alongside its
   *  `text` blocks, each prefixed with a marker. Default false.
   *
   *  Decided by content-block type only: outbound text is never
   *  pattern-matched to guess what is "thinking", and a `text` block always
   *  ships. */
  showThinking: boolean;
  /** Tell the owner when an error is kept out of a chat (passive group
   *  turns, group cron/background turns, silent housekeeping and heartbeat
   *  turns on the owner's DM), rate-limited to one notice per session and
   *  error class per 30 minutes. Default true. */
  notifyOwnerOnSuppressedErrors: boolean;
  /** Inactivity timeout for one LiveSession send()/steer() turn. Default 10 minutes. */
  liveSessionTimeoutMs: number;
  /**
   * Close a live session (its CLI child and MCP servers) after this long with
   * no activity, no background or ambient tasks and no pending compact. The
   * next message resumes it from disk. 0 keeps idle sessions forever.
   * Default 60 minutes.
   */
  liveSessionIdleTimeoutMs: number;
}

export function parseTurnSettings(file: Record<string, unknown>): TurnSettings {
  // `interruptedAgents` is either the on/off switch or `{ enabled?, autoResume? }`.
  const interruptedAgentsBlock = file.interruptedAgents && typeof file.interruptedAgents === "object" && !Array.isArray(file.interruptedAgents)
    ? file.interruptedAgents as { enabled?: unknown; autoResume?: unknown }
    : undefined;
  return {
    steering: validated("steering (TOMO_STEERING)", boolLike, envVar("TOMO_STEERING") ?? file.steering, true),
    proactiveDelivery: validated(
      "proactiveDelivery (TOMO_PROACTIVE_DELIVERY)",
      z.enum(PROACTIVE_DELIVERY_MODES),
      envVar("TOMO_PROACTIVE_DELIVERY") ?? file.proactiveDelivery,
      "chat",
    ),
    inbox: validated("inbox (TOMO_INBOX)", boolLike, envVar("TOMO_INBOX") ?? file.inbox, true),
    inboxReplayMaxAgeMinutes: validated(
      "inboxReplayMaxAgeMinutes (TOMO_INBOX_REPLAY_MAX_AGE_MINUTES)",
      nonNegativeInt,
      envVar("TOMO_INBOX_REPLAY_MAX_AGE_MINUTES") ?? file.inboxReplayMaxAgeMinutes,
      360,
    ),
    interruptedAgents: validated(
      "interruptedAgents (TOMO_INTERRUPTED_AGENTS)", boolLike,
      envVar("TOMO_INTERRUPTED_AGENTS") ?? (interruptedAgentsBlock ? interruptedAgentsBlock.enabled : file.interruptedAgents), true,
    ),
    interruptedAgentsAutoResume: validated(
      "interruptedAgents.autoResume (TOMO_INTERRUPTED_AGENTS_AUTO_RESUME)", boolLike,
      envVar("TOMO_INTERRUPTED_AGENTS_AUTO_RESUME") ?? interruptedAgentsBlock?.autoResume, true,
    ),
    showThinking: validated("showThinking (TOMO_SHOW_THINKING)", boolLike, envVar("TOMO_SHOW_THINKING") ?? file.showThinking, false),
    notifyOwnerOnSuppressedErrors: validated(
      "notifyOwnerOnSuppressedErrors (TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS)",
      boolLike,
      envVar("TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS") ?? file.notifyOwnerOnSuppressedErrors,
      true,
    ),
    liveSessionTimeoutMs: validated(
      "liveSessionTimeoutMs (TOMO_LIVE_SESSION_TIMEOUT_MS)",
      positiveInt,
      envVar("TOMO_LIVE_SESSION_TIMEOUT_MS") ?? file.liveSessionTimeoutMs,
      DEFAULT_LIVE_SESSION_TIMEOUT_MS,
    ),
    liveSessionIdleTimeoutMs: validated(
      "liveSessionIdleTimeoutMs (TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS)",
      nonNegativeInt,
      envVar("TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS") ?? file.liveSessionIdleTimeoutMs,
      DEFAULT_LIVE_SESSION_IDLE_TIMEOUT_MS,
    ),
  };
}
