import { z } from "zod";
import { zodIssueDetail } from "./zod-issues.js";
import {
  dmSessionKeyForIdentity,
  isGroupSessionKey,
  matchesChannelBinding,
  normalizeImessageHandle,
  rawSessionKey,
} from "./sessions/keys.js";

/**
 * The one person Tomo works for. `name` is the session id (`dm:<name
 * lowercased>`, the legacy identity's derivation, so an upgraded install keeps
 * everything) and is never rewritten; the label is `displayName`.
 */
export interface OwnerConfig {
  name: string;
  displayName?: string;
  /** Telegram user ids (a DM's chat id is the user id). */
  telegram: string[];
  /** iMessage handles, stored in normalizeImessageHandle form. */
  imessage: string[];
}

/** Provider channels an owner can be bound on. */
export const OWNER_CHANNELS = ["telegram", "imessage"] as const;
type OwnerChannel = typeof OWNER_CHANNELS[number];

/** Legacy `identities[]` entry, still read (forever) to derive the owner. */
export interface LegacyIdentity {
  name: string;
  channels: Record<string, string>;
  replyPolicy?: string;
}

const idList = z
  .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
  .transform((v) => (Array.isArray(v) ? v : [v]).map((x) => String(x).trim()).filter((x) => x !== ""));

const ownerSchema = z.object({
  name: z.string().trim().min(1, "expected a non-empty name"),
  displayName: z.string().trim().min(1).optional(),
  telegram: idList.optional(),
  imessage: idList.optional(),
  // Accepted and ignored: replies always go to the last-active channel.
  replyPolicy: z.unknown().optional(),
}).loose();

export function ownerSessionKey(owner: Pick<OwnerConfig, "name">): string {
  return dmSessionKeyForIdentity(owner.name);
}

/** What to call the owner in prose: `displayName`, else `name`. */
export function ownerDisplayName(owner: Pick<OwnerConfig, "name" | "displayName">): string {
  return owner.displayName ?? owner.name;
}

/** Empty for an unknown channel. */
export function ownerBindings(owner: OwnerConfig | undefined, channelName: string): string[] {
  if (!owner) return [];
  if (channelName === "telegram") return owner.telegram;
  if (channelName === "imessage") return owner.imessage;
  return [];
}

/** Group ids never are; iMessage compares through the shared normaliser. */
export function isOwnerHandle(owner: OwnerConfig | undefined, channelName: string, id: string | undefined): boolean {
  if (!owner || !id) return false;
  if (isGroupSessionKey(rawSessionKey(channelName, id))) return false;
  return ownerBindings(owner, channelName).some((bound) => matchesChannelBinding(channelName, id, bound));
}

