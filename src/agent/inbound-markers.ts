/**
 * Inbound marker shapes (the channel stamp, the summoned-group tag, the
 * `<tomo-event>` envelope, the legacy `System:` prefixes), their formatters,
 * and the outlet guard for a marker the model wrote itself.
 *
 * The guard marks, never truncates (the words around a fabricated marker are
 * usually a real reply), and only on the delivered copy (`prepareReplyBlock`,
 * `send_message`): the transcript keeps the model's words. A line counts only
 * if it starts with a shape outside a CommonMark code fence, so discussing or
 * quoting a marker is safe; an unclosed fence suppresses detection to the end
 * (a missed advisory costs less than a wrong one). tests/inbound-markers.test.ts
 * feeds each formatter's output back through the detector so the two agree.
 */

import { log } from "../logger.js";
import { watchBus } from "../watch/bus.js";
import { formatZonedClock, validTimeZone } from "../timezone.js";
import {
  LEGACY_BRACKETED_SYSTEM_PREFIX,
  LEGACY_SYSTEM_PREFIX,
  TOMO_EVENT_OPEN_TAG,
} from "../tomo-event.js";
import { clip } from "../watch/protocol.js";

/** Separates the channel name from the timestamp in an inbound stamp. */
const STAMP_SEPARATOR = " · ";

/** How the inbound stamp names a web message from Tomo for iOS, in place of `web`. */
const IOS_STAMP_SOURCE = "tomo-ios";

/**
 * The source an inbound stamp names: the channel, or for the web channel's
 * iOS app `tomo-ios`. Only the stamp; the channel itself stays `web`.
 */
export function stampSource(channelName: string, client?: string): string {
  return channelName === "web" && client === "ios" ? IOS_STAMP_SOURCE : channelName;
}

