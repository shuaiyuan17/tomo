import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Text } from "../web/src/markdown.js";

const render = (text: string, breaks = true) => renderToStaticMarkup(createElement(Text, { breaks, children: text }));

describe("chat message line breaks", () => {
  it("keeps single newlines (a list typed one item per line in iMessage)", () => {
    const html = render("• one\n• two\n• three");
    expect(html.match(/<br\/>/g)).toHaveLength(2);
    expect(html).not.toMatch(/<p>• one • two/);
  });
  it("leaves code blocks and real markdown lists alone", () => {
    expect(render("```\na\nb\n```")).toContain("<code>a\nb\n</code></pre>");
    const list = render("- one\n- two");
    expect(list).toContain("<ul>");
    expect(list).not.toContain("<br/>");
  });
  it("without breaks, markdown joins single newlines as before", () => {
    expect(render("a\nb", false)).not.toContain("<br/>");
  });
  it("parses GFM (tables, strikethrough, task lists, autolinks, footnotes) with and without breaks", () => {
    for (const breaks of [true, false]) {
      const html = render("| a | b |\n|---|---|\n| 1 | 2 |\n\n~~gone~~ www.example.com\n\n- [x] done\n- [ ] todo\n\nNote[^1]\n\n[^1]: The footnote.", breaks);
      expect(html).toContain("<table>");
      expect(html).toContain("<td>2</td>");
      expect(html).toContain("<del>gone</del>");
      expect(html).toContain('<a href="http://www.example.com" target="_blank" rel="noopener noreferrer">www.example.com</a>');
      expect(html).toContain('aria-label="Completed task"');
      expect(html).toContain('aria-label="Incomplete task"');
      expect(html).toContain("The footnote.");
      expect(html).toContain("<sup><span>1</span></sup>");
    }
  });
});

// Emphasis beside CJK text and punctuation, where CommonMark's rules (made for words set apart by spaces) leave the asterisks in view.
describe("emphasis next to CJK text", () => {
  it.each([
    ["**要你做的：**看一眼截图", "<strong>要你做的：</strong>看一眼截图"],
    ["结论是**“先不合并”**这一条", "结论是<strong>“先不合并”</strong>这一条"],
    ["这是*强调（括号）*的字", "这是<em>强调（括号）</em>的字"],
    ["**注意。**下一句", "<strong>注意。</strong>下一句"],
    ["**重要**的事", "<strong>重要</strong>的事"],
    ["**ご注意：**これは", "<strong>ご注意：</strong>これは"],
    ["**이 문장(강조)**은 중요합니다", "<strong>이 문장(강조)</strong>은 중요합니다"],
    ["~~旧的做法。~~新的做法", "<del>旧的做法。</del>新的做法"],
    ["价格~~（原价 100）~~现在 80", "价格<del>（原价 100）</del>现在 80"],
    ["~~이전(구버전)~~을 지웠다", "<del>이전(구버전)</del>을 지웠다"],
  ])("%s", (text, html) => {
    for (const breaks of [true, false]) expect(render(text, breaks)).toBe(`<p>${html}</p>`);
  });
  it("leaves everything else as CommonMark has it", () => {
    expect(render("a **bold** word and *one* more")).toBe("<p>a <strong>bold</strong> word and <em>one</em> more</p>");
    expect(render("2 ** 3 ** 4, 5 * 6 * 7")).toBe("<p>2 ** 3 ** 4, 5 * 6 * 7</p>");
    expect(render("snake_case_name and 中文_下划线_中文")).toBe("<p>snake_case_name and 中文_下划线_中文</p>");
    expect(render("\\*\\*不加粗：\\*\\*文字")).toBe("<p>**不加粗：**文字</p>");
    expect(render("`**代码：**里`")).toBe("<p><code>**代码：**里</code></p>");
    expect(render("**(note):**word")).toBe("<p>**(note):**word</p>");
    expect(render("~~gone~~ and ~one~ too, but not ~~(old):~~word")).toBe("<p><del>gone</del> and <del>one</del> too, but not ~~(old):~~word</p>");
  });
});
