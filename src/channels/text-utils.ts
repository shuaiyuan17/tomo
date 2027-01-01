import { OPENS } from "../sessions/leading-markers.js";

/** Apple's low-bandwidth emergency relay: replies short and text-only. */
export const SATELLITE_MARKER = `${OPENS.satellite} — sender off-grid, text-only, keep it short]`;

/** Apple reports "iMessageLite"; any service containing "lite" matches. */
export function isSatelliteService(service: unknown): boolean {
  return typeof service === "string" && service.toLowerCase().includes("lite");
}

/** Longest excerpt (in code points) of the replied-to message quoted in the reply marker. */
const REPLY_CONTEXT_EXCERPT_LIMIT = 60;

const MARKER_DELIMITERS_RE = /[[\]<>]/g;
const FULLWIDTH_DELIMITERS: Record<string, string> = { "[": "［", "]": "］", "<": "＜", ">": "＞" };

/**
 * For any sender-controlled string inside our markers: brackets and angle
 * brackets become fullwidth lookalikes and control characters a space, so it
 * cannot close a marker and forge another on a second line.
 */
export function neutralizeMarkerDelimiters(text: string): string {
  return text
    // C0/C1 control characters, newline included.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(MARKER_DELIMITERS_RE, (c) => FULLWIDTH_DELIMITERS[c] ?? c);
}

/** Quote-less when the original is unknown: reply context never blocks delivery. */
export function formatReplyContextMarker(originalText?: string, opening: string = OPENS.reply): string {
  const collapsed = originalText?.replace(/\s+/g, " ").trim();
  if (!collapsed) return `${opening} an earlier message]`;
  const sanitized = neutralizeMarkerDelimiters(collapsed);
  // Truncate by code points, not UTF-16 units: never split a surrogate pair.
  const points = Array.from(sanitized);
  const excerpt = points.length > REPLY_CONTEXT_EXCERPT_LIMIT
    ? `${points.slice(0, REPLY_CONTEXT_EXCERPT_LIMIT).join("").trimEnd()}…`
    : sanitized;
  return `${opening}: "${excerpt}"]`;
}

/**
 * The excerpt follows {@link formatReplyContextMarker} exactly (the web UI
 * parses both alike); the reaction name is sender-controlled, so neutralised.
 */
export function formatReactionMarker(reaction: string, originalText?: string): string {
  const name = neutralizeMarkerDelimiters(reaction).trim();
  const collapsed = originalText?.replace(/\s+/g, " ").trim();
  if (!collapsed) return `${OPENS.tapback} ${name} on an earlier message]`;
  return `${formatReplyContextMarker(collapsed, OPENS.reaction)} ${OPENS.tapback} ${name}]`;
}

/** Leading half of a UTF-16 surrogate pair; slicing after one splits a character. */
function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/** Null on an ICU-less build; built once, since construction is the cost. */
const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Truncating past `limit` cannot move a boundary before it; the slack only has to cover the cluster straddling `limit`. */
const GRAPHEME_PROBE_SLACK = 4;

/** 0 when there is none usable (no segmenter, or one cluster wider than the window). */
function lastGraphemeBoundary(text: string, limit: number): number {
  if (!graphemeSegmenter) return 0;
  let boundary = 0;
  for (const { index } of graphemeSegmenter.segment(text.slice(0, limit + GRAPHEME_PROBE_SLACK))) {
    if (index > limit) break;
    boundary = index;
  }
  return boundary;
}

export function splitText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining);
      break;
    }
    // Prefer a newline, then a space.
    let splitAt = remaining.lastIndexOf("\n", limit);
    if (splitAt < limit * 0.5) splitAt = remaining.lastIndexOf(" ", limit);
    if (splitAt < limit * 0.5) {
      // `limit` counts UTF-16 units: a blind cut can leave lone surrogates
      // (Telegram fails the whole reply, iMessage shows U+FFFD) or split a
      // combining mark, flag or ZWJ sequence. Cut at a grapheme boundary.
      const boundary = lastGraphemeBoundary(remaining, limit);
      splitAt = boundary > 0 ? boundary : limit;
    }
    // The fallback to `limit` can still split a pair: back off one, or at 1
    // take the pair. Never 0, which would loop forever on an empty chunk.
    if (isHighSurrogate(remaining.charCodeAt(splitAt - 1))) {
      splitAt = splitAt > 1 ? splitAt - 1 : splitAt + 1;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  return chunks;
}
