import { memo, useMemo } from "react";
import type { Link, Nodes, Parent, Root, Text as MdText } from "mdast";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfmStrikethroughCjkFriendly } from "micromark-extension-cjk-friendly-gfm-strikethrough";
import { CodeBlock, codeBlockInfo } from "./code-block.js";
import { LINK_PROPS, safeHref } from "./links.js";
import { isShelfHref, ShelfLink } from "./shelf-link.js";
import { i18n, useTranslation } from "./i18n/index.js";

/** remark-gfm's parsing half: its serializers would ship on the chat's critical path and never run. */
function remarkGfm(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] };
  // CommonMark leaves "**要点：**后面的话" as four asterisks (the closing pair follows a colon and runs into a
  // word); these count CJK beside a "*", "_" or "~~" run as a space would. Strikethrough goes after gfm(), replacing its own.
  (data.micromarkExtensions ??= []).push(gfm(), cjkFriendlyExtension(), gfmStrikethroughCjkFriendly());
  (data.fromMarkdownExtensions ??= []).push(gfmFromMarkdown());
}

function textOf(node: unknown): string {
  const n = node as { value?: unknown; children?: unknown[] };
  return typeof n.value === "string" ? n.value : (n.children ?? []).map(textOf).join("");
}

/** react-markdown's default drops unknown schemes, `shelf:` included. */
const keepShelfLinks = (url: string) => isShelfHref(url) ? url : defaultUrlTransform(url);

const PLUGINS = [remarkGfm];
const PLUGINS_WITH_BREAKS = [remarkGfm, remarkBreaks];
const markdownComponents: Components = {
  // Remote images would disclose local reading activity. Links require a
  // deliberate click and cannot take control of the local window.
  img: ({ alt }) => <span className="text-[13px] text-muted-foreground">{alt ? i18n.t("chat:markdown.image", { alt }) : i18n.t("chat:markdown.imageNotLoaded")}</span>,
  a: ({ href, children, node }) => isShelfHref(href) ? <ShelfLink key={href} href={href} label={textOf(node ?? {})} />
    : safeHref(href) ? <a href={href} {...LINK_PROPS}>{children}</a> : <span>{children}</span>,
  input: ({ checked }) => <input type="checkbox" checked={checked ?? false} disabled aria-label={checked ? i18n.t("chat:markdown.done") : i18n.t("chat:markdown.open")} />,
  pre: ({ node, children }) => <CodeBlock {...codeBlockInfo(node)}>{children}</CodeBlock>,
};

/**
 * Model output as markdown: no raw HTML, no remote images, safe links only. `breaks`: a single newline
 * breaks the line (a list typed one item per line in iMessage stays so). Memoized on primitive props:
 * the chat re-renders on every keystroke and SSE event.
 */
export const Text = memo(function Text({ children, breaks = false, hide }: { children: string; breaks?: boolean;
  /** Bare links a card stands for (link-cards.tsx), one per line: left out where they end a line. */ hide?: string }) {
  // Subscribed, so a language switch re-words its image and checkbox labels and the code copy button.
  useTranslation();
  const base = breaks ? PLUGINS_WITH_BREAKS : PLUGINS;
  const plugins = useMemo(() => hide ? [...base, remarkHideLinks(new Set(hide.split("\n")))] : base, [base, hide]);
  return <Markdown remarkPlugins={plugins} skipHtml components={markdownComponents} urlTransform={keepShelfLinks}>{children}</Markdown>;
});

/** What may follow a hidden link on its line: closing punctuation and space (not a bracket: its opening half would stay). */
const LINE_REST = /^[\s.,;:!?。，；：！？…]*$/u;
/** Where a bare link stops when CJK text runs into it (GFM's autolinker would carry on through "。下次见"). */
const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/u;
/**
 * Leaves out a bare link a card stands for when it is the only link on its line and ends it ("Here it is:
 * <link>"); a line left empty goes too. A link inside a sentence, or with words of its own, stays.
 */
function remarkHideLinks(urls: ReadonlySet<string>) {
  return () => (tree: Root) => {
    const visit = (parent: Parent) => {
      const kept: Parent["children"] = [];
      let droppedLast = false;
      for (const child of parent.children) {
        let keep = true;
        if (child.type === "paragraph") { hideIn(child); keep = child.children.length > 0; }
        else if ("children" in child) {
          const had = child.children.length > 0;
          visit(child as Parent);
          keep = !had || (child as Parent).children.length > 0;
        }
        if (keep) kept.push(child);
        droppedLast = !keep;
      }
      parent.children = kept;
      // What ended the block is gone: the line above no longer points at anything below it.
      if (droppedLast) dropColon(kept.at(-1));
    };
    const hideIn = (paragraph: Parent) => {
      const list = paragraph.children as Nodes[];
      splitCjk(list, urls);
      for (let i = list.length - 1; i >= 0; i = Math.min(i, list.length) - 1) {
        const node = list[i];
        if (!isBareLink(node) || !urls.has(node.url)) continue;
        const end = lineEndAfter(list, i);
        if (end === null || list.slice(lineStartOf(list, i), i).some((other) => hasLink(other))) continue;
        list.splice(i, end - i);
        i = closeGap(list, i);
      }
    };
    visit(tree);
  };
}

