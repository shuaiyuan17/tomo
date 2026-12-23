import * as p from "@clack/prompts";
import { loadConfig, saveConfig } from "./shared.js";
import { currentOwner, enableImessageWithOwner } from "./owner-setup.js";
import { clackPrompts } from "./owner.js";
import { isDmAllowlistEntry } from "../../owner.js";

function imessageOwnerHandle(cfg: Record<string, unknown>): string | undefined {
  return currentOwner(cfg).owner?.imessage[0];
}

type Channels = Record<string, Record<string, unknown>>;

export async function configChannels(): Promise<void> {
  const cfg = loadConfig();
  const channels = (cfg.channels ?? {}) as Channels;

  for (;;) {
    const choice = await p.select({ message: "Channels", options: channelOptions(channels) });
    if (p.isCancel(choice) || choice === "back") break;
    if (choice === "telegram") await telegramMenu(cfg, channels);
    if (choice === "imessage") await imessageMenu(cfg, channels);
  }
}

/** Each channel with what is set up on it, then Back. */
function channelOptions(channels: Channels): Array<{ value: string; label: string; hint?: string }> {
  const tgAllow = (channels.telegram?.allowlist ?? []) as string[];
  const imAllow = (channels.imessage?.allowlist ?? []) as string[];
  return [
    {
      value: "telegram",
      label: "Telegram",
      hint: channels.telegram?.token ? `configured | ${tgAllow.filter((id) => !isDmAllowlistEntry("telegram", id)).length} group(s)` : "not configured",
    },
    {
      value: "imessage",
      label: "iMessage",
      hint: imessageEnabled(channels) ? `imsg | ${imAllow.filter((id) => !isDmAllowlistEntry("imessage", id)).length} group(s)` : "not configured",
    },
    { value: "back", label: "Back" },
  ];
}

/**
 * `channels.imessage.provider` is a single-valued opt-in: "imsg" enables
 * the channel, absent leaves it off. It stays a named provider rather than
 * a boolean so existing config files need no migration.
 */
function imessageEnabled(channels: Channels): boolean {
  return channels.imessage?.provider === "imsg";
}

async function telegramMenu(cfg: Record<string, unknown>, channels: Channels): Promise<void> {
  const tgToken = channels.telegram?.token as string | undefined;
  const action = await p.select({
    message: "Telegram",
    options: [
      { value: "token", label: "Bot token", hint: tgToken ? "(set)" : "not set" },
      { value: "allowlist", label: "Groups", hint: "activated group chats" },
      { value: "back", label: "Back" },
    ],
  });
  if (p.isCancel(action) || action === "back") return;
  if (action === "token") await askTelegramToken(cfg, channels, tgToken);
  if (action === "allowlist") await manageAllowlist(cfg, channels, "telegram");
}

async function askTelegramToken(cfg: Record<string, unknown>, channels: Channels, tgToken: string | undefined): Promise<void> {
  // p.password with no initialValue: the token must not reach the screen
  // or scrollback. A blank answer keeps what is there.
  const token = await p.password({
    message: tgToken
      ? "Telegram bot token (set — leave blank to keep existing)"
      : "Telegram bot token",
  });
  if (p.isCancel(token)) return;
  const entered = String(token ?? "").trim();
  if (!entered && !tgToken) {
    p.log.warn("No token entered; leaving Telegram unconfigured.");
    return;
  }
  if (!entered) return;
  if (!channels.telegram) channels.telegram = {};
  channels.telegram.token = entered;
  cfg.channels = channels;
  saveConfig(cfg);
  p.log.success("Telegram token saved");
}

