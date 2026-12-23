// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

/** The overview and the files in `files` answer at once; every other read stays pending (the crumbs do not wait on them). */
const files = new Map<string, unknown>();
const overview = { you: {}, people: [], groups: [{ dir: "g1", title: "Book club" }], topics: [], folders: [], journals: [],
  other: { files: 0, folders: [], archived: 0 }, truncated: false, missing: false };
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => {
    if (/\/memory\/overview/.test(path)) return Promise.resolve(overview);
    const file = files.get(decodeURIComponent(/\/memory\/file\?path=(.*)$/.exec(path)?.[1] ?? ""));
    return file ? Promise.resolve(file) : new Promise(() => {});
  },
}));
const { Study } = await import("../web/src/study.js");
const { i18n } = await import("../web/src/i18n/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  files.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const show = (focus: string) => act(async () => root.render(createElement(Study, { page: "memory", onPage: () => {}, reload: 0, mutator: {} as never, focus })));
/** Each crumb as "label" (where the page is, or not a link), "label →" (a link), and "mono" when set in mono. */
const crumbs = () => [...host.querySelectorAll("nav > span")].map((span) => {
  const item = span.querySelector("button, span:not([aria-hidden])")!;
  return `${item.textContent}${item.tagName === "BUTTON" ? " →" : ""}${item.className.includes("font-mono") ? " mono" : ""}`;
});

describe("Memory's crumbs", () => {
  it("a section, the tree and the checks: home, then where the page is", async () => {
    await show("~people");
    expect(crumbs()).toEqual(["Memory →", "People"]);
    await show("~tree");
    expect(crumbs()).toEqual(["Memory →", "All files"]);
    await show("~checks");
    expect(crumbs()).toEqual(["Memory →", i18n.t("study:memory.loop.findings")]);
  });

  it("a folder: its section (a link only for folders and groups), then its path in mono; a group's folder by the group's name", async () => {
    await show("~dnotes/trips/");
    expect(crumbs()).toEqual(["Memory →", "Folders →", "notes/trips/ mono"]);
    await show("~djournal/2026/");
    expect(crumbs()).toEqual(["Memory →", i18n.t("study:memory.section.journals"), "journal/2026/ mono"]);
    await show("~dgroups/g1/");
    expect(crumbs()).toEqual(["Memory →", "Groups →", "Book club mono"]);
    await show("~dgroups/g9/");
    expect(crumbs()).toEqual(["Memory →", "Groups →", "groups/g9 mono"]);
  });

  it("a file: its section (by the server's category once it has loaded, else by its path), its folder when it lists one, then its name", async () => {
    const file = (path: string, category?: string) => files.set(path, { path, content: "x", modifiedAt: 1, hiddenLines: 0, ...(category ? { category } : {}) });
    file("notes.md", "topic");
    await show("notes.md");
    expect(crumbs()).toEqual(["Memory →", "Topics →", "notes.md mono"]);
    file("notes/trips/rome.md", "folder");
    await show("notes/trips/rome.md");
    expect(crumbs()).toEqual(["Memory →", "Folders →", "notes/trips/ → mono", "rome.md mono"]);
    file("groups/g1/plan.md", "group");
    await show("groups/g1/plan.md");
    expect(crumbs()).toEqual(["Memory →", "Groups →", "Book club → mono", "plan.md mono"]);
    file("journal/2026/may.md", "journal");
    await show("journal/2026/may.md");
    expect(crumbs()).toEqual(["Memory →", `${i18n.t("study:memory.section.journals")} →`, "may.md mono"]);
    file("misc.md", "archive");
    await show("misc.md");
    expect(crumbs()).toEqual(["Memory →", `${i18n.t("study:memory.section.other")} →`, "misc.md mono"]);
    file("loose.md");
    await show("loose.md");
    expect(crumbs()).toEqual(["Memory →", `${i18n.t("study:memory.section.other")} →`, "loose.md mono"]);
    await show("journal/2025/june.md");
    expect(crumbs()).toEqual(["Memory →", `${i18n.t("study:memory.section.journals")} →`, "june.md mono"]);
  });
});
