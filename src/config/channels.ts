import { z } from "zod";
import { chatId, envVar, nonNegativeInt, validated } from "./validate.js";

const DEFAULT_IMESSAGE_INBOUND_SETTLE_MS = 1500;
const DEFAULT_IMESSAGE_INBOUND_MAX_SETTLE_MS = 5000;
const DEFAULT_IMESSAGE_TYPING_START_DELAY_MS = 1200;
const DEFAULT_IMESSAGE_PASSIVE_TYPING_START_DELAY_MS = 4000;

const channelEntrySchema = z.looseObject({
  token: z.string().optional(),
  // A bare string, not an enum: an unrecognized provider must not fail the
  // whole channel entry (which would fall the allowlist back to {} too). It is
  // checked on its own where `imessageProvider` is built, so a stale
  // `"bluebubbles"` yields one targeted issue.
  provider: z.string().optional(),
  cliPath: z.string().optional(),
  dbPath: z.string().optional(),
  inboundSettleMs: nonNegativeInt.optional(),
  inboundMaxSettleMs: nonNegativeInt.optional(),
  typingStartDelayMs: nonNegativeInt.optional(),
  passiveTypingStartDelayMs: nonNegativeInt.optional(),
  allowlist: z.array(chatId).optional(),
  passiveGroups: z.array(chatId).optional(),
});
export type ChannelEntry = z.output<typeof channelEntrySchema>;

/**
 * `channels.imessage.provider`: `"imsg"` is the only backend.
 *
 * An absent key means iMessage is off (`validated()` takes the fallback
 * without an issue), so an install that never opted in never spawns an `imsg`
 * child. `"bluebubbles"` raises a startup issue rather than being quietly
 * switched to a backend the owner never chose, or quietly losing its iMessage
 * channel.
 */
const imessageProviderSchema = z.unknown().transform((value, ctx): "imsg" | null => {
  if (value === "imsg") return "imsg";
  if (value === "bluebubbles") {
    ctx.addIssue({
      code: "custom",
      message: 'the BlueBubbles backend has been removed — set "imsg" to use the local imsg CLI, or delete the key to turn iMessage off',
    });
    return z.NEVER;
  }
  ctx.addIssue({ code: "custom", message: 'expected "imsg"' });
  return z.NEVER;
});

export function parseChannels(raw: unknown): Record<string, ChannelEntry> {
  const record = validated("channels", z.record(z.string(), z.unknown()), raw, {});
  const result: Record<string, ChannelEntry> = {};
  for (const [name, entry] of Object.entries(record)) {
    result[name] = validated(`channels.${name}`, channelEntrySchema, entry, {});
  }
  return result;
}

export interface ImessageSettings {
  /** iMessage backend, from `channels.imessage.provider`. `"imsg"` (the only
   *  backend) enables the channel; `null` means iMessage is off. Kept as a
   *  named provider rather than a boolean because it is what existing config
   *  files already carry on disk. */
  imessageProvider: "imsg" | null;
  /** Path to the imsg binary (provider "imsg"). Defaults to "imsg" on PATH. */
  imsgCliPath: string;
  /** Optional chat.db path forwarded to `imsg rpc --db` (provider "imsg"). */
  imsgDbPath: string | null;
  /** Delay before processing inbound iMessage bursts, so split text/link/media fragments coalesce. */
  imessageInboundSettleMs: number;
  /** Maximum total delay for one continuously extended iMessage inbound burst. */
  imessageInboundMaxSettleMs: number;
  /** Delay before showing iMessage typing for ordinary turns. */
  imessageTypingStartDelayMs: number;
  /** Longer delay before showing iMessage typing in passive group turns. */
  imessagePassiveTypingStartDelayMs: number;
}

export function imessageSettings(channels: Record<string, ChannelEntry>): ImessageSettings {
  return {
    imessageProvider: validated(
      "channels.imessage.provider (IMESSAGE_PROVIDER)",
      imessageProviderSchema,
      envVar("IMESSAGE_PROVIDER") ?? channels.imessage?.provider,
      null,
    ),
    imsgCliPath: validated(
      "channels.imessage.cliPath (IMSG_CLI_PATH)",
      z.string().min(1, "expected a non-empty path"),
      envVar("IMSG_CLI_PATH") ?? channels.imessage?.cliPath,
      "imsg",
    ),
    imsgDbPath: validated(
      "channels.imessage.dbPath (IMSG_DB_PATH)",
      z.string().min(1, "expected a non-empty path").nullable(),
      envVar("IMSG_DB_PATH") ?? channels.imessage?.dbPath,
      null,
    ),
    imessageInboundSettleMs: validated(
      "channels.imessage.inboundSettleMs (IMESSAGE_INBOUND_SETTLE_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_INBOUND_SETTLE_MS") ?? channels.imessage?.inboundSettleMs,
      DEFAULT_IMESSAGE_INBOUND_SETTLE_MS,
    ),
    imessageInboundMaxSettleMs: validated(
      "channels.imessage.inboundMaxSettleMs (IMESSAGE_INBOUND_MAX_SETTLE_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_INBOUND_MAX_SETTLE_MS") ?? channels.imessage?.inboundMaxSettleMs,
      DEFAULT_IMESSAGE_INBOUND_MAX_SETTLE_MS,
    ),
    imessageTypingStartDelayMs: validated(
      "channels.imessage.typingStartDelayMs (IMESSAGE_TYPING_START_DELAY_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_TYPING_START_DELAY_MS") ?? channels.imessage?.typingStartDelayMs,
      DEFAULT_IMESSAGE_TYPING_START_DELAY_MS,
    ),
    imessagePassiveTypingStartDelayMs: validated(
      "channels.imessage.passiveTypingStartDelayMs (IMESSAGE_PASSIVE_TYPING_START_DELAY_MS)",
      nonNegativeInt,
      envVar("IMESSAGE_PASSIVE_TYPING_START_DELAY_MS") ?? channels.imessage?.passiveTypingStartDelayMs,
      DEFAULT_IMESSAGE_PASSIVE_TYPING_START_DELAY_MS,
    ),
  };
}

/** Per-channel group lists, for the channels that set one. */
export function groupLists(channels: Record<string, ChannelEntry>): { channelAllowlists: Record<string, string[]>; passiveGroups: Record<string, string[]> } {
  return {
    channelAllowlists: Object.fromEntries(
      Object.entries(channels).flatMap(([name, ch]) => (ch.allowlist ? [[name, ch.allowlist]] : [])),
    ),
    passiveGroups: Object.fromEntries(
      Object.entries(channels).flatMap(([name, ch]) => (ch.passiveGroups ? [[name, ch.passiveGroups]] : [])),
    ),
  };
}
