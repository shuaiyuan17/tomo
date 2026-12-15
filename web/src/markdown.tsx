import { memo } from "react";
import type { Nodes, Parent, Root, Text as MdText } from "mdast";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { CodeBlock, codeBlockInfo } from "./code-block.js";
import { LINK_PROPS, safeHref } from "./links.js";
import { i18n, useTranslation } from "./i18n/index.js";

/**
 * remark-gfm's parsing half. remark-gfm also registers GFM serializers
 * (mdast-util-to-markdown and friends), which a render-only pipeline never
 * runs but would ship on the chat's critical path.
 */
function remarkGfm(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] };
  (data.micromarkExtensions ??= []).push(gfm());
  (data.fromMarkdownExtensions ??= []).push(gfmFromMarkdown());
}

// Module constants: the same plugin lists and renderers for every message.
const PLUGINS = [remarkGfm];
const PLUGINS_WITH_BREAKS = [remarkGfm, remarkBreaks];
const markdownComponents: Components = {
  // Remote images would disclose local reading activity. Links require a
  // deliberate click and cannot take control of the local window.
  img: ({ alt }) => <span className="text-[13px] text-muted-foreground">{alt ? i18n.t("chat:markdown.image", { alt }) : i18n.t("chat:markdown.imageNotLoaded")}</span>,
  a: ({ href, children }) => safeHref(href)
    ? <a href={href} {...LINK_PROPS}>{children}</a> : <span>{children}</span>,
  input: ({ checked }) => <input type="checkbox" checked={checked ?? false} disabled aria-label={checked ? i18n.t("chat:markdown.done") : i18n.t("chat:markdown.open")} />,
  pre: ({ node, children }) => <CodeBlock {...codeBlockInfo(node)}>{children}</CodeBlock>,
};

/**
 * Model output as markdown: no raw HTML, no remote images, safe links only.
 * `breaks`: a single newline is a line break (chat messages, so a list typed
 * one item per line in iMessage stays one per line); code blocks and real
 * markdown lists are unaffected. A fenced code block gets a copy button and,
 * when the fence names a language, a quiet label (no highlighting: see
 * code-block.tsx).
 *
 * Memoized on its two props (both primitives): the chat re-renders on every
 * keystroke and SSE event, and a message whose text did not change is not
 * parsed again.
 */
export const Text = memo(function Text({ children, breaks = false }: { children: string; breaks?: boolean }) {
  // Subscribed, so a language switch re-words its image and checkbox labels and the code copy button.
  useTranslation();
  return <Markdown remarkPlugins={breaks ? PLUGINS_WITH_BREAKS : PLUGINS} skipHtml components={markdownComponents}>{children}</Markdown>;
});

/**
 * Memory's own marks, as small labels: the source tags the memory rules
 * write (`[said]`, `[inferred]`, `[from:…]`) and ISO dates, in monospace.
 * Only plain text is touched (never code or a link's target); a tag shows
 * without its brackets (the label is the bracket), every word as written.
 */
const MEMORY_MARK = /\[(said|inferred|from:[^\]\n]{1,60})\]|\b(\d{4}-\d{2}-\d{2})\b/g;
function markText(node: MdText): MdText[] {
  const out: MdText[] = [];
  let at = 0;
  for (const match of node.value.matchAll(MEMORY_MARK)) {
    if (match.index > at) out.push({ type: "text", value: node.value.slice(at, match.index) });
    out.push({ type: "text", value: match[1] ?? match[2], data: { hName: "span", hProperties: { className: match[1] ? ["memory-source"] : ["memory-date"] } } });
    at = match.index + match[0].length;
  }
  if (!out.length) return [node];
  if (at < node.value.length) out.push({ type: "text", value: node.value.slice(at) });
  return out;
}
function markTree(node: Nodes): void {
  if (!("children" in node)) return;
  const parent = node as Parent;
  parent.children = parent.children.flatMap((child): Parent["children"] => {
    if (child.type === "text") return markText(child);
    if (child.type !== "link" && child.type !== "linkReference") markTree(child);
    return [child];
  }) as Parent["children"];
}
function remarkMemoryMarks() { return (tree: Root) => { markTree(tree); }; }
const MEMORY_PLUGINS = [remarkGfm, remarkMemoryMarks];

/**
 * Lines of a memory file the memory loop marks (1-based, in the whole file:
 * `offset` is how many lines came before the text rendered, its frontmatter).
 * `changed`: changed in the last days; `check`: a finding of the nightly check
 * points at it. The block holding such a line gets a light tint and a small
 * label at its end (`label`), a change a small note under it (`note`). Never
 * a side bar.
 */
export interface MemoryLineMark { from: number; to: number; kind: "changed" | "check"; label: string; note?: string; checkId?: number }

/** The block a line mark lands on: a list item's own text (not its nested list), a paragraph, a heading, a table. */
function markLines(tree: Root, marks: readonly MemoryLineMark[], offset: number): void {
  const visit = (node: Nodes, inItem: boolean) => {
    if (!("children" in node)) return;
    for (const child of (node as Parent).children as Nodes[]) {
      if (child.type === "listItem") {
        const nested = child.children.some((c) => c.type === "list");
        const own = child.children[0];
        if (!nested) apply(child, own?.type === "paragraph" ? own : undefined);
        else if (own?.type === "paragraph") apply(own, own);
        visit(child, true);
      } else if (child.type === "paragraph") {
        // A list item's own text is marked with the item.
        if (!inItem) apply(child, child);
      } else if (child.type === "heading") apply(child, child);
      // A table is tinted whole, without a label (one would break its rows).
      else if (child.type === "table") apply(child, undefined);
      else visit(child, child.type === "list" ? false : inItem);
    }
  };
  const apply = (node: Nodes, text: Parent | undefined) => {
    const start = node.position?.start.line, end = node.position?.end.line;
    if (!start || !end) return;
    const hits = marks.filter((m) => m.from <= end + offset && m.to >= start + offset);
    if (!hits.length) return;
    const check = hits.some((m) => m.kind === "check");
    const ids = hits.flatMap((m) => m.checkId !== undefined ? [String(m.checkId)] : []);
    node.data = { ...node.data, hProperties: { ...(node.data as { hProperties?: object } | undefined)?.hProperties,
      className: ["memory-line", check ? "memory-line-check" : "memory-line-changed"], ...(ids.length ? { "data-memory-checks": ids.join(" ") } : {}) } };
    if (!text) return;
    const labels = [...new Set(hits.map((m) => `${m.kind}\u0000${m.label}`))];
    for (const label of labels) {
      const [kind, value] = label.split("\u0000");
      (text.children as Nodes[]).push({ type: "text", value, data: { hName: "span", hProperties: { className: ["memory-line-badge", `memory-line-badge-${kind}`] } } } as MdText);
    }
    const note = hits.find((m) => m.note)?.note;
    if (note) (text.children as Nodes[]).push({ type: "text", value: note, data: { hName: "span", hProperties: { className: ["memory-line-note"] } } } as MdText);
  };
  visit(tree, false);
}

/** A memory file as markdown, like {@link Text}, with its source tags and dates as small labels, and the loop's line marks. */
export const MemoryText = memo(function MemoryText({ children, lines, offset = 0 }: { children: string; lines?: readonly MemoryLineMark[]; offset?: number }) {
  useTranslation();
  const plugins = lines?.length ? [...MEMORY_PLUGINS, () => (tree: Root) => { markLines(tree, lines, offset); }] : MEMORY_PLUGINS;
  return <Markdown remarkPlugins={plugins} skipHtml components={markdownComponents}>{children}</Markdown>;
});
