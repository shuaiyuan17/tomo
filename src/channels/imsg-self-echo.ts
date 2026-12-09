import { IMESSAGE_SETUP_URL } from "../docs-links.js";
/**
 * When this Mac's Messages account also holds the owner's own address.
 *
 * Tomo and the owner have to be two parties: the owner texts from their
 * address, Tomo receives and answers on its own. When the Mac is signed in
 * with the owner's Apple ID and still reachable at the owner's number or
 * email (docs/imessage-setup.md), two things go wrong:
 *
 * - the owner's own messages are "from me" on this Mac and are skipped, so
 *   Tomo never answers and nothing says why;
 * - a message to oneself shows up as BOTH a "from me" row and a received row
 *   from the owner's address. Tomo answers the received copy, its answer comes
 *   back the same way, and it would answer itself without end.
 *
 * {@link SelfEchoGuard} stops the second for good with one rule: a received
 * DM that arrived AT one of the owner's addresses (`destination_caller_id`)
 * is never a message for Tomo, whoever sent it. With a correct setup the Mac
 * is never reachable at an owner address, so nothing real is lost; with a
 * wrong one, those are messages meant for the owner, not for Tomo.
 *
 * Why no echo gets through: Tomo only writes to chats with the owner (or
 * people the owner allowed). An echo of its reply into the owner's chat is a
 * message to the owner's address, so this Mac receives it AT that address,
 * and chat.db records that address on the row. The sender does not matter:
 * the account may send from another of its addresses. When the watch row
 * does not carry the address (an older imsg), it is read from chat.db by the
 * message's GUID. Only when no address can be had at all (the read failed,
 * or chat.db left it blank, as on some SMS rows) does a fallback apply: a row
 * with exactly Tomo's words (or no text, after Tomo sent a photo), dated while
 * Tomo was sending it, give or take {@link ECHO_DATE_TOLERANCE_MS}. So every
 * echo is dropped: at an owner address by the rule, at an unknown one by its
 * words. The price, only for rows with no address: a real message with
 * exactly the words Tomo was sending at that moment is dropped too.
 *
 * {@link OwnAddressWatch} notices the first problem: a message received at an
 * owner address means the Mac is reachable there. It tells the log, and
 * `tomo status` through a small state file.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { matchesChannelBinding } from "../sessions/keys.js";
import { writeJsonAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";

/** Slack around a send for the fallback: clock steps, a slow delivery. */
export const ECHO_DATE_TOLERANCE_MS = 30_000;
/**
 * Sends are remembered by count, not age: a match needs the row's own date to
 * fall inside the send's window, so an old send never matches a new message,
 * and a watch running hours behind still finds the send its echo belongs to.
 */
const MAX_REMEMBERED_SENDS = 2_000;
const WARN_EVERY_MS = 60 * 60_000;

/** `e:`/`p:` prefixes appear on some chat.db address columns. */
export function stripAddressPrefix(address: string): string {
  return address.trim().replace(/^[ep]:/i, "");
}

function isOwnerAddress(ownerHandles: readonly string[], address: string): boolean {
  const bare = stripAddressPrefix(address);
  if (!bare) return false;
  return ownerHandles.some((bound) => matchesChannelBinding("imessage", bare, bound));
}

function normalizeText(text: string): string {
  return text.normalize("NFC").trim();
}

/** Stands in for the text of a send that had no text (a photo, a sticker). */
export const ATTACHMENT_SEND = "\u0000attachment";

export type SelfEchoReason = "sent-to-owner-address" | "echo-of-own-send";

/** The address a received row arrived at: "" when chat.db has none, null when it could not be read. */
export type DestinationLookup = (messageGuid: string) => string | null;

interface Send { text: string; startedAt: number; endedAt: number | null }

export class SelfEchoGuard {
  private readonly sent: Send[] = [];
  private lastWarnAt = 0;

  constructor(private readonly opts: {
    ownerHandles: () => readonly string[];
    /** Reads a row's receiving address from chat.db when the watch row lacks it. */
    lookupDestination?: DestinationLookup;
    now?: () => number;
    onDrop?: (reason: SelfEchoReason) => void;
  }) {}

  private now(): number { return (this.opts.now ?? Date.now)(); }

