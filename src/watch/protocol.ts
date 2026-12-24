/**
 * NDJSON over `~/.tomo/watch.sock`: one `snapshot` frame, then `event` frames;
 * clients may send `send` frames into the owner's session. Bump
 * WATCH_PROTOCOL_VERSION on breaking changes (no client checks it yet).
 */

// Type-only, so it is erased at compile time and cannot create a runtime
// import cycle with the agent modules that publish these events.
import type { FabricatedMarkerShape } from "../agent/inbound-markers.js";
import type { SdkSignal } from "../agent/sdk-signals.js";
import type { CompactReservation } from "../lcm/background-gate.js";

export const WATCH_PROTOCOL_VERSION = 1;

export type TurnSource = "user" | "cron" | "continuity";

/** How a task ended, as reported by the SDK's `task_notification`. */
export type TaskEndStatus = "completed" | "failed" | "stopped";

/** Text clipped by the tracker; the subagent's prompt is never carried. */
export interface WatchTask {
  taskId: string;
  runId?: string;
  /** SDK `task_type` (e.g. `local_agent`, `local_bash`, `monitor`). */
  taskType: string;
  subagentType?: string;
  description: string;
  /** Unknown ids are possible (the parent may have ended); treat as no parent. */
  parentTaskId?: string;
  /** The tool_use that started it (from task_started), for reading its full input. */
  toolUseId?: string;
  /** Not activity (watchers, skip_transcript tasks). */
  ambient: boolean;
  /** In the SDK's background set (false: a foreground, blocking tool call). */
  background: boolean;
  /** When this process first saw the task (ms epoch). */
  startedAt: number;
  /** From `task_progress`. */
  lastTool?: string;
  summary?: string;
  totalTokens?: number;
  toolUses?: number;
  /** Reported by `task_notification` while the task is still in the set. */
  status?: TaskEndStatus;
}

export type WatchEvent =
  /** A message entered a session transcript (user inbound or Tomo outbound). */
  | {
      type: "transcript";
      ts: number;
      sessionKey: string;
      role: "user" | "assistant";
      channel: string;
      sender?: string;
      text: string;
    }
  /** `echoed`: the CLI named this message as taken into the turn (its echo, `started`, a frame naming it): the model has it. */
  | { type: "turn.join"; ts: number; sessionKey: string; requestId: string; turnId: string; echoed?: boolean }
  /** Owner web input reached the SDK input queue of a running turn. */
  | { type: "turn.handoff"; ts: number; sessionKey: string; requestId: string }
  /** A steer declined before injection went back to the session queue. */
  | { type: "turn.requeue"; ts: number; sessionKey: string; requestId: string }
  /**
   * The SDK consumed these user messages (client uuids, first sighting each):
   * read receipts. `requestIds`: the web requests among them.
   */
  | { type: "read"; ts: number; sessionKey: string; uuids: string[]; requestIds: string[] }
  | { type: "turn.start"; ts: number; sessionKey: string; source: TurnSource; requestId?: string }
  | { type: "turn.end"; ts: number; sessionKey: string; source: TurnSource; ok: boolean; durationMs: number; requestId?: string; uncertain?: boolean }
  /** Per-query stats from the SDK result (cost, context); follows turn.end. */
  | {
    type: "turn.stats"; ts: number; sessionKey: string; costUsd: number;
    contextUsed: number; contextMax: number;
    /** The SDK could not report usage this turn: `contextUsed` is a crude
     *  approximation of the turn's own tokens over the last real window, so a
     *  consumer must not present the ratio as the session's actual pressure. */
    contextEstimated?: boolean;
  }
  /** `toolUseId` pairs a call with its end. `title`: its line as the owner's own web chat words it (`ownerToolTitle`), never for another audience. */
  | { type: "tool.start"; ts: number; sessionKey?: string; tool: string; toolUseId?: string; agent?: string; detail?: string; title?: string }
  | { type: "tool.end"; ts: number; sessionKey?: string; tool: string; toolUseId?: string; ok: boolean; durationMs?: number; agent?: string }
  /** The pictures a call returned are kept for the web chat (web/tool-images.ts), some time after its `tool.end`. */
  | { type: "tool.pictures"; ts: number; sessionKey: string; toolUseId: string }
  | { type: "cron.fired"; ts: number; jobId: string; name: string }
  | { type: "cron.done"; ts: number; jobId: string; name: string; ok: boolean }
  | { type: "heartbeat"; ts: number }
  /** `trigger`: "auto", the SDK compacted on its own (context near the window); "manual", a `/compact` asked for it. */
  | { type: "compact"; ts: number; sessionKey?: string; preTokens?: number; postTokens?: number; trigger?: "manual" | "auto" }
  /** The session's live tasks after a change. Replaces the previous list,
   *  like the SDK's `background_tasks_changed`. `ended` carries end reports for tasks
   *  that already left the set (the SDK does not order the two streams). */
  | { type: "tasks"; ts: number; sessionKey: string; tasks: WatchTask[]; ended?: { taskId: string; status: TaskEndStatus }[] }
  | { type: "issue"; ts: number; level: "warn" | "error"; msg: string }
  /** Something the SDK reported besides content: a retry, a rate-limit change,
   *  a refusal, tool progress, a typed error, the model, a suggestion, a stop. */
  | { type: "sdk"; ts: number; sessionKey?: string; signal: SdkSignal }
  /** A line shaped like an inbound marker in the model's reply; shipped marked. `shape` is a closed union to bound the metric's labels. */
  | { type: "fabricated-marker"; ts: number; sessionKey?: string; shape: FabricatedMarkerShape; marker: string }
  /** One scored `recall_conversation` search ran. `matched` is how many
   *  messages passed the score filter (zero is what the exporter counts as
   *  "empty"), `stopped` that the scan ran out of budget first. The outcome
   *  only: the query never rides the bus. */
  | { type: "recall"; ts: number; sessionKey?: string; matched: number; stopped: boolean };

