import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfmStrikethroughCjkFriendly } from "micromark-extension-cjk-friendly-gfm-strikethrough";
import type { Root } from "mdast";
import { shelfLinkSyntax } from "../../src/markdown-shelf-link.js";

/**
 * The markdown a reply is read as. CommonMark leaves "**要点：**后面的话" as four asterisks (the closing pair follows
 * a colon and runs into a word); these count CJK beside a "*", "_" or "~~" run as a space would. Strikethrough goes
 * after gfm(), replacing its own. A Shelf link may have spaces in its path (src/markdown-shelf-link.ts).
 */
export const syntax = () => [gfm(), cjkFriendlyExtension(), gfmStrikethroughCjkFriendly(), shelfLinkSyntax()];
export const nodes = () => [gfmFromMarkdown()];

export const parseMarkdown = (text: string): Root => fromMarkdown(text, { extensions: syntax(), mdastExtensions: nodes() });
