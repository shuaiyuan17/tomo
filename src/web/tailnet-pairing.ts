import { execFile } from "node:child_process";
import type { IncomingMessage } from "node:http";
import { isEnoent } from "../fs-utils.js";
import { childEnv } from "../child-env.js";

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
  /** Test seam: this machine's `tailscale status --json` (throws an `OwnerLookupError`). */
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
export const TAILSCALE_COMMANDS = ["tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

/** Why a pairing was refused: the 403's error code, and the daemon log's reason. */
type PairRefusal = "tailnet_pairing_off" | "tailnet_pairing_unavailable" | "tailnet_identity_required"
  | "tailnet_owner_unknown" | "tailnet_identity_refused";
const PAIR_REFUSALS: readonly PairRefusal[] = ["tailnet_pairing_off", "tailnet_pairing_unavailable", "tailnet_identity_required",
  "tailnet_owner_unknown", "tailnet_identity_refused"];
/** Why the owner's login is unknown (with `tailnet_owner_unknown`). */
type OwnerCause = "cli_unavailable" | "cli_failed" | "unreadable" | "tagged" | "no_owner";
const OWNER_CAUSES: readonly OwnerCause[] = ["cli_unavailable", "cli_failed", "unreadable", "tagged", "no_owner"];

export type PairDecision = { ok: true; login: string } | { ok: false; reason: PairRefusal; login?: string; cause?: OwnerCause };

/** How `tailscale status --json` failed: none of the places had it, or it ran and failed. */
export class OwnerLookupError extends Error {
  constructor(override readonly cause: "cli_unavailable" | "cli_failed") { super(cause); }
}

type Owner = { login: string; cause?: undefined } | { login: null; cause: OwnerCause };

export class TailnetPairing {
  private cached?: { owner: Owner; until: number };
  /** The lookup under way: requests meanwhile share it (one CLI process at a time). */
  private looking?: Promise<Owner>;
  private readonly now: () => number;

  constructor(private readonly options: TailnetPairingOptions, private readonly externalOrigin: string | undefined) {
    this.now = options.now ?? Date.now;
  }

  /** Whether a request on `origin` may pair at all (the discovery answer). */
  offered(origin: string): boolean {
    return this.options.enabled && !!this.externalOrigin && origin === this.externalOrigin;
  }

  /** Whether the request comes through Serve from a device of the owner's, and if not, why. */
  async decide(req: IncomingMessage, origin: string): Promise<PairDecision> {
    if (!this.options.enabled) return { ok: false, reason: "tailnet_pairing_off" };
    if (!this.externalOrigin || origin !== this.externalOrigin) return { ok: false, reason: "tailnet_pairing_unavailable" };
    if (req.headers["tailscale-funnel-request"] !== undefined) return { ok: false, reason: "tailnet_identity_required" };
    const values = req.headersDistinct["tailscale-user-login"] ?? [];
    const [value, ...others] = values;
    const login = value !== undefined && others.length === 0 ? decodeHeaderValue(value) : undefined;
    if (!login) return { ok: false, reason: "tailnet_identity_required" };
    const owner = await this.owner();
    if (owner.login === null) return { ok: false, reason: "tailnet_owner_unknown", login, cause: owner.cause };
    if (login.toLowerCase() !== owner.login) return { ok: false, reason: "tailnet_identity_refused", login };
    return { ok: true, login };
  }

  private async owner(): Promise<Owner> {
    if (this.options.owner) return { login: this.options.owner.trim().toLowerCase() };
    const now = this.now();
    if (this.cached && this.cached.until > now) return this.cached.owner;
    this.looking ??= (async () => {
      let owner: Owner;
      try {
        const text = await (this.options.status ?? tailscaleStatus)();
        let status: unknown;
        try { status = JSON.parse(text); } catch { status = undefined; }
        owner = status === undefined ? { login: null, cause: "unreadable" } : ownerOf(status);
      } catch (error) {
        owner = { login: null, cause: error instanceof OwnerLookupError ? error.cause : "cli_failed" };
      }
      this.cached = { owner, until: this.now() + (owner.login ? OWNER_TTL_MS : FAILURE_TTL_MS) };
      return owner;
    })().finally(() => { this.looking = undefined; });
    return this.looking;
  }
}

const OWNER_HINTS: Record<OwnerCause, string> = {
  cli_unavailable: "no Tailscale CLI found on this machine; install it, or set web.tailnetOwner",
  cli_failed: "the Tailscale CLI did not answer; check `tailscale status`, or set web.tailnetOwner",
  unreadable: "the Tailscale CLI's status could not be read; set web.tailnetOwner",
  tagged: "this machine's node is tagged, so it has no owner; set web.tailnetOwner",
  no_owner: "this machine's node shows no owner; set web.tailnetOwner",
};

/**
 * The daemon log's line for a refusal the web process reported, or null for a
 * malformed one. The reason and cause must be known ones; the login (from a
 * Serve header) is cut short and stripped of control characters.
 */
export function describePairRefusal(value: Record<string, unknown>): string | null {
  const reason = PAIR_REFUSALS.find((known) => known === value.reason);
  if (!reason) return null;
  const cause = OWNER_CAUSES.find((known) => known === value.cause);
  const login = typeof value.login === "string" ? cleanLogin(value.login) : "";
  const who = login ? ` for Tailscale login ${login}` : "";
  const why = reason === "tailnet_owner_unknown" && cause ? ` (${cause}: ${OWNER_HINTS[cause]})`
    : reason === "tailnet_identity_refused" ? " (not this machine's owner)" : "";
  return `Tailnet pairing refused: ${reason}${why}${who}.`;
}

/** A login for the log: control and format characters (line breaks, escapes, bidirectional overrides) dropped, cut short. */
export function cleanLogin(login: string): string {
  return login.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 320);
}

