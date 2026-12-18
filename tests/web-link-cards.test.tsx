import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Text } from "../web/src/markdown.js";
import { cardLinks, messageLinks } from "../web/src/link-cards.js";

const SONG = "https://music.apple.com/us/album/x/1627614510?i=1627614526";
const MAP = "https://maps.apple.com/?q=Park&ll=37.7,-122.4";

describe("which links of a message get a card", () => {
  it("finds bare links and link targets, once each, never in code, without trailing punctuation", () => {
    expect(messageLinks(`see ${SONG}, and [the map](${MAP}). \`https://code.test/\`\n\`\`\`\nhttps://block.test/\n\`\`\`\n<https://angle.test/x> ${SONG}`))
      .toEqual([SONG, MAP, "https://angle.test/x"]);
    expect(messageLinks(`去这里：${MAP}。`)).toEqual([MAP]);
    expect(messageLinks("not javascript:alert(1) or ftp://x.test/")).toEqual([]);
    expect(messageLinks("![remote](https://example.invalid/image.png)")).toEqual([]);
  });
  it("cards every music and map link (up to three), and a page only when it is the message's one link", () => {
    expect(cardLinks(`${SONG} ${MAP}`).map((l) => l.url)).toEqual([SONG, MAP]);
    expect(cardLinks(`${SONG} https://a.test/ https://b.test/`).map((l) => l.url)).toEqual([SONG]);
    expect(cardLinks("read https://a.test/post").map((l) => l.kind.kind)).toEqual(["page"]);
    expect(cardLinks("sources: https://a.test/ https://b.test/")).toEqual([]);
    expect(cardLinks([1, 2, 3, 4].map((n) => `https://maps.apple.com/?q=P${n}&ll=1,${n}`).join(" "))).toHaveLength(3);
  });
});

const render = (text: string, hide?: string[]) => renderToStaticMarkup(createElement(Text, { breaks: true, hide: hide?.join("\n"), children: text }));

describe("a link its card stands for", () => {
  it("leaves the text where it ends a line, with the colon that led to it", () => {
    expect(render(`Here it is: ${SONG}`, [SONG])).toBe("<p>Here it is</p>");
    expect(render(`整张 EP 在这：${SONG}\n顺手推荐一个`, [SONG])).toBe("<p>整张 EP 在这<br/>\n顺手推荐一个</p>");
    expect(render(`周六在这碰头：\n${MAP}`, [MAP])).toBe("<p>周六在这碰头</p>");
    expect(render(`${MAP}\nsee you`, [MAP])).toBe("<p>see you</p>");
    expect(render(MAP, [MAP])).toBe("");
    expect(render(`look ${MAP}.`, [MAP])).toBe("<p>look</p>");
  });
  it("stays inside a sentence, with words of its own, and when no card stands for it", () => {
    expect(render(`meet at ${MAP} at six`, [MAP])).toContain(`href="${MAP.replace("&", "&amp;")}"`);
    expect(render(`[the park](${MAP})`, [MAP])).toContain(">the park</a>");
    expect(render(`Here it is: ${SONG}`, [])).toContain(`href="${SONG}"`);
    expect(render(`Here it is: ${SONG}`)).toContain(`href="${SONG}"`);
  });
});
