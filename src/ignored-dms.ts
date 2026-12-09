import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomicSync } from "./fs-utils.js";
import { log } from "./logger.js";

/**
 * Telegram DMs the daemon ignored because the sender is not the owner — so
 * `tomo status` and `tomo doctor` can say "someone with user ID 123 wrote to
 * the bot; if that was you, your ID is wrong". Without it a mistyped owner ID
 * looked like a bot that never answers, with the reason only in the log.
 *
 * Telegram only: a private chat's id there is the sender's user ID, the value
 * the owner has to enter. Kept small (the latest few senders) and written at
 * most once per sender per hour (BlockedInboundLog's own rate limit).
 */
export interface IgnoredDm { id: string; lastSeenAt: number }
export interface IgnoredDms { telegram: IgnoredDm[] }

const KEEP = 3;

export function ignoredDmsPath(tomoHome: string): string {
  return join(tomoHome, "data", "ignored-dms.json");
}

export function readIgnoredDms(path: string): IgnoredDms {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<IgnoredDms> | null;
    const list = Array.isArray(parsed?.telegram) ? parsed.telegram : [];
    return {
      telegram: list.filter((e): e is IgnoredDm => typeof e?.id === "string" && typeof e.lastSeenAt === "number").slice(0, KEEP),
    };
  } catch {
    return { telegram: [] };
  }
}

/** Remember one ignored DM (newest first, one entry per sender). A failed write is only logged. */
export function recordIgnoredDm(path: string, channel: string, chatId: string, at: number): void {
  if (channel !== "telegram" || !/^\d+$/.test(chatId)) return;
  try {
    const current = readIgnoredDms(path);
    const telegram = [{ id: chatId, lastSeenAt: at }, ...current.telegram.filter((e) => e.id !== chatId)].slice(0, KEEP);
    mkdirSync(dirname(path), { recursive: true });
    writeJsonAtomicSync(path, { telegram });
  } catch (err) {
    log.debug({ err }, "Could not record an ignored DM for tomo status");
  }
}

/** Ignored senders worth showing: seen in the last day. */
export function recentIgnoredTelegramDms(dms: IgnoredDms, now: number): IgnoredDm[] {
  return dms.telegram.filter((e) => now - e.lastSeenAt < 24 * 3_600_000);
}

/** One line for status/doctor: who wrote, and what to do if it was the owner. */
export function describeIgnoredTelegramDms(recent: readonly IgnoredDm[]): { detail: string; fix: string } | null {
  if (recent.length === 0) return null;
  const ids = recent.map((e) => e.id);
  return {
    detail: `ignored DMs from Telegram user ID ${ids.join(", ")} (not the owner)`,
    fix: `If that was you, your Telegram user ID is ${ids[0]}${ids.length > 1 ? " (or one of the others)" : ""}: set it in \`tomo config\` → Owner, then \`tomo restart\``,
  };
}
