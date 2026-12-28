/** Per-block rendering rules for assistant content (thinking, scaffold leaks, NO_REPLY, fabricated markers). */

import { ownerT } from "../i18n/index.js";
import { endsWithTrailingNoReply, isSilentReply, trimBlock } from "./text-utils.js";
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
function withCutOffMark(text: string): string {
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
 * Decide what one completed block ships, from its `type` and length alone:
 * never by judging whether text is "really" a reply (a `text` block always
 * ships). `thinking`: with showThinking, prefixed with THINKING_MARKER;
 * without, dropped even when non-empty, since under `omitted` its text is a
 * summary the model did not write. Then per block: the scaffold-leak filter
 * truncates that block only; a trailing bare NO_REPLY drops it whole,
 * attachments included; a fabricated inbound marker is reported for
 * prepareReplyBlock to mark (inbound-markers.ts).
 */
export function renderBlock(block: ResponseBlock, showThinking: boolean): BlockRender {
  // With the flag off a thinking block contributes nothing: not to delivery,
  // the transcript or the response string. Recorded, its summary would let
  // recall read a paraphrase back as something the model said.
  if (block.type === "thinking" && !showThinking) return { kind: "empty", scaffoldFiltered: false };
  const scaffold = filterScaffoldLeak(block.text);
  const scaffoldFiltered = scaffold.filtered;
  // The parser reads the block as the model wrote it: a first line indented
  // as code keeps its indent (trimBlock), so a tag on it stays words.
  const text = trimBlock(scaffold.text);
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
 * every model-text outlet runs (src/agent/AGENTS.md "Outbound text"), whatever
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

  // Mark, don't truncate: a line shaped like an inbound message is usually
  // inside a real reply, so the block ships with an advisory (not in
  // renderBlock, which also builds the verbatim transcript). Counted at
  // detection: it measures fabrication, not delivery.
  recordFabricatedMarkers(opts.sessionKey, rendered.fabricatedMarkers);
  const outgoing = rendered.fabricatedMarkers.length > 0
    ? markFabricatedText(rendered.text)
    : rendered.text;
  return { text: rendered.text, outgoing };
}

/**
 * What the outlet rules make of text a tool hands over to go out as written
 * (`send_message` direct, `edit_message`, a group's new title): `send`, with
 * the scaffold cut renderBlock makes and the fabricated markers found for the
 * caller to mark; `silent` for NO_REPLY alone; `scaffold-only` when the cut
 * leaves nothing. Unlike a block it is not trimmed (direct mode sends the
 * words as written), and only NO_REPLY alone is silence: a tool call is one
 * message the model chose to send, not a turn closing on the token.
 */
export type ToolText =
  | { kind: "send"; text: string; scaffoldCut: boolean; fabricatedMarkers: FabricatedMarker[] }
  | { kind: "silent" }
  | { kind: "scaffold-only" };

export function prepareToolText(text: string): ToolText {
  const scaffold = filterScaffoldLeak(text);
  if (scaffold.filtered && !scaffold.text.trim()) return { kind: "scaffold-only" };
  if (isSilentReply(scaffold.text)) return { kind: "silent" };
  return { kind: "send", text: scaffold.text, scaffoldCut: scaffold.filtered, fabricatedMarkers: detectFabricatedMarkers(scaffold.text) };
}

/** What the scaffold cut removes, as a tool result names it to the model (`ToolText`). */
export const HARNESS_FRAMING = "harness framing (a role marker, a system-reminder or task-notification tag, an end-of-dialog marker, a narrator paragraph), which Tomo never sends";

/**
 * Join a turn's blocks into its response string, for what needs the whole
 * turn (transcript, log, the `send()` value, silence and error checks). A
 * trailing bare NO_REPLY is kept, or a housekeeping turn would read as empty
 * and get the fallback reply.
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

  return { text: trimBlock(kept.join("\n")), scaffoldFiltered };
}
