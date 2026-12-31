import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Text } from "../web/src/markdown.js";

const parse = vi.hoisted(() => vi.fn(() => null));
vi.mock("react-markdown", () => ({ default: parse }));

it("skips parsing simple chat lines but still parses possible Markdown and GFM links", () => {
  const render = (children: string) => renderToStaticMarkup(createElement(Text, { children }));
  for (const line of ["你好，世界！", "Hello, world.", "Version 2.0"]) expect(render(line)).toBe(`<p>${line}</p>`);
  expect(parse).not.toHaveBeenCalled();
  for (const line of ["1. item", "Hello WWW.example.com", "    code", "a@b.com", "a\nb", "a &amp; b", "a **b**"]) {
    parse.mockClear();
    render(line);
    expect(parse).toHaveBeenCalledOnce();
  }
});
