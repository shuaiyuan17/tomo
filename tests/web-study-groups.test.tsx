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
/** What a row says, less what is only drawn (its avatar). */
const said = (element: Element) => { const copy = element.cloneNode(true) as Element; copy.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove()); return copy.textContent; };
const rows = () => [...host.querySelectorAll('nav[aria-label="Groups"] li')];
const list = () => rows().map(said);
/** The fold's button: its name, then what it holds. */
const more = () => [...host.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "MoreCommands, files, memory, tools")!;
const bar = () => host.querySelector("[data-testid=save-bar]");
const dialog = () => document.querySelector("[role=alertdialog]");
async function addFolder(path: string) {
  await click(named("Add folder", host));
  const input = host.querySelector<HTMLInputElement>('input[aria-label^="Folders"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, path); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

describe("the list", () => {
  it("says where each group is, what the first level adds or the wider level it has, and whether it is on the old settings, waits for a restart or is not in use", async () => {
    await show([
      group("g1", "Garden", { files: { write: ["~/Projects/garden"], read: ["~/a", "~/b"] }, mcpServers: ["weather"] }),
      group("g2", "Family", {}, { source: "none", channel: "imessage" }),
      group("g3", "Book club", { preset: "unsandboxed" }, { source: "older", move: { entry: { preset: "unsandboxed" }, changes: [], id: REV } }),
      group("g4", "Server", { preset: "owner" }, { restart: "access" }),
      group("g5", "Family", {}, { problems: [{ code: "path_unresolved", settings: ["files.read"], path: "~/x", message: "" }] }),
      group("g6", null, {}),
    ]);
    // The first level is not said: a group names its level only when it has more.
    expect(list()).toEqual(["GardenTelegram · garden · a · +2", "Family · 0002iMessage", "Book clubTelegramThis MacOld settings", "ServerTelegramSame as meNeeds a restart", "Family · 0005TelegramNot in use", "Unnamed group · 0006Telegram"]);
    // Each row leads with a mark for its name; a group with no name has an icon there.
    expect(rows().map((li) => li.querySelector('[aria-hidden="true"].rounded-full')?.textContent)).toEqual(["G", "F", "BC", "S", "F", ""]);
    expect(rows()[5].querySelector('[aria-hidden="true"].rounded-full svg')).not.toBeNull();
    // One highlight for the list, in the picked group's row; the menu that stands in for the list names the same group.
    const pills = [...host.querySelectorAll('nav[aria-label="Groups"] [data-slot=selection-pill]')];
    expect(pills.map((pill) => pill.closest("button")!.getAttribute("aria-current"))).toEqual(["true"]);
    expect(pills[0]!.closest("li")!.textContent).toContain("Garden");
    expect(host.querySelector('button[aria-label="Group: Garden"]')).not.toBeNull();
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
    // How replies are delivered is not access: it stays at any level, like the budget.
    expect(withLevel({ strictDelivery: true }, "me", {})).toEqual({ preset: "owner", strictDelivery: true });
    expect(withLevel({ strictDelivery: true }, "mac", {})).toEqual({ preset: "unsandboxed", strictDelivery: true });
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
    await click(more());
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
    expect(list()).toEqual(["GardenTelegramThis MacOld settings"]);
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

describe("spending, Tomo's own tools, file writes and shared memory", () => {
  const picker = (label: string) => host.querySelector<HTMLElement>(`button[aria-label^="${label}:"]`)!;
  async function pick(label: string, option: string) {
    await act(async () => { picker(label).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((i) => i.textContent === option)!;
    await click(item);
  }
  const type = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const budget = () => host.querySelector<HTMLInputElement>('input[aria-label="Daily budget"]')!;

  it("unset: no limit, all tools on, all of memory, changing files on; nothing to save", async () => {
    await show([group("g1", "Garden", {})]);
    await click(more());
    expect(budget().value).toBe("");
    expect(picker("Model").textContent).toBe("Same as yours");
    expect(picker("Tomo's own tools").textContent).toBe("All on");
    expect(picker("Shared memory").textContent).toBe("All of it");
    expect(toggle("Change files").getAttribute("aria-checked")).toBe("true");
    expect(toggle("Main memory file").getAttribute("aria-checked")).toBe("true");
    expect(bar()).toBeNull();
  });

  it("a budget and a model are sent as typed and picked, on the owner's level too, and kept across a level change", async () => {
    await show([group("g1", "Garden", { preset: "owner" })]);
    await type(budget(), "2.5");
    await pick("Model", "Haiku");
    await click(named("Save", host));
    expect(mutated).toEqual([["/group-policies/g1", "PATCH", { rev: REV, entry: { preset: "owner", budget: { dailyUsd: 2.5 }, model: "haiku" }, accepted: [], confirm: true }]]);
    expect(withLevel({ preset: "owner", budget: { dailyUsd: 1 }, model: "haiku" }, "basic", {})).toEqual({ budget: { dailyUsd: 1 }, model: "haiku" });
    // A changed budget is something to save, though no access changed.
    expect(samePolicy({ budget: { dailyUsd: 1 } }, {})).toBe(false);
    expect(samePolicy({ model: "haiku" }, {})).toBe(false);
  });

  it("an amount that is no amount shows at the budget, not as a mix, and cannot be saved", async () => {
    await show([group("g1", "Garden", {})]);
    await type(budget(), "0");
    const note = host.querySelector("[data-note]")!;
    expect([note.closest("[data-setting]")!.querySelector("p")!.textContent, note.getAttribute("data-note")]).toEqual(["Daily budget", "budgetAmount"]);
    expect((named("Save", host) as HTMLButtonElement).disabled).toBe(true);
  });

  it("only answering, no file writes, chosen memory folders and no MEMORY.md are sent as the config's keys", async () => {
    await show([group("g1", "Garden", {})]);
    await click(more());
    await pick("Tomo's own tools", "Only answering");
    await click(toggle("Change files"));
    await pick("Shared memory", "Chosen folders");
    expect(host.textContent).toContain("Only its own folder");
    await click(named("Add folder: Shared memory", host));
    await type(host.querySelector<HTMLInputElement>('input[aria-label^="Shared memory"]')!, "work/");
    await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label^="Shared memory"]')!.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await click(toggle("Main memory file"));
    await click(named("Save", host));
    const { QA_DENIED_TOMO_TOOLS } = await import("../src/permissions/policy-config.js");
    expect(mutated).toEqual([["/group-policies/g1", "PATCH", { rev: REV, entry: { tomoTools: { deny: [...QA_DENIED_TOMO_TOOLS] }, fileWrite: false, memory: { visible: ["work"], core: false } }, accepted: [], confirm: true }]]);
  });

  it("a tool is turned back on one by one, and preset qa says all on as an empty list", async () => {
    await show([group("g1", "Garden", { tomoTools: { deny: ["send_message", "todo_add"] } })]);
    expect(picker("Tomo's own tools").textContent).toBe("2 off");
    await click(named("Turn send_message back on", host));
    await click(named("Save", host));
    expect(mutated.at(-1)![2].entry).toEqual({ tomoTools: { deny: ["todo_add"] } });
    await show([group("g1", "Garden", { preset: "qa" })]);
    await pick("Tomo's own tools", "All on");
    await click(named("Save", host));
    expect(mutated.at(-1)![2].entry).toEqual({ preset: "qa", tomoTools: { deny: [] } });
  });

  it("file writes off beside a folder to write in shows at both, each with its way out", async () => {
    const entry: GroupPolicyEntry = { files: { write: ["~/g"] }, fileWrite: false };
    expect(groupPolicyProblems(entry).flatMap((p) => notesFor(p, entry)).map((n) => [n.row, n.kind])).toEqual([["folders", "folderNoWrite"], ["writing", "noWriteFolder"]]);
    await show([group("g1", "Garden", {})]);
    await addFolder("~/g");
    await click(more());
    await click(toggle("Change files"));
    expect((named("Save", host) as HTMLButtonElement).disabled).toBe(true);
    await click(named("Turn on", host));
    expect(host.querySelector("[data-note]")).toBeNull();
  });
});
