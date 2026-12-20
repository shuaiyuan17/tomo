/** Per-block rendering rules for assistant content (thinking, scaffold leaks, NO_REPLY, fabricated markers). */

import { ownerT } from "../i18n/index.js";
import { endsWithTrailingNoReply } from "./text-utils.js";
import { filterScaffoldLeak } from "./scaffold-filter.js";
import { detectFabricatedMarkers, markFabricatedText, recordFabricatedMarkers, type FabricatedMarker } from "./inbound-markers.js";

/**
 * Marker prefixed to a thinking block when showThinking is on, so the reader
 * can tell the model's reasoning from its reply. Not a fenced block: chat
 * channels render neither Markdown nor code fences.
 */
export const THINKING_MARKER = "💭 ";

/** An assistant content block worth keeping for the turn response. */
export interface ResponseBlock {
  type: "text" | "thinking";
  text: string;
  /**
   * A reply cut short (the SDK's `aborted`: an interrupt or a broken stream,
   * possibly mid-word). `text` is what the model wrote; renderBlock adds the
   * cut-off mark (withCutOffMark) after its own rules, so the shipped copy
   * and the turn's response both read as unfinished.
   */
  partial?: true;
}

/**
 * A cut-off reply as it ships: the text, an ellipsis where it stopped, and a
 * short mark on its own line, in the owner's language. A mark rather than a
 * silent drop: half a reply is still worth having, but nobody should read it
 * as the whole answer (and the model reads it back that way too).
 */
export function withCutOffMark(text: string): string {
  // On a line of its own: the last line may be a MEDIA:/STICKER: tag, which
  // an ellipsis stuck to it would break. A tag cut off before its path is
  // dropped: the parser would take the mark for the path.
  const body = text.trimEnd().replace(/(?:\s*\b(?:MEDIA|STICKER):)+$/i, "").trimEnd();
  return `${body}\n…${ownerT("notices")("reply.cutOff")}`;
}

/**
 * A rendered turn: only the joined text the turn-level bookkeeping needs.
 * Blocks have already shipped as they completed (renderBlock).
 */
export interface RenderedTurn {
  /** The kept blocks joined with "\n" — logging, transcript, error/silence checks. */
  text: string;
  /** True when at least one block had a training-scaffold leak stripped. */
  scaffoldFiltered: boolean;
}

/** What one content block turns into once the per-block rules have run. */
export type BlockRender =
  /**
   * Ships as one channel message.
   *
   * `text` is the model's words, never the harness's advisory: the
   * fabricated-marker notice is prepended on the delivery path
   * (prepareReplyBlock), so the transcript, built from this same field via
   * renderResponseBlocks, stays exactly what the model wrote.
   */
  | { kind: "ship"; text: string; scaffoldFiltered: boolean; fabricatedMarkers: FabricatedMarker[] }
  /** Trailing line(s) were the bare control token: the block ships nothing. */
  | { kind: "no-reply"; scaffoldFiltered: boolean }
  /** Wrong type for this session, or nothing left after filtering. */
  | { kind: "empty"; scaffoldFiltered: boolean };

/**
 * Decide what one completed content block ships, from its `type` and length
 * alone.
 *
 * The only place that decides what reaches a channel, and it never inspects
 * the text to judge whether it is "really" a reply: a `text` block is the
 * model's chosen words and always ships, even when it reads like reasoning
 * (`思考: ...`) or tool debris (`count`). `redacted_thinking` carries no
 * readable text and is dropped at collection time.
 *
 * A `thinking` block:
 *   - showThinking on: ships prefixed with THINKING_MARKER.
 *   - showThinking off: the SDK runs thinking `display: "omitted"`, which
 *     leaves a signature-only block with empty text. A non-empty one is dropped
 *     too (shipBlock warns with its length) and reaches neither the channel nor
 *     the transcript: under `omitted` its text is a summary the model did not
 *     write (short, paraphrased), and shipped as a reply it would replace the
 *     reply the model composed, possibly asserting things it never planned. A
 *     model that puts replies in thinking blocks needs a model-side fix.
 *
 * The other rules are per block, and run as the block completes, since that is
 * when it ships:
 *   1. scaffold-leak filter: a leak truncates its own block, not the turn, so
 *      blocks after a `<system-reminder>` slip still ship;
 *   2. bare-NO_REPLY drop: a block whose trailing line(s) are only the token
 *      is dropped whole (text, MEDIA: and STICKER: alike), so housekeeping
 *      narration and its attachments never leak out of a mid-turn slip;
 *   3. fabricated-inbound-marker detection: a line shaped like one of the
 *      harness's inbound markers is reported on the result, and
 *      prepareReplyBlock marks the delivered copy. Nothing is cut and the
 *      transcript is untouched (src/agent/inbound-markers.ts).
 */
