// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SubsessionCard } from "../web/src/tasks-panel.js";
import { RowCard } from "../web/src/row-card.js";
import { renderToStaticMarkup } from "react-dom/server";
import { formatDate } from "../web/src/i18n/format.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebSubsession } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// How long ago a sub-session last did something, at the end of its title's first line.
let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { act(() => root.unmount()); host.remove(); await i18n.changeLanguage("en"); });
const MINUTE = 60_000;
const show = (minutesAgo: number, over: Partial<WebSubsession> = {}) => {
  // A few seconds over: the page's shared clock may be up to a second behind.
  const at = Date.now() - minutesAgo * MINUTE - 5_000;
  act(() => root.render(<SubsessionCard onOpen={() => {}} task={{ id: "s3", title: "Ship it", status: "finished", working: false, createdAt: 1, lastActivityAt: at, activeMs: 0, revision: 1, writable: true, ...over }} />));
  const time = host.querySelector<HTMLElement>("[data-row-last-active]")!;
  return { text: time.textContent, label: time.getAttribute("aria-label"), title: time.hasAttribute("title"), at, when: formatDate(at, { dateStyle: "medium", timeStyle: "short" }) };
};

it("is short on the row, and the whole date and time for a screen reader, and on the time in the row's card", () => {
  expect([0, 11, 3 * 60, 26 * 60, 15 * 24 * 60].map((ago) => show(ago).text)).toEqual(["now", "11m", "3h", "1d", "2w"]);
  const shown = show(26 * 60);
  expect(shown.label).toBe(`Last active ${shown.when}`);
  expect(shown.title).toBe(false);
  expect(renderToStaticMarkup(<RowCard tone="" task={{ id: "s3", title: "Ship it", status: "finished", working: false, createdAt: 1, lastActivityAt: shown.at, activeMs: 0, revision: 1, writable: true }} />)).toContain(`title="${shown.when}"`);
  // A clock behind the daemon's is no time ahead.
  expect(show(-5).text).toBe("now");
});

it("a task at work is active now, however long ago its state last changed; one that waits is not", () => {
  expect(show(25, { status: "active", working: true })).toMatchObject({ text: "now", label: "Active now" });
  expect(show(25, { status: "active", working: false }).text).toBe("25m");
  expect(show(25, { status: "waiting", waitingOn: "external", background: true }).text).toBe("25m");
});

it("reads in Chinese too", async () => {
  await i18n.changeLanguage("zh-Hans");
  expect([0, 11, 3 * 60, 26 * 60, 15 * 24 * 60].map((ago) => show(ago).text)).toEqual(["刚刚", "11分钟", "3小时", "1天", "2周"]);
});
