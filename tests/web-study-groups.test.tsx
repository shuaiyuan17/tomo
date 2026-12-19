// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";
import type { WebGroupPolicies, WebGroupPolicy } from "../src/web/protocol.js";

let view: WebGroupPolicies;
let unreadable = false;
const mutated: Array<[string, string, Record<string, unknown>]> = [];
const replies: unknown[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: () => (unreadable ? Promise.reject(new Error("away")) : Promise.resolve(structuredClone(view))),
  mutate: (path: string, method: string, body: Record<string, unknown>) => { mutated.push([path, method, body]); return Promise.resolve(replies.shift() ?? { ok: true, inForce: true }); },
}));
const { Study } = await import("../web/src/study.js");
const { i18n } = await import("../web/src/i18n/index.js");
const { policyOpenings } = await import("../src/permissions/policy-levels.js");
const { groupPolicyProblems } = await import("../src/permissions/policy-config.js");
const { notesFor, samePolicy, withLevel } = await import("../web/src/groups/draft.js");
const { forgetDrafts } = await import("../web/src/groups/groups-page.js");
const { MotionGlobalConfig } = await import("motion/react");
MotionGlobalConfig.skipAnimations = true;

/** The group permissions page: what it shows of each group, what it asks, and what it sends. */

let host: HTMLDivElement;
let root: Root;
let reload = 0;
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage("en");
  mutated.length = 0; replies.length = 0; forgetDrafts(); unreadable = false;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const REV = "a".repeat(32);
const group = (id: string, title: string | null, entry: GroupPolicyEntry, more: Partial<WebGroupPolicy> = {}): WebGroupPolicy =>
  ({ id, title, channel: "telegram", tail: `000${id.slice(-1)}`, source: "policy", entry, problems: [], rev: REV, restart: null, ...more });
