/**
 * Outbound training-scaffold leak filter. Models occasionally leak dialog
 * scaffold into a reply (an `_end_of_dialog_` sentinel line, a narrator
 * paragraph like "Now the user turns to you and asks..."). It is never
 * legitimate output, so delivery cuts from the first such marker onward.
 *
 * Matches are anchored and conservative: a line that is only the sentinel, a
 * paragraph that begins with the narrator phrase, a line that begins with a
 * harness envelope. The same words mid-sentence are never touched.
 */

const END_OF_DIALOG_LINE_RE = /^\s*_?end_of_dialog_?\s*$/i;

const NARRATOR_PARAGRAPH_START = "Now the user turns to you";

// Harness envelope leak: the model emits the inbound framing it normally only
// reads (a role marker, a system-reminder block, a task-notification) as if
// composing the transcript, e.g. a whole `<system-reminder>` background-task
// notice sent to a chat one bubble per line. Anchored to the start of a line,
// so prose about "the system-reminder block" is untouched.
//
// `<tomo-event>` is deliberately absent: inbound-markers.ts owns that shape
// (MARKER_SHAPES) and marks it instead of cutting, skipping code fences. This
// filter runs first, so cutting it here would make that arm unreachable and
// truncate a pasted log inside a fence.
const ENVELOPE_LINE_RES = [
  // `user<system-reminder>`, `assistant[...]`, `user[imessage · ...]`
  /^\s*(?:user|assistant|human)\s*[<[]/i,
  // A bare harness tag opening a line.
  /^\s*<\/?(?:system-reminder|task-notification|task-id|function_results)\b/i,
  // The literal banner the harness puts on background-task events.
  /^\s*\[?SYSTEM NOTIFICATION - NOT USER INPUT\]?\s*$/i,
];

export interface ScaffoldFilterResult {
  text: string;
  /** True when scaffold was detected and stripped. */
  filtered: boolean;
}

function endOfDialogIndex(text: string): number {
  let offset = 0;
  for (const line of text.split("\n")) {
    if (END_OF_DIALOG_LINE_RE.test(line)) return offset;
    offset += line.length + 1;
  }
  return -1;
}

function envelopeIndex(text: string): number {
  let offset = 0;
  for (const line of text.split("\n")) {
    if (ENVELOPE_LINE_RES.some((re) => re.test(line))) return offset;
    offset += line.length + 1;
  }
  return -1;
}

function narratorParagraphIndex(text: string): number {
  let idx = text.indexOf(NARRATOR_PARAGRAPH_START);
  while (idx !== -1) {
    const before = text.slice(0, idx);
    const atParagraphStart = /^\s*$/.test(before) || /\n[ \t]*\n[ \t]*$/.test(before);
    if (atParagraphStart) return idx;
    idx = text.indexOf(NARRATOR_PARAGRAPH_START, idx + 1);
  }
  return -1;
}

/**
 * Strip trailing training-scaffold leaks from an outbound assistant message.
 * Returns the (possibly) truncated text; content before the first marker is
 * preserved verbatim. Callers log a warning when `filtered` is true.
 */
export function filterScaffoldLeak(text: string): ScaffoldFilterResult {
  const candidates = [endOfDialogIndex(text), narratorParagraphIndex(text), envelopeIndex(text)].filter((i) => i >= 0);
  if (candidates.length === 0) return { text, filtered: false };
  const cut = Math.min(...candidates);
  return { text: text.slice(0, cut).replace(/\s+$/, ""), filtered: true };
}
