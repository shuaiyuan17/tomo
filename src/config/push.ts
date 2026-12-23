import { z } from "zod";
import { block, validated } from "./validate.js";

export interface PushSettings {
  /** The push relay's address (`push.relay`); null: no push. Its key is in the keychain (`RELAY_CREDENTIAL`). */
  relay: string | null;
}

/** The relay as an origin: https, or plain http on this machine alone (a relay run locally), since the key goes to it as a bearer token. */
function relayOrigin(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    const bare = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
    const safe = url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname));
    return bare && safe ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

const relaySchema = z.string().transform((value, ctx) => {
  const origin = relayOrigin(value);
  if (origin !== undefined) return origin;
  ctx.addIssue({ code: "custom", message: "expected the relay's https address, without a path or key" });
  return z.NEVER;
});

export function parsePushSettings(raw: unknown): PushSettings {
  const { relay } = block("push", raw);
  // A whole pasted line would put its key in the printed issue.
  const shown = typeof relay === "string" ? relay.replace(/#[^]*$/, "#…") : relay;
  return { relay: validated<string | null>("push.relay", relaySchema, shown, null) };
}

const RELAY_KEY_RE = /^tpk_[A-Za-z0-9_-]{16,128}$/;

/** `https://<relay>#<key>`, as whoever runs the relay hands it out. */
export function splitRelayLine(line: string): { relay: string; key: string } | undefined {
  const at = line.indexOf("#");
  if (at < 0) return undefined;
  const relay = relaySchema.safeParse(line.slice(0, at));
  const key = line.slice(at + 1).trim();
  return relay.success && RELAY_KEY_RE.test(key) ? { relay: relay.data, key } : undefined;
}

/** The keychain entry: the whole relay line, so an address in config.json is never used with another relay's key. */
export const RELAY_CREDENTIAL = "push-relay";