/** Lets each distinct line through once per window, and at most `limit` lines in any window. */
export class RepeatLimiter {
  /** The lines let through within the window, oldest first. */
  private readonly seen = new Map<string, number>();
  constructor(private readonly windowMs: number, private readonly limit = 20) {}
  fresh(key: string, now: number): boolean {
    for (const [line, at] of this.seen) {
      if (now - at < this.windowMs) break;
      this.seen.delete(line);
    }
    if (this.seen.has(key) || this.seen.size >= this.limit) return false;
    this.seen.set(key, now);
    return true;
  }
}

/** The login of the user owning this machine's node; none for a tagged node. */
export function ownerLogin(status: unknown): string | null {
  return ownerOf(status).login;
}

function ownerOf(status: unknown): Owner {
  if (!status || typeof status !== "object") return { login: null, cause: "unreadable" };
  const { Self: self, User: users } = status as { Self?: { UserID?: unknown; Tags?: unknown }; User?: Record<string, { LoginName?: unknown }> };
  if (!self) return { login: null, cause: "unreadable" };
  if (Array.isArray(self.Tags) && self.Tags.length > 0) return { login: null, cause: "tagged" };
  if (typeof self.UserID !== "number" || self.UserID <= 0) return { login: null, cause: "no_owner" };
  const login = users?.[String(self.UserID)]?.LoginName;
  return typeof login === "string" && login.trim() ? { login: login.trim().toLowerCase() } : { login: null, cause: "no_owner" };
}

/** Serve sends a non-ASCII login RFC 2047 Q-encoded (`=?utf-8?q?...?=`, long ones split into
 * several words separated by spaces). Decoded byte by byte: a literal `%` stays a `%`. */
export function decodeHeaderValue(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("=?")) return trimmed || undefined;
  const words = trimmed.split(/\s+/);
  const bytes: number[] = [];
  for (const word of words) {
    const text = /^=\?utf-8\?q\?([^?]*)\?=$/i.exec(word)?.[1];
    if (text === undefined) return undefined;
    for (let i = 0; i < text.length; i++) {
      const char = text.charAt(i);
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

export type CommandRunner = (command: string, args: string[], options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }) => Promise<string>;

const runCommand: CommandRunner = (command, args, options) => new Promise((resolve, reject) => {
  execFile(command, args, options, (error, stdout) => { if (error) reject(error); else resolve(stdout); });
});

/**
 * This machine's `tailscale status --json`, from the first place the CLI is.
 *
 * `SHLVL` is set because the Mac app's own binary (the CLI of the App Store
 * and standalone apps, when no `tailscale` shim is installed) decides whether
 * it was run as the CLI by that variable: without it, as the web process's
 * pared-down environment is, it tries to start its GUI, fails, and says so on
 * stdout with exit status 0. So output that is not JSON counts as a failure
 * too, and the next place is tried.
 */
export async function tailscaleStatus(run: CommandRunner = runCommand, commands: readonly string[] = TAILSCALE_COMMANDS): Promise<string> {
  const env = { ...childEnv(), SHLVL: process.env.SHLVL || "1" };
  let ran = false;
  for (const command of commands) {
    try {
      const output = await run(command, ["status", "--json"], { timeout: 3_000, maxBuffer: 8 * 1024 * 1024, env });
      JSON.parse(output);
      return output;
    } catch (error) {
      // Not there: the next place. There but failing: the next place too, remembered.
      if (!isEnoent(error)) ran = true;
    }
  }
  throw new OwnerLookupError(ran ? "cli_failed" : "cli_unavailable");
}