/** Telegram: a positive user id. iMessage: a phone, an email or a DM chat GUID; bare "chat…" ids are old group entries. */
export function isDmAllowlistEntry(channelName: string, id: string): boolean {
  const value = id.trim();
  if (channelName === "telegram") return /^\d+$/.test(value);
  if (channelName === "imessage") {
    if (value.includes(";+;")) return false;
    if (value.includes(";-;")) return true;
    return value.includes("@") || /^\+?[\d\s().-]+$/.test(value);
  }
  return false;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

function normalizeOwner(raw: { name: string; displayName?: string; telegram?: string[]; imessage?: string[] }): OwnerConfig {
  return {
    name: raw.name.trim(),
    ...(raw.displayName ? { displayName: raw.displayName } : {}),
    telegram: dedupe((raw.telegram ?? []).map((t) => t.trim()).filter(Boolean)),
    imessage: dedupe((raw.imessage ?? []).map(normalizeImessageHandle).filter(Boolean)),
  };
}

function ownerFromIdentity(identity: LegacyIdentity): OwnerConfig {
  const telegram = identity.channels.telegram;
  const imessage = identity.channels.imessage;
  return normalizeOwner({
    name: identity.name,
    telegram: telegram ? [telegram] : [],
    imessage: imessage ? [imessage] : [],
  });
}

export type OwnerSource =
  | "owner"
  | "identity"
  | "identities-picked"
  | "allowlist-adopted"
  | "none";

export interface OwnerNotice {
  level: "info" | "warn";
  message: string;
}

export interface OwnerResolution {
  owner: OwnerConfig | undefined;
  source: OwnerSource;
  /** Owner-facing startup notices (the daemon logs them once). */
  notices: OwnerNotice[];
  /** Invalid `owner` block (a configIssues entry). */
  issues: string[];
}

/** Channel allowlists as config holds them, for the legacy adoption rule. */
export type RawAllowlists = Record<string, string[] | undefined>;

/**
 * A pure function of config, so an old file always reads the same way:
 * 1. a valid `owner` (any `identities` ignored);
 * 2. exactly one identity (same name, same `dm:` key);
 * 3. several: `web.ownerIdentity`'s, else the first, loudly; the others are
 *    not answered, their data left in place;
 * 4. none, and exactly one DM allowlist entry in all (older `tomo init`):
 *    adopted as "owner";
 * 5. else no owner, every DM ignored.
 */
export function resolveOwner(input: {
  owner: unknown;
  identities: LegacyIdentity[];
  webOwnerIdentity?: string;
  allowlists?: RawAllowlists;
}): OwnerResolution {
  const notices: OwnerNotice[] = [];
  const issues: string[] = [];

  if (input.owner !== undefined && input.owner !== null) {
    const parsed = ownerSchema.safeParse(input.owner);
    if (parsed.success) {
      if (input.identities.length > 0) {
        notices.push({ level: "info", message: "Config has both `owner` and the legacy `identities`; `identities` is ignored." });
      }
      return { owner: normalizeOwner(parsed.data), source: "owner", notices, issues };
    }
    const detail = zodIssueDetail(parsed.error);
    issues.push(`owner: ${detail}`);
  }

  const [firstIdentity, ...laterIdentities] = input.identities;
  if (firstIdentity && laterIdentities.length === 0) {
    return { owner: ownerFromIdentity(firstIdentity), source: "identity", notices, issues };
  }

  if (firstIdentity) {
    const wanted = input.webOwnerIdentity?.toLowerCase();
    const named = wanted !== undefined
      ? input.identities.find((id) => id.name.toLowerCase() === wanted)
      : undefined;
    const picked = named ?? firstIdentity;
    const others = input.identities.filter((id) => id !== picked).map((id) => id.name);
    notices.push({
      level: "warn",
      message:
        `${input.identities.length} identities are configured, but Tomo now has a single owner. Using "${picked.name}" `
        + `(${named ? "named by web.ownerIdentity" : "the first identity"}) as the owner. DMs from ${others.map((n) => `"${n}"`).join(", ")} `
        + "are no longer answered; their sessions, transcripts and cron jobs are left untouched. Run `tomo config` → Owner to review.",
    });
    return { owner: ownerFromIdentity(picked), source: "identities-picked", notices, issues };
  }

  const dmEntries: Array<{ channel: OwnerChannel; id: string }> = [];
  for (const channel of OWNER_CHANNELS) {
    for (const id of input.allowlists?.[channel] ?? []) {
      if (isDmAllowlistEntry(channel, id)) dmEntries.push({ channel, id });
    }
  }
  const [onlyDmEntry, ...moreDmEntries] = dmEntries;
  if (onlyDmEntry && moreDmEntries.length === 0) {
    const { channel, id } = onlyDmEntry;
    notices.push({
      level: "warn",
      message:
        `No owner is configured; adopting the only DM entry in channels.${channel}.allowlist as the owner "owner". `
        + "Run `tomo config` → Owner to confirm or change it.",
    });
    return {
      owner: normalizeOwner({ name: "owner", [channel]: [id] }),
      source: "allowlist-adopted",
      notices,
      issues,
    };
  }

  notices.push({
    level: "warn",
    message: "No owner is configured, so every DM is ignored. Run `tomo config` → Owner to set who Tomo works for.",
  });
  return { owner: undefined, source: "none", notices, issues };
}

/** Ignored (the allowlist governs groups), said once at startup; the owner's own handle is not reported. */
export function ignoredAllowlistDmEntries(owner: OwnerConfig | undefined, allowlists: RawAllowlists): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [channel, list] of Object.entries(allowlists)) {
    for (const id of list ?? []) {
      if (!isDmAllowlistEntry(channel, id)) continue;
      if (isOwnerHandle(owner, channel, id)) continue;
      out[channel] = (out[channel] ?? 0) + 1;
    }
  }
  return out;
}
