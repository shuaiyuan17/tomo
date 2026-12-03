import { execFile } from "node:child_process";
import type { IncomingMessage } from "node:http";
import { WebError } from "./protocol.js";

/**
 * Pairing by Tailscale identity (`web.tailnetPairing`, on unless set to false): a
 * device signed in to Tailscale as the owner, reaching Tomo through Tailscale
 * Serve, is given the web access token without typing it.
 *
 * Serve deletes any client-sent `Tailscale-User-*` headers and sets
 * `Tailscale-User-Login` from its own WhoIs of the connection: only for
 * devices owned by a user (never tagged ones), never for Funnel traffic
 * (which gets `Tailscale-Funnel-Request` instead). Tomo trusts that header
 * only for this one route, only on the configured Serve origin, and only when
 * it names the owner's own Tailscale login: `web.tailnetOwner`, else the user
 * that owns this Mac's node (`tailscale status --json`).
 *
 * The trade-off (documented, accepted by the owner; `false` turns it off):
 * the listener is loopback-only, so the network cannot forge the header, but
 * another process on this Mac (another OS account, a sandboxed app) can
 * connect to loopback and send it, and so obtain the token it could not read
 * from `web-token`.
 */
export const PAIR_PATH = "/api/v1/pair";

export interface TailnetPairingOptions {
  /** `web.tailnetPairing !== false` (see `pairingOptions`). */
  enabled: boolean;
  /** `web.tailnetOwner`: the owner's Tailscale login, instead of asking Tailscale. */
  owner?: string;
  /** Test seam: this machine's `tailscale status --json`. */
  status?: () => Promise<string>;
  now?: () => number;
}

/** From the web config: on unless `web.tailnetPairing` is false (and only ever reachable on the
 * `web.externalOrigin` Host, so without Serve configured there is nothing to pair through). */
export function pairingOptions(config: { tailnetPairing?: boolean; tailnetOwner?: string }): TailnetPairingOptions {
  return { enabled: config.tailnetPairing !== false, ...(config.tailnetOwner ? { owner: config.tailnetOwner } : {}) };
}

const OWNER_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
/** Where the CLI is: on PATH (Homebrew, or the app's "Install CLI"), else inside the Mac app. */
const TAILSCALE_COMMANDS = ["tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

export class TailnetPairing {
  private cached?: { login: string | null; until: number };
  /** The lookup under way: requests meanwhile share it (one CLI process at a time). */
  private looking?: Promise<string | null>;
  private readonly now: () => number;

  constructor(private readonly options: TailnetPairingOptions, private readonly externalOrigin: string | undefined) {
    this.now = options.now ?? Date.now;
  }

  /** Whether a request on `origin` may pair at all (the discovery answer). */
  offered(origin: string): boolean {
    return this.options.enabled && !!this.externalOrigin && origin === this.externalOrigin;
  }

  /** Throws unless the request comes through Serve from a device of the owner's. */
  async authorize(req: IncomingMessage, origin: string): Promise<void> {
    if (!this.options.enabled) throw new WebError(403, "tailnet_pairing_off");
    if (!this.externalOrigin || origin !== this.externalOrigin) throw new WebError(403, "tailnet_pairing_unavailable");
    if (req.headers["tailscale-funnel-request"] !== undefined) throw new WebError(403, "tailnet_identity_required");
    const values = req.headersDistinct["tailscale-user-login"] ?? [];
    const login = values.length === 1 ? decodeHeaderValue(values[0]) : undefined;
    if (!login) throw new WebError(403, "tailnet_identity_required");
    const owner = await this.owner();
    if (!owner) throw new WebError(403, "tailnet_owner_unknown");
    if (login.toLowerCase() !== owner) throw new WebError(403, "tailnet_identity_refused");
  }

  private async owner(): Promise<string | null> {
    if (this.options.owner) return this.options.owner.trim().toLowerCase();
    const now = this.now();
    if (this.cached && this.cached.until > now) return this.cached.login;
    this.looking ??= (async () => {
      let login: string | null;
      try { login = ownerLogin(JSON.parse(await (this.options.status ?? tailscaleStatus)())); } catch { login = null; }
      this.cached = { login, until: this.now() + (login ? OWNER_TTL_MS : FAILURE_TTL_MS) };
      return login;
    })().finally(() => { this.looking = undefined; });
    return this.looking;
  }
}

/** The login of the user owning this machine's node; none for a tagged node. */
export function ownerLogin(status: unknown): string | null {
  if (!status || typeof status !== "object") return null;
  const { Self: self, User: users } = status as { Self?: { UserID?: unknown; Tags?: unknown }; User?: Record<string, { LoginName?: unknown }> };
  if (!self || (Array.isArray(self.Tags) && self.Tags.length > 0)) return null;
  if (typeof self.UserID !== "number" || self.UserID <= 0) return null;
  const login = users?.[String(self.UserID)]?.LoginName;
  return typeof login === "string" && login.trim() ? login.trim().toLowerCase() : null;
}

/** Serve sends a non-ASCII login RFC 2047 Q-encoded (`=?utf-8?q?...?=`, long ones split into
 * several words separated by spaces). Decoded byte by byte: a literal `%` stays a `%`. */
export function decodeHeaderValue(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("=?")) return trimmed || undefined;
  const words = trimmed.split(/\s+/);
  const bytes: number[] = [];
  for (const word of words) {
    const encoded = /^=\?utf-8\?q\?([^?]*)\?=$/i.exec(word);
    if (!encoded) return undefined;
    const text = encoded[1];
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === "_") bytes.push(0x20);
      else if (char === "=") {
        const hex = text.slice(i + 1, i + 3);
        if (!/^[0-9a-f]{2}$/i.test(hex)) return undefined;
        bytes.push(parseInt(hex, 16)); i += 2;
      } else {
        const code = char.charCodeAt(0);
        if (code > 0x7e || code < 0x21) return undefined;
        bytes.push(code);
      }
    }
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes)).trim() || undefined; }
  catch { return undefined; }
}

async function tailscaleStatus(): Promise<string> {
  for (const command of TAILSCALE_COMMANDS) {
    try {
      return await new Promise<string>((resolve, reject) => {
        execFile(command, ["status", "--json"], { timeout: 3_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
          if (error) reject(error); else resolve(stdout);
        });
      });
    } catch { /* Not there, or it failed: the next place. */ }
  }
  throw new Error("tailscale unavailable");
}
