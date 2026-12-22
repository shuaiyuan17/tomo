import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SPACE_ICON_NAMES } from "../src/spaces/limits.js";
import { SpaceIcon } from "../web/src/space-icon.js";

const drawn = (icon?: string) => renderToStaticMarkup(<SpaceIcon icon={icon} />);

it("draws each named icon as its own line icon, an emoji as itself, and anything else as the default", () => {
  const fallback = drawn();
  expect(fallback).toContain("<svg");
  const lines = SPACE_ICON_NAMES.map(drawn);
  for (const line of lines) expect(line).toMatch(/^<svg[^>]*stroke-width="1.75"/);
  expect(new Set([...lines, fallback]).size).toBe(SPACE_ICON_NAMES.length + 1);
  expect(drawn("\u{1F9EA}")).toContain("\u{1F9EA}</span>");
  for (const unknown of ["from-a-later-version", "ab", "", "toString"]) expect(drawn(unknown)).toBe(fallback);
});
