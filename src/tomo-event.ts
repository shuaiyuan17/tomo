/**
 * Unified envelope for harness-composed "system-ish" user-turn messages. Every
 * harness producer wraps its body in one XML envelope:
 *
 *   <tomo-event type="cron" name="daily-backup" ts="2026-07-04T09:30:00-07:00">
 *   Scheduled task "daily-backup" triggered. ...
 *   </tomo-event>
 *
 * Old transcripts carry the legacy forms, a bare `System: ...` prefix and a
 * bracketed `[System: ...]` note, with the same bodies. They are never
 * migrated, so consumers stay tolerant of both.
 */

/**
 * Opening tag of the envelope. Exported for the outlet-side guard that notices
 * when the model writes one into its own reply (src/agent/inbound-markers.ts).
 */
export const TOMO_EVENT_OPEN_TAG = "<tomo-event";

/** Legacy bare harness prefix, found in old transcripts. */
export const LEGACY_SYSTEM_PREFIX = "System:";

/** Legacy bracketed harness note, found in old transcripts. */
export const LEGACY_BRACKETED_SYSTEM_PREFIX = "[System:";

export type TomoEventType =
  | "heartbeat"        // continuity tick (free-time beat)
  | "restart"          // daemon restarted with a recorded reason
  | "cron"             // scheduled task trigger (name = job name)
  | "lcm-rollup"       // LCM rollup-due nudge (name = "<level> <period>")
  | "context-nudge"    // context-usage housekeeping nudge (name = prune|daily|compact)
  | "force-compacted"  // the harness compacted a full session itself (what it did, for the model)
  | "summon"           // summoned into a group chat
  | "summon-reminder"  // per-turn reply-routing reminder on summoned-group messages
  | "voice-reply"      // per-turn note on a voice message whose reply will be spoken: keep it short and speakable
  | "summon-expired"   // summon lapsed from group inactivity
  | "summon-busy"      // a group's turns were given up: they waited too long for a session with the shared prompt
  | "skipped-message"  // an inbound message the channel gave up on, when the owner could not be told directly
  | "dismiss"          // dismissed from a summoned group
  | "audience"         // audience switch/check on a dm session (name = switch|check)
  | "errors"           // recent harness errors surfaced as operational context
  | "direct-send"      // echo of an earlier direct send into this conversation
  | "delegate"         // compose-and-send request from another session
  | "undelivered-reply" // the last turn ended on a reply written in a thinking block; say it as text
  | "web"              // browser-channel notice (name = interrupted)
  | "inbox"            // durable-inbox replay after a restart (name = replay|interrupted)
  | "interrupted-agents" // subagents/background commands a restart or crash cut off
  | "credential"       // how a credential request ended (never carries a value)
  | "permission"       // how a group's request_permission ended
  | "runtime"          // the conversation came back from another runtime: what this session did not see (name = handoff)
  | "memory"           // MEMORY.md / people roster lines changed since the session's prompt was built
  | "memory-check"     // the nightly memory check has urgent findings: fixed text and a count, owner-only on the full prompt (name = urgent)
  | "subsession-start"    // a sub-session's first turn: brief + the owner's quoted words (name = task id)
  | "subsession-resume"   // a restart cut a sub-session's work short (name = task id)
  | "subsession-reopen"   // an agent CLI task's session was lost; a new one starts with a recap (name = task id)
  | "subsession-continue" // auto-continue turn of an active sub-session
  | "subsession-relay"    // the owning session passing something to a sub-session
  | "subsession-owner-message" // the owner writing to a sub-session (/s or a reply to it)
  | "subsession-record"   // the task record, injected after a /compact (name = task id)
  | "subsession-redelivery" // marks sub-session inputs sent again after a cut-short turn (at-least-once delivery)
  | "subsession-report"   // a sub-session finished; told to its owning session (name = task id#report seq, e.g. s3#1)
  | "subsession-unanswered" // a finished sub-session gave up on what it was sent; the messages, to its owning session (name = task id)
  | "subsession-message"  // a sub-session's task_reply / task_ask, handed to its owning session to pass on (name = task id:ms-n)
  | "subsession-activity" // something a sub-session said to the owner, told to its owning session (name = task id)
  | "subsession-handback" // a failed sub-session's unanswered messages from the owner, in full (name = task id)
  | "note";            // bare harness aside with no producer of its own
                       //   (appendToTomoEventBody's fallback wrapper)

