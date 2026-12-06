/**
 * Lightweight, zero-dependency, CSP-safe syntax tokenizer for fenced code blocks.
 * Emits plain token kinds rendered as CSS classes (`.tok-*` in styles.css) —
 * never inline `style` attributes or injected `<style>` tags.
 */

export type TokenKind = "kw" | "str" | "com" | "num" | "fn" | "type" | "prop" | "add" | "del";
export interface Token { kind?: TokenKind; text: string }

const MAX_HIGHLIGHT_CHARS = 40_000;

type Family = "c" | "py" | "sh" | "json" | "yaml" | "css" | "html" | "sql" | "diff";

const LANG_FAMILY: Record<string, Family> = {
  js: "c", jsx: "c", mjs: "c", cjs: "c", javascript: "c",
  ts: "c", tsx: "c", mts: "c", cts: "c", typescript: "c",
  c: "c", h: "c", cpp: "c", cxx: "c", cc: "c", "c++": "c", hpp: "c",
  cs: "c", csharp: "c", java: "c", kt: "c", kotlin: "c", swift: "c",
  go: "c", golang: "c", rs: "c", rust: "c", dart: "c", php: "c",
  py: "py", python: "py", rb: "py", ruby: "py",
  sh: "sh", bash: "sh", zsh: "sh", shell: "sh", fish: "sh",
  json: "json", jsonc: "json",
  yml: "yaml", yaml: "yaml", toml: "yaml", ini: "yaml",
  css: "css", scss: "css", less: "css",
  html: "html", htm: "html", xml: "html", svg: "html",
  sql: "sql",
  diff: "diff", patch: "diff",
};

const C_KW = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
  "defer", "delete", "do", "else", "enum", "export", "extends", "extern", "false", "finally",
  "fn", "for", "from", "func", "function", "goto", "guard", "if", "impl", "import", "in",
  "instanceof", "interface", "let", "loop", "match", "mod", "mut", "namespace", "new", "nil",
  "null", "of", "override", "package", "private", "protected", "pub", "public", "readonly",
  "return", "self", "static", "struct", "super", "switch", "this", "throw", "throws", "trait",
  "true", "try", "type", "typeof", "undefined", "unsafe", "use", "var", "void", "where",
  "while", "yield",
]);

const PY_KW = new Set([
  "and", "as", "assert", "async", "await", "begin", "break", "class", "continue", "def", "del",
  "do", "elif", "else", "end", "ensure", "except", "false", "finally", "for", "from", "global",
  "if", "import", "in", "is", "lambda", "match", "module", "nil", "none", "nonlocal", "not",
  "or", "pass", "raise", "rescue", "return", "self", "true", "try", "unless", "until", "while",
  "with", "yield",
]);

const SH_KW = new Set([
  "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in",
  "local", "readonly", "return", "set", "shift", "then", "unset", "until", "while",
]);

const SQL_KW = new Set([
  "add", "all", "alter", "and", "as", "asc", "between", "by", "case", "check", "column",
  "commit", "constraint", "create", "default", "delete", "desc", "distinct", "drop", "else",
  "end", "exists", "false", "foreign", "from", "full", "group", "having", "in", "index",
  "inner", "insert", "into", "is", "join", "key", "left", "like", "limit", "not", "null",
  "offset", "on", "or", "order", "outer", "primary", "references", "right", "rollback", "select",
  "set", "table", "then", "true", "union", "unique", "update", "values", "view", "when", "where",
]);

function push(out: Token[], text: string, kind?: TokenKind) {
  if (!text) return;
  const last = out.at(-1);
  if (last && last.kind === kind) last.text += text;
  else out.push(kind ? { kind, text } : { text });
}

/**
 * A token that only counts when its end is there. `body` reads on from the
 * opener to where the token ends or breaks off; `end` must match at that
 * point (`keep`: and is part of the token). `then`: the kind it has instead
 * when that follows (and is included). All the patterns are sticky.
 */
interface Span { kind: TokenKind; body: RegExp; end: RegExp; keep: boolean; then?: { kind: TokenKind; match: RegExp } }

