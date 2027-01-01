/**
 * The envelope for harness-composed user-turn messages:
 * `<tomo-event type="cron" name="…" ts="…">body</tomo-event>`. Old
 * transcripts carry `System: …` and `[System: …]` and are never migrated, so
 * readers accept both.
 */

/** Exported for the guard that notices the model writing one (src/agent/inbound-markers.ts). */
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
  | "strict-delivery"  // a strict-delivery group's turn: text is not delivered, send_message is (name = reminder|unsent)
  | "voice-reply"      // per-turn note on a voice message whose reply will be spoken: keep it short and speakable
  | "summon-expired"   // summon lapsed from group inactivity
  | "summon-busy"      // a group's turns were given up: they waited too long for a session with the shared prompt
  | "skipped-message"  // an inbound message the channel gave up on, when the owner could not be told directly
  | "dismiss"          // dismissed from a summoned group
  | "audience"         // audience switch/check on a dm session (name = switch|check)
  | "pending-notes"    // notes a failed turn carried, still open: they are higher up in the conversation (name = above-<n>)
  | "errors"           // recent harness errors surfaced as operational context
  | "direct-send"      // echo of an earlier direct send into this conversation
  | "delegate"         // compose-and-send request from another session
  | "undelivered-reply" // the last turn ended on a reply written in a thinking block; say it as text
  | "web"              // browser-channel notice (name = interrupted)
  | "inbox"            // durable-inbox replay after a restart (name = replay|interrupted)
  | "interrupted-agents" // subagents/background commands a restart or crash cut off
  | "retry"            // a message sent again after its CLI died mid-turn: the tool calls Tomo saw that attempt start
  | "credential"       // how a credential request ended (never carries a value)
  | "permission"       // how a group's request_permission ended
  | "browser-takeover" // how a browser_takeover ended (name = done|failed|expired)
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
  | "subsession-mid-turn" // leads sub-session inputs that join its turn in flight after a tool call
  | "subsession-redelivery" // marks sub-session inputs sent again after a cut-short turn (at-least-once delivery)
  | "subsession-report"   // a sub-session finished; told to its owning session (name = task id#report seq, e.g. s3#1)
  | "subsession-unanswered" // a finished sub-session gave up on what it was sent; the messages, to its owning session (name = task id)
  | "subsession-message"  // a sub-session's task_reply / task_ask, handed to its owning session to pass on (name = task id:ms-n)
  | "subsession-activity" // something a sub-session said to the owner, told to its owning session (name = task id)
  | "subsession-handback" // a failed sub-session's unanswered messages from the owner, in full (name = task id)
  | "project-message"    // the owner's main conversation leaving a project a message (send_message to it), read by its coordinator
  | "project-note"       // a project's coordinator leaving the owner's main conversation a note (main_notify; name = project id:ask|fyi:n)
  | "project-reply"      // the main conversation's one answer to such a note, read by the coordinator (name = project id#n)
  | "project-peer"       // another project's coordinator leaving a project a message (its send_message; name = sender's project id:ask|fyi:n)
  | "project-task-ended" // a task a project started on such a message has ended; told once to the main conversation (name = task id)
  | "owner-actions"    // what the owner did by hand in the app since their session's last turn, merged (src/owner-actions/)
  | "moved-to-background" // what a turn waited on was moved to the background, so a message could be read (agent/auto-background.ts)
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
 * Body text is partly user-controlled and must never close the envelope.
 * Injective: each `&` heading a chain to the escaped closer gains one
 * `&amp;`, then each literal `</tomo-event>` becomes `&lt;/tomo-event>`. A fake
 * opening tag is harmless: attributes come from the anchored real one.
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
 * For text from outside the harness: any `<` (or `&lt;`) a reader would take
 * for the envelope's tag becomes `＜`. The name is matched as a reader sees it
 * (case, spacing, invisible and look-alike characters), so no spelling list
 * is needed. Never applied to formatTomoEvent's output.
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

/** The single composer: nothing else writes `System:` or `<tomo-event>`. parseTomoEvent restores the body exactly. */
export function formatTomoEvent(type: TomoEventType, body: string, opts: TomoEventOptions = {}): string {
  const name = opts.name !== undefined ? ` name="${escapeAttr(opts.name)}"` : "";
  const ts = isoTimestampWithOffset(opts.ts);
  return `${TOMO_EVENT_OPEN_TAG} type="${type}"${name} ts="${ts}">\n${escapeBody(body)}\n</tomo-event>`;
}

