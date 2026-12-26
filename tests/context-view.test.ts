import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { readContextView } from "../src/agent/context-view.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-context-view-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const view = (...lines: Array<object | string>) => {
  const path = join(dir, "s.jsonl");
  writeFileSync(path, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));
  return readContextView(path)!;
};
const user = (uuid: string, parentUuid: string | null, extra: object = {}) =>
  ({ type: "user", uuid, parentUuid, message: { role: "user", content: [{ type: "text", text: `text of ${uuid}` }] }, ...extra });
const answer = (uuid: string, parentUuid: string) => ({ type: "assistant", uuid, parentUuid, message: { role: "assistant", content: [] } });

describe("readContextView", () => {
  it("shows the prompts on the chain of the newest record, whatever kinds of records are between, and past a torn line", () => {
    const v = view(user("a", null), { type: "attachment", uuid: "x", parentUuid: "a" }, answer("b", "x"), "{torn", user("c", "b", { message: { content: "plain" } }));
    expect(v.promptText("a")).toBe("text of a");
    expect(v.promptText("c")).toBe("plain");
    expect(v.promptText("b")).toBeUndefined();
    expect(v.promptText("nowhere")).toBeUndefined();
  });

  it("does not show one on a branch the conversation left", () => {
    const v = view(user("a", null), user("left", "a"), answer("b", "a"));
    expect(v.promptText("left")).toBeUndefined();
    expect(v.promptText("a")).toBe("text of a");
  });

  it("is not led off the chain by a subagent's records", () => {
    const v = view(user("a", null), answer("b", "a"), user("side", null, { isSidechain: true }));
    expect(v.promptText("a")).toBe("text of a");
    expect(v.promptText("side")).toBeUndefined();
  });

  it("does not show what is before a compact boundary, even one linked to it", () => {
    const v = view(user("a", null), { type: "system", subtype: "compact_boundary", uuid: "cut", parentUuid: "a" }, user("b", "cut"));
    expect(v.promptText("a")).toBeUndefined();
    expect(v.promptText("b")).toBe("text of b");
  });

  it("stops where a parent is missing, or the chain loops", () => {
    expect(view(user("a", null), user("b", "gone")).promptText("a")).toBeUndefined();
    expect(view(user("a", "b"), user("b", "a")).promptText("a")).toBe("text of a");
  });

  it("names another state after each compaction, the CLI's or Tomo's, and the same one otherwise", () => {
    const base = [user("a", null), answer("b", "a")];
    const before = view(...base).compactions;
    expect(view(...base, user("c", "b")).compactions).toBe(before);
    const boundary = view(...base, { type: "system", subtype: "compact_boundary", uuid: "cut", parentUuid: null }).compactions;
    const summary = view(user("sum", null, { isCompactSummary: true }), answer("b", "sum")).compactions;
    expect(new Set([before, boundary, summary]).size).toBe(3);
  });

  it("is undefined for a file that is not there", () => {
    expect(readContextView(join(dir, "none.jsonl"))).toBeUndefined();
  });
});