const draw = (focus: string | null) => act(async () => root.render(createElement(Study, { page: "groups", onPage: () => {}, reload, focus, mutator: { live: true, bootstrap: {}, refresh: async () => ({}) } as never })));
async function show(groups: WebGroupPolicy[], focus: string | null = groups[0]?.id ?? null, more: Partial<WebGroupPolicies> = {}) {
  view = { readable: true, inForce: true, problems: [], groups, servers: [{ name: "weather", from: "config" }, { name: "plugin:deploy:status", from: "plugin" }], ...more };
  reload++;
  await draw(focus);
}
const named = (text: string, scope: ParentNode = document.body) => [...scope.querySelectorAll<HTMLElement>("button, [role=switch]")].find((b) => b.textContent === text || b.getAttribute("aria-label") === text)!;
const click = (element: HTMLElement) => act(async () => { element.click(); });
const toggle = (name: string) => [...host.querySelectorAll<HTMLElement>("[role=switch]")].find((s) => document.getElementById(s.getAttribute("aria-labelledby")!)?.textContent === name)!;
const list = () => [...host.querySelectorAll('nav[aria-label="Groups"] li')].map((li) => li.textContent);
const bar = () => host.querySelector("[data-testid=save-bar]");
const dialog = () => document.querySelector("[role=alertdialog]");
async function addFolder(path: string) {
  await click(named("Add folder", host));
  const input = host.querySelector<HTMLInputElement>('input[aria-label^="Folders"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, path); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

describe("the list", () => {
  it("says each group's level and what it adds, and whether it is on the old settings, waits for a restart or is not in use", async () => {
    await show([
      group("g1", "Garden", { files: { write: ["~/Projects/garden"], read: ["~/a", "~/b"] }, mcpServers: ["weather"] }),
      group("g2", "Family", {}, { source: "none" }),
      group("g3", "Book club", { preset: "unsandboxed" }, { source: "older", move: { entry: { preset: "unsandboxed" }, changes: [], id: REV } }),
      group("g4", "Server", { preset: "owner" }, { restart: "access" }),
      group("g5", "Family", {}, { problems: [{ code: "path_unresolved", settings: ["files.read"], path: "~/x", message: "" }] }),
      group("g6", null, {}),
    ]);
    expect(list()).toEqual(["GardenBasic · garden · a · +2", "Family · 0002Basic", "Book clubThis MacOld settings", "ServerSame as meNeeds a restart", "Family · 0005BasicNot in use", "Unnamed group · 0006Basic"]);
  });
  it("says when nothing of the file is in force, and when the file cannot be read", async () => {
    await show([group("g1", "Garden", {})], "g1", { inForce: false, problems: ["groupPolicies: x"] });
    expect(host.textContent).toContain("not in use");
    await show([], null, { readable: false, inForce: false });
    expect(host.textContent).toContain("config.json can't be read");
  });
});

describe("changing a group", () => {
  it("a folder is saved without a question, with the version the page showed", async () => {
    await show([group("g1", "Garden", {})]);
    expect(bar()).toBeNull();
    await addFolder("~/Projects/garden/");
    await click(named("Save", host));
    expect(dialog()).toBeNull();
    expect(mutated).toEqual([["/group-policies/g1", "PATCH", { rev: REV, entry: { files: { write: ["~/Projects/garden"] } }, accepted: [], confirm: true }]]);
  });

  it("picking a level says at once what it means, that private memory can be read included; it is sent only once confirmed", async () => {
    await show([group("g1", "Garden", { files: { write: ["~/g"] } })]);
    await click(named("This Mac", host));
    expect(host.querySelector("[data-testid=level-about]")!.textContent).toBe("Any file or app. Private memory isn't brought up, but it can be read");
    expect(host.textContent).not.toContain("MCP servers" + "Run with");
    await click(named("Save", host));
    expect(mutated).toEqual([]);
    expect(dialog()!.textContent).toContain("but it can be read");
    expect(dialog()!.textContent).toContain("are cleared");
    await click(named("Give access"));
    expect(mutated).toEqual([["/group-policies/g1", "PATCH", { rev: REV, entry: { preset: "unsandboxed" }, accepted: [{ kind: "mac" }], confirm: true }]]);
  });

  it("background tasks: on both levels with limits, asked once, kept across a level change, and not on the owner's level", async () => {
    await show([group("g1", "Garden", { preset: "unsandboxed" })]);
    expect(toggle("Background tasks").getAttribute("aria-checked")).toBe("false");
    await click(toggle("Background tasks"));
    await click(named("Save", host));
    expect(mutated).toEqual([]);
    expect(dialog()!.textContent).toContain("no more access than the group has");
    await click(named("Give access"));
    expect(mutated).toEqual([["/group-policies/g1", "PATCH", { rev: REV, entry: { preset: "unsandboxed", subsessions: true }, accepted: [{ kind: "subsessions" }], confirm: true }]]);

    await show([group("g1", "Garden", { preset: "unsandboxed", subsessions: true })]);
    await click(named("Basic", host));
    expect(toggle("Background tasks").getAttribute("aria-checked")).toBe("true");
    await click(named("Same as me", host));
    // The owner's level has them already: no switch to say otherwise.
    expect(host.querySelector('[data-setting$="-subsessions"]')).toBeNull();
    expect(withLevel({ subsessions: true }, "me", {})).toEqual({ preset: "owner" });
    expect(withLevel({ subsessions: true }, "mac", {})).toEqual({ preset: "unsandboxed", subsessions: true });
    expect(withLevel({ preset: "unsandboxed" }, "basic", { subsessions: true })).toEqual({});
  });

  it("back on the first level before a save, what was there is there again", async () => {
    await show([group("g1", "Garden", { files: { write: ["~/g"] } })]);
    await click(named("Same as me", host));
    await click(named("Basic", host));
    expect(host.textContent).toContain("~/g");
    expect(bar()).toBeNull();
  });

  it("a conflict shows at both settings, each with its way out, and cannot be saved", async () => {
    await show([group("g1", "Garden", {})]);
    await click(named("More", host));
    await click(toggle("Services on this Mac"));
    expect([...host.querySelectorAll("[data-note]")].map((n) => [n.closest("[data-setting]")!.querySelector("p")!.textContent, n.getAttribute("data-note")])).toEqual([
      ["Services on this Mac", "localhostMemory"], ["Private memory", "memoryLocalhost"]]);
    expect((named("Save", host) as HTMLButtonElement).disabled).toBe(true);
    await click(named("Let it be readable", host));
    expect(host.querySelector("[data-note]")).toBeNull();
    await click(named("Save", host));
    expect([...dialog()!.querySelectorAll("[data-line]")].map((line) => line.textContent!.trim())).toEqual(["Private memory isn't brought up, but it can be read", "Connect to services on this Mac"]);
  });

  it("what the daemon finds on the disk shows at its folder; the draft stays", async () => {
    await show([group("g1", "Garden", {})]);
    await addFolder("~/linked");
    replies.push({ ok: false, error: "invalid", problems: [{ code: "path_closed", settings: ["files.write"], path: "~/linked", message: "" }] });
    await click(named("Save", host));
    const item = [...host.querySelectorAll("li")].find((li) => li.textContent!.includes("~/linked") && li.querySelector("[data-note]"))!;
    expect(item.textContent).toContain("Closed to every group");
    expect(bar()!.textContent).toContain("1 thing to fix");
    // The folder may be put right on the disk: the same save can be tried again.
    expect((named("Save", host) as HTMLButtonElement).disabled).toBe(false);
    await click(named("Remove", item));
    expect(bar()).toBeNull();
  });

  it("changed elsewhere meanwhile: the draft stays, cannot be saved over it, and gives way when asked", async () => {
    await show([group("g1", "Garden", {}), group("g2", "Family", {})]);
    await click(toggle("Ask me for more"));
    await show([group("g1", "Garden", { shell: "off" }, { rev: "b".repeat(32) }), group("g2", "Family", {})]);
    expect(bar()!.textContent).toContain("Changed somewhere else");
    expect((named("Save", host) as HTMLButtonElement).disabled).toBe(true);
    // Looking at another group and back does not lose it.
    await draw("g2");
    expect(bar()).toBeNull();
    expect(list()[0]).toContain("Not saved");
    await draw("g1");
    expect(toggle("Ask me for more").getAttribute("aria-checked")).toBe("false");
    await click(named("Show the new settings", host));
    expect(bar()).toBeNull();
    expect(toggle("Run commands").getAttribute("aria-checked")).toBe("false");
  });

  it("a folder path typed but not added yet is still there after a look at another group", async () => {
    await show([group("g1", "Garden", {}), group("g2", "Family", {})]);
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label^="Folders"]');
    await click(named("Add folder", host));
    await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input()!), "value")!.set!.call(input(), "~/half"); input()!.dispatchEvent(new Event("input", { bubbles: true })); });
    await draw("g2");
    expect(input()).toBeNull();
    expect(list()[0]).toContain("Not saved");
    await draw("g1");
    expect(input()!.value).toBe("~/half");
    await act(async () => { input()!.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(input()).toBeNull();
    await click(named("Save", host));
    expect(mutated[0]![2].entry).toEqual({ files: { write: ["~/half"] } });
  });

  it("a save the daemon asks about opens the question with what it named", async () => {
    await show([group("g1", "Garden", {})]);
    await addFolder("~/g");
    replies.push({ ok: false, error: "confirm", openings: [{ kind: "server", name: "mail" }] });
    await click(named("Save", host));
    expect(dialog()!.textContent).toContain("Use mail, with your access");
    await click(named("Give access"));
    expect(mutated.at(-1)![2].accepted).toEqual([{ kind: "server", name: "mail" }]);
    await show([group("g1", "Garden", { files: { write: ["~/g"] } }, { rev: "b".repeat(32) })]);
    expect(bar()).toBeNull();
  });
});

