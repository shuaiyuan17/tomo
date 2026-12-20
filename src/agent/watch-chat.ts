/**
 * The `tomo watch` TUI's side of the Agent: the vitals it shows, and a chat
 * message typed in it, run as an owner turn on the owner's dm session.
 */
import type { Channel } from "../channels/types.js";
import { log } from "../logger.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import type { SessionMessage } from "../sessions/types.js";
import type { WatchSessionInfo } from "../watch/protocol.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import type { SessionQueue } from "./session-queue.js";
import { isSilentReply } from "./text-utils.js";
import type { TurnRunner } from "./turn-runner.js";
import type { TurnScope } from "./turn-scope.js";

/** Channel + per-session vitals snapshot for the watch server. */
export function watchOverview(channels: readonly Channel[], sessions: Pick<SessionStore, "listActiveEntries">): { channels: string[]; sessions: WatchSessionInfo[] } {
  return {
    channels: channels.map((ch) => ch.name),
    sessions: sessions.listActiveEntries().map((e) => ({
      key: e.channelKey,
      ...(e.chatTitle ? { chatTitle: e.chatTitle } : {}),
      lastActiveAt: e.lastActiveAt,
      contextUsed: e.stats?.contextUsed ?? 0,
      contextMax: e.stats?.contextMax ?? 0,
      totalCostUsd: e.stats?.totalCostUsd ?? 0,
      totalQueries: e.stats?.totalQueries ?? 0,
    })),
  };
}

export interface WatchChatDeps {
  router: Pick<OwnerRouter, "ownerSessionKey">;
  deliveryRouting: Pick<DeliveryRouting, "resolveDeliveryTargetForSession">;
  sessions: Pick<SessionStore, "append">;
  sessionQueue: Pick<SessionQueue, "enqueue">;
  turnScope: Pick<TurnScope, "turnAudiences">;
  turnRunner: Pick<TurnRunner, "runTurn">;
}

/**
 * Route a chat message typed in the `tomo watch` TUI into the owner's dm
 * session. Returns once the turn is queued: the reply reaches the TUI as a
 * transcript event (and the dm channel like any other reply), so callers
 * don't wait out a multi-minute turn for an ack.
 */
export function queueWatchChat(deps: WatchChatDeps, text: string): void {
  const key = deps.router.ownerSessionKey();
  if (!key) throw new Error("No dm session yet — message Tomo from a connected channel first");
  const delivery = deps.deliveryRouting.resolveDeliveryTargetForSession(key, "Watch chat");
  if (!delivery) throw new Error("No delivery target for the dm session");
  const { channel, chatId } = delivery;

  const record: SessionMessage = {
    role: "user",
    content: text,
    channel: "terminal",
    timestamp: Date.now(),
  };
  deps.sessions.append(key, record);

  // Typed in the terminal, with no channel sender to name: no sole sender while it runs (passSender).
  deps.sessionQueue.enqueue(key, async () => {
    const id = deps.turnScope.turnAudiences.beginUnsent(key);
    try {
      return await deps.turnRunner.runTurn({
        key,
        source: "user",
        prompt: text,
        ...(record.seq !== undefined ? { transcriptSeqs: [record.seq] } : {}),
        stampChannelName: "terminal",
        delivery: { kind: "send", channel, chatId },
        silentMatcher: isSilentReply,
        silentLog: "Watch chat completed silently (no reply sent)",
        transcript: "on-delivery",
        errors: {
          visibleError: "reply",
          response: "deliver",
          thrown: "deliver",
          thrownLogMessage: "Watch chat turn failed",
        },
      });
    } finally {
      deps.turnScope.turnAudiences.endUnsent(key, id);
    }
  }).catch((err) => {
    log.error({ err, sessionKey: key }, "Watch chat failed in queue");
  });
}
