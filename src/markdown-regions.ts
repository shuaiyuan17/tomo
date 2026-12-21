import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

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

export function markdownRegions(text: string): MarkdownRegions {
  const tree: Root = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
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
  return regions;
}

/** Is `index` inside one of the code regions? */
export function inCode(regions: MarkdownRegions, index: number): boolean {
  return regions.code.some(([start, end]) => index >= start && index < end);
}