describe("what must not be lost or shown wrongly", () => {
  it("nothing can be changed while a save runs, and a saved change the page cannot read back says so", async () => {
    await show([group("g1", "Garden", {})]);
    await addFolder("~/g");
    let answer!: (value: unknown) => void;
    replies.push(new Promise((done) => { answer = done; }));
    await click(named("Save", host));
    expect(host.querySelector("fieldset")!.hasAttribute("inert")).toBe(true);
    unreadable = true;
    await act(async () => { answer({ ok: true, inForce: true }); });
    expect(host.querySelector("fieldset")!.disabled).toBe(true);
    expect(host.textContent).toContain("Saved. The page couldn't read it again yet");
    expect(bar()).toBeNull();
    unreadable = false;
    await show([group("g1", "Garden", { files: { write: ["~/g"] } }, { rev: "b".repeat(32) })]);
    expect(host.querySelector("fieldset")!.disabled).toBe(false);
  });

  it("a group that came onto the older settings meanwhile shows those, not the draft", async () => {
    await show([group("g1", "Garden", {}, { source: "none" })]);
    await addFolder("~/draft");
    await show([group("g1", "Garden", { preset: "unsandboxed" }, { source: "older", rev: "b".repeat(32), move: { id: REV, entry: { preset: "unsandboxed" }, changes: [] } })]);
    expect(host.textContent).not.toContain("~/draft");
    expect(list()).toEqual(["GardenThis MacOld settings"]);
  });

  it("settings that fit no level: any pick mends them, and what was closed stays closed", async () => {
    const mixes: Array<[GroupPolicyEntry, string, GroupPolicyEntry]> = [
      [{ shell: "off", outside: "refuse", apps: true }, "Basic", { shell: "off", outside: "refuse" }],
      [{ preset: "unsandboxed", mcpServers: ["a"] }, "This Mac", { preset: "unsandboxed" }],
      [{ preset: "owner", localhost: true }, "Same as me", { preset: "owner" }]];
    for (const [entry, pick, sent] of mixes) {
      forgetDrafts(); mutated.length = 0;
      await show([group("g2", "Other", {})]);
      await show([group("g1", "Garden", entry, { problems: groupPolicyProblems(entry) })]);
      expect(host.querySelector("[data-note=mix]"), pick).not.toBeNull();
      await click(named(pick, host));
      expect(host.querySelector("[data-note=mix]"), pick).toBeNull();
      await click(named("Save", host));
      if (dialog()) await click(named("Give access"));
      expect(mutated[0]![2].entry).toEqual(sent);
    }
  });

  it("private memory that is open never reads as blocked, and full access taken away says it lasts until the restart", async () => {
    const open: GroupPolicyEntry = { privateMemory: "open" };
    await show([group("g1", "Garden", open, { problems: groupPolicyProblems(open) })]);
    expect(host.querySelector('button[aria-label^="Private memory"]')!.getAttribute("aria-label")).toBe("Private memory: Open");
    await show([group("g1", "Garden", {}, { restart: "access" })]);
    expect(host.textContent).toContain("Still has full access until a restart.");
  });

  it("a refused move says why; two servers of one name are told apart; the question is read out with the dialog", async () => {
    await show([group("g1", "Garden", {}, { source: "older", move: { id: REV, entry: {}, changes: [] } })]);
    replies.push({ ok: false, error: "changed" });
    await click(named("Move…", host)); await click(named("Move"));
    expect(host.textContent).toContain("Changed somewhere else");
    await show([group("g2", "Family", {})]);
    replies.push({ ok: false, error: "confirm", openings: [{ kind: "server", name: "plugin:a:status" }, { kind: "server", name: "plugin:b:status" }] });
    await addFolder("~/g"); await click(named("Save", host));
    const said = document.getElementById(dialog()!.getAttribute("aria-describedby")!)!.textContent;
    expect(said).toContain("Use status · a, with your access");
    expect(said).toContain("Use status · b, with your access");
  });
});