  /**
   * Call BEFORE handing a message to imsg (its echo can arrive before the send
   * returns), and call the returned function once the send is over, with
   * false when it is known that nothing went out.
   * Pass {@link ATTACHMENT_SEND} for a send without text.
   */
  noteOutgoing(text: string): (wentOut?: boolean) => void {
    const normalized = text === ATTACHMENT_SEND ? text : normalizeText(text);
    if (!normalized) return () => {};
    const now = this.now();
    const send: Send = { text: normalized, startedAt: now, endedAt: null };
    this.sent.push(send);
    if (this.sent.length > MAX_REMEMBERED_SENDS) this.sent.shift();
    return (wentOut = true) => {
      if (send.endedAt !== null) return;
      send.endedAt = this.now();
      if (!wentOut) this.sent.splice(this.sent.indexOf(send) >>> 0, 1);
    };
  }

  /** Whether Tomo was sending exactly this text around `at` (default: now). Empty text matches a send without text. */
  sentRecently(text: string, at = this.now()): boolean {
    const normalized = normalizeText(text) || ATTACHMENT_SEND;
    const now = this.now();
    return this.sent.some((s) => s.text === normalized
      && at >= s.startedAt - ECHO_DATE_TOLERANCE_MS
      && at <= (s.endedAt ?? now) + ECHO_DATE_TOLERANCE_MS);
  }

  /** Why a received row must not reach the agent, or null when it is an ordinary message. */
  check(row: { isFromMe: boolean; isGroup: boolean; guid: string; destination: string; text: string; timestampMs: number }): SelfEchoReason | null {
    if (row.isFromMe || row.isGroup) return null;
    const owners = this.opts.ownerHandles();
    if (owners.length === 0) return null;
    let destination: string | null = row.destination;
    if (!destination) destination = row.guid && this.opts.lookupDestination ? this.opts.lookupDestination(row.guid) : null;
    let reason: SelfEchoReason | null = null;
    if (destination && isOwnerAddress(owners, destination)) reason = "sent-to-owner-address";
    // No address to be had: fall back to the words.
    else if (!destination && this.sentRecently(row.text, row.timestampMs)) reason = "echo-of-own-send";
    if (reason) this.dropped(reason);
    return reason;
  }

  private dropped(reason: SelfEchoReason): void {
    try { this.opts.onDrop?.(reason); } catch { /* reporting only */ }
    const now = this.now();
    if (now - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarnAt = now;
    log.warn({ reason },
      "iMessage: ignored a message sent to your own address (Tomo only answers messages sent to its own address): "
      + `this Mac's Messages account also uses your address. Give Tomo its own Apple ID, or remove your addresses on this Mac: see ${IMESSAGE_SETUP_URL}`);
  }
}

/**
 * The receiving address of one message, from chat.db: "" when the row has
 * none, null when the row is not there (yet) or the read failed.
 */
export function destinationOfMessage(
  db: { prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined } },
  messageGuid: string,
): string | null {
  try {
    const row = db.prepare("SELECT destination_caller_id AS address FROM message WHERE guid = ? LIMIT 1").get(messageGuid);
    if (!row) return null;
    return typeof row.address === "string" ? row.address : "";
  } catch (err) {
    log.debug({ err }, "Could not read a message's receiving address from chat.db");
    return null;
  }
}

/** What `tomo status` / `tomo doctor` read: `<tomoHome>/data/imessage-checks.json`. */
export interface ImessageChecks {
  /** The owner address this Mac was last seen receiving at; null when none has been seen. */
  ownerAddressOnThisMac: { address: string; lastSeenAt: number } | null;
  /** Messages ignored as sent to an owner address on this Mac (or as Tomo's own words coming back). */
  echoesIgnored: { count: number; lastAt: number } | null;
  updatedAt: number;
}

export function imessageChecksPath(tomoHome: string): string {
  return join(tomoHome, "data", "imessage-checks.json");
}