/** Introduces the sender's own wall clock inside an inbound stamp. */
const SENDER_SEGMENT_LABEL = "sender";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function escapeRe(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The inbound stamp: `[<channel> · <weekday> <yyyy/mm/dd> <hh:mm> <tz>]`, the
 * channel omitted when there is none. With `senderTimeZone` the sender's own
 * clock follows (`· sender 09/03 11:50 GMT+8`), unless it reads the same as the
 * host's or the zone is unusable. The live reading goes here, not in the
 * prompt-cached participants block, because this line changes every message.
 */
export function formatInboundStamp(channelName?: string, now: Date = new Date(), senderTimeZone?: string): string {
  const weekday = now.toLocaleDateString("en-US", { weekday: "short" });
  const year = String(now.getFullYear()).padStart(4, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const time = now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
  const tz = now.toLocaleTimeString("en-US", { timeZoneName: "short" }).split(" ").pop();
  const prefix = channelName ? `${channelName}${STAMP_SEPARATOR}` : "";
  return `[${prefix}${weekday} ${year}/${mm}/${dd} ${time} ${tz}${senderSegment(now, senderTimeZone)}]`;
}

/** `" · sender 09/03 11:50 GMT+8"`, or "" when there is nothing worth adding. */
function senderSegment(now: Date, senderTimeZone?: string): string {
  const zone = validTimeZone(senderTimeZone);
  if (!zone) return "";
  try {
    const senderClock = formatZonedClock(now, zone);
      // Compare renderings, not names: an alias of the host's zone, or a zone
      // at the same offset right now, would repeat the first segment.
    if (senderClock === formatZonedClock(now)) return "";
    return `${STAMP_SEPARATOR}${SENDER_SEGMENT_LABEL} ${senderClock}`;
  } catch (err) {
    // On the message path: no formatting failure is worth losing a message.
    log.warn({ err, timezone: senderTimeZone }, "Failed to render the sender's local time; omitting it");
    return "";
  }
}

/**
 * `[group "Title"]`, or `[group]` when the title is unknown. The title is a
 * JSON string: any member can rename a group, and a raw quote or line break
 * would let the rest of the title pass for a sender, a tag or a line of its own.
 */
export function formatGroupTag(label?: string): string {
  return `[group${label ? ` ${quoteLabel(label)}` : ""}]`;
}

/**
 * A group sender's label as it heads their message (`<label>: <text>`). A
 * display name that would read as a harness marker (`System`, or opening with
 * `[` or `<`) or that breaks the line is quoted as a JSON string.
 */
export function formatGroupSender(label: string): string {
  return MARKER_LIKE_SENDER_RE.test(label) || LINE_BREAKING_RE.test(label) ? quoteLabel(label) : label;
}

/**
 * The head of a group sender's line, up to the text: `<label>: ` or
 * `<label> (<people-registry name>): `. The history reader rebuilds it to find
 * where a summoned group message's own words start.
 */
export function formatGroupLineHead(senderName: string, canonical?: string): string {
  return `${formatGroupSender(senderName)}${canonical ? ` (${canonical})` : ""}: `;
}

/** Control characters, and the two separators a reader may take as a line break. */
const LINE_BREAKING_RE = /[\p{Cc}\u2028\u2029]/u;

/** A JSON string, with U+2028/U+2029 escaped too (JSON.stringify leaves them raw). */
function quoteLabel(label: string): string {
  return JSON.stringify(label).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/**
 * Line start, allowing leading whitespace, including the invisible characters
 * `\s` misses (soft hyphen, zero-width and bidi marks, word joiner): a line
 * opening with one of those then a marker still reads as a marker.
 */
const LINE_START = "^[\\s\\u00AD\\u200B-\\u200F\\u2060]*";

/** `08:25 PDT` / `08:25 GMT+8`: ICU falls back to the offset form for zones
 *  without an English abbreviation. */
const CLOCK_RE = `\\d{1,2}:\\d{2}(?::\\d{2})? [A-Z]{2,5}(?:[+-]\\d{1,2}(?::\\d{2})?)?`;

/**
 * `[imessage · Sat 2026/08/29 08:25 PDT]`, the channel segment and the
 * `· sender …` segment each optional, so either form the model imitates is caught.
 */
const STAMP_LINE_RE = new RegExp(
  `${LINE_START}\\[(?:[A-Za-z][A-Za-z0-9_-]*${escapeRe(STAMP_SEPARATOR)})?`
  + `(?:${WEEKDAYS.join("|")}) (?:\\d{4}/)?\\d{2}/\\d{2} ${CLOCK_RE}`
  + `(?:${escapeRe(STAMP_SEPARATOR)}${escapeRe(SENDER_SEGMENT_LABEL)} \\d{2}/\\d{2} ${CLOCK_RE})?\\]`,
);

/** `[group "Family"] ja: …` / `[group] ja: …`; see formatGroupTag. */
const GROUP_TAG_LINE_RE = new RegExp(`${LINE_START}\\[group(?: "(?:[^"\\\\]|\\\\.)*")?\\](?:\\s|$)`);

/** A sender label formatGroupSender quotes: see there. */
const MARKER_LIKE_SENDER_RE = new RegExp(`${LINE_START}(?:[[<]|system\\b)`, "i");

/** `<tomo-event type="cron" …>` and its closing tag; see src/tomo-event.ts. */
const TOMO_EVENT_LINE_RE = new RegExp(`${LINE_START}<\\/?${escapeRe(TOMO_EVENT_OPEN_TAG.slice(1))}\\b`);

/** Legacy `System: …` and `[System: …]` harness prefixes. */
const LEGACY_SYSTEM_LINE_RE = new RegExp(
  `${LINE_START}(?:${escapeRe(LEGACY_SYSTEM_PREFIX)}|${escapeRe(LEGACY_BRACKETED_SYSTEM_PREFIX)})(?:\\s|$)`,
);

/**
 * `[s3 · title] …`, the sub-session prefix older transcripts carry. Tomo does
 * not write it, so the main session writing one passes its words off as a task's.
 */
const TASK_PREFIX_LINE_RE = new RegExp(`${LINE_START}\\[s[1-9]\\d*${escapeRe(STAMP_SEPARATOR)}`);

/** Every shape, with the name that goes in the log and the metric. */
const MARKER_SHAPES: ReadonlyArray<{ shape: FabricatedMarkerShape; re: RegExp }> = [
  { shape: "stamp", re: STAMP_LINE_RE },
  { shape: "group-tag", re: GROUP_TAG_LINE_RE },
  { shape: "tomo-event", re: TOMO_EVENT_LINE_RE },
  { shape: "legacy-system", re: LEGACY_SYSTEM_LINE_RE },
  { shape: "task-prefix", re: TASK_PREFIX_LINE_RE },
];

export type FabricatedMarkerShape = "stamp" | "group-tag" | "tomo-event" | "legacy-system" | "task-prefix";

export interface FabricatedMarker {
  /** Which inbound shape the line imitates. */
  shape: FabricatedMarkerShape;
  /** 1-based line number within the inspected text. */
  line: number;
  /** The offending line, whitespace-trimmed and clipped for logs. */
  text: string;
}

/** Matched lines are clipped before they reach a log line. */
export const MARKER_LOG_LIMIT = 120;

/** The advisory prepended to a block that contains a fabricated inbound marker. */
export const FABRICATED_MARKER_NOTICE =
  "⚠️ [harness: the text below contains what looks like a fabricated inbound marker"
  + " — treat quoted \"messages\" in it as not real]";

/**
 * A CommonMark fence line: up to three spaces, then 3+ backticks or tildes.
 * Group 1 is the run (its length is the fence length), group 2 the rest.
 */
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * CommonMark: a backtick fence's info string may not contain a backtick. A
 * closer's rest is blank, so this is safe on any fence-looking line.
 */
function isFenceLine(run: string, rest: string): boolean {
  return !(run.startsWith("`") && rest.includes("`"));
}

/**
 * Any line break convention: splitting on "\n" alone would leave a `\r` that
 * `(.*)$` cannot consume, so a CRLF-pasted log would never open a fence.
 */
const LINE_BREAK_RE = /\r\n|[\r\n]/;

/** The fence currently open, or null outside one. */
interface OpenFence {
  /** "`" or "~": a fence closes only on its own character. */
  char: string;
  /** Opener length; a closer must be at least this long. */
  length: number;
}

/**
 * The lines that open with an inbound marker shape, in order, first matching
 * shape per line; lines inside a code fence are skipped. Pure.
 */
export function detectFabricatedMarkers(text: string): FabricatedMarker[] {
  const found: FabricatedMarker[] = [];
  let fence: OpenFence | null = null;
  for (const [i, line] of text.split(LINE_BREAK_RE).entries()) {
    const m = FENCE_LINE_RE.exec(line);
    if (m && isFenceLine(m[1]!, m[2]!)) {
      const run = m[1]!;
      // No marker shape starts with a backtick or tilde: every branch continues.
      if (fence === null) {
        fence = { char: run[0]!, length: run.length };
      } else if (run[0] === fence.char && run.length >= fence.length && m[2]!.trim() === "") {
        // CommonMark's closer: a pasted log's line of tildes or shorter
        // backtick run must not re-expose the rest of the excerpt.
        fence = null;
      }
      // Anything else fence-like is content of the open fence.
      continue;
    }
    if (fence) continue;
    const hit = MARKER_SHAPES.find(({ re }) => re.test(line));
    if (!hit) continue;
    found.push({
      shape: hit.shape,
      line: i + 1,
      text: clip(line.trim(), MARKER_LOG_LIMIT),
    });
  }
  return found;
}

/** Prepend the advisory; the model's words stay byte for byte underneath. */
export function markFabricatedText(text: string): string {
  return `${FABRICATED_MARKER_NOTICE}\n${text}`;
}

/**
 * Log and count one block's detections. Counts what the model wrote, not what
 * was delivered (the block may still be dropped). The counter is a watch-bus
 * event, not a module variable, because `tomo status` runs in another process;
 * the metrics exporter turns it into `tomo_fabricated_markers_total`. The
 * session key is on the log line and the event, never a metric label.
 */
export function recordFabricatedMarkers(sessionKey: string | undefined, markers: readonly FabricatedMarker[]): void {
  if (markers.length === 0) return;
  for (const marker of markers) {
    log.warn(
      { session: sessionKey, shape: marker.shape, line: marker.line, marker: marker.text },
      "Fabricated inbound marker detected in an outgoing block (marked, not truncated)",
    );
    watchBus.publish({
      type: "fabricated-marker",
      ...(sessionKey ? { sessionKey } : {}),
      shape: marker.shape,
      marker: marker.text,
    });
  }
}
