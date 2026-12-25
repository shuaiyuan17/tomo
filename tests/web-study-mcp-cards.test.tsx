// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebMcpServer, WebMcpView } from "../src/web/protocol.js";

/** Each read answers from `answers` by path. */
const answers = new Map<string, unknown>();
/** Writes the page made, and what the next one answers. */
const mutated: Array<[string, unknown]> = [];
let mutateAnswer: unknown = {};
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string, init?: { signal?: AbortSignal }) => {
    const answer = answers.get(path);
    if (typeof answer === "function") return (answer as (signal?: AbortSignal) => Promise<unknown>)(init?.signal);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  },
  mutate: (path: string, _method: string, body: unknown) => { mutated.push([path, body]); return Promise.resolve(mutateAnswer); },
}));
const { Study } = await import("../web/src/study.js");
const { i18n } = await import("../web/src/i18n/index.js");

/** The MCP row says why a server is not working, what it offers, where it came from, and when a change waits for a restart. */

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

const server = (name: string, extra: Partial<WebMcpServer> = {}): WebMcpServer => ({
  name, enabled: true, type: "stdio", oauth: false, timeout: null, alwaysLoad: false, configured: [], target: null, problem: null, ...extra });
const card = (name: string) => [...host.querySelectorAll("li")].find((li) => li.querySelector("h3")?.textContent === name)!;

async function show(view: WebMcpView, reload = 0) {
  answers.set("/mcp", view);
  await act(async () => root.render(createElement(Study, { page: "mcp", onPage: () => {}, reload, mutator: { live: true, bootstrap: {}, refresh: async () => ({}) } as never })));
}

