import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT } from "../i18n/index.js";
import { log } from "../logger.js";
import { egoCommandsRunning, egoLookup } from "../browser-takeover/ego.js";
import { TakeoverLog, takeoverLogPath } from "../browser-takeover/log.js";
import { TakeoverService, type TakeoverDeps, type TakeoverView } from "../browser-takeover/service.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import type { BackgroundTurns } from "./background-turns.js";
import type { OwnerNotices } from "./owner-notices.js";

/** The web channel's side of a takeover card (channels/web.ts). */
interface TakeoverSurface { takeoverSurfaceReady?(): boolean; publishTakeovers?(views: TakeoverView[]): void }

/**
 * `browser_takeover`: the card lives in the web UI, so with the web channel
 * absent or not serving, a request is refused. The answer comes back as a
 * harness event (a task's goes in as input, BackgroundTurns routes it).
 */
export function createTakeoverService(parts: {
  getChannel: (name: string) => Channel | undefined;
  backgroundTurns: Pick<BackgroundTurns, "handleCronMessage">;
  ownerNotices: Pick<OwnerNotices, "sendNotification">;
}): TakeoverService {
  const { getChannel, backgroundTurns, ownerNotices } = parts;
  const surface = () => getChannel("web") as (Channel & TakeoverSurface) | undefined;
  const takeoverLog = new TakeoverLog(takeoverLogPath(config.tomoHome));
  takeoverLog.trim();
  return new TakeoverService({
    lookup: egoLookup(),
    commandsRunning: () => egoCommandsRunning(),
    surfaceReady: () => surface()?.takeoverSurfaceReady?.() === true,
    publish: (views) => surface()?.publishTakeovers?.(views),
    ring: (record) => {
      const text = ownerT("notices")("takeover.ring", { site: record.site, reason: record.reason });
      ownerNotices.sendNotification(text).catch((err) => log.warn({ err }, "Could not ring the owner about a browser takeover"));
    },
    deliver: (sessionKey, result, body) => {
      backgroundTurns.handleCronMessage(formatTomoEvent("browser-takeover", neutralizeTomoEventTags(body), { name: result }), sessionKey, { showTyping: false })
        .catch((err) => log.error({ err, sessionKey }, "Browser takeover result turn failed to queue"));
    },
    log: takeoverLog,
  } satisfies AllDeps<TakeoverDeps, "now" | "setTimer" | "clearTimer">);
}
