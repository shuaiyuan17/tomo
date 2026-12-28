// Where a reply block may put an attachment tag, and the syntax's own answer
// for each placement, stated once: a tag opens a line at most three spaces in,
// outside a code fence (findAttachmentTags, docs/outlets.md P1). Four spaces or
// a tab make the line code, at a block's first line too.
import * as fc from "fast-check";

export interface TagPlacement {
  /** What comes before the tag's line: nothing, blank lines, words, a list item, a quote. */
  before: string;
  indent: string;
  fence: "" | "```" | "~~~";
  quoted: boolean;
  after: string;
}

export const TAG_PLACEMENT: fc.Arbitrary<TagPlacement> = fc.record({
  before: fc.constantFrom("", "\n\n", "Words.\n", "Words.\n\n", "- a list item\n", "> a quote\n\n"),
  indent: fc.constantFrom("", " ", "  ", "   ", "    ", "      ", "\t", " \t", "   \t"),
  fence: fc.constantFrom<"" | "```" | "~~~">("", "```", "~~~"),
  quoted: fc.boolean(),
  after: fc.constantFrom("", "\nMore words.", "\n"),
});

/** The block the placement makes, naming `path`. */
export function placedTag(p: TagPlacement, path: string): string {
  const line = `${p.indent}MEDIA:${p.quoted ? `"${path}"` : path}`;
  return `${p.before}${p.fence ? `${p.fence}\n${line}\n${p.fence}` : line}${p.after}`;
}

/** The reference: is the placed line a tag by the syntax? */
export function isTagBySyntax(p: TagPlacement): boolean {
  return /^ {0,3}$/.test(p.indent) && p.fence === "";
}
