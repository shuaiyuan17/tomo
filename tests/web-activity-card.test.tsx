import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentItem, ToolActivity, ToolOutcome } from "../src/web/protocol.js";
import { groupRows, viewRows, type ToolRow } from "../web/src/subagent.js";
import { ActivityCard } from "../web/src/activity-card.js";
import { TurnBlock, type TurnStep } from "../web/src/tool-calls.js";
import { isAskRow, leftFamily } from "../web/src/activity.js";

const I = (tool: string) => `mcp__tomo-internal__${tool}`;
let n = 0;
const call = (activity: ToolActivity | undefined, result?: { outcome?: ToolOutcome; isError?: boolean; reason?: string; output?: string }, name?: string): SubagentItem[] => {
  const id = `toolu_${++n}abcdefghijklmnop`;
  const tool = name ?? I(activity?.kind ?? "task_spawn");
  return [{ kind: "tool", id: `${n}:0`, toolUseId: id, name: tool, summary: `${tool}: {"raw":true}`, input: '{"raw":true}', inputTruncated: false, ts: 1_000,
    ...(activity ? { activity } : {}) },
  ...(result ? [{ kind: "result" as const, id: `${n}:1`, toolUseId: id, output: result.output ?? "ok", truncated: false, isError: result.isError === true, ts: 3_000,
    ...(result.outcome ? { outcome: result.outcome } : {}), ...(result.reason ? { reason: result.reason } : {}) }] : [])];
};
const row = (items: SubagentItem[]) => viewRows(items)[0] as ToolRow;
const card = (r: ToolRow, opts: { running?: boolean; rawOpen?: boolean } = {}) =>
  renderToStaticMarkup(createElement(ActivityCard, { row: r, running: opts.running ?? false, rawOpen: opts.rawOpen ?? false, onRawOpen: () => undefined }));

const perm: ToolActivity = { kind: "request_permission", path: "~/Documents/taxes", access: "read", reason: "To find last year's return" };
const spawn: ToolActivity = { kind: "task_spawn", title: "Activity cards", brief: "Build the cards", model: "claude-opus-5-5" };

describe("the raw-data button", () => {
  it("closed: only the button; open: the call's full name, id, input and output, and what the data is", () => {
    const r = row(call(perm, { outcome: { status: "pending" }, output: "Asked the owner." }));
    const closed = card(r);
    expect(closed).toContain('aria-label="Raw data"');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('data-slot="activity-raw"');
    const open = card(r, { rawOpen: true });
    expect(open).toContain('data-slot="activity-raw"');
    expect(open).toContain("mcp__tomo-internal__request_permission");
    expect(open).toContain("Asked the owner.");
    expect(open).toContain("clipped at 4,000 characters");
    expect(open).toContain("Copy JSON");
  });
  it("one labelled copy for the whole call, then one per section: no separate icon for the call id", () => {
    const r = row(call(perm, { outcome: { status: "pending" }, output: "Asked the owner." }));
    const open = card(r, { rawOpen: true });
    const copies = open.match(/data-slot="code-block-copy-button"/g) ?? [];
    // Header (labelled "Copy JSON"), INPUT, OUTPUT.
    expect(copies).toHaveLength(3);
    expect(open).not.toContain("Copy call ID");
    expect(open).toMatch(/<span aria-hidden="true">Copy JSON<\/span>/);
  });
  it("its open state is kept by the call id in the chat's choices", () => {
    const r = row(call(perm, { outcome: { status: "pending" } }));
    const block: TurnStep = { kind: "card", key: `card:${r.toolUseId}`, row: r };
    const shown = renderToStaticMarkup(createElement(TurnBlock, { block, running: false, choices: { [`raw:${r.toolUseId}`]: true }, onChoice: () => undefined }));
    expect(shown).toContain('data-slot="activity-raw"');
  });
});