export function renderBlock(block: ResponseBlock, showThinking: boolean): BlockRender {
  // With the flag off a thinking block contributes nothing: not to delivery,
  // the transcript or the response string. Recorded, its summary would let
  // recall read a paraphrase back as something the model said.
  if (block.type === "thinking" && !showThinking) return { kind: "empty", scaffoldFiltered: false };
  const scaffold = filterScaffoldLeak(block.text);
  const scaffoldFiltered = scaffold.filtered;
  const text = scaffold.text.trim();
  if (!text) return { kind: "empty", scaffoldFiltered };
  if (endsWithTrailingNoReply(text)) return { kind: "no-reply", scaffoldFiltered };

  return {
    kind: "ship",
    // A cut-off reply gets its mark here, after the filters: they judge the
    // model's words, not ours.
    text: block.type === "thinking" && showThinking ? `${THINKING_MARKER}${text}` : block.partial ? withCutOffMark(text) : text,
    scaffoldFiltered,
    // Reported, not acted on: the advisory goes on in prepareReplyBlock, where
    // the delivered copy and the transcript part ways.
    fabricatedMarkers: detectFabricatedMarkers(text),
  };
}

/**
 * What one block would put on the wire, or null when it ships nothing:
 * `text` the model's words as rendered (renderBlock), `outgoing` the same
 * with the fabricated-marker advisory when one is due. The outlet rules
 * every model-text outlet runs (src/agent/AGENTS.md "Markers"), whatever
 * runtime the block came from: it reads no SDK shape.
 */
export function prepareReplyBlock(
  block: ResponseBlock,
  opts: { showThinking: boolean; sessionKey: string | undefined },
): { text: string; outgoing: string } | null {
  if (block.type === "thinking" && !opts.showThinking) return null;
  // A scaffold leak is reported once per turn at `result`, not here.
  const rendered = renderBlock(block, opts.showThinking);
  if (rendered.kind !== "ship") return null;

  // Mark, don't truncate. The model wrote a line shaped like a fresh inbound
  // message (`[imessage · …]`, `[group "X"] Sender:`, `<tomo-event …>`,
  // `System: …`) and, left alone, tends to answer it as if a person had. The
  // surrounding words are usually a real reply, so the block ships whole with
  // an advisory on top. Not in renderBlock: it also builds the transcript,
  // which must stay verbatim.
  //
  // Counted at detection, though the block may still reach nobody (no
  // delivery sink, a sink that refuses it, a suppressed turn): the counter
  // measures how often the model fabricates a marker, not how often a marked
  // message lands.
  recordFabricatedMarkers(opts.sessionKey, rendered.fabricatedMarkers);
  const outgoing = rendered.fabricatedMarkers.length > 0
    ? markFabricatedText(rendered.text)
    : rendered.text;
  return { text: rendered.text, outgoing };
}

/**
 * Join a turn's collected content blocks into its response string.
 *
 * Not delivery (each block shipped as it completed), but what needs the whole
 * turn: the transcript, the response log line, the value `send()`/`steer()`
 * resolve with, and the end-of-turn silence and agent-error checks.
 *
 * Because those checks read this string, a trailing bare NO_REPLY is kept here
 * though its block shipped nothing; otherwise a housekeeping turn would render
 * as empty and get the "I'm not sure how to respond to that." fallback in the
 * transcript.
 */
export function renderResponseBlocks(blocks: ResponseBlock[], showThinking: boolean): RenderedTurn {
  const rendered: string[] = [];
  let scaffoldFiltered = false;
  let lastKeptWasNoReply = false;

  for (const block of blocks) {
    const result = renderBlock(block, showThinking);
    if (result.scaffoldFiltered) scaffoldFiltered = true;
    if (result.kind === "empty") continue;
    if (result.kind === "no-reply") {
      lastKeptWasNoReply = true;
      continue;
    }
    lastKeptWasNoReply = false;
    rendered.push(result.text);
  }

  // A bare NO_REPLY block mid-turn is a slip and is dropped. A trailing one
  // marks the whole turn as not for the channel, so exactly one is kept at the
  // end for the delivery layer's trailing-NO_REPLY check.
  const kept = lastKeptWasNoReply ? [...rendered, "NO_REPLY"] : rendered;

  return { text: kept.join("\n").trim(), scaffoldFiltered };
}
