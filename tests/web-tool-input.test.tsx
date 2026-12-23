// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ToolRow } from "../web/src/subagent.js";
import { shortenHome } from "../src/web/tool-line.js";
import { toolInputView, toolTitleView } from "../web/src/tool-input.js";
import { ToolCall } from "../web/src/tool-calls.js";
import { ToolSection } from "../web/src/components/ai/tool.js";

/** An opened tool call reads like the activity cards: a command line, not JSON; ~/ for a home folder; the file name over its folder. */

describe("tool input in words", () => {
  it("a home folder reads ~ wherever a path starts, and nothing else changes", () => {
    expect(shortenHome("cd /Users/owner/code/tomo && ls /home/dev/x \"/Users/owner\"")).toBe("cd ~/code/tomo && ls ~/x \"~\"");
    expect(shortenHome("/Users/Shared/file /usr/bin/Users/x a/Users/b/c")).toBe("/Users/Shared/file /usr/bin/Users/x a/Users/b/c");
  });
  it.each([
    ["cd /Users/alice;rm -rf target", "cd ~;rm -rf target"],
    ["cd /Users/alice&&ls", "cd ~&&ls"],
    ["cd /Users/alice && ls /home/bob.smith/x", "cd ~ && ls ~/x"],
    ["cat '/Users/alice'/a \"/home/bob\"", "cat '~'/a \"~\""],
    ["ls /Users/alice|wc", "ls ~|wc"],
    ["echo /Users/a$b/x", "echo /Users/a$b/x"],
  ])("the user name is only a user name's characters, and what follows it is kept: %s", (raw, shown) => {
    expect(shortenHome(raw)).toBe(shown);
  });
  it("a Bash call's input is its command; what Copy takes is the real one", () => {
    expect(toolInputView("Bash", JSON.stringify({ command: "cd /Users/owner/code && npm test", description: "Run the tests" }, null, 2), false))
      .toEqual({ text: "cd ~/code && npm test", copy: "cd /Users/owner/code && npm test" });
  });
  it("any other tool, or a Bash input cut short, keeps its JSON", () => {
    const raw = JSON.stringify({ query: "kyoto" }, null, 2);
    expect(toolInputView("WebSearch", raw, false)).toEqual({ text: raw, copy: raw });
    expect(toolInputView("Bash", '{\n  "command": "cat /Users/owner/a', true)).toEqual({ text: '{\n  "command": "cat ~/a', copy: '{\n  "command": "cat /Users/owner/a' });
  });
  it("a file tool's title is its verb, the folder and the file; others whole", () => {
    expect(toolTitleView("Read", "Read /Users/owner/code/tomo/src/store.ts"))
      .toEqual({ verb: "Read", dir: "~/code/tomo/src/", base: "store.ts", full: "Read /Users/owner/code/tomo/src/store.ts" });
    expect(toolTitleView("Grep", 'Grep "x"')).toEqual({ text: 'Grep "x"' });
  });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const row = (name: string, summary: string, input: Record<string, unknown>): ToolRow => ({ kind: "tool", id: "1:0", toolUseId: "t1", name, summary,
  input: JSON.stringify(input, null, 2), inputTruncated: false, result: { output: "ok", truncated: false, isError: false } });
const open = async (tool: ToolRow) => {
  await act(async () => root.render(createElement(ToolCall, { row: tool, running: false })));
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
};

describe("an opened tool call", () => {
  it("shows a Bash call's command line as its input, not JSON", async () => {
    await open(row("Bash", "Bash: cd /Users/owner/code/tomo && git log", { command: "cd /Users/owner/code/tomo && git log" }));
    expect(host.querySelector("pre")!.textContent).toBe("cd ~/code/tomo && git log");
    expect(host.querySelector("[data-slot=trace-title]")!.textContent).toBe("Bash: cd ~/code/tomo && git log");
  });
  it("titles a file call with its folder dimmed and the full path on hover", async () => {
    await open(row("Read", "Read /Users/owner/code/tomo/README.md", { file_path: "/Users/owner/code/tomo/README.md" }));
    const title = host.querySelector("[data-slot=trace-title]")!;
    expect(title.textContent).toBe("Read ~/code/tomo/README.md");
    expect(title.querySelector("[data-path-dir]")!.textContent).toBe("~/code/tomo/");
    expect(title.getAttribute("title")).toBe("Read /Users/owner/code/tomo/README.md");
  });
  it("keeps the raw JSON for a tool it does not special-case", async () => {
    await open(row("WebSearch", "WebSearch: kyoto", { query: "kyoto" }));
    expect(host.querySelector("pre")!.textContent).toBe(JSON.stringify({ query: "kyoto" }, null, 2));
  });
});

describe("Copy without the async clipboard", () => {
  it("selects the real value, never the shortened text on screen", async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    try {
      await act(async () => root.render(createElement(ToolSection, { label: "Input", text: "cat '~'/a", copy: "cat '/Users/alice'/a" })));
      await act(async () => host.querySelector<HTMLButtonElement>("[data-slot=code-block-copy-button]")!.click());
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(null))); });
      expect(window.getSelection()!.toString()).toBe("cat '/Users/alice'/a");
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard); else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });
  it("where copying fails too, shows the real value in place and selects it there; the button never says Copied", async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const exec = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
    try {
      await act(async () => root.render(createElement(ToolSection, { label: "Input", text: "cat '~'/a", copy: "cat '/Users/alice'/a" })));
      const button = host.querySelector<HTMLButtonElement>("[data-slot=code-block-copy-button]")!;
      await act(async () => button.click());
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(null))); });
      const shown = host.querySelector("pre:not([data-copy-source])")!;
      expect(shown.textContent).toBe("cat '/Users/alice'/a");
      expect(host.querySelector("[data-copy-source]")).toBeNull();
      const selection = window.getSelection()!;
      expect(selection.toString()).toBe("cat '/Users/alice'/a");
      expect(shown.contains(selection.anchorNode)).toBe(true);
      expect(button.getAttribute("aria-label")).not.toMatch(/copied/i);
    } finally {
      if (exec) Object.defineProperty(document, "execCommand", exec); else delete (document as { execCommand?: unknown }).execCommand;
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard); else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });
});