export function readImessageChecks(path: string): ImessageChecks | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ImessageChecks> | null;
    if (!parsed || typeof parsed.updatedAt !== "number") return null;
    return {
      ownerAddressOnThisMac: parsed.ownerAddressOnThisMac ?? null,
      echoesIgnored: parsed.echoesIgnored ?? null,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Notices a message received at one of the owner's own addresses, and keeps
 * the checks file current. Writes are rare (a new sighting, then at most
 * every ten minutes, and each ignored echo); a failed write is only logged.
 */
export class OwnAddressWatch {
  private checks: ImessageChecks;
  private warnedAt = new Map<string, number>();
  private writtenSeenAt = 0;

  constructor(private readonly opts: {
    ownerHandles: () => readonly string[];
    statePath?: string | null;
    now?: () => number;
  }) {
    const now = this.now();
    // Starts clean each run: a sighting from before the owner fixed the setup must not linger.
    this.checks = { ownerAddressOnThisMac: null, echoesIgnored: null, updatedAt: now };
    this.write();
  }

  private now(): number { return (this.opts.now ?? Date.now)(); }

  /** A received message (any chat) and the address this Mac received it at. */
  noteReceivedAt(destination: string, at = this.now()): void {
    const address = stripAddressPrefix(destination);
    if (!address || !isOwnerAddress(this.opts.ownerHandles(), address)) return;
    const prev = this.checks.ownerAddressOnThisMac;
    if (!prev || at > prev.lastSeenAt || prev.address !== address) {
      this.checks = { ...this.checks, ownerAddressOnThisMac: { address, lastSeenAt: Math.max(at, prev?.lastSeenAt ?? 0) }, updatedAt: this.now() };
    }
    // First sighting, another address, or the file's time is ten minutes stale.
    const latest = this.checks.ownerAddressOnThisMac!;
    if (!prev || prev.address !== latest.address || latest.lastSeenAt - this.writtenSeenAt >= 10 * 60_000) {
      this.writtenSeenAt = latest.lastSeenAt;
      this.write();
    }
    const warned = this.warnedAt.get(address) ?? 0;
    if (this.now() - warned >= WARN_EVERY_MS) {
      this.warnedAt.set(address, this.now());
      log.warn({ address },
        "iMessage: this Mac received a message at your own address, so its Messages account uses it, and Tomo skips what you send from it. "
        + `Give Tomo its own Apple ID, or remove your own numbers and email on this Mac: see ${IMESSAGE_SETUP_URL}`);
    }
  }

  noteEchoIgnored(): void {
    const prev = this.checks.echoesIgnored;
    this.checks = { ...this.checks, echoesIgnored: { count: (prev?.count ?? 0) + 1, lastAt: this.now() }, updatedAt: this.now() };
    this.write();
  }

  private write(): void {
    if (!this.opts.statePath) return;
    try {
      mkdirSync(dirname(this.opts.statePath), { recursive: true });
      writeJsonAtomicSync(this.opts.statePath, this.checks, { mode: 0o600 });
    } catch (err) {
      log.debug({ err }, "Could not write the iMessage checks file");
    }
  }
}

/**
 * The addresses this Mac received recent messages at, straight from chat.db
 * (read-only; Tomo already needs Full Disk Access for imsg). Newest rows
 * only, so it stays cheap on a large history. Empty on any failure.
 */
export function recentReceivingAddresses(
  db: { prepare(sql: string): { all(...params: unknown[]): Array<Record<string, unknown>>; setReadBigInts?(on: boolean): void } },
  sinceMs: number,
): Array<{ address: string; at: number }> {
  // chat.db `date`: nanoseconds since 2001-01-01.
  const appleEpochMs = Date.UTC(2001, 0, 1);
  const sinceNs = BigInt(Math.max(0, sinceMs - appleEpochMs)) * 1_000_000n;
  try {
    const stmt = db.prepare(
      `SELECT destination_caller_id AS address, MAX(date) AS date FROM (
         SELECT destination_caller_id, date FROM message WHERE is_from_me = 0 ORDER BY ROWID DESC LIMIT 2000
       ) WHERE destination_caller_id IS NOT NULL AND destination_caller_id != '' AND date > ?
       GROUP BY destination_caller_id`,
    );
    // chat.db dates are past 2^53: read them as bigint, not as a lossy (or refused) number.
    stmt.setReadBigInts?.(true);
    const rows = stmt.all(sinceNs);
    return rows.flatMap((r) => {
      if (typeof r.address !== "string") return [];
      const raw = typeof r.date === "bigint" ? r.date : BigInt(Math.trunc(Number(r.date ?? 0)));
      return [{ address: r.address, at: appleEpochMs + Number(raw / 1_000_000n) }];
    });
  } catch (err) {
    log.debug({ err }, "Could not read receiving addresses from chat.db");
    return [];
  }
}
