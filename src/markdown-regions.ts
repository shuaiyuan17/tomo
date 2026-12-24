import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { log } from "./logger.js";
import { shelfLinkSyntax } from "./markdown-shelf-link.js";

/**
 * Where a message's markdown has code and links, by a CommonMark + GFM parse
 * (the web view's parser, web/src/markdown.tsx), so the server reads a reply
 * as the page renders it. Offsets index the text as given.
 */

interface MarkdownLink {
  start: number;
  end: number;
  url: string;
  /** The link's words, as rendered (markup dropped). */
  text: string;
}

export interface MarkdownRegions {
  /** Fenced, indented and inline code, as [start, end). */
  code: Array<[number, number]>;
  links: MarkdownLink[];
}

function textOf(node: Nodes): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  return "children" in node ? (node.children as Nodes[]).map(textOf).join("") : "";
}

/** Longer text is not parsed: see {@link markdownRegions}. */
const MAX_PARSED_CHARS = 200_000;

/** One reply is read by several steps in a row (planning, sending, filing), so the last few parses are kept. */
const recent = new Map<string, MarkdownRegions | null>();
const RECENT_MAX = 8;

function parse(text: string): MarkdownRegions {
  const tree: Root = fromMarkdown(text, { extensions: [gfm(), shelfLinkSyntax()], mdastExtensions: [gfmFromMarkdown()] });
  const regions: MarkdownRegions = { code: [], links: [] };
  const visit = (node: Nodes): void => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if ((node.type === "code" || node.type === "inlineCode") && start !== undefined && end !== undefined) {
      regions.code.push([start, end]);
      return;
    }
    if (node.type === "link" && start !== undefined && end !== undefined) {
      regions.links.push({ start, end, url: node.url, text: textOf(node) });
    }
    if ("children" in node) for (const child of node.children as Nodes[]) visit(child);
  };
  visit(tree);
  regions.code.sort((a, b) => a[0] - b[0]);
  return regions;
}

/**
 * The text's code and links, or null when it was not parsed (longer than
 * {@link MAX_PARSED_CHARS}, or the parser threw). A reader given null must
 * treat the whole text as plain words: no attachments, no rewritten links.
 */
export function markdownRegions(text: string): MarkdownRegions | null {
  if (recent.has(text)) return recent.get(text) ?? null;
  let regions: MarkdownRegions | null = null;
  if (text.length > MAX_PARSED_CHARS) {
    log.warn({ chars: text.length }, "Message too long to parse for attachments; sending it as plain text");
  } else {
    try {
      regions = parse(text);
    } catch (err) {
      log.warn({ err, chars: text.length }, "Could not parse a message for attachments; sending it as plain text");
    }
  }
  recent.set(text, regions);
  if (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
  return regions;
}

/** Is `index` inside one of the code regions? Regions are sorted and do not overlap. */
export function inCode(regions: MarkdownRegions, index: number): boolean {
  const { code } = regions;
  let lo = 0;
  let hi = code.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = code[mid]!;
    if (index < start) hi = mid - 1;
    else if (index >= end) lo = mid + 1;
    else return true;
  }
  return false;
}
