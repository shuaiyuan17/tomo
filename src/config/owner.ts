import { z } from "zod";
import { normalizeImessageHandle } from "../sessions/keys.js";
import { resolveOwner, type OwnerConfig, type OwnerNotice, type OwnerSource } from "../owner.js";
import { zodIssueDetail } from "../zod-issues.js";
import type { ChannelEntry } from "./channels.js";
import { chatId, describeValue, issues, validated } from "./validate.js";

/** Legacy `identities[]` entry. Still read (forever) to derive `owner`; never
 *  consumed at runtime. `replyPolicy` is accepted and ignored. */
interface IdentityConfig {
  name: string;
  channels: Record<string, string>;  // channelName → chatId
  replyPolicy: string;
}

export interface OwnerSettings {
  /** The one person Tomo works for (see src/owner.ts), resolved from `owner`
   *  or, for older files, from `identities`. Undefined = no owner: every DM is
   *  ignored. */
  owner: OwnerConfig | undefined;
  /** Where `owner` came from (for `tomo status` and startup notices). */
  ownerSource: OwnerSource;
  /** Owner-related startup notices; the daemon logs each once. */
  ownerNotices: OwnerNotice[];
}

const identitySchema = z.object({
  name: z.string().min(1, "expected a non-empty name"),
  channels: z.record(z.string(), chatId),
  replyPolicy: z.string().default("last-active"),
});

function parseIdentities(raw: unknown): IdentityConfig[] {
  const entries = validated("identities", z.array(z.unknown()), raw, []);
  const identities: IdentityConfig[] = [];
  for (const [index, entry] of entries.entries()) {
    const parsed = identitySchema.safeParse(entry);
    if (parsed.success) {
      // iMessage bindings are stored in the one normal form the matchers
      // compare exactly (E.164 for phone numbers; see normalizeImessageHandle).
      const channels = { ...parsed.data.channels };
      if (channels.imessage) channels.imessage = normalizeImessageHandle(channels.imessage);
      identities.push({ ...parsed.data, channels });
    } else {
      const detail = zodIssueDetail(parsed.error);
      issues.push(`identities[${index}]: ${detail} (got ${describeValue(entry)}; dropping the entry)`);
    }
  }
  return identities;
}

export function resolveOwnerConfig(file: Record<string, unknown>, channels: Record<string, ChannelEntry>): OwnerSettings {
  const webOwner = (file.web as { ownerIdentity?: unknown } | undefined)?.ownerIdentity;
  const resolution = resolveOwner({
    owner: file.owner,
    identities: parseIdentities(file.identities),
    webOwnerIdentity: typeof webOwner === "string" ? webOwner.trim() : undefined,
    allowlists: Object.fromEntries(Object.entries(channels).map(([name, ch]) => [name, ch.allowlist])),
  });
  issues.push(...resolution.issues);
  return { owner: resolution.owner, ownerSource: resolution.source, ownerNotices: resolution.notices };
}
