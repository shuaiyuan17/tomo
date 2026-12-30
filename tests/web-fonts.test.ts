import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordedMessage } from "../web/src/conversation-rows.js";
import type { HistoryMessage } from "../src/web/protocol.js";

const css = readFileSync(resolve(import.meta.dirname, "../web/src/styles.css"), "utf8");
const varValue = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(css)?.[1] ?? "";

describe("web fonts", () => {
  it("self-hosts Source Serif 4 400/600, upright and italic, Latin only, with its OFL licence", () => {
    const faces = (css.match(/@font-face\s*{[^}]+}/g) ?? []).filter((f) => f.includes('"Source Serif 4";'));
    // Upright and true italic (an emphasis in a reply is drawn, not slanted by the browser).
    expect(faces).toHaveLength(4);
    for (const [weight, style] of [["400", "normal"], ["600", "normal"], ["400", "italic"], ["600", "italic"]]) {
      const face = faces.find((f) => f.includes(`font-weight: ${weight}`) && f.includes(`font-style: ${style}`))!;
      expect(face).toContain(`./fonts/source-serif-4-latin-${weight}-${style}.woff2`);
      // CJK never reaches the serif: no range covers U+4E00–9FFF or U+3000–303F / U+FF00–FFEF punctuation.
      const range = /unicode-range:([^;]+);/.exec(face)![1];
      for (const part of range.split(",").map((p) => p.trim())) {
        const [lo, hi = lo] = part.replace("U+", "").split("-").map((h) => parseInt(h, 16));
        for (const cjk of [0x4e00, 0x9fff, 0x3001, 0xff0c]) expect(cjk >= lo && cjk <= hi).toBe(false);
      }
      const file = resolve(import.meta.dirname, `../web/src/fonts/source-serif-4-latin-${weight}-${style}.woff2`);
      expect(statSync(file).size).toBeLessThan(32 * 1024);
    }
    expect(readFileSync(resolve(import.meta.dirname, "../web/src/fonts/OFL.txt"), "utf8")).toContain("SIL Open Font License");
    expect(existsSync(resolve(import.meta.dirname, "../web/public/THIRD_PARTY_LICENSES.txt"))).toBe(true);
  });

  it("serif and sans stacks fall back to PingFang SC for Chinese, never to a system serif", () => {
    const serif = varValue("--font-serif");
    expect(serif.startsWith('"Source Serif 4", "Source Serif 4 Fallback", "PingFang SC"')).toBe(true);
    expect(serif.trim().endsWith("sans-serif")).toBe(true);
    expect(serif).not.toMatch(/Georgia|Times|Songti|(^|,\s*)serif\s*$/);
    expect(varValue("--font-sans")).toContain('"PingFang SC"');
  });

  it("until the serif has loaded, a system one stands in at its width, for Latin only", () => {
    const faces = (css.match(/@font-face\s*{[^}]+}/g) ?? []);
    const standIns = faces.filter((f) => f.includes('"Source Serif 4 Fallback";'));
    expect(standIns).toHaveLength(4);
    const range = (face: string) => /unicode-range:([^;]+);/.exec(face)![1];
    for (const face of standIns) {
      expect(face).toMatch(/src: local\("Georgia[^;]*;/);
      expect(face).toMatch(/size-adjust: \d+\.\d+%; ascent-override: \d+\.\d+%; descent-override: \d+\.\d+%/);
      expect(range(face)).toBe(range(faces[0]!));
    }
  });

  it("code falls back to Menlo before the browser's own monospace, which is Courier in Chrome on a Mac", () => {
    const mono = varValue("--font-mono").split(",").map((name) => name.trim());
    expect(mono[0]).toBe("ui-monospace");
    expect(mono).toContain("Menlo");
    expect(mono.at(-1)).toBe("monospace");
  });

  it("Tomo's replies use the serif reading style; user messages do not", () => {
    const noop = () => {};
    const actions = { startReply: noop, react: noop, resend: noop, dismiss: noop, confirmDismiss: noop, showMessage: noop, choose: async () => {} };
    const row = (role: "user" | "assistant") => {
      const message: HistoryMessage = { id: role, role, content: "hello", channel: "web", timestamp: 0 };
      const html = renderToStaticMarkup(createElement(RecordedMessage, { message, parsed: { body: "hello" }, reactions: [], showTime: true, showChannel: true,
        pilled: false, flash: false, confirming: false, receipts: false, agent: "Tomo", group: false, writable: true, live: false, sessionId: "s", actions }));
      return /<div[^>]* class="([^"]*\bmarkdown\b[^"]*)"/.exec(html)?.[1].split(/\s+/) ?? [];
    };
    expect(row("assistant")).toContain("reading");
    expect(row("user")).toContain("markdown");
    expect(row("user")).not.toContain("reading");
    expect(css).toMatch(/\.reading\s*{[^}]*font-serif/);
  });
});
