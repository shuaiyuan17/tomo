import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { highlightCode } from "../web/src/highlight.js";
import { CodeBlock } from "../web/src/code-block.js";

/** Motion's resting values (an icon swap, an open disclosure): set through the CSSOM in the browser, which the CSP allows; not a style attribute anyone writes. */
const withoutMotionRest = (markup: string) => markup.replace(/ style="(?:opacity:1;transform:none|height:auto;opacity:1)"/g, "");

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

  it("leaves an opener that never closes as plain text, and goes on with the rest", () => {
    const kinds = (code: string, lang: string) => highlightCode(code, lang)!.filter((t) => t.kind).map((t) => [t.kind, t.text]);
    expect(kinds('/* open\nconst a = "b";', "ts")).toEqual([["kw", "const"], ["str", '"b"']]);
    expect(kinds("<!-- open\n<p>don't</p>", "html")).toEqual([["kw", "<p>"], ["kw", "</p>"]]);
    expect(kinds("<!-- a --!><b>", "html")).toEqual([["com", "<!-- a --!>"], ["kw", "<b>"]]);
    expect(kinds('"open\n"closed" 1', "ts")).toEqual([["str", '"closed"'], ["num", "1"]]);
    expect(kinds("echo ${} ${open $HOME", "sh")).toEqual([["prop", "$HOME"]]);
    expect(kinds('{"a" : "b"}', "json")).toEqual([["prop", '"a" :'], ["str", '"b"']]);
    expect(kinds("a--b c: 1px", "css")).toEqual([["prop", "--b"], ["prop", "c"], ["num", "1px"]]);
    expect(kinds("<a data-x = 'y' z>", "html")).toEqual([["kw", "<a"], ["prop", "data-x"], ["str", "'y'"], ["kw", ">"]]);
  });

  // A block is tokenized again on every update of a streaming reply. Reading the rest of the code
  // once per opener takes 40 ms to 2 s for each of these; read once, a few ms. Judged by how the time
  // grows, not by a budget in ms that a loaded runner overshoots: four times the code takes about four
  // times as long when linear, sixteen when quadratic.
  it.each([
    ["ts", "", "/*a"], ["json", "", "/*a"], ["css", "", "/*a"], ["sql", "", "/*a"], ["html", "", "<!--a"],
    ["ts", '"', '\\"'], ["ts", "'", "\\'"], ["ts", "`", "\\`"], ["json", '"', '\\"'], ["yaml", '"', '\\"'], ["css", '"', '\\"'],
    ["html", '"', '\\"'], ["sh", '"', '\\"'], ["py", '"', '\\"'], ["py", "", '"""a\\'], ["sh", "", "${"], ["css", "", "a"], ["html", "", "a-"],
  ])("is linear in unclosed openers: %s %s%s…", (lang, first, unit) => {
    const sample = (length: number) => (first + unit.repeat(length)).slice(0, length);
    const timed = (code: string) => {
      const start = performance.now();
      expect(highlightCode(code, lang)!.map((t) => t.text).join("") === code).toBe(true);
      return performance.now() - start;
    };
    // The two sizes take turns, after a run of each that is not counted: measured one after the other, the
    // first pays for the compiler warming up and the ratio is of that, not of the code.
    const longCode = sample(40_000), shortCode = sample(10_000);
    timed(longCode); timed(shortCode);
    let long = Infinity, short = Infinity;
    for (let round = 0; round < 15; round++) { long = Math.min(long, timed(longCode)); short = Math.min(short, timed(shortCode)); }
    expect(long / Math.max(short, 0.05), `${short.toFixed(2)} ms, then ${long.toFixed(2)} ms`).toBeLessThan(9);
  });

  it("returns null for unknown languages, empty input, or oversized code blocks", () => {
    expect(highlightCode("hello", undefined)).toBeNull();
    expect(highlightCode("hello", "unknownlang")).toBeNull();
    for (const inherited of ["constructor", "__proto__", "toString", "valueOf"]) expect(highlightCode('"x"', inherited), inherited).toBeNull();
    expect(highlightCode("", "ts")).toBeNull();
    expect(highlightCode("a".repeat(45_000), "ts")).toBeNull();
  });

  it("renders class-based spans with zero inline style attributes (CSP-safe)", () => {
    const html = renderToStaticMarkup(createElement(CodeBlock, { language: "ts", code: 'const x = "ok";', children: createElement("code", null, 'const x = "ok";') }));
    expect(html).toContain('class="tok-kw"');
    expect(html).toContain('class="tok-str"');
    expect(withoutMotionRest(html)).not.toContain("style=");
  });
});
