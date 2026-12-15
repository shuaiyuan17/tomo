import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryText, type MemoryLineMark } from "../web/src/markdown.js";

// The memory loop's line marks in the reader: a tint class on the block that
// holds the line and a small label at its end; never a side bar (CSS) and
// never on a line the marks do not name.
const render = (text: string, lines: MemoryLineMark[], offset = 0) => renderToStaticMarkup(createElement(MemoryText, { lines, offset, children: text }));

describe("MemoryText line marks", () => {
  it("marks the list item holding a changed line, with its label and note, counting the frontmatter's lines", () => {
    // The file's lines 4 and 5 are the body's 1 and 2 (three lines of frontmatter before).
    const html = render("- kept\n- new one\n- other", [{ from: 5, to: 5, kind: "changed", label: "Changed", note: "10:32 · conversation" }], 3);
    expect(html).toContain('<li class="memory-line memory-line-changed">new one<span class="memory-line-badge memory-line-badge-changed">Changed</span><span class="memory-line-note">10:32 · conversation</span></li>');
    expect(html.match(/memory-line /g)).toHaveLength(1);
  });

  it("a finding's lines take the check tint over a change, and carry the finding's id", () => {
    const html = render("Para one\n\n## Head", [
      { from: 1, to: 1, kind: "changed", label: "Changed" },
      { from: 1, to: 1, kind: "check", label: "Check · time", checkId: 7 },
    ]);
    expect(html).toMatch(/<p class="memory-line memory-line-check" data-memory-checks="7">Para one<span class="memory-line-badge memory-line-badge-changed">Changed<\/span><span class="memory-line-badge memory-line-badge-check">Check · time<\/span><\/p>/);
    expect(html).toContain("<h2>Head</h2>");
  });

  it("marks a nested item, not its parent", () => {
    const html = render("- parent\n  - child", [{ from: 2, to: 2, kind: "changed", label: "Changed" }]);
    expect(html).toContain('<li class="memory-line memory-line-changed">child');
    expect(html).not.toMatch(/<li class="memory-line[^"]*"><p>parent|<li class="memory-line[^"]*">parent/);
  });

  it("without marks renders as before", () => {
    expect(render("- a", [])).toBe(renderToStaticMarkup(createElement(MemoryText, { children: "- a" })));
  });
});
