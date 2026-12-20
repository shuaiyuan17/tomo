import { memo, useMemo } from "react";
import type { Nodes, Parent, Root, Text as MdText } from "mdast";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfmStrikethroughCjkFriendly } from "micromark-extension-cjk-friendly-gfm-strikethrough";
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
  // CommonMark decides whether "**" opens or closes emphasis by the letters and punctuation around it, with
  // spaces between words in mind: "**要点：**后面的话" stays four asterisks, since the closing pair follows a
  // colon and runs into a word. The extension counts CJK text beside a "*" or "_" run the way a space counts.
  // The same for GFM's "~~" (after gfm(), whose own strikethrough it stands in for).
  (data.micromarkExtensions ??= []).push(gfm(), cjkFriendlyExtension(), gfmStrikethroughCjkFriendly());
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
 * when the fence names a language, a quiet label (code-block.tsx).
 *
 * Memoized on its two props (both primitives): the chat re-renders on every
 * keystroke and SSE event, and a message whose text did not change is not
 * parsed again.
 */
export const Text = memo(function Text({ children, breaks = false, hide }: { children: string; breaks?: boolean;
  /** Bare links a card stands for (link-cards.tsx), one per line: left out where they end a line. */ hide?: string }) {
  // Subscribed, so a language switch re-words its image and checkbox labels and the code copy button.
  useTranslation();
  const base = breaks ? PLUGINS_WITH_BREAKS : PLUGINS;
  const plugins = useMemo(() => hide ? [...base, remarkHideLinks(new Set(hide.split("\n")))] : base, [base, hide]);
  return <Markdown remarkPlugins={plugins} skipHtml components={markdownComponents}>{children}</Markdown>;
});

/** What may follow a hidden link on its line: closing punctuation and space (not a bracket: its opening half would stay). */
const LINE_REST = /^[\s.,;:!?。，；：！？…]*$/u;
/** Where a bare link stops when CJK text runs into it (GFM's autolinker would carry on through "。下次见"). */
const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/u;
/**
 * Leaves out a bare link (its text is its address) that a card under the
 * message stands for, where it is the only link on its line and ends it:
 * "Here it is: <link>" reads "Here it is", and a link on a line of its own
 * takes the line with it (a list item or quote left empty goes too). A link
 * inside a sentence ("meet at <link> at six", "<a> or <b>") stays, since the
 * sentence would not read without it; so does a link with words of its own.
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
        if (node?.type !== "link" || !urls.has(node.url)) continue;
        const [only] = node.children;
        if (node.children.length !== 1 || only?.type !== "text" || only.value !== node.url) continue;
        let end = i + 1;
        for (let next = list[end]; next?.type === "text" && LINE_REST.test(next.value); next = list[end]) end++;
        const ender = list[end];
        if (ender && ender.type !== "break") continue;
        let start = i;
        while (start > 0 && list[start - 1]?.type !== "break") start--;
        if (list.slice(start, i).some((other) => hasLink(other))) continue;
        list.splice(i, end - i);
        const before = list[i - 1];
        if (before?.type === "text") { dropColon(before); if (!before.value) list.splice(--i, 1); }
        const above = list[i - 1];
        if (above && above.type !== "break") dropColon(above);
        // A line now empty: one of the breaks around it goes too.
        const lineStart = i === 0 || list[i - 1]?.type === "break";
        if (!lineStart) continue;
        if (list[i]?.type === "break") { list.splice(i, 1); continue; }
        if (i > 0 && i === list.length) {
          // It was the last line: the line above now ends the paragraph, its colon pointing at the card.
          list.splice(--i, 1);
          dropColon(list[i - 1]);
        }
      }
    };
    visit(tree);
  };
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
    if (node?.type !== "link") continue;
    const [only] = node.children;
    if (node.children.length !== 1 || only?.type !== "text" || only.value !== node.url) continue;
    const at = node.url.search(CJK);
    if (at <= 0 || !urls.has(node.url.slice(0, at))) continue;
    const url = node.url.slice(0, at);
    const rest = node.url.slice(at);
    list.splice(i, 1, { ...node, url, children: [{ type: "text", value: url }] }, { type: "text", value: rest });
    const after = list[i + 2];
    if (after?.type === "text") { (list[i + 1] as MdText).value += after.value; list.splice(i + 2, 1); }
  }
}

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
