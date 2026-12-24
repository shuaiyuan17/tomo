import type { Nodes } from "mdast";
import { parseMarkdown } from "./markdown-syntax.js";

/** Longer than any quote shows; a whole message can be quoted while its reply is typed. */
const SHOWN = 400;
/** What may end a mark whose own end the cut took. */
const CLOSERS = ["`", "```", "**", "*", "__", "_", "~~", ")", "))"];
/** A table's second row, run into the others: the parser takes no table on one line. */
const TABLE_RULE = /\|(?:\s*:?-{3,}:?\s*\|)+(?:\s*:?-*:?…$)?/;
const FENCE_LANGUAGE = /^[A-Za-z0-9_+#.-]{1,24}\s+(?=\S)/;

/**
 * A quote as the words it reads as: markdown's marks left out, what is in code kept to the letter. Only for
 * showing: findQuoted matches the excerpt as it was sent. The excerpt is one line and may be a cut, so what
 * needs its lines (a fence's language, a table, a heading further on) is told apart here.
 */
export function quoteWords(excerpt: string): string {
  const text = excerpt.length > SHOWN ? `${excerpt.slice(0, SHOWN)}…` : excerpt;
  let source = text, words = read(source);
  // Two at most: a cut inside code inside bold.
  for (let i = 0; i < 2 && text.endsWith("…"); i++) {
    const closed = CLOSERS.map((closer) => source + closer).map((s) => ({ s, words: read(s) })).reduce((a, b) => b.words.length < a.words.length ? b : a);
    if (closed.words.length >= words.length) break;
    ({ s: source, words } = closed);
  }
  return words || excerpt;
}

function read(source: string): string {
  const table = TABLE_RULE.test(source);
  const plain = (text: string) => (table ? text.replace(TABLE_RULE, " ").replaceAll("|", " ") : text).replace(/\s#{2,6}\s+(?=\S)/g, " ");
  const words = (node: Nodes): string => {
    switch (node.type) {
      case "text": return plain(node.value);
      case "inlineCode": {
        const raw = source.slice(node.position!.start.offset, node.position!.end.offset);
        return /^`{3,}\S/.test(raw) ? node.value.replace(FENCE_LANGUAGE, "") : node.value;
      }
      // A fence nothing closes: the whole line is taken for its language and what follows it. A space right after the
      // marks was the line break of a fence that names no language: that first word is code.
      case "code": {
        const named = /^(?:`{3,}|~{3,})\S/.test(source.slice(node.position!.start.offset));
        return named ? node.meta ?? node.lang ?? node.value : [node.lang, node.meta].filter(Boolean).join(" ") || node.value;
      }
      case "image": return node.alt ?? "";
      case "html": return node.value;
      case "list": return node.children.map((item) => {
        const first = item.children[0];
        const number = node.ordered ? source.slice(item.position!.start.offset, first?.position!.start.offset) : "";
        return number + words(item);
      }).join(" ");
      default: return "children" in node ? node.children.map(words).join("") : "";
    }
  };
  return words(parseMarkdown(source)).replace(/\s+/g, " ").trim();
}
