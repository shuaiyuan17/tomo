// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebMcpServer, WebMcpView } from "../src/web/protocol.js";

/** Each read answers from `answers` by path. */
const answers = new Map<string, unknown>();
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => Promise.resolve(answers.get(path)),
}));
const { Study } = await import("../web/src/study.js");
const { i18n } = await import("../web/src/i18n/index.js");

/** The MCP card says why a server is not working, what it offers, where it came from, and when a change waits for a restart. */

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
const card = (name: string) => [...host.querySelectorAll("li")].find((li) => li.querySelector("h2")?.textContent === name)!;

async function show(view: WebMcpView) {
  answers.set("/mcp", view);
  await act(async () => root.render(createElement(Study, { page: "mcp", onPage: () => {}, reload: 0, mutator: { live: true, refresh: async () => ({}) } as never })));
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
