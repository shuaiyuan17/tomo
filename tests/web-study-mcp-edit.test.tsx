// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebMcpServer, WebMcpView } from "../src/web/protocol.js";

const answers = new Map<string, unknown>();
/** Writes the page made: [path, method, body]; each answers with the next of `replies` (else ok). */
const mutated: Array<[string, string, unknown]> = [];
const replies: unknown[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => Promise.resolve(answers.get(path)),
  mutate: (path: string, method: string, body: unknown) => { mutated.push([path, method, body]); return Promise.resolve(replies.shift() ?? { ok: true, names: ["x"] }); },
}));
const { Study } = await import("../web/src/study.js");
const { parseMcpPaste, splitCommandLine, formEntry } = await import("../web/src/study-mcp-edit.js");
const { i18n } = await import("../web/src/i18n/index.js");
const { MotionGlobalConfig } = await import("motion/react");
// The confirmation's exit animation, cut by unmounting, rejects in happy-dom: run it instantly.
MotionGlobalConfig.skipAnimations = true;

/** Adding, turning off and removing MCP servers from the web page. */

describe("reading a pasted server", () => {
  const ok = (text: string, name?: string) => { const parsed = parseMcpPaste(text, name); if ("error" in parsed) throw new Error(String(parsed.error.key)); return parsed.servers; };
  const fails = (text: string, name?: string) => { const parsed = parseMcpPaste(text, name); return "error" in parsed ? parsed.error.key : null; };
  it("takes the mcpServers block as Claude Desktop, Cursor and Claude Code write it", () => {
    const desktop = '{ "mcpServers": { "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] } }, "globalShortcut": "" }';
    expect(ok(desktop)).toEqual({ filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] } });
    expect(ok('{ "servers": { "gh": { "type": "http", "url": "https://api.example/mcp" } } }')).toEqual({ gh: { type: "http", url: "https://api.example/mcp" } });
    expect(ok('{ "a": { "command": "a" }, "b": { "url": "https://b.example" } }')).toEqual({ a: { command: "a" }, b: { url: "https://b.example" } });
  });
  it("takes one entry with its name, braces optional, and one without a name given the Name field", () => {
    expect(ok('"memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] },')).toEqual({ memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] } });
    expect(fails('{ "command": "notes-mcp" }')).toBe("study:mcp.edit.paste.needsName");
    expect(ok('{ "command": "notes-mcp" }', "notes")).toEqual({ notes: { command: "notes-mcp" } });
  });
  it("reads servers named like the fields of an entry, or like a wrapper, as servers", () => {
    expect(ok('{ "mcpServers": { "command": { "command": "npx" }, "url": { "url": "https://u.example" } } }')).toEqual({ command: { command: "npx" }, url: { url: "https://u.example" } });
    expect(ok('{ "servers": { "command": "s-mcp" } }')).toEqual({ servers: { command: "s-mcp" } });
  });

  it("takes a paste of any size: only the daemon's total of 128 servers limits it", () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`s${i}`, { command: "c" }]));
    expect(Object.keys(ok(JSON.stringify({ mcpServers: many })))).toHaveLength(40);
  });
  it("says what is wrong with the rest", () => {
    expect(fails("")).toBe("study:mcp.edit.paste.empty");
    expect(fails("{ mcpServers: ")).toBe("study:mcp.edit.paste.invalidJson");
    expect(fails('{ "mcpServers": {} }')).toBe("study:mcp.edit.paste.noServers");
    expect(fails('{ "x": { "cmd": "a" } }')).toBe("study:mcp.edit.paste.noServers");
    expect(fails('{ "bad name": { "command": "a" } }')).toBe("study:mcp.edit.paste.badName");
    expect(fails('{ "..": { "command": "a" } }')).toBe("study:mcp.edit.paste.badName");
  });
});

describe("the simple form", () => {
  it("splits a command line as a shell would, without expanding anything", () => {
    expect(splitCommandLine(`npx -y "@scope/server name" 'a b' c\\ d $HOME`)).toEqual(["npx", "-y", "@scope/server name", "a b", "c d", "$HOME"]);
    expect(splitCommandLine(`x ""`)).toEqual(["x", ""]);
    expect(splitCommandLine(String.raw`run "a\bc" "q\"d"`)).toEqual(["run", String.raw`a\bc`, 'q"d']);
  });
  it("makes a URL a remote server, OAuth if asked, and anything else a command", () => {
    expect(formEntry("docs", "https://docs.example/mcp", true)).toEqual({ servers: { docs: { type: "http", url: "https://docs.example/mcp", oauth: {} } } });
    expect(formEntry("mem", "npx -y @modelcontextprotocol/server-memory", false)).toEqual({ servers: { mem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] } } });
    expect(formEntry("solo", "notes-mcp", false)).toEqual({ servers: { solo: { command: "notes-mcp" } } });
    expect("error" in formEntry("", "x", false)).toBe(true);
    expect("error" in formEntry("ok", "  ", false)).toBe(true);
  });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  answers.clear(); mutated.length = 0; replies.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const server = (name: string, extra: Partial<WebMcpServer> = {}): WebMcpServer => ({
  name, enabled: true, type: "stdio", oauth: false, timeout: null, alwaysLoad: false, configured: [], target: null, problem: null, rev: "a".repeat(32), ...extra });
