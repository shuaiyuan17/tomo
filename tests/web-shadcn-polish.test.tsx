// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Clock } from "lucide-react";
import type { WebSession } from "../src/web/protocol.js";
import type { WebBootstrap } from "../web/src/api.js";
import { CommandPalette, filterCommands, type CommandItem } from "../web/src/command-palette.js";
import { CredentialCard } from "../web/src/credential-card.js";
import { LanguageSetting } from "../web/src/language-setting.js";
import { createWebStore } from "../web/src/use-web.js";
import { Sidebar } from "../web/src/sidebar.js";
import { Study } from "../web/src/study.js";
import { Empty, Status } from "../web/src/study-ui.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("shadcn UI upgrades", () => {
  it("LanguageSetting renders a non-modal shadcn dropdown trigger instead of a raw <select>", () => {
    const html = renderToStaticMarkup(createElement(LanguageSetting));
    expect(html).not.toContain("<select");
    expect(html).toContain('id="language-picker"');
    // A row of the Config page's list, not a card of its own.
    expect(html).toContain('data-setting="language"');
    expect(html).not.toContain('data-slot="card"');
    expect(html).toContain("Default");
  });

  it("Study Status renders Skeleton while loading, destructive Alert on error, and Empty with icon media", () => {
    const loading = renderToStaticMarkup(createElement(Status, { resource: { state: "loading" } }));
    expect(loading).toContain('data-slot="skeleton"');
    expect(loading).toContain('role="status"');

    const error = renderToStaticMarkup(createElement(Status, { resource: { state: "error", code: "cron_unavailable" } }));
    expect(error).toContain('data-slot="alert"');
    expect(error).toContain('role="alert"');

    const empty = renderToStaticMarkup(createElement(Empty, { icon: createElement(Clock), children: "Nothing here" }));
    expect(empty).toContain('data-slot="empty"');
    expect(empty).toContain('data-slot="empty-media"');
    expect(empty).toContain("Nothing here");
  });

  it("CredentialCard wraps its password field in InputGroup with a visibility toggle", async () => {
    const request = { id: "c1", name: "github", purpose: "push", expiresAt: Date.now() + 60_000 };
    const bootstrap = { epoch: "e1", csrfToken: "c" } as unknown as WebBootstrap;
    await act(async () => root.render(createElement(CredentialCard, { request, bootstrap, refresh: async () => bootstrap })));
    const input = host.querySelector<HTMLInputElement>('input[name="credential-value"]')!;
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Show value"]')!;
    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    await act(async () => toggle.click());
    expect(input.type).toBe("text");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });

  it("filterCommands matches every whitespace-separated term case-insensitively", () => {
    const noop = () => {};
    const items: CommandItem[] = [
      { id: "1", group: "study", label: "Cron", keywords: "schedule jobs", icon: null, onSelect: noop },
      { id: "2", group: "study", label: "Cost", keywords: "spend usage", icon: null, onSelect: noop },
    ];
    expect(filterCommands(items, "cr job").map((i) => i.id)).toEqual(["1"]);
    expect(filterCommands(items, "COST").map((i) => i.id)).toEqual(["2"]);
    expect(filterCommands(items, "   ").length).toBe(2);
  });

  it("CommandPalette opens in a CSP-safe portal, makes #root inert, runs the active item on Enter, and closes on Escape", async () => {
    const onOpenChange = vi.fn();
    const onStudyPage = vi.fn();
    const props = {
      open: true,
      onOpenChange,
      view: "conversation" as const,
      study: null,
      sessions: [{ id: "dm:owner", title: "Owner", kind: "dm", writable: true }] as unknown as WebSession[],
      ownerId: "dm:owner",
      selectedSessionId: "dm:owner",
      theme: "dark" as const,
      onNavigate: vi.fn(),
      onStudyPage,
      onOpenSession: vi.fn(),
      onTheme: vi.fn(),
      onToggleTasks: vi.fn(),
    };
    await act(async () => root.render(createElement(CommandPalette, props)));
    expect(host.hasAttribute("inert")).toBe(true);
    const dialog = document.querySelector('[data-slot="command-dialog"]');
    expect(dialog).not.toBeNull();
    const input = dialog!.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);
    // Each Study page has its own icon (eight rows told apart at a glance), and the footer names its keys.
    const studyIcons = Array.from(dialog!.querySelectorAll('[role="option"]'))
      .filter((el) => ["Todos", "Memory", "Context", "Model", "Cost", "Cron"].some((name) => el.textContent?.includes(name)))
      .map((el) => el.querySelector("svg")!.getAttribute("class")!.split(/\s+/).find((c) => c.startsWith("lucide-") && c !== "lucide-icon"));
    expect(studyIcons.length).toBeGreaterThanOrEqual(6);
    expect(new Set(studyIcons).size).toBe(studyIcons.length);
    expect(dialog!.textContent).toMatch(/Move.*Open.*Close/);

    // The Enter that confirms an input method's candidate runs nothing.
    const enter = () => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await act(async () => { input.dispatchEvent(new Event("compositionstart", { bubbles: true })); });
    await enter();
    expect(props.onNavigate).not.toHaveBeenCalled();
    await act(async () => { input.dispatchEvent(new Event("compositionend", { bubbles: true })); await new Promise((done) => setTimeout(done, 5)); });
    await enter();
    expect(props.onNavigate).toHaveBeenCalledWith("conversation");
    onOpenChange.mockClear();

    // Clicking the "Cost" Study command selects it and closes the palette.
    const costOption = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((el) => el.textContent?.includes("Cost"))!;
    await act(async () => costOption.click());
    expect(onStudyPage).toHaveBeenCalledWith("cost");
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Escape closes the palette too.
    onOpenChange.mockClear();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Tip wrapper never clobbers Radix data-state on TabsTrigger or ToggleGroupItem", () => {
    const studyHtml = renderToStaticMarkup(createElement(Study, {
      page: "cron",
      onPage: () => {},
      reload: 0,
      mutator: { live: false, refresh: async () => ({}) as WebBootstrap },
    }));
    expect(studyHtml).toMatch(/role="tab"[^>]*data-state="active"/);

    const sidebarHtml = renderToStaticMarkup(createElement(Sidebar, {
      sidebarRef: null,
      view: "study",
      onNavigate: () => {},
      onOpenSpace: () => {},
      drawer: false,
      phone: false,
      inert: false,
      sessions: [],
      ownerId: null,
      onSelect: () => {},
      closeDrawer: () => {},
      theme: "dark",
      onTheme: () => {},
      store: createWebStore(),
    }));
    expect(sidebarHtml).toMatch(/aria-label="Dark theme"[^>]*data-state="on"|data-state="on"[^>]*aria-label="Dark theme"/);
  });
});
