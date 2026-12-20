/**
 * Marker prepended to inbound satellite (Apple emergency low-bandwidth relay)
 * messages so the model knows the sender is off-grid: keep replies short,
 * text-only, and don't expect or request photos.
 */
export const SATELLITE_MARKER = "[via satellite — sender off-grid, text-only, keep it short]";

/**
 * Apple reports satellite messages with the "iMessageLite" service rather than
 * "iMessage" (the imsg channel reads it out of chat.db). Any service containing
 * "lite" matches, so a variant spelling is still flagged.
 */
export function isSatelliteService(service: unknown): boolean {
  return typeof service === "string" && service.toLowerCase().includes("lite");
}

/** Longest excerpt (in code points) of the replied-to message quoted in the reply marker. */
export const REPLY_CONTEXT_EXCERPT_LIMIT = 60;

const MARKER_DELIMITERS_RE = /[[\]<>]/g;
const FULLWIDTH_DELIMITERS: Record<string, string> = { "[": "［", "]": "］", "<": "＜", ">": "＞" };

/**
 * Neutralise the delimiters that make a marker look like a marker.
 *
 * Any sender-controlled string that ends up inside one of our bracketed
 * markers goes through this: `[`, `]`, `<` and `>` become fullwidth
 * lookalikes, so the text still reads correctly but can no longer close our
 * bracket and open a forged one ("[via satellite …]", "<tomo-event …>").
 * Newlines and other control characters collapse to a single space: a marker
 * is one line, and a second line is what a forged marker needs.
 */
export function neutralizeMarkerDelimiters(text: string): string {
  return text
    // C0/C1 control characters, newline included.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(MARKER_DELIMITERS_RE, (c) => FULLWIDTH_DELIMITERS[c]);
}

/**
 * Marker prepended to inbound threaded replies (long-press → Reply) so the
 * model sees which earlier message the sender is responding to. When the
 * original text is unavailable it degrades to a quote-less form: reply context
 * is best-effort and never blocks delivery.
 */
export function formatReplyContextMarker(originalText?: string): string {
  const collapsed = originalText?.replace(/\s+/g, " ").trim();
  if (!collapsed) return "[replying to an earlier message]";
  const sanitized = neutralizeMarkerDelimiters(collapsed);
  // Truncate by code points, not UTF-16 units: never split a surrogate pair.
  const points = Array.from(sanitized);
  const excerpt = points.length > REPLY_CONTEXT_EXCERPT_LIMIT
    ? `${points.slice(0, REPLY_CONTEXT_EXCERPT_LIMIT).join("").trimEnd()}…`
    : sanitized;
  return `[replying to: "${excerpt}"]`;
}

/**
 * Marker for an inbound reaction (iMessage tapback, a reaction from the web
 * UI): `[reacting to: "<excerpt>"] [tapback: <reaction>]`, or the quote-less
 * `[tapback: <reaction> on an earlier message]` when the original text is
 * unknown. The excerpt follows {@link formatReplyContextMarker} exactly (the
 * web UI reads both back with the same parser); the reaction name is
 * sender-controlled on iMessage (a custom emoji), so it is neutralised too.
 */
export function formatReactionMarker(reaction: string, originalText?: string): string {
  const name = neutralizeMarkerDelimiters(reaction).trim();
  const collapsed = originalText?.replace(/\s+/g, " ").trim();
  if (!collapsed) return `[tapback: ${name} on an earlier message]`;
  return `${formatReplyContextMarker(collapsed).replace(/^\[replying to/, "[reacting to")} [tapback: ${name}]`;
}

/** Leading half of a UTF-16 surrogate pair; slicing after one splits a character. */
function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/**
 * Grapheme segmenter for the hard-cut fallback, or null on an ICU-less build
 * (`--with-intl=none`). Constructed once: instantiating a segmenter per chunk
 * is the expensive part.
 */
const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * How far past `limit` to segment. Only boundaries at or before `limit` are
 * used, and a boundary's position is fixed by the text before it, so
 * truncating the probe cannot move one: the slack only has to include the
 * cluster straddling `limit`, so the boundary that opens it is enumerated.
 */
const GRAPHEME_PROBE_SLACK = 4;

/**
 * Largest grapheme-cluster boundary at or before `limit`, or 0 if there is
 * none usable (no segmenter, or a single cluster longer than the whole window).
 * Segmenting only the head keeps this O(limit) per chunk; the caller loops.
 */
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
      // Hard cut. `limit` counts UTF-16 code units, so a blind cut can split an
      // astral character (emoji, most CJK extensions) into lone surrogates:
      // Telegram rejects those with a 400 that is not a Markdown-parse error,
      // losing the whole reply, and iMessage renders both halves as U+FFFD. It
      // can also detach a combining mark onto the next bubble. So cut at the
      // last grapheme-cluster boundary that fits, which also keeps `é`
      // (e + U+0301), flag pairs and ZWJ emoji sequences whole.
      const boundary = lastGraphemeBoundary(remaining, limit);
      splitAt = boundary > 0 ? boundary : limit;
    }
    // When the boundary search yields nothing (no segmenter, or one cluster
    // longer than the window), the cut falls back to `limit`, which can still
    // be mid-pair. Back off to keep the pair in the next chunk; at splitAt === 1
    // take the pair instead (a 2-unit chunk over a limit of 1 beats a lone
    // surrogate, and no real limit is near 1). Never 0, which would push an
    // empty chunk and never shorten `remaining`.
    if (isHighSurrogate(remaining.charCodeAt(splitAt - 1))) {
      splitAt = splitAt > 1 ? splitAt - 1 : splitAt + 1;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  return chunks;
}