/** A note in a few words, for naming it without repeating it: its envelope's type, name and time, else how it begins. */
export function tomoEventLabel(note: string): string {
  const tag = /<tomo-event\b[^>]*>/.exec(note)?.[0];
  if (!tag) return `the note that begins "${note.replace(/\s+/g, " ").trim().slice(0, 80)}"`;
  const attr = (name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return [attr("type"), attr("name"), attr("ts")].filter(Boolean).join(" ");
}

const OWNER_AUDIENCE_ATTR = ' audience="owner"';
const LEADING_OPEN_TAG_RE = /^<tomo-event\b[^>]*>/;

/**
 * Held back from a turn on the owner's session that is not the owner's own (a
 * summoned group's) until the owner's next turn. Only a note starting with an
 * envelope can be marked.
 */
export function markOwnerAudience(note: string): string {
  const m = LEADING_OPEN_TAG_RE.exec(note);
  if (!m || m[0].includes(OWNER_AUDIENCE_ATTR)) return note;
  return `${m[0].slice(0, -1)}${OWNER_AUDIENCE_ATTR}>${note.slice(m[0].length)}`;
}

/**
 * The leading envelope with `nonce="…"` (a sub-session's mid-turn input):
 * text not starting with one is wrapped as a `subsession-mid-turn` first.
 */
export function markNonce(note: string, nonce: string): string {
  const enveloped = LEADING_OPEN_TAG_RE.test(note) ? note : formatTomoEvent("subsession-mid-turn", note);
  const m = LEADING_OPEN_TAG_RE.exec(enveloped)!;
  return `${m[0].slice(0, -1)} nonce="${escapeAttr(nonce)}">${enveloped.slice(m[0].length)}`;
}

const FULL_PROMPT_ATTR = ' prompt="full"';

/** It quotes private memory: also held back from the owner's turn on the shared prompt. Implies {@link markOwnerAudience}. */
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

/** Null without a complete leading envelope (legacy forms included). */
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
 * Inside the envelope, not after it: text after `</tomo-event>` reads as the
 * user's words (it would take a warm-tail slot and persist as typed). The
 * attributes, leading whitespace and anything after stay as they are. With no
 * envelope, the line gets its own `note` envelope. Idempotent, so a prompt
 * passing through twice does not gain duplicate lines: only the line where
 * this function puts it counts as already there, never the same words quoted
 * elsewhere in the body (a script's output, a task's report).
 */
export function appendToTomoEventBody(text: string, extra: string): string {
  const prefix = text.slice(0, text.length - text.trimStart().length);
  const rest = text.slice(prefix.length);
  const [envelope, rawAttrs, rawBody] = LEADING_ENVELOPE_RE.exec(rest) ?? [];
  if (envelope === undefined || rawAttrs === undefined || rawBody === undefined) {
    return endsWithNoteOf(text, extra) ? text : `${text}\n${formatTomoEvent("note", extra)}`;
  }
  const tail = rest.slice(envelope.length);
  const body = unescapeBody(rawBody);
  if (lastLine(body) === extra) return text;
  return `${prefix}<tomo-event${rawAttrs}>\n${escapeBody(`${body}\n${extra}`)}\n</tomo-event>${tail}`;
}

function lastLine(text: string): string {
  return text.slice(text.lastIndexOf("\n") + 1);
}

/** `text` ends with the `note` envelope appendToTomoEventBody's fallback adds for `extra`. */
function endsWithNoteOf(text: string, extra: string): boolean {
  const trimmed = text.trimEnd();
  const closer = "\n</tomo-event>";
  if (!trimmed.endsWith(closer)) return false;
  const open = trimmed.lastIndexOf(`${TOMO_EVENT_OPEN_TAG} type="note"`);
  if (open < 0) return false;
  const event = parseTomoEvent(trimmed.slice(open));
  return event?.type === "note" && event.body === extra;
}

/** Repeatedly, so a classifier can see whether real conversation follows. */
export function stripLeadingTomoEvents(text: string): string {
  let out = text;
  for (let prev = ""; out !== prev; ) {
    prev = out;
    out = out.replace(/^<tomo-event\b[^>]*>[\s\S]*?<\/tomo-event>\s*/, "");
  }
  return out;
}
