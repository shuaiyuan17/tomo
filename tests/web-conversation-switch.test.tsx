// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebBootstrap } from "../web/src/api.js";
import type { WebDecision, WebSession } from "../src/web/protocol.js";
import { ConversationSwitch } from "../web/src/conversation-switch.js";
import { createWebStore } from "../web/src/use-web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = (id: string, kind: WebSession["kind"], title: string, more: Partial<WebSession> = {}) => ({ id, kind, title, writable: true, ...more }) as WebSession;
const owner = session("owner", "dm", "Me");
const group = session("g1", "group", "Book club"), otherGroup = session("g2", "group", "Climbing");
const garden = session("c1", "space", "Garden"), launch = session("c2", "space", "Launch", { project: true });

let root: Root;
let host: HTMLElement;
let store: ReturnType<typeof createWebStore>;
let picked: string[];
const show = (sessions: WebSession[], sessionId: string, more: Partial<WebBootstrap> = {}) => act(async () => {
  store.setState((old) => ({ ...old, bootstrap: { ownerId: "owner", sessions, ...more } as unknown as WebBootstrap }));
  root.render(createElement(ConversationSwitch, { store, session: sessions.find((s) => s.id === sessionId), sessionId, onSelect: (id: string) => { picked.push(id); } }));
});
const trigger = () => host.querySelector<HTMLButtonElement>("[data-chat-switch]");
const open = () => act(async () => { trigger()!.focus(); trigger()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
const rows = () => [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")];
beforeEach(() => {
  picked = [];
  store = createWebStore();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the name over the conversation beside a page", () => {
  it("lists the owner's conversation, then the spaces in the catalog's order, the one shown ticked; groups are not offered", async () => {
    await show([group, launch, owner, garden, otherGroup], "c1");
    expect(trigger()!.textContent).toBe("Garden");
    await open();
    expect(rows().map((row) => row.textContent)).toEqual(["Conversation", "Launch", "Garden"]);
    expect(rows().map((row) => row.getAttribute("aria-checked"))).toEqual(["false", "false", "true"]);
    expect(rows()[2]!.querySelector(".lucide-check")).not.toBeNull();
    await act(async () => rows()[1]!.click());
    expect(picked).toEqual(["c2"]);
  });

  it("marks a project that waits for the owner as the sidebar does, in words too", async () => {
    await show([owner, garden, launch], "owner");
    await act(async () => store.applyDecision({ id: 1, sessionId: "c2", state: "open" } as unknown as WebDecision));
    await open();
    expect(rows().map((row) => !!row.querySelector('[data-status-mark="needsYou"]'))).toEqual([false, false, true]);
    expect(rows()[2]!.getAttribute("aria-label")).toBe("Launch, project, waiting for you");
    await act(async () => store.applyDecision({ id: 1, sessionId: "c2", state: "picked" } as unknown as WebDecision));
    expect(rows()[2]!.querySelector("[data-status-mark]")).toBeNull();
  });

  it("does not mark the owner's own conversation, as the sidebar does not", async () => {
    await show([owner, garden], "c1");
    await act(async () => store.applyDecision({ id: 1, sessionId: "owner", state: "open" } as unknown as WebDecision));
    await open();
    expect(rows()).toHaveLength(2);
    expect(document.querySelector("[role=menu] [data-status-mark]")).toBeNull();
  });

  it("names a group picked in the sidebar and lists it, ticked, while it shows", async () => {
    await show([owner, group, otherGroup, garden], "g1");
    expect(trigger()!.textContent).toBe("Book club");
    await open();
    expect(rows().map((row) => [row.textContent, row.getAttribute("aria-checked")])).toEqual([["Conversation", "false"], ["Book clubread-only", "true"], ["Garden", "false"]]);
  });

  it("with no space is a name and no button", async () => {
    await show([owner, group], "owner");
    expect(trigger()).toBeNull();
    expect(host.querySelector("h2")!.textContent).toBe("Conversation");
  });

  it("follows a rename, and does not call a space the catalog cannot read the owner's conversation", async () => {
    await show([owner, garden], "c1");
    await show([owner, { ...garden, title: "Allotment" }], "c1");
    expect(trigger()!.textContent).toBe("Allotment");
    await show([owner], "c1", { spacesUnreadable: true });
    expect(trigger()!.textContent).toBe("Choose a conversation");
  });
});
