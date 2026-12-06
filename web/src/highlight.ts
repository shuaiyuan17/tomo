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

function scanRegex(code: string, pattern: RegExp, classify: (match: RegExpExecArray) => TokenKind | undefined): Token[] {
  const out: Token[] = [];
  let cursor = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    if (match.index > cursor) push(out, code.slice(cursor, match.index));
    push(out, match[0], classify(match));
    cursor = match.index + match[0].length;
    if (match[0].length === 0) pattern.lastIndex++;
  }
  if (cursor < code.length) push(out, code.slice(cursor));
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
    return scanRegex(code, /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g, (m) => {
      if (m[1]) return "com";
      if (m[2]) return m[3] ? "prop" : "str";
      if (m[4]) return "kw";
      return "num";
    });
  }
  if (family === "yaml") {
    return scanRegex(code, /(#[^\n]*)|("(?:\\.|[^"\\\n])*"|'(?:''|[^'\n])*')|^([ \t]*[\w.-]+)(?=\s*:)|\b(true|false|null|yes|no)\b|\b\d+(?:\.\d+)?\b/gm, (m) => {
      if (m[1]) return "com";
      if (m[2]) return "str";
      if (m[3]) return "prop";
      if (m[4]) return "kw";
      return "num";
    });
  }
  if (family === "css") {
    return scanRegex(code, /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(@[\w-]+)|(--[\w-]+)|([a-z-]+)(?=\s*:)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|ms|s|deg|fr)?\b)/g, (m) => {
      if (m[1]) return "com";
      if (m[2]) return "str";
      if (m[3]) return "kw";
      if (m[4] || m[5]) return "prop";
      return "num";
    });
  }
  if (family === "html") {
    return scanRegex(code, /(<!--[\s\S]*?-->)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(<\/?[\w:-]+|\/?>)|(\b[\w:-]+)(?=\s*=)/g, (m) => {
      if (m[1]) return "com";
      if (m[2]) return "str";
      if (m[3]) return "kw";
      return "prop";
    });
  }
  if (family === "sql") {
    return scanRegex(code, /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*'|"(?:""|[^"])*")|\b\d+(?:\.\d+)?\b|\b([a-zA-Z_]\w*)\b/g, (m) => {
      if (m[1]) return "com";
      if (m[2]) return "str";
      if (m[3]) return SQL_KW.has(m[3].toLowerCase()) ? "kw" : undefined;
      return "num";
    });
  }
  if (family === "sh") {
    return scanRegex(code, /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(\$\{[^}]+\}|\$[a-zA-Z_]\w*|\$[0-9?@#*$!-])|(\s--?[a-zA-Z0-9-]+)|\b\d+(?:\.\d+)?\b|\b([a-zA-Z_]\w*)\b/g, (m) => {
      if (m[1]) return "com";
      if (m[2]) return "str";
      if (m[3]) return "prop";
      if (m[4]) return "type";
      if (m[5]) return SH_KW.has(m[5]) ? "kw" : undefined;
      return "num";
    });
  }
  if (family === "py") {
    return scanRegex(code, /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\b0[xXoObB][\da-fA-F_]+\b|\b\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?\b|\b([a-zA-Z_]\w*)(?=\s*\()|\b([a-zA-Z_]\w*)\b/g, (m) => {
      if (m[1]) return "com";
      if (m[2]) return "str";
      if (m[3]) return PY_KW.has(m[3].toLowerCase()) ? "kw" : "fn";
      if (m[4]) {
        const lower = m[4].toLowerCase();
        if (PY_KW.has(lower)) return "kw";
        if (/^[A-Z][a-zA-Z0-9_]*$/.test(m[4]) && m[4].length > 1) return "type";
        return undefined;
      }
      return "num";
    });
  }
  // C-family (TS / JS / Go / Rust / Java / Swift / C / C++ / ...)
  return scanRegex(code, /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\b0[xXoObB][\da-fA-F_]+n?\b|\b\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?n?\b|\b([a-zA-Z_$][\w$]*)(?=\s*\()|\b([a-zA-Z_$][\w$]*)\b/g, (m) => {
    if (m[1]) return "com";
    if (m[2]) return "str";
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
  const family = LANG_FAMILY[language.toLowerCase()];
  if (!family) return null;
  return family === "diff" ? tokenizeDiff(code) : tokenizeCode(code, family);
}
