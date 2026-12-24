import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfmStrikethroughCjkFriendly } from "micromark-extension-cjk-friendly-gfm-strikethrough";
import type { Root } from "mdast";

/**
 * The markdown a reply is read as. CommonMark leaves "**要点：**后面的话" as four asterisks (the closing pair follows
 * a colon and runs into a word); these count CJK beside a "*", "_" or "~~" run as a space would. Strikethrough goes
 * after gfm(), replacing its own.
 */
export const syntax = () => [gfm(), cjkFriendlyExtension(), gfmStrikethroughCjkFriendly()];
export const nodes = () => [gfmFromMarkdown()];

export const parseMarkdown = (text: string): Root => fromMarkdown(text, { extensions: syntax(), mdastExtensions: nodes() });