const card = (name: string) => [...host.querySelectorAll("li")].find((li) => li.querySelector("h3")?.textContent === name)!;
const button = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((b) => b.textContent === text || b.getAttribute("aria-label") === text)!;
async function show(view: WebMcpView) {
  answers.set("/mcp", view);
  await act(async () => root.render(createElement(Study, { page: "mcp", onPage: () => {}, reload: 0, mutator: { live: true, bootstrap: {}, refresh: async () => ({}) } as never })));
}
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}
const empty: WebMcpView = { missing: false, removed: [], servers: [], live: { available: true, oauth: [], sessions: [] } };

describe("adding a server", () => {
  it("is offered even with none configured, and writes the pasted JSON through the daemon", async () => {
    await show(empty);
    await act(async () => { button(host, "Add a server").click(); });
    const area = host.querySelector<HTMLTextAreaElement>("#mcp-paste")!;
    await act(async () => { type(area, '{ "mcpServers": { "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] } } }'); });
    replies.push({ ok: false, error: "mcp_exists", name: "memory" });
    await act(async () => { button(host, "Add to config.json").click(); });
    expect(host.textContent).toContain('"memory" is already in config.json');
    await act(async () => { button(host, "Add to config.json").click(); });
    expect(mutated.at(-1)).toEqual(["/mcp/servers", "POST", { servers: { memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] } }, confirm: true }]);
    expect(host.textContent).toContain("Added memory. Restart Tomo to load it.");
  });

  it("says why a paste is not a server, before sending anything", async () => {
    await show(empty);
    await act(async () => { button(host, "Add a server").click(); });
    await act(async () => { type(host.querySelector<HTMLTextAreaElement>("#mcp-paste")!, '{ "command": "notes-mcp" }'); });
    await act(async () => { button(host, "Add to config.json").click(); });
    expect(host.textContent).toContain("This entry has no name");
    // The button that opened the form does not close it over what is typed.
    await act(async () => { button(host, "Add a server").click(); });
    expect(host.querySelector<HTMLTextAreaElement>("#mcp-paste")!.value).toContain("notes-mcp");
    expect(mutated).toEqual([]);
  });

  it("shows why the daemon would not load an entry", async () => {
    await show(empty);
    await act(async () => { button(host, "Add a server").click(); });
    await act(async () => { type(host.querySelector<HTMLTextAreaElement>("#mcp-paste")!, '"x": { "type": "sse" }'); });
    replies.push({ ok: false, error: "mcp_invalid", name: "x", problem: 'needs a "url"' });
    await act(async () => { button(host, "Add to config.json").click(); });
    expect(host.textContent).toContain('"x" would not load: needs a "url"');
  });
});

describe("a configured server's card", () => {
  it("turns the server off and on with the version the page saw", async () => {
    await show({ ...empty, servers: [server("docs"), server("old", { enabled: false, rev: "b".repeat(32) })] });
    await act(async () => { card("docs").querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
    await act(async () => { card("old").querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
    expect(mutated).toEqual([
      ["/mcp/servers/docs", "PATCH", { enabled: false, rev: "a".repeat(32), confirm: true }],
      ["/mcp/servers/old", "PATCH", { enabled: true, rev: "b".repeat(32), confirm: true }],
    ]);
  });

  it("removes a server only after it is confirmed, and says when it changed meanwhile", async () => {
    await show({ ...empty, servers: [server("docs")] });
    // Remove is in the row's menu, not a button beside the switch.
    expect(card("docs").querySelector('button[aria-label="Remove docs"]')).toBeNull();
    await act(async () => { button(card("docs"), "More for docs").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent === "Remove")!.click(); });
    expect(mutated).toEqual([]);
    expect(document.body.textContent).toContain("Remove docs?");
    replies.push({ ok: false, error: "mcp_changed", name: "docs" });
    await act(async () => { button(document.body, "Remove").click(); });
    expect(document.body.textContent).toContain('"docs" changed in config.json since this page loaded');
    await act(async () => { button(document.body, "Remove").click(); });
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
    expect(mutated).toEqual([["/mcp/servers/docs", "DELETE", { rev: "a".repeat(32), confirm: true }], ["/mcp/servers/docs", "DELETE", { rev: "a".repeat(32), confirm: true }]]);
  });

  it("offers no switch where the page has no version to name (a plugin's server)", async () => {
    await show({ ...empty, live: { available: true, oauth: [], sessions: [{ sessionId: "s", connections: [{ name: "plugin:p:srv", status: "connected" }] }] } });
    expect(host.querySelector('[role="switch"]')).toBeNull();
  });
});