/** A link that shows its own address and nothing else, as GFM makes of a bare one. */
function isBareLink(node: Nodes | undefined): node is Link {
  if (node?.type !== "link") return false;
  const [only] = node.children;
  return node.children.length === 1 && only?.type === "text" && only.value === node.url;
}

/** Where the line holding `list[i]` ends after it, past what may close it (LINE_REST); null when more follows on that line. */
function lineEndAfter(list: readonly Nodes[], i: number): number | null {
  let end = i + 1;
  for (let next = list[end]; next?.type === "text" && LINE_REST.test(next.value); next = list[end]) end++;
  const ender = list[end];
  return ender && ender.type !== "break" ? null : end;
}
function lineStartOf(list: readonly Nodes[], i: number): number {
  let start = i;
  while (start > 0 && list[start - 1]?.type !== "break") start--;
  return start;
}

/**
 * A link just cut out at `i`: the colon that pointed at it goes, and a line left empty goes with one of the breaks
 * around it. Returns where the backwards scan goes on from.
 */
function closeGap(list: Nodes[], i: number): number {
  const before = list[i - 1];
  if (before?.type === "text") { dropColon(before); if (!before.value) list.splice(--i, 1); }
  const above = list[i - 1];
  if (above && above.type !== "break") dropColon(above);
  const lineStart = i === 0 || list[i - 1]?.type === "break";
  if (!lineStart) return i;
  if (list[i]?.type === "break") { list.splice(i, 1); return i; }
  if (i > 0 && i === list.length) {
    // It was the last line: the line above now ends the paragraph, its colon pointing at the card.
    list.splice(--i, 1);
    dropColon(list[i - 1]);
  }
  return i;
}

function hasLink(node: Nodes): boolean {
  return node.type === "link" || ("children" in node && (node.children as Nodes[]).some(hasLink));
}

/** A trailing colon (and the space around it) off the last words of `node`, inside emphasis too. */
function dropColon(node: Nodes | undefined): void {
  let last = node;
  while (last && last.type !== "text" && "children" in last) last = (last.children as Nodes[]).at(-1);
  if (last?.type === "text") last.value = last.value.replace(/\s*[:：]?\s*$/u, "");
}

/** A bare link to a card's address that GFM ran on into CJK text: the link stops where the address does. */
function splitCjk(list: Nodes[], urls: ReadonlySet<string>): void {
  for (let i = list.length - 1; i >= 0; i--) {
    const node = list[i];
    if (!isBareLink(node)) continue;
    const at = node.url.search(CJK);
    if (at <= 0 || !urls.has(node.url.slice(0, at))) continue;
    const url = node.url.slice(0, at);
    const rest = node.url.slice(at);
    list.splice(i, 1, { ...node, url, children: [{ type: "text", value: url }] }, { type: "text", value: rest });
    const after = list[i + 2];
    if (after?.type === "text") { (list[i + 1] as MdText).value += after.value; list.splice(i + 2, 1); }
  }
}

/** Memory's source tags and ISO dates, as small labels; only plain text is touched (never code or a link's target). */
const MEMORY_MARK = /\[(said|inferred|from:[^\]\n]{1,60})\]|\b(\d{4}-\d{2}-\d{2})\b/g;
function markText(node: MdText): MdText[] {
  const out: MdText[] = [];
  let at = 0;
  for (const match of node.value.matchAll(MEMORY_MARK)) {
    const [whole, tag, date] = match;
    const value = tag ?? date;
    if (value === undefined) continue;
    if (match.index > at) out.push({ type: "text", value: node.value.slice(at, match.index) });
    out.push({ type: "text", value, data: { hName: "span", hProperties: { className: tag ? ["memory-source"] : ["memory-date"] } } });
    at = match.index + whole.length;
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

/** 1-based in the whole file (`offset`: the frontmatter's lines). `check`: a finding of the nightly check points at it. */
export interface MemoryLineMark { from: number; to: number; kind: "changed" | "check"; label: string; note?: string; checkId?: number }

/** A list item's own text (not its nested list), a paragraph, a heading, a table. */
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
  return <Markdown remarkPlugins={plugins} skipHtml components={markdownComponents} urlTransform={keepShelfLinks}>{children}</Markdown>;
});
