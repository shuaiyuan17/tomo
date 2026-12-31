/**
 * What the daemon says once at startup about the owner and each channel's
 * setup, and how a channel's fault is worded for the owner.
 */
import type { ChannelFaultNotice } from "../channels/types.js";
import { config } from "../config.js";
import { formatDateTime, ownerT, type OwnerText } from "../i18n/index.js";
import { appRunning } from "../install-kind.js";
import { log } from "../logger.js";
import { ignoredAllowlistDmEntries } from "../owner.js";
import type { OwnerRouter } from "../router.js";

/** Log the owner notices once (multi-identity pick, legacy adoption, no owner) and the ignored allowlist DM entries. */
export function logOwnerNotices(): void {
  for (const notice of config.ownerNotices) {
    if (notice.level === "warn") log.warn({ ownerSource: config.ownerSource }, notice.message);
    else log.info({ ownerSource: config.ownerSource }, notice.message);
  }
  const ignored = ignoredAllowlistDmEntries(config.owner, config.channelAllowlists);
  for (const [channel, count] of Object.entries(ignored)) {
    log.warn(
      { channel, count },
      "DM entries in this channel's allowlist are ignored: the allowlist only activates groups, and only the owner's DMs are answered.",
    );
  }
}

/**
 * Admission fails closed, so a provider channel nobody is bound to answers
 * no DM at all. Say so once at startup, with the fix, or a fresh iMessage
 * setup just looks broken.
 */
export function warnIfChannelHasNoOwner(router: Pick<OwnerRouter, "hasBoundOwner" | "hasAllowlist">, channelName: string): void {
  if (channelName === "web") return;
  if (!router.hasBoundOwner(channelName)) {
    log.warn(
      { channel: channelName },
      "No owner handle is bound on this channel, so its DMs are ignored. Run `tomo config` and add your handle on this channel to the owner.",
    );
  }
  if (!router.hasAllowlist(channelName)) {
    const passive = config.passiveGroups[channelName] ?? [];
    if (passive.length > 0) {
      log.warn(
        { channel: channelName, passiveGroups: passive.length },
        "passiveGroups are listed for this channel, but it has no allowlist, so those groups are not active. Send the group secret in each group, or add their ids to the channel's allowlist.",
      );
    }
    log.info(
      { channel: channelName },
      config.groupSecret
        ? "No group is activated on this channel yet; send the group secret in a group to activate it."
        : "Group chats on this channel are off (no group is activated and no group secret is set). Enable them with `tomo config` → Group chats.",
    );
  }
}

function chatDbUnreadableText(): OwnerText {
  const app = appRunning(process.execPath);
  return app ? ownerT("notices")("imsgChatDbUnreadableApp", { app: app.name }) : ownerT("notices")("imsgChatDbUnreadable");
}

/** A channel's fault notice, worded for the owner. */
export function channelFaultText(notice: ChannelFaultNotice): OwnerText {
  switch (notice.kind) {
    case "imsgLaneBlocked":
      return ownerT("notices")("imsgLaneBlocked", { restarts: notice.restarts, minutes: Math.round(notice.windowMs / 60_000) });
    case "imsgMessageSkipped":
      return ownerT("notices")("imsgMessageSkipped", { sender: notice.sender, at: formatDateTime(notice.at) });
    case "imsgChatDbUnreadable":
      return chatDbUnreadableText();
    case "telegramUnreachable":
      return ownerT("notices")("telegramUnreachable");
    case "telegramTokenRefused":
      return ownerT("notices")("telegramTokenRefused");
  }
}