describe("a group on the older settings", () => {
  it("is shown but not changed, and moves once the changes are confirmed", async () => {
    await show([group("g1", "Garden", { files: { read: ["~/.config"], write: ["~/bin"] } }, { source: "older", move: { id: "c".repeat(32), entry: { files: { read: ["~/bin", "~/.config"] } },
      changes: [{ kind: "readOnly", path: "~/bin" }, { kind: "signIn", path: "~/.config/gh" }, { kind: "localPages" }] } })]);
    expect(host.querySelector<HTMLFieldSetElement>("[data-testid=group-editor] fieldset")!.disabled).toBe(true);
    expect(host.querySelector("[data-note]")).toBeNull();
    await click(named("Move…", host));
    expect([...dialog()!.querySelectorAll("[data-line]")].map((line) => line.textContent!.trim())).toEqual(["~/bin becomes read only", "~/.config/gh closes (a sign-in)", "Pages served by this Mac can't be opened"]);
    expect(mutated).toEqual([]);
    await click(named("Move"));
    expect(mutated).toEqual([["/group-policies/g1/move", "POST", { rev: REV, move: "c".repeat(32), confirm: true }]]);
  });
});

describe("the page's rules", () => {
  it("every problem of the shared check has its words at a row, on both sides when it names two settings the page has", () => {
    const entries: GroupPolicyEntry[] = [{ localhost: true }, { localhost: true, shell: "off", privateMemory: "not-loaded" }, { localhost: true, privateMemory: "not-loaded", files: { read: ["~/a"], deny: ["~/a/b"] } },
      { files: { read: ["~/a/b"], deny: ["~/a"] } }, { apps: true }, { preset: "owner", shell: "off" }, { files: { read: ["x", "~", "~/.ssh", "~/.tomo"], write: ["~/.zshrc"], deny: ["~/.tomo/workspace/memory"] } }, { mcpServers: ["*", "tomo-internal"] }];
    for (const entry of entries) for (const problem of groupPolicyProblems(entry)) {
      const notes = notesFor(problem, entry);
      expect(notes.length, problem.code).toBeGreaterThan(0);
      for (const note of notes) if (note.fix) expect(groupPolicyProblems(note.fix.apply(entry)).filter((p) => p.code === problem.code && p.path === problem.path).length, `${problem.code}: ${note.fix.kind}`)
        .toBeLessThan(groupPolicyProblems(entry).filter((p) => p.code === problem.code && p.path === problem.path).length);
    }
  });
  it("a work group edited back and forth opens nothing", () => {
    const work: GroupPolicyEntry = { preset: "work", files: { write: ["~/a"] } };
    const there = withLevel(withLevel(work, "mac", work), "basic", work);
    expect(samePolicy(work, there)).toBe(true);
    expect(policyOpenings(work, there)).toEqual([]);
  });
});
