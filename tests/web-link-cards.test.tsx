import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Text } from "../web/src/markdown.js";
import { ask, cardLinks, forgetLinkAnswers, LinkCards, LinkCardsEnabled, linkAnswer, messageLinks, useHiddenLinks } from "../web/src/link-cards.js";

const SONG = "https://music.apple.com/us/album/x/1627614510?i=1627614526";
const MAP = "https://maps.apple.com/?q=Park&ll=37.7,-122.4";

describe("which links of a message get a card", () => {
  it("finds bare links and link targets, once each, never in code, without trailing punctuation", () => {
    expect(messageLinks(`see ${SONG}, and [the map](${MAP}). \`https://code.test/\`\n\`\`\`\nhttps://block.test/\n\`\`\`\n<https://angle.test/x> ${SONG}`))
      .toEqual([SONG, MAP, "https://angle.test/x"]);
    expect(messageLinks(`去这里：${MAP}。`)).toEqual([MAP]);
    // CJK text straight after a link is not part of it.
    expect(messageLinks(`看这个：${SONG}。下次见`)).toEqual([SONG]);
    expect(messageLinks(`${SONG}下次见`)).toEqual([SONG]);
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
    expect(render(`**Here:** ${SONG}`, [SONG])).toBe("<p><strong>Here</strong></p>");
    expect(render(`看这个 ${SONG}。`, [SONG])).toBe("<p>看这个</p>");
  });
  it("takes a list item or quote it empties with it", () => {
    const B = "https://maps.apple.com/?q=B&ll=1,2";
    expect(render(`Songs:\n\n1. ${SONG}\n2. ${B}`, [SONG, B])).toBe("<p>Songs</p>");
    expect(render(`- ${SONG}\n- milk`, [SONG])).toBe("<ul>\n<li>milk</li>\n</ul>");
    expect(render(`> ${SONG}`, [SONG])).toBe("");
  });
  it("keeps CJK words that run into it, and a sentence it is not alone on", () => {
    const B = "https://maps.apple.com/?q=B&ll=1,2";
    const cjk = render(`看这个：${SONG}。下次见`, [SONG]);
    expect(cjk).toContain("。下次见");
    expect(cjk).toContain(`href="${SONG}"`);
    const two = render(`Listen to ${SONG} or ${B}`, [SONG, B]);
    expect(two).toContain(`href="${SONG}"`);
    expect(two).toContain(`href="${B.replaceAll("&", "&amp;")}"`);
    expect(render(`Here (${SONG})`, [SONG])).toContain(`href="${SONG}"`);
  });
  it("stays inside a sentence, with words of its own, and when no card stands for it", () => {
    expect(render(`meet at ${MAP} at six`, [MAP])).toContain(`href="${MAP.replaceAll("&", "&amp;")}"`);
    expect(render(`[the park](${MAP})`, [MAP])).toContain(">the park</a>");
    expect(render(`Here it is: ${SONG}`, [])).toContain(`href="${SONG}"`);
    expect(render(`Here it is: ${SONG}`)).toContain(`href="${SONG}"`);
  });
});

describe("the page's answers", () => {
  afterEach(() => { vi.unstubAllGlobals(); forgetLinkAnswers(); });
  const serve = (answers: Array<() => Response>) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { asked.push(url); return answers.shift()!(); });
    return asked;
  };
  const json = (value: unknown) => () => new Response(JSON.stringify(value), { status: 200 });
  const down = () => new Response("{}", { status: 502 });

  it("asks again after a failed request, but keeps the server's own \"nothing to show\"", async () => {
    const asked = serve([down, json({ kind: "page", url: "https://a.test/", title: "A" }), json(null)]);
    await ask("s1", "https://a.test/", 0);
    expect(linkAnswer("https://a.test/")).toMatchObject({ state: "none" });
    await ask("s1", "https://a.test/");
    expect(asked).toHaveLength(1);
    await ask("s1", "https://a.test/", Date.now() + 31_000);
    expect(linkAnswer("https://a.test/")).toMatchObject({ state: "shown" });
    await ask("s1", "https://b.test/");
    await ask("s1", "https://b.test/", Date.now() + 31_000);
    expect(asked).toHaveLength(3);
  });

  it("shows a link with nothing to show as a plain card of the same size, its address in full", async () => {
    serve([json(null)]);
    await ask("s1", "https://a.test/post", 0);
    const html = renderToStaticMarkup(createElement(LinkCardsEnabled.Provider, { value: { sessionId: "s1" } }, createElement(LinkCards, { text: "read https://a.test/post" })));
    expect(html).toContain('data-link-card="plain"');
    expect(html).toContain("h-[88px]");
    expect(html).toContain('href="https://a.test/post"');
    expect(html).toContain(">https://a.test/post</span>");
    expect(html).not.toContain("<svg");
  });

  it("a page's card is one block with no edge; without a picture there is no empty place for one", async () => {
    const card = async (url: string, image?: string) => {
      serve([json({ kind: "page", url, title: "A post", ...(image ? { image } : {}) })]);
      await ask("s1", url, 0);
      return renderToStaticMarkup(createElement(LinkCardsEnabled.Provider, { value: { sessionId: "s1" } }, createElement(LinkCards, { text: `read ${url}` })));
    };
    const bare = await card("https://a.test/bare"), pictured = await card("https://a.test/pictured", "/api/v1/link-assets/x");
    expect(bare).toContain("A post");
    expect(bare).not.toContain("aspect-square");
    expect(pictured).toContain("aspect-square");
    for (const html of [bare, pictured]) expect(html).not.toMatch(/[" ](?:border(?:-[rb])?|shadow-[^ "]+)[" ]/);
  });

  it("leaves the same links out of the text whatever the answers", async () => {
    const Hidden = ({ text }: { text: string }) => createElement("i", null, useHiddenLinks(text) ?? "");
    const hidden = () => renderToStaticMarkup(createElement(LinkCardsEnabled.Provider, { value: { sessionId: "s1" } }, createElement(Hidden, { text: `see ${SONG}` })));
    const before = hidden();
    serve([json(null)]);
    await ask("s1", SONG, 0);
    expect(hidden()).toBe(before);
    expect(before).toContain(SONG);
  });
});
