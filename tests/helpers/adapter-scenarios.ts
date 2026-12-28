import { OWNER, TG, type JourneyHarness } from "./channel-journey-harness.js";
import { PNG_BYTES } from "./fake-imsg.js";
import type { AdapterScenario } from "./adapter-runner.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The scenarios the adapter points are enumerated over
 * (tests/helpers/adapter-runner.ts): what people do in each chat app. Each
 * goes on while the process is dead: a message sent then waits with the
 * provider for the next start.
 */

/**
 * Settle until `ready` holds, moving time a second at a time once nothing
 * else moves (a row the channel retries after a back-off), at most two
 * minutes. A file read is invisible to `idle` (docs/channel-journeys.md), so
 * an attachment's turn is waited for by its outcome. Never throws: a run
 * whose process died, or whose message never arrives, goes on to recovery
 * and the checks.
 */
async function settleUntil(h: JourneyHarness, ready: () => boolean): Promise<void> {
  for (let i = 0; i < 120 && h.current.alive && !ready(); i++) {
    await h.idle();
    if (!ready()) await h.advance(1_000);
  }
  await h.idle();
}

/** The owner writes once on Telegram and is answered. */
export const TG_ONE: AdapterScenario = {
  name: "telegram: one message from the owner",
  run: async (h) => {
    h.telegramOwner("tango one");
    await h.idle();
  },
};

/** Two messages reach Telegram before the channel polls: one getUpdates answer carries both. */
export const TG_BATCH: AdapterScenario = {
  name: "telegram: two messages in one getUpdates answer",
  run: async (h) => {
    h.telegramOwner("tango first");
    h.telegramOwner("tango second");
    await h.idle();
  },
};

/** A photo: getFile, the download, then the hand-over. */
export const TG_PHOTO: AdapterScenario = {
  name: "telegram: a photo from the owner",
  run: async (h) => {
    h.telegram.addFile("file-photo", "photos/route.png", PNG_BYTES);
    const u = h.tg.photo(TG.ownerChat, OWNER.telegram, "file-photo", "papa caption");
    h.sent.push({ channel: "telegram", id: String((u.message as { message_id: number }).message_id), chatId: String(TG.ownerChat.id), text: "papa caption", senderId: String(OWNER.telegram.id), senderName: "Olive", key: "dm:owner" });
    await settleUntil(h, () => h.prompts("dm:owner").some((p) => p.includes("papa caption")));
  },
};

/** The owner writes once over iMessage and is answered. */
export const IM_ONE: AdapterScenario = {
  name: "imessage: one message from the owner",
  run: async (h) => {
    h.imsgOwner("india one");
    await h.idle();
  },
};

/** Two rows back to back. */
export const IM_TWO: AdapterScenario = {
  name: "imessage: two rows back to back",
  run: async (h) => {
    h.imsgOwner("india first");
    h.imsgOwner("india second");
    await h.idle();
  },
};

/** A picture over iMessage: the attachment read, then the hand-over. */
export const IM_PHOTO: AdapterScenario = {
  name: "imessage: a picture from the owner",
  run: async (h) => {
    const dir = join(h.home, "Library", "Messages", "Attachments");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "route.png");
    writeFileSync(path, PNG_BYTES);
    h.imsgOwner("igloo caption", { attachments: [{ path, mimeType: "image/png", transferName: "route.png", totalBytes: PNG_BYTES.length }] });
    await settleUntil(h, () => h.prompts("dm:owner").some((p) => p.includes("igloo caption")));
  },
};

/** A row written while the process is down: the next start replays it from the cursor. */
export const IM_WHILE_DOWN: AdapterScenario = {
  name: "imessage: a message sent while Tomo is stopped",
  fromWorld: 2,
  run: async (h, boot) => {
    h.imsgOwner("india before");
    await h.idle();
    if (h.current.alive) await h.stop();
    h.imsgOwner("india while down");
    await boot();
  },
};