async function imessageMenu(cfg: Record<string, unknown>, channels: Channels): Promise<void> {
  const imEnabled = imessageEnabled(channels);
  const ownerHandle = imessageOwnerHandle(cfg);
  const action = await p.select({
    message: "iMessage",
    options: [
      {
        value: "toggle",
        label: imEnabled ? "Disable iMessage" : "Enable iMessage",
        hint: imEnabled ? "provider: imsg" : "imsg CLI — needs Full Disk Access",
      },
      ...(imEnabled && !ownerHandle
        ? [{ value: "owner", label: "Set your iMessage handle", hint: "none — every iMessage DM is ignored" }]
        : []),
      { value: "imsg", label: "imsg CLI settings", hint: (channels.imessage?.cliPath as string) ?? "imsg (PATH)" },
      { value: "allowlist", label: "Groups", hint: "activated group chats" },
      { value: "back", label: "Back" },
    ],
  });
  if (p.isCancel(action) || action === "back") return;

  // One backend, so this is a toggle rather than a picker: writing the
  // provider key enables the channel, removing it turns iMessage off.
  if (action === "toggle" && imEnabled) {
    delete channels.imessage?.provider;
    cfg.channels = channels;
    saveConfig(cfg);
    p.log.success("iMessage disabled");
  }

  // Enabling asks for the owner's handle (see enableImessageWithOwner).
  if ((action === "toggle" && !imEnabled) || action === "owner") {
    if (await enableImessageWithOwner(cfg, clackPrompts)) {
      saveConfig(cfg);
      if (action === "toggle") p.log.info("imsg CLI — Tomo needs Full Disk Access.");
    }
  }

  if (action === "imsg") await askImsgPath(cfg, channels);
  if (action === "allowlist") await manageAllowlist(cfg, channels, "imessage");
}

async function askImsgPath(cfg: Record<string, unknown>, channels: Channels): Promise<void> {
  const cliPath = await p.text({
    message: "imsg binary path (empty = resolve \"imsg\" from PATH)",
    placeholder: "/opt/homebrew/bin/imsg",
    initialValue: (channels.imessage?.cliPath as string) ?? "",
  });
  if (p.isCancel(cliPath)) return;
  if (!channels.imessage) channels.imessage = {};
  const trimmed = (cliPath as string).trim();
  if (trimmed) channels.imessage.cliPath = trimmed;
  else delete channels.imessage.cliPath;
  cfg.channels = channels;
  saveConfig(cfg);
  p.log.success("imsg CLI settings saved");
}

/** Is this a group id on the channel (what the allowlist is for)? */
export function isGroupAllowlistEntry(channelName: string, id: string): boolean {
  const value = id.trim();
  if (channelName === "telegram") return /^-\d+$/.test(value);
  if (channelName === "imessage") return value.includes(";+;") || /^chat[0-9a-z]+$/i.test(value);
  return false;
}

/** Activated groups only: a DM entry here is ignored and shown as such. */
async function manageAllowlist(
  cfg: Record<string, unknown>,
  channels: Channels,
  channelName: string,
): Promise<void> {
  if (!channels[channelName]) channels[channelName] = {};
  const ch = channels[channelName];
  const allowlist = ((ch.allowlist ?? []) as unknown[]).map(String); // working copy

  for (;;) {
    const options: Array<{ value: string; label: string; hint?: string }> = [];

    if (allowlist.length === 0) {
      p.log.info("No group is activated on this channel. Send the group secret in a group (`tomo config` → Group chats), or add its ID here.");
    }
    for (const [i, entry] of allowlist.entries()) {
      const dm = isDmAllowlistEntry(channelName, entry);
      options.push({
        value: `remove:${i}`,
        label: entry,
        hint: dm ? "ignored: a DM entry (only the owner's DMs are answered) — select to remove" : "select to remove",
      });
    }

    options.push({ value: "add", label: "Add group" });
    options.push({ value: "back", label: "Back" });

    const choice = await p.select({
      message: `Activated groups on ${channelName}`,
      options,
    });
    if (p.isCancel(choice) || choice === "back") break;

    if (choice === "add") {
      p.log.info(channelName === "telegram"
        ? "A Telegram group ID is negative, e.g. -1001234567890."
        : "An iMessage group chat GUID, e.g. any;+;chat0123456789.");
      const id = await p.text({ message: "Group ID", placeholder: channelName === "telegram" ? "-1001234567890" : "any;+;chat0123456789" });
      if (p.isCancel(id)) continue;
      const val = String(id ?? "").trim();
      if (!val) continue;
      if (!isGroupAllowlistEntry(channelName, val)) {
        p.log.warn("That is not a group ID. To be answered in DMs, add your handle under `tomo config` → Owner.");
        continue;
      }
      if (!allowlist.includes(val)) {
        allowlist.push(val);
        ch.allowlist = allowlist;
        cfg.channels = channels;
        saveConfig(cfg);
        p.log.success(`Added ${val}`);
      }
    }

    if (typeof choice === "string" && choice.startsWith("remove:")) {
      const idx = Number(choice.slice(7));
      const removed = allowlist.splice(idx, 1)[0];
      ch.allowlist = allowlist;
      cfg.channels = channels;
      saveConfig(cfg);
      p.log.success(`Removed ${removed}`);
    }
  }
}
