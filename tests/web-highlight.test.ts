import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { highlightCode } from "../web/src/highlight.js";
import { CodeBlock } from "../web/src/code-block.js";

describe("highlightCode", () => {
  it("tokenizes TypeScript keywords, strings, comments, numbers, functions, and types losslessly", () => {
    const code = 'const n: User = load("hi", 42); // note';
    const tokens = highlightCode(code, "ts");
    expect(tokens).not.toBeNull();
    expect(tokens!.map((t) => t.text).join("")).toBe(code);
    expect(tokens).toEqual(expect.arrayContaining([
      { kind: "kw", text: "const" },
      { kind: "type", text: "User" },
      { kind: "fn", text: "load" },
      { kind: "str", text: '"hi"' },
      { kind: "num", text: "42" },
      { kind: "com", text: "// note" },
    ]));
  });

  it("tokenizes JSON, shell, Python, SQL, and diff without losing characters", () => {
    for (const [lang, sample] of [
      ["json", '{"ok": true, "n": 3}'],
      ["bash", 'export FOO="bar" # comment\necho $FOO --verbose'],
      ["python", 'def greet(name):\n    return f"hi" # ok'],
      ["sql", "SELECT id FROM users WHERE active = 1; -- list"],
      ["diff", "@@ -1,2 +1,2 @@\n-old\n+new\n same"],
    ] as const) {
      const tokens = highlightCode(sample, lang);
      expect(tokens, lang).not.toBeNull();
      expect(tokens!.map((t) => t.text).join("")).toBe(sample);
    }
  });

  it("returns null for unknown languages, empty input, or oversized code blocks", () => {
    expect(highlightCode("hello", undefined)).toBeNull();
    expect(highlightCode("hello", "unknownlang")).toBeNull();
    expect(highlightCode("", "ts")).toBeNull();
    expect(highlightCode("a".repeat(45_000), "ts")).toBeNull();
  });

  it("renders class-based spans with zero inline style attributes (CSP-safe)", () => {
    const html = renderToStaticMarkup(createElement(CodeBlock, { language: "ts", code: 'const x = "ok";' }, createElement("code", null, 'const x = "ok";')));
    expect(html).toContain('class="tok-kw"');
    expect(html).toContain('class="tok-str"');
    expect(html).not.toContain("style=");
  });
});
