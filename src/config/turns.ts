import { z } from "zod";
import { boolLike, envOr, envVar, nonNegativeInt, positiveInt, validated } from "./validate.js";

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
  /** Where Tomo's own messages to the owner go: "chat" (default), "app" (plus one line in chat), "app-only". "chat" while the web UI is down. */
  proactiveDelivery: ProactiveDeliveryMode;
  /** Persist inbound messages to a durable inbox before acknowledging them, so
   *  messages waiting behind a turn survive a crash or restart and are
   *  replayed on the next start. Default true. */
  inbox: boolean;
  /** Oldest unprocessed inbox message the next start still answers, in
   *  minutes. Older ones are recorded in the transcript as not processed
   *  instead of being answered late. Default 360 (6 hours). */
  inboxReplayMaxAgeMinutes: number;
  /** Track subagents and background commands on disk and tell each session which a restart cut off. Also `{ enabled?, autoResume? }`. */
  interruptedAgents: boolean;
  /** Tell the session to resume each resumable subagent at once (per-agent cap); off: it is only told. */
  interruptedAgentsAutoResume: boolean;
  /** By content-block type only: text is never pattern-matched as "thinking". Default false. */
  showThinking: boolean;
  /** At most one notice per session and error class per 30 minutes. Default true. */
  notifyOwnerOnSuppressedErrors: boolean;
  /** Inactivity timeout for one LiveSession send()/steer() turn. Default 10 minutes. */
  liveSessionTimeoutMs: number;
  /** With no activity, background or ambient tasks or pending compact; the next message resumes from disk. 0: never. Default 60 minutes. */
  liveSessionIdleTimeoutMs: number;
}

export function parseTurnSettings(file: Record<string, unknown>): TurnSettings {
  // `interruptedAgents` is either the on/off switch or `{ enabled?, autoResume? }`.
  const interruptedAgentsBlock = file.interruptedAgents && typeof file.interruptedAgents === "object" && !Array.isArray(file.interruptedAgents)
    ? file.interruptedAgents as { enabled?: unknown; autoResume?: unknown }
    : undefined;
  return {
    steering: validated("steering (TOMO_STEERING)", boolLike, envOr("TOMO_STEERING", file, "steering"), true),
    proactiveDelivery: validated(
      "proactiveDelivery (TOMO_PROACTIVE_DELIVERY)",
      z.enum(PROACTIVE_DELIVERY_MODES),
      envOr("TOMO_PROACTIVE_DELIVERY", file, "proactiveDelivery"),
      "chat",
    ),
    inbox: validated("inbox (TOMO_INBOX)", boolLike, envOr("TOMO_INBOX", file, "inbox"), true),
    inboxReplayMaxAgeMinutes: validated(
      "inboxReplayMaxAgeMinutes (TOMO_INBOX_REPLAY_MAX_AGE_MINUTES)",
      nonNegativeInt,
      envOr("TOMO_INBOX_REPLAY_MAX_AGE_MINUTES", file, "inboxReplayMaxAgeMinutes"),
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
    showThinking: validated("showThinking (TOMO_SHOW_THINKING)", boolLike, envOr("TOMO_SHOW_THINKING", file, "showThinking"), false),
    notifyOwnerOnSuppressedErrors: validated(
      "notifyOwnerOnSuppressedErrors (TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS)",
      boolLike,
      envOr("TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS", file, "notifyOwnerOnSuppressedErrors"),
      true,
    ),
    liveSessionTimeoutMs: validated(
      "liveSessionTimeoutMs (TOMO_LIVE_SESSION_TIMEOUT_MS)",
      positiveInt,
      envOr("TOMO_LIVE_SESSION_TIMEOUT_MS", file, "liveSessionTimeoutMs"),
      DEFAULT_LIVE_SESSION_TIMEOUT_MS,
    ),
    liveSessionIdleTimeoutMs: validated(
      "liveSessionIdleTimeoutMs (TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS)",
      nonNegativeInt,
      envOr("TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS", file, "liveSessionIdleTimeoutMs"),
      DEFAULT_LIVE_SESSION_IDLE_TIMEOUT_MS,
    ),
  };
}
