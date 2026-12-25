// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebSkillsView } from "../src/web/protocol.js";

/** The Study's Skills page: read-only, the owner's own skills first, the source said in words, and how to add one. */
const answers = new Map<string, unknown>();
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => Promise.resolve(answers.get(path)),
}));
const { Study } = await import("../web/src/study.js");
const { STUDY_PAGES, viewFromHash } = await import("../web/src/study-data.js");
const { i18n } = await import("../web/src/i18n/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  answers.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

let reload = 0;
const show = async (view: WebSkillsView) => {
  answers.set("/skills", view);
  reload++;
  await act(async () => root.render(createElement(Study, { page: "skills", onPage: () => {}, reload, mutator: {} as never })));
};
const cards = () => [...host.querySelectorAll("[data-skills-group]")].flatMap((group) => [...group.querySelectorAll("li")].map((li) => ({
  group: group.querySelector("h2")!.parentElement!.textContent, title: li.querySelector("[data-skill-name]")!.textContent, text: li.querySelector("[data-skill-text]")!.textContent })));
/** The reading dialog is rendered beside the page, in the body. */
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

describe("the Skills page", () => {
  it("is a Study page with its own link", () => {
    expect(STUDY_PAGES).toContain("skills");
    expect(viewFromHash("#study/skills")).toBe("skills");
  });

  it("lists the live session's skills: yours, then built in, then each plugin's", async () => {
    await show({ source: "live", noLive: null, truncated: false, folder: "~/.tomo/workspace/.claude/skills/", skills: [
      { name: "demo-plugin:plug-skill", description: "From a plugin.", plugin: "demo-plugin" },
      { name: "tomo-system", description: "Check system status.", plugin: null },
      { name: "weekly-review", description: "", plugin: null },
    ] });
    expect(cards()).toEqual([
      { group: "Yours1", title: "weekly-review", text: "No description." },
      { group: "Built in1", title: "tomo-system", text: "Check system status." },
      { group: "From plugin demo-plugin1", title: "plug-skill", text: "From a plugin." },
    ]);
    expect(host.querySelector("[data-skills-source]")!.textContent).toBe("The skills your conversation's live session has loaded.");
    expect(host.textContent).toContain("~/.tomo/workspace/.claude/skills/");
  });

  it("groups many skills by where they come from, and a row opens the whole description", async () => {
    const long = "Walk through the week. ".repeat(10).trim();
    await show({ source: "live", noLive: null, truncated: false, folder: null, skills: [
      { name: "zeta:b", description: "z", plugin: "zeta" }, { name: "alpha:a", description: "a", plugin: "alpha" }, { name: "zeta:a", description: "z", plugin: "zeta" },
      { name: "notes", description: long, plugin: null }, { name: "budget", description: "b", plugin: null }, { name: "tomo-lcm", description: "l", plugin: null } ] });
    expect([...host.querySelectorAll("[data-skills-group]")].map((g) => [g.getAttribute("data-skills-group"), g.querySelectorAll("li").length]))
      .toEqual([["own", 2], ["built-in", 1], ["plugin:alpha", 1], ["plugin:zeta", 2]]);
    expect(cards().map((c) => c.title)).toEqual(["budget", "notes", "tomo-lcm", "a", "a", "b"]);
    // In the list a description is cut to two lines, every row the same height; the row opens all of it.
    const row = host.querySelector<HTMLButtonElement>('[data-skill="notes"]')!;
    expect(row.querySelector("[data-skill-text]")!.className).toContain("line-clamp-2");
    expect(row.getAttribute("aria-haspopup")).toBe("dialog");
    expect(dialog()).toBeNull();
    await act(async () => row.click());
    expect(dialog()!.querySelector("h2")!.textContent).toBe("notes");
    expect(dialog()!.textContent).toContain(long);
    expect(dialog()!.textContent).toContain("Yours");
    expect(dialog()!.querySelector("[data-skill-dialog] p:last-child")!.className).not.toContain("line-clamp");
    // A plugin's skill says which plugin brought it.
    await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-skill="alpha:a"]')!.click());
    expect(dialog()!.textContent).toContain("From plugin alpha");
    await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
  });

  it("says when the list comes from the folder, and when the folder cannot be read", async () => {
    await show({ source: "disk", noLive: "no-session", truncated: false, folder: "~/.tomo/workspace/.claude/skills/", skills: [{ name: "tomo-system", description: "x", plugin: null }] });
    expect(host.querySelector("[data-skills-source]")!.textContent).toContain("listed from the skills folder");
    await show({ source: "unavailable", noLive: "no-session", truncated: false, folder: "~/.tomo/workspace/.claude/skills/", skills: [] });
    expect(host.querySelector("[data-skills-source]")!.textContent).toBe("The skills folder could not be read.");
    expect(host.textContent).not.toContain("No skills yet.");
    await show({ source: "disk", noLive: "no-answer", truncated: false, folder: null, skills: [{ name: "tomo-system", description: "x", plugin: null }] });
    expect(host.querySelector("[data-skills-source]")!.textContent).toContain("did not answer in time");
  });

  it("an empty list tells the owner how to add a skill, in Chinese too", async () => {
    await show({ source: "disk", noLive: "no-session", truncated: false, folder: "~/.tomo/workspace/.claude/skills/", skills: [] });
    expect(host.textContent).toContain("No skills yet.");
    expect(host.querySelector("[data-skills-source]")!.textContent).toContain("listed from the skills folder");
    expect(host.textContent).toContain("put a folder with a SKILL.md in ~/.tomo/workspace/.claude/skills/, or just ask");
    await i18n.changeLanguage("zh-Hans");
    await show({ source: "disk", noLive: "no-session", truncated: false, folder: "~/.tomo/workspace/.claude/skills/", skills: [] });
    expect(host.textContent).toContain("还没有 skill。");
    // A custom workspace: the page names the folder that is really loaded.
    await i18n.changeLanguage("en");
    await show({ source: "live", noLive: null, truncated: false, folder: "/srv/tomo-ws/.claude/skills/", skills: [] });
    expect(host.textContent).toContain("in /srv/tomo-ws/.claude/skills/, or just ask");
  });
});