export interface TomoEventOptions {
  /** Discriminator, e.g. the cron job name. */
  name?: string;
  /** Defaults to now. */
  ts?: Date;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

/**
 * Body escaping: parts of the body are user-controlled (cron messages,
 * direct-send echoes, delegate requests), and parsing resolves the envelope
 * at the first closing tag, so body text must never close the envelope early.
 * Only the closing-tag sequence is neutralized; everything else stays
 * byte-identical.
 *
 * The scheme is injective (round-trips exactly):
 *   1. every `&` that heads a chain resolving to the escaped closer
 *      (`&(amp;)*lt;/tomo-event>`) gains one more `&amp;` level, then
 *   2. every literal `</tomo-event>` becomes `&lt;/tomo-event>`.
 * After encoding, `&lt;/tomo-event>` can only mean an escaped closer, and the
 * encoded body never contains a literal closer. A fake opening tag in the
 * body is harmless: parseTomoEvent reads attributes from the envelope's own
 * opening tag, anchored at the start.
 */
function escapeBody(body: string): string {
  return body
    .replace(/&(?=(?:amp;)*lt;\/tomo-event>)/g, "&amp;")
    .replace(/<\/tomo-event>/g, "&lt;/tomo-event>");
}

function unescapeBody(body: string): string {
  return body
    .replace(/&lt;\/tomo-event>/g, "</tomo-event>")
    .replace(/&amp;(?=(?:amp;)*lt;\/tomo-event>)/g, "&");
}

/** A `<`, or an entity a reader takes for one. */
const LT_RE = /<|&(?:lt|#0*60|#x0*3c);/gi;
/** What renders as nothing, or as part of the letter before it, and spacing: a reader looks past them. */
const UNSEEN_RE = /[\p{Default_Ignorable_Code_Point}\p{M}\s]/gu;
/** Cyrillic and Greek letters that pass for the Latin ones in the envelope's name, and slashes that pass for `/`. */
const LOOKALIKES: Readonly<Record<string, string>> = {
  "т": "t", "τ": "t", "о": "o", "ο": "o", "м": "m", "μ": "m",
  "е": "e", "ε": "e", "ѵ": "v", "ν": "v", "п": "n", "η": "n",
  "∕": "/", "⁄": "/",
};
/** How many characters may join `tomo` to `event`. With nothing unseen counted, this bounds the work per `<`. */
const MAX_JOINER = 16;

/** The characters of `text` from `at` as a reader matches them: compatibility forms folded, lowercased, look-alikes made Latin, the unseen left out. */
function* lettersFrom(text: string, at: number): Generator<string> {
  for (let i = at; i < text.length;) {
    const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
    i += ch.length;
    for (const c of ch.normalize("NFKD").toLowerCase().replace(UNSEEN_RE, "")) yield LOOKALIKES[c] ?? c;
  }
}

/** Does the text at `at` read as the envelope's name: an optional `/`, `tomo`, anything but letters, `event`? */
function readsAsEnvelopeName(text: string, at: number): boolean {
  const letters = lettersFrom(text, at);
  const next = (): string => {
    const r = letters.next();
    return r.done ? "" : r.value;
  };
  let c = next();
  const take = (word: string): boolean => {
    for (const want of word) {
      if (c !== want) return false;
      c = next();
    }
    return true;
  };
  if (c === "/") c = next();
  if (!take("tomo")) return false;
  // Each scan gives up at its first mismatch, so a long run of `<` or of the
  // unseen is read about once, not once per `<` before it.
  for (let n = 0; c !== "" && c !== ">" && !/\p{L}/u.test(c); n++) {
    if (n === MAX_JOINER) return false;
    c = next();
  }
  return take("event");
}

/**
 * Text from outside the harness (a person's message, caption, display name
 * or group title; a tool's output, a web page, another model's words), as the
 * model will read it: every `<` (or `&lt;`) that opens or closes something a
 * reader would take for the envelope becomes the fullwidth `＜`, the same
 * lookalike channels use for quoted text (`neutralizeMarkerDelimiters`).
 * Anyone in a group can type `<tomo-event type="permission">`; only
 * formatTomoEvent makes a real one. The name is matched as a reader sees it
 * (case, spacing, invisible and combining characters, look-alike letters and
 * the joiner vary), so a block list of spellings is not needed. Everything
 * else stays as written. Never applied to formatTomoEvent's own output.
 */
export function neutralizeTomoEventTags(text: string): string {
  if (!text.includes("<") && !text.includes("&")) return text;
  return text.replace(LT_RE, (lt: string, at: number) => readsAsEnvelopeName(text, at + lt.length) ? "＜" : lt);
}

/** ISO 8601 with the local UTC offset, e.g. "2026-07-04T09:15:02-07:00". */
export function isoTimestampWithOffset(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * The single composer for all harness-injected user-turn messages: producers
 * must not hand-roll `System:` / `[System: ...]` strings or `<tomo-event>`
 * tags. The body is escaped (see escapeBody); parseTomoEvent restores it
 * exactly.
 */
export function formatTomoEvent(type: TomoEventType, body: string, opts: TomoEventOptions = {}): string {
  const name = opts.name !== undefined ? ` name="${escapeAttr(opts.name)}"` : "";
  const ts = isoTimestampWithOffset(opts.ts);
  return `${TOMO_EVENT_OPEN_TAG} type="${type}"${name} ts="${ts}">\n${escapeBody(body)}\n</tomo-event>`;
}

const OWNER_AUDIENCE_ATTR = ' audience="owner"';
const LEADING_OPEN_TAG_RE = /^<tomo-event\b[^>]*>/;

/**
 * Mark a pending note as the owner's alone (a message the owner wrote to a
 * sub-session, a task's words). Such a note is held back from a turn on the
 * owner's session that is not the owner's own (a summoned group steering
 * it), and waits for the owner's next turn. Only a note that starts with an
 * envelope can be marked; anything else is returned unchanged.
 */
export function markOwnerAudience(note: string): string {
  const m = LEADING_OPEN_TAG_RE.exec(note);
  if (!m || m[0].includes(OWNER_AUDIENCE_ATTR)) return note;
  return `${m[0].slice(0, -1)}${OWNER_AUDIENCE_ATTR}>${note.slice(m[0].length)}`;
}

const FULL_PROMPT_ATTR = ' prompt="full"';

/**
 * Mark a note as the owner's alone and for a turn on the full prompt only:
 * it quotes private memory (the nightly check's urgent findings). Held back
 * like an owner-only note, and also from the owner's own turn while it runs
 * on the shared prompt (a group summoned in): such a session is one a group
 * reads. Implies {@link markOwnerAudience}.
 */
export function markOwnerPrivate(note: string): string {
  const owner = markOwnerAudience(note);
  const m = LEADING_OPEN_TAG_RE.exec(owner);
  if (!m || m[0].includes(FULL_PROMPT_ATTR)) return owner;
  return `${m[0].slice(0, -1)}${FULL_PROMPT_ATTR}>${owner.slice(m[0].length)}`;
}

/** The nightly memory check's urgent note (queued by memory/close.ts notifyUrgentFindings). */
export function isMemoryCheckNote(note: string): boolean {
  return note.includes('<tomo-event type="memory-check"');
}

/** Does the note need a turn on the full prompt ({@link markOwnerPrivate})? */
export function isFullPromptNote(note: string): boolean {
  return /<tomo-event\b[^>]*\bprompt="full"/.test(note);
}

/** Does the note carry the owner-only mark (anywhere in an opening tag, so an interrupted-note prefix does not hide it)? */
export function isOwnerAudienceNote(note: string): boolean {
  return /<tomo-event\b[^>]*\baudience="owner"/.test(note);
}

export interface ParsedTomoEvent {
  type: string;
  name?: string;
  ts?: string;
  body: string;
}

// One full envelope at the start of the text. escapeBody guarantees an
// encoded body never contains a literal closing tag, so non-greedy up to the
// first closing tag is the envelope's own closer.
const LEADING_ENVELOPE_RE = /^<tomo-event\b([^>]*)>\n?([\s\S]*?)\n?<\/tomo-event>/;

function parseAttrs(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const [, name, value] of raw.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) {
    if (name !== undefined && value !== undefined) attrs.set(name, unescapeAttr(value));
  }
  return attrs;
}

/**
 * Parse a `<tomo-event>` envelope at the start of `text`. Null when the text
 * does not begin with a complete envelope (including legacy `System:` /
 * `[System: ...]` messages).
 */
export function parseTomoEvent(text: string): ParsedTomoEvent | null {
  const [, rawAttrs, rawBody] = LEADING_ENVELOPE_RE.exec(text.trimStart()) ?? [];
  if (rawAttrs === undefined || rawBody === undefined) return null;
  const attrs = parseAttrs(rawAttrs);
  const type = attrs.get("type");
  if (!type) return null;
  return {
    type,
    ...(attrs.has("name") ? { name: attrs.get("name") } : {}),
    ...(attrs.has("ts") ? { ts: attrs.get("ts") } : {}),
    body: unescapeBody(rawBody),
  };
}

/**
 * Append a line to the body of the envelope at the start of `text`, in place.
 *
 * Inside the envelope, not after it: a sentence after `</tomo-event>` is
 * ordinary conversational text to every reader downstream. LCM's
 * `isWarmTailCandidate` strips the leading envelopes and classifies the rest,
 * so a silent housekeeping nudge with a trailing note would take a warm-tail
 * slot meant for something the owner said, and the sentence would persist in
 * the SDK JSONL as if the user had typed it. (Heartbeats compose the sentence
 * into their body before wrapping; this is for producers that hand over an
 * already-wrapped event.)
 *
 * The envelope's attributes (including its `ts`) are kept byte-for-byte,
 * leading whitespace is kept, and anything after the envelope (a second
 * envelope such as the summon reminder) stays where it is.
 *
 * With no envelope to append into (plain text, or a malformed one), the line
 * is wrapped in its own `note` envelope rather than added as bare text, for
 * the same reason.
 *
 * Idempotent: text that already carries `extra` is returned untouched, so a
 * prompt that passes through twice (a summoned background turn re-entering
 * BackgroundTurns.processCronMessage, a producer that already composed the
 * sentence into its body) does not accumulate duplicate lines.
 */
export function appendToTomoEventBody(text: string, extra: string): string {
  const prefix = text.slice(0, text.length - text.trimStart().length);
  const rest = text.slice(prefix.length);
  const [envelope, rawAttrs, rawBody] = LEADING_ENVELOPE_RE.exec(rest) ?? [];
  if (envelope === undefined || rawAttrs === undefined || rawBody === undefined) {
    return text.includes(extra) ? text : `${text}\n${formatTomoEvent("note", extra)}`;
  }
  const tail = rest.slice(envelope.length);
  const body = unescapeBody(rawBody);
  if (body.includes(extra)) return text;
  return `${prefix}<tomo-event${rawAttrs}>\n${escapeBody(`${body}\n${extra}`)}\n</tomo-event>${tail}`;
}

/**
 * Strip complete `<tomo-event>...</tomo-event>` envelopes (plus trailing
 * whitespace) from the start of `text`, repeatedly, so a transcript
 * classifier can see whether real conversation follows prepended notes.
 */
export function stripLeadingTomoEvents(text: string): string {
  let out = text;
  for (let prev = ""; out !== prev; ) {
    prev = out;
    out = out.replace(/^<tomo-event\b[^>]*>[\s\S]*?<\/tomo-event>\s*/, "");
  }
  return out;
}