const BLOCK_COMMENT: Span = { kind: "com", body: /[\s\S]*?(?=\*\/|$)/y, end: /\*\//y, keep: true };
const DOUBLE: Span = { kind: "str", body: /(?:\\.|[^"\\\n])*/y, end: /"/y, keep: true };
const SINGLE: Span = { kind: "str", body: /(?:\\.|[^'\\\n])*/y, end: /'/y, keep: true };
const DOUBLE_LINES: Span = { ...DOUBLE, body: /(?:\\.|[^"\\])*/y };
const SINGLE_LINES: Span = { ...SINGLE, body: /(?:\\.|[^'\\])*/y };

/** Each family's spans, by opener; `name`: a word that is a property when `end` follows it. */
const SPANS: Record<Exclude<Family, "diff">, Record<string, Span>> = {
  json: { "/*": BLOCK_COMMENT, '"': { ...DOUBLE, then: { kind: "prop", match: /\s*:/y } } },
  yaml: { '"': DOUBLE },
  css: { "/*": BLOCK_COMMENT, '"': DOUBLE, "'": SINGLE, name: { kind: "prop", body: /[a-z-]*/y, end: /\s*:/y, keep: false } },
  html: { "<!--": { kind: "com", body: /[\s\S]*?(?=--!?>|$)/y, end: /--!?>/y, keep: true }, '"': DOUBLE_LINES, "'": SINGLE_LINES,
    name: { kind: "prop", body: /[\w:-]*/y, end: /\s*=/y, keep: false } },
  sql: { "/*": BLOCK_COMMENT },
  sh: { '"': DOUBLE_LINES, "${": { kind: "prop", body: /[^}]+/y, end: /\}/y, keep: true } },
  py: { '"': DOUBLE, "'": SINGLE },
  c: { "/*": BLOCK_COMMENT, "`": { kind: "str", body: /(?:\\.|[^`\\])*/y, end: /`/y, keep: true }, '"': DOUBLE, "'": SINGLE },
};

/** Where `pattern` (sticky) matches from `at` to, or -1. */
function matchEnd(pattern: RegExp, code: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(code) ? pattern.lastIndex : -1;
}

/**
 * The tokens of `code`: whole matches of `pattern`, and the spans whose
 * opener it captures as `open`. Linear: when a span has no end, every later
 * opener of its kind up to where it broke off has none either, so those are
 * skipped, not read again (a pattern that also held the end would read the
 * rest of the code once per unclosed opener).
 */
function scanCode(code: string, family: Exclude<Family, "diff">, pattern: RegExp, classify: (match: RegExpExecArray) => TokenKind | undefined): Token[] {
  const out: Token[] = [];
  const noEndBefore = new Map<Span, number>();
  let cursor = 0;
  const emit = (from: number, to: number, kind?: TokenKind) => {
    push(out, code.slice(cursor, from));
    push(out, code.slice(from, to), kind);
    cursor = pattern.lastIndex = to;
  };
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    const at = match.index, open = match.groups?.open;
    if (!open) { emit(at, pattern.lastIndex, classify(match)); continue; }
    const span = SPANS[family][open] ?? SPANS[family].name;
    if (at >= (noEndBefore.get(span) ?? 0)) {
      // -1 when the body needs a character and has none (`${}`).
      const stop = matchEnd(span.body, code, at + open.length);
      const end = stop < 0 ? -1 : matchEnd(span.end, code, stop);
      if (end >= 0) {
        const to = span.keep ? end : stop;
        const then = span.then ? matchEnd(span.then.match, code, to) : -1;
        if (span.then && then >= 0) emit(at, then, span.then.kind);
        else emit(at, to, span.kind);
        continue;
      }
      noEndBefore.set(span, stop);
    }
    // Not a token: its first character is plain text.
    pattern.lastIndex = at + 1;
  }
  push(out, code.slice(cursor));
  return out;
}

function tokenizeDiff(code: string): Token[] {
  const out: Token[] = [];
  const lines = code.split("\n");
  lines.forEach((line, i) => {
    const suffix = i < lines.length - 1 ? "\n" : "";
    const kind: TokenKind | undefined = line.startsWith("@@") ? "kw"
      : line.startsWith("+") && !line.startsWith("+++") ? "add"
      : line.startsWith("-") && !line.startsWith("---") ? "del"
      : line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") ? "com"
      : undefined;
    push(out, line + suffix, kind);
  });
  return out;
}

function tokenizeCode(code: string, family: Exclude<Family, "diff">): Token[] {
  if (family === "json") {
    return scanCode(code, family, /(?<open>"|\/\*)|(\/\/[^\n]*)|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g, (m) => {
      if (m[2]) return "com";
      if (m[3]) return "kw";
      return "num";
    });
  }
  if (family === "yaml") {
    return scanCode(code, family, /(?<open>")|(#[^\n]*)|('(?:''|[^'\n])*')|^([ \t]*[\w.-]+)(?=\s*:)|\b(true|false|null|yes|no)\b|\b\d+(?:\.\d+)?\b/gm, (m) => {
      if (m[2]) return "com";
      if (m[3]) return "str";
      if (m[4]) return "prop";
      if (m[5]) return "kw";
      return "num";
    });
  }
  if (family === "css") {
    return scanCode(code, family, /(?<open>["']|\/\*|(?!--[\w-])[a-z-])|(@[\w-]+)|(--[\w-]+)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|ms|s|deg|fr)?\b)/g, (m) => {
      if (m[2]) return "kw";
      if (m[3]) return "prop";
      return "num";
    });
  }
  if (family === "html") {
    return scanCode(code, family, /(?<open><!--|["']|\b[\w:-])|<\/?[\w:-]+|\/?>/g, () => "kw");
  }
  if (family === "sql") {
    return scanCode(code, family, /(?<open>\/\*)|(--[^\n]*)|('(?:''|[^'])*'|"(?:""|[^"])*")|\b\d+(?:\.\d+)?\b|\b([a-zA-Z_]\w*)\b/g, (m) => {
      if (m[2]) return "com";
      if (m[3]) return "str";
      if (m[4]) return SQL_KW.has(m[4].toLowerCase()) ? "kw" : undefined;
      return "num";
    });
  }
  if (family === "sh") {
    return scanCode(code, family, /(?<open>"|\$\{)|(#[^\n]*)|('[^']*')|(\$[a-zA-Z_]\w*|\$[0-9?@#*$!-])|(\s--?[a-zA-Z0-9-]+)|\b\d+(?:\.\d+)?\b|\b([a-zA-Z_]\w*)\b/g, (m) => {
      if (m[2]) return "com";
      if (m[3]) return "str";
      if (m[4]) return "prop";
      if (m[5]) return "type";
      if (m[6]) return SH_KW.has(m[6]) ? "kw" : undefined;
      return "num";
    });
  }
  if (family === "py") {
    return scanCode(code, family, /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?''')|(?<open>["'])|\b0[xXoObB][\da-fA-F_]+\b|\b\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?\b|\b([a-zA-Z_]\w*)(?=\s*\()|\b([a-zA-Z_]\w*)\b/g, (m) => {
      if (m[1]) return "com";
      if (m[2]) return "str";
      if (m[4]) return PY_KW.has(m[4].toLowerCase()) ? "kw" : "fn";
      if (m[5]) {
        const lower = m[5].toLowerCase();
        if (PY_KW.has(lower)) return "kw";
        if (/^[A-Z][a-zA-Z0-9_]*$/.test(m[5]) && m[5].length > 1) return "type";
        return undefined;
      }
      return "num";
    });
  }
  // C-family (TS / JS / Go / Rust / Java / Swift / C / C++ / ...)
  return scanCode(code, family, /(?<open>["'`]|\/\*)|(\/\/[^\n]*)|\b0[xXoObB][\da-fA-F_]+n?\b|\b\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?n?\b|\b([a-zA-Z_$][\w$]*)(?=\s*\()|\b([a-zA-Z_$][\w$]*)\b/g, (m) => {
    if (m[2]) return "com";
    if (m[3]) return C_KW.has(m[3]) ? "kw" : "fn";
    if (m[4]) {
      if (C_KW.has(m[4])) return "kw";
      if (/^[A-Z][a-zA-Z0-9_]*$/.test(m[4]) && m[4].length > 1) return "type";
      return undefined;
    }
    return "num";
  });
}

/** Tokenizes `code` for `language`, or returns null when unsupported or over the size cap. */
export function highlightCode(code: string, language?: string): Token[] | null {
  if (!language || !code || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const name = language.toLowerCase();
  // Own keys only: a fence can be named "constructor" or "__proto__".
  if (!Object.hasOwn(LANG_FAMILY, name)) return null;
  const family = LANG_FAMILY[name];
  return family === "diff" ? tokenizeDiff(code) : tokenizeCode(code, family);
}