export type WatchIssue = Extract<WatchEvent, { type: "issue" }>;

export interface WatchSessionInfo {
  key: string;
  chatTitle?: string;
  lastActiveAt: number;
  contextUsed: number;
  contextMax: number;
  totalCostUsd: number;
  totalQueries: number;
}

interface WatchCronJobInfo {
  id: string;
  name: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  /** `interrupted`: dispatched, then the daemon restarted before it finished. */
  lastStatus: "ok" | "empty" | "error" | "interrupted" | null;
}

export interface WatchSnapshot {
  protocolVersion: number;
  pid: number;
  /** Daemon start time (ms epoch). */
  startedAt: number;
  version: string;
  model: string;
  channels: string[];
  sessions: WatchSessionInfo[];
  cron: WatchCronJobInfo[];
  nextHeartbeatAt: number | null;
  costTodayUsd: number;
  costWeekUsd: number;
  turnsToday: number;
  /** Recent events (bus ring buffer) so a fresh client has feed history. */
  recent: WatchEvent[];
  lastIssue: WatchIssue | null;
}

export type ServerFrame =
  | { kind: "snapshot"; snapshot: WatchSnapshot }
  | { kind: "event"; event: WatchEvent }
  | { kind: "send-result"; ok: boolean; error?: string }
  /** Answer to `compact-reserve`: approved (and marked pending) or refused. */
  | { kind: "compact-reserve"; sdkSessionId: string; reservation: CompactReservation };

export type ClientFrame =
  | { kind: "send"; text: string }
  /** Approve a rewrite and mark it pending in one step; resolved only by `compact-finish` or timeout, not the connection. */
  | { kind: "compact-reserve"; sdkSessionId: string }
  /** Explicit: a dropped connection does not mean the rewrite stopped. */
  | { kind: "compact-finish"; sdkSessionId: string; reservation: CompactReservation };

/** Truncation limits keep single frames small; feeds render a line or two. */
export const TRANSCRIPT_TEXT_LIMIT = 1500;
export const TOOL_DETAIL_LIMIT = 200;

export function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