describe("cards in the turn", () => {
  it("a request splits a run of lines; it is never folded into a group", () => {
    const items = [...call({ kind: "task_status", id: "s1" }, { outcome: {} }), ...call({ kind: "task_status", id: "s2" }, { outcome: {} }),
      ...call({ kind: "request_credential", name: "token", purpose: "x" }, { outcome: {} }), ...call({ kind: "task_status", id: "s3" }, { outcome: {} })];
    expect(groupRows(viewRows(items)).map((b) => b.kind)).toEqual(["group", "card", "tool"]);
  });
  it("only a request is a card in the turn; a read, an unknown kind and a call without an activity stay lines", () => {
    expect(isAskRow(row(call({ kind: "request_permission", path: "~/x", access: "read", reason: "y" }, { outcome: {} })))).toBe(true);
    expect(leftFamily(row(call(spawn, { outcome: {} })))).toBe("task");
    for (const r of [row(call({ kind: "task_status", id: "s1" }, { outcome: {} })), row(call(undefined, { outcome: {} })), row(call({ kind: "memory_teleport" } as unknown as ToolActivity, { outcome: {} })),
      row(call({ kind: "memory_read", path: "travel.md" }, { outcome: { count: 6 } }))]) {
      expect(isAskRow(r)).toBe(false);
      expect(leftFamily(r)).toBeUndefined();
    }
  });
  it("an unknown kind renders nothing as a card (the caller keeps the line)", () => {
    expect(card(row(call(spawn, { outcome: {} })))).toBe("");
    expect(card(row(call({ kind: "task_status", id: "s1" }, { outcome: {} })))).toBe("");
  });
});

describe("permission and credential cards", () => {
  const cred: ToolActivity = { kind: "request_credential", name: "github-token", purpose: "Open PRs" };
  it("permission: access, path, the reason quoted; the footer says only that it was sent (never the final answer)", () => {
    const shown = card(row(call(perm, { outcome: { status: "pending" } })));
    expect(shown).toContain("Asked you for access");
    expect(shown).toContain(">Read<");
    expect(shown).toContain("~/Documents/taxes");
    expect(shown).toContain("“To find last year&#x27;s return”");
    expect(shown).toContain("Request sent");
    expect(card(row(call(perm, { outcome: { status: "already_allowed" } })))).toContain("Already allowed");
    expect(card(row(call(perm)), { running: true })).toContain("Asking you for access");
    expect(card(row(call(perm, { isError: true, reason: "Not in a group." })))).toContain("Not in a group.");
  });
  it("without a result once the turn is over it claims neither way", () => {
    const shown = card(row(call(perm)));
    expect(shown).toContain('data-state="unknown"');
    expect(shown).toContain("may or may not have happened");
    expect(shown).not.toContain("shimmer");
  });
  it("credential: its name, purpose, where it was asked; never a value", () => {
    const shown = card(row(call(cred, { outcome: { status: "pending", channel: "telegram" } })));
    expect(shown).toContain("Asked you for a credential");
    expect(shown).toContain("github-token");
    expect(shown).toContain("Asked on Telegram");
    expect(card(row(call(cred)), { running: true })).toContain("Asking you for a credential");
    expect(card(row(call(cred, { isError: true, reason: "No channel to ask on." })))).toContain("No channel to ask on.");
  });
});

describe("memory reads", () => {
  it("reads stay lines, with what they found; the fold counts them in words", () => {
    const items = [...call({ kind: "memory_read", path: "a.md" }, { outcome: { count: 6 } }), ...call({ kind: "memory_read", path: "b.md" }, { outcome: { count: 2 } }),
      ...call({ kind: "memory_search", query: "kyoto" }, { outcome: { count: 3 } })];
    const [block] = groupRows(viewRows(items));
    expect(block.kind).toBe("group");
    const html = renderToStaticMarkup(createElement(TurnBlock, { block: block as Extract<typeof block, { kind: "group" }>, running: false, choices: { [(block as { key: string }).key]: true }, onChoice: () => undefined }));
    expect(html).toContain("Read memory 2 times, searched memory");
    expect(html).toContain("searched memory");
    expect(html).toContain("Read a.md");
    expect(html).toContain("Searched memory for “kyoto”");
  });
});

describe("Study links to a memory file", () => {
  it("encodes the path, refuses private/, and reads it back", async () => {
    const { memoryFileHash, memoryPathFromFocus, focusFromHash, viewFromHash } = await import("../web/src/study-data.js");
    const hash = memoryFileHash("work/a b.md");
    expect(hash).toBe("#study/memory/work%2Fa%20b.md");
    expect(viewFromHash(hash)).toBe("memory");
    expect(memoryPathFromFocus(focusFromHash(hash))).toBe("work/a b.md");
    expect(memoryFileHash("private/x.md")).toBe("#study/memory");
    expect(memoryFileHash("Private/x.md")).toBe("#study/memory");
    expect(focusFromHash("#study/cron/c7f2a91e")).toBe("c7f2a91e");
  });
});