describe("an MCP card", () => {
  it("shows the failure reason, a missing command in words, the tools, and the command", async () => {
    await show({ missing: false, servers: [server("broken", { target: "no-such-mcp" }), server("remote", { type: "http", target: "api.example.com" }), server("notes", { target: "notes-mcp" })],
      removed: [],
      live: { available: true, oauth: [], sessions: [{ sessionId: "owner", connections: [
        { name: "broken", status: "failed", error: 'Executable not found in $PATH: "stdio"' },
        { name: "remote", status: "failed", error: "HTTP 401: unauthorized" },
        { name: "notes", status: "connected" }] }],
      tools: [{ server: "notes", tools: [{ name: "search_notes", description: "Find notes.", readOnly: true }, { name: "delete_note", destructive: true }] }] } });
    expect(card("broken").textContent).toContain("Could not find the program to run (no-such-mcp)");
    expect(card("remote").textContent).toContain("Reason: HTTP 401: unauthorized");
    expect(card("remote").textContent).toContain("api.example.com");
    expect(card("notes").textContent).toContain("2 tools");
    expect(card("notes").textContent).not.toContain("Reason");
    // Each state has a mark of its own shape in front of the name.
    const mark = (name: string) => card(name).querySelector("[data-status-mark]")!.getAttribute("data-status-mark");
    expect([mark("broken"), mark("remote"), mark("notes")]).toEqual(["failed", "failed", "active"]);
  });

  it("opens a server's tools in a dialog: each by name, what it does, and whether it only reads or can destroy", async () => {
    await show({ missing: false, servers: [server("notes", { target: "notes-mcp" })], removed: [],
      live: { available: true, oauth: [], sessions: [{ sessionId: "owner", connections: [{ name: "notes", status: "connected" }] }],
        tools: [{ server: "notes", tools: [{ name: "search_notes", description: "Find notes.", readOnly: true }, { name: "delete_note", destructive: true }] }] } });
    expect(document.querySelector("[role=dialog]")).toBeNull();
    const open = card("notes").querySelector<HTMLButtonElement>("[data-mcp-tools]")!;
    expect(open.textContent).toBe("2 tools");
    await act(async () => { open.click(); });
    const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
    expect(dialog.querySelector("[data-slot=dialog-title]")!.textContent).toBe("notes");
    expect([...dialog.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["search_notesread-onlyFind notes.", "delete_notedestructive"]);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    expect(document.querySelector("[role=dialog][data-state=open]")).toBeNull();
  });

  it("marks a server that needs sign-in, one that is off, and one nothing is known of, each in its own way", async () => {
    await show({ missing: false, removed: [], servers: [server("calendar", { type: "http", oauth: true }), server("off", { enabled: false }), server("quiet")],
      live: { available: true, oauth: [{ name: "calendar", oauth: "login-required" }], sessions: [{ sessionId: "owner", connections: [{ name: "calendar", status: "needs-auth" }] }] } });
    const mark = (name: string) => card(name).querySelector("[data-status-mark]")!.getAttribute("data-status-mark");
    expect([mark("calendar"), mark("off"), mark("quiet")]).toEqual(["needsYou", "stopped", "queued"]);
    // The session's own words say it needs sign-in: the token's state does not say so a second time.
    expect(card("calendar").textContent).toContain("Needs sign-in");
    expect(card("calendar").textContent).not.toContain("Sign-in needed");
  });

  it("names a plugin's server by its own name and says which plugin brought it", async () => {
    await show({ missing: false, servers: [], removed: [], live: { available: true, oauth: [], sessions: [{ sessionId: "owner", connections: [
      { name: "plugin:deploy-tools:status", status: "connected", source: "plugin" }] }] } });
    expect(card("status").textContent).toContain("from plugin deploy-tools");
  });

  it("says why an entry is not loaded, and which unset variables a server got empty", async () => {
    await show({ missing: false, removed: [], servers: [server("typo", { problem: 'needs a "command" (a program to run) or a "url" (a remote server)' }),
      server("gh", { type: "http", missingEnv: ["GITHUB_TOKEN"] })], live: { available: true, oauth: [], sessions: [] } });
    expect(card("typo").textContent).toContain('Config error: needs a "command"');
    expect(card("typo").textContent).toContain("Not loaded: fix the entry");
    expect(card("gh").textContent).toContain("GITHUB_TOKEN");
  });

  it("marks entries that change only after a restart, and offers the restart", async () => {
    await show({ missing: false, servers: [server("fresh", { pending: "added" }), server("same")], removed: ["gone"],
      live: { available: true, oauth: [], sessions: [] } });
    expect(card("fresh").textContent).toContain("Added · restart to load");
    expect(card("gone").textContent).toContain("Removed · gone after restart");
    expect(host.textContent).toContain("take effect after a restart");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Restart Tomo")).toBe(true);
  });

  it("offers no restart when the file matches what Tomo loaded", async () => {
    await show({ missing: false, servers: [server("same", { pending: null })], removed: [], live: { available: true, oauth: [], sessions: [] } });
    expect(host.textContent).not.toContain("take effect after a restart");
  });
});

describe("signing in from a card", () => {
  it("offers Sign in on an OAuth server that needs it, and opens the authorize page in a new tab", async () => {
    const tab = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as never);
    mutated.length = 0;
    mutateAnswer = { url: "https://auth.example/authorize?state=s1", reused: false };
    await show({ missing: false, removed: [], servers: [server("calendar", { type: "http", oauth: true }), server("plain", { type: "http" })],
      live: { available: true, oauth: [{ name: "calendar", oauth: "login-required" }], sessions: [{ sessionId: "owner", connections: [{ name: "plain", status: "needs-auth" }] }] } });
    expect(card("plain").textContent).toContain('Add "oauth": {} to its entry');
    const button = [...card("calendar").querySelectorAll("button")].find((b) => b.textContent === "Sign in")!;
    await act(async () => { button.click(); });
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(mutated).toEqual([["/mcp/login", { server: "calendar" }]]);
    expect(tab.location.href).toBe("https://auth.example/authorize?state=s1");
    expect(tab.opener).toBeNull();
    expect(card("calendar").textContent).toContain("Finish signing in in the new tab");
    // A failed look-again keeps the card, and the sign-in in progress, on screen.
    const view = answers.get("/mcp") as WebMcpView;
    answers.set("/mcp", new Error("offline"));
    await act(async () => root.render(createElement(Study, { page: "mcp", onPage: () => {}, reload: 1, mutator: { live: true, bootstrap: {}, refresh: async () => ({}) } as never })));
    expect(card("calendar").textContent).toContain("Finish signing in in the new tab");
    answers.set("/mcp", view);
    open.mockRestore();
  });

  it("offers Sign in when a live session says the server needs it, though Tomo holds a token", async () => {
    await show({ missing: false, removed: [], servers: [server("calendar", { type: "http", oauth: true })],
      live: { available: true, oauth: [{ name: "calendar", oauth: "ready" }], sessions: [{ sessionId: "owner", connections: [{ name: "calendar", status: "needs-auth" }] }] } });
    expect([...card("calendar").querySelectorAll("button")].some((b) => b.textContent === "Sign in")).toBe(true);
  });

  it("while it waits for a sign-in, lets a slow look-again finish instead of starting over", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "Date"] });
    try {
      const tab = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
      const open = vi.spyOn(window, "open").mockReturnValue(tab as never);
      mutateAnswer = { url: "https://auth.example/authorize?state=s1", reused: false };
      const view: WebMcpView = { missing: false, removed: [], servers: [server("calendar", { type: "http", oauth: true })],
        live: { available: true, oauth: [{ name: "calendar", oauth: "login-required" }], sessions: [] } };
      await show(view);
      const button = [...card("calendar").querySelectorAll("button")].find((b) => b.textContent === "Sign in")!;
      await act(async () => { button.click(); });
      const signals: AbortSignal[] = [];
      let land = () => {};
      answers.set("/mcp", (signal?: AbortSignal) => { signals.push(signal!); return new Promise((resolve) => { land = () => resolve(view); }); });
      await act(async () => { vi.advanceTimersByTime(3_000); });
      await act(async () => { vi.advanceTimersByTime(9_000); });
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      // Once it lands, the look-again asked for meanwhile runs, once.
      await act(async () => { land(); });
      expect(signals).toHaveLength(2);
      open.mockRestore();
    } finally { vi.useRealTimers(); }
  });

  it("says why a sign-in could not start, and closes the tab it opened", async () => {
    const tab = { opener: null, location: { href: "" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as never);
    mutateAnswer = { error: "no_oauth" };
    await show({ missing: false, removed: [], servers: [server("calendar", { type: "http", oauth: true })],
      live: { available: true, oauth: [{ name: "calendar", oauth: "auth-failed" }], sessions: [] } });
    const button = [...card("calendar").querySelectorAll("button")].find((b) => b.textContent === "Sign in")!;
    await act(async () => { button.click(); });
    expect(tab.close).toHaveBeenCalled();
    expect(card("calendar").textContent).toContain('no "oauth" block');
    open.mockRestore();
  });
});
