/**
 * `lcm_rollup` / `lcm_prune` for a session on OpenCode (mcp/opencode-lcm-tools.ts)
 * and its context nudges (agent/opencode-context-nudger.ts), over a real
 * OpencodeContext on a temp store.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../src/config.js";
import { defineTool } from "../src/mcp/define-tool.js";
import { buildOpencodeLcmTools, withOpencodeLcmTools } from "../src/mcp/opencode-lcm-tools.js";
import { OpencodeContextNudger } from "../src/agent/opencode-context-nudger.js";
import { OpencodeContextStore } from "../src/runtime/opencode/context-store.js";
import { OpencodeContext } from "../src/runtime/opencode/context.js";
import type { QueryResult } from "../src/agent/live-session.js";
import type { RuntimeTool, RuntimeToolResult } from "../src/runtime/types.js";

const BIG = "B".repeat(3000);
const conversation = (): unknown[] => [
  { id: "m1", role: "user", content: [{ type: "text", text: "first question" }] },
  { id: "m2", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "read", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", id: "c1", name: "read", result: { type: "text", value: BIG } }] },
  { id: "m3", role: "assistant", content: [{ type: "text", text: "first answer" }] },
  { id: "m4", role: "user", content: [{ type: "text", text: "second question" }] },
  { id: "m5", role: "assistant", content: [{ type: "text", text: "second answer" }] },
];
const DAY = Date.parse("2026-12-01T10:00:00");

let dir: string;
let n = 0;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "tomo-oc-lcm-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function context(): OpencodeContext {
  n += 1;
  return new OpencodeContext({
    store: new OpencodeContextStore(join(dir, String(n))), key: "k", sessionID: "ses_t",
    storedMessages: async () => ["m1", "m2", "m3", "m4", "m5"].map((id, i) => ({ id, time: { created: DAY + i * 1000 } })),
  });
}

const tool = (ctx: OpencodeContext | undefined, name: string): RuntimeTool => {
  const found = buildOpencodeLcmTools({ sessionKey: "k", context: () => ctx }).find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
};
const body = (res: RuntimeToolResult) => {
  const block = res.content[0];
  if (block?.type !== "text") throw new Error("the result has no text block first");
  return JSON.parse(block.text) as Record<string, unknown>;
};

describe("lcm_rollup on OpenCode", () => {
  const saved = config.lcm.dailyFreshTail;
  afterEach(() => { config.lcm.dailyFreshTail = saved; });

  it("writes the block and says what it took out", async () => {
    config.lcm.dailyFreshTail = 2;
    const ctx = context();
    ctx.view(conversation());
    const res = await tool(ctx, "lcm_rollup").handler({ level: "daily", period: "2026-12-01", summary: "The day." }, {});
    expect(res.isError).toBeUndefined();
    expect(body(res)).toMatchObject({ status: "ok", blockTag: "daily 2026-12-01", messagesSummarized: 5 });
    expect(body(res)).not.toHaveProperty("warning");
    expect(JSON.stringify(ctx.view(conversation()))).toContain("The day.");
  });

  it("warns of a summary over its budget, as the Claude session's tool does", async () => {
    config.lcm.dailyFreshTail = 2;
    const ctx = context();
    ctx.view(conversation());
    expect(body(await tool(ctx, "lcm_rollup").handler({ level: "daily", period: "2026-12-01", summary: "a".repeat(8_000) }, {}))).toMatchObject({ summaryTokens: 2_000, summaryBudget: 1_500,
      warning: "summary is ~2000 tokens (budget 1500 for daily); if the period genuinely has irreducible texture this is fine, otherwise compress harder next time" });
  });

  it("is an error with nothing in the period, with no open conversation, and before any model call", async () => {
    const ctx = context();
    ctx.view(conversation());
    expect(body(await tool(ctx, "lcm_rollup").handler({ level: "daily", period: "2020-01-01", summary: "x" }, {}))).toMatchObject({ status: "error", error: "No messages found for daily 2020-01-01. Period format: YYYY-MM-DD (defaults to today, local time)." });
    expect((await tool(undefined, "lcm_rollup").handler({ level: "daily", summary: "x" }, {})).isError).toBe(true);
    expect(body(await tool(context(), "lcm_rollup").handler({ level: "daily", summary: "x" }, {}))).toMatchObject({ status: "error", error: expect.stringContaining("No model call") });
  });
});

describe("lcm_prune on OpenCode", () => {
  it("prunes, and a dry run only counts", async () => {
    const ctx = context();
    ctx.view(conversation());
    expect(body(await tool(ctx, "lcm_prune").handler({ dry_run: true }, {}))).toMatchObject({ status: "ok", dryRun: true, pruned: 1 });
    expect(JSON.stringify(ctx.view(conversation()))).toContain(BIG);
    expect(body(await tool(ctx, "lcm_prune").handler({}, {}))).toMatchObject({ status: "ok", pruned: 1 });
    expect(JSON.stringify(ctx.view(conversation()))).not.toContain(BIG);
  });

  it("refuses `tools`: it cannot prune some tools' results and not others, and says so instead of pruning them all", async () => {
    const ctx = context();
    ctx.view(conversation());
    const res = await tool(ctx, "lcm_prune").handler({ tools: ["read"] }, {});
    expect(res.isError).toBe(true);
    expect(JSON.stringify(ctx.view(conversation()))).toContain(BIG);
  });

  it("is an error with no open conversation", async () => {
    expect((await tool(undefined, "lcm_prune").handler({}, {})).isError).toBe(true);
  });
});

describe("withOpencodeLcmTools", () => {
  it("replaces the Claude session's two tools by name, in place, and leaves the rest", () => {
    const other = defineTool("note", "n", { a: z.string() }, async () => ({ content: [] }));
    const claudeRollup = defineTool("lcm_rollup", "claude", { a: z.string() }, async () => ({ content: [] }));
    const out = withOpencodeLcmTools([other, claudeRollup], { sessionKey: "k", context: () => undefined });
    expect(out.map((t) => t.name)).toEqual(["note", "lcm_rollup"]);
    expect(out[0]).toBe(other);
    expect(out[1]).not.toBe(claudeRollup);
  });
});

describe("OpencodeContextNudger", () => {
  const reading = (used: number, max = 10_000, estimated = false): QueryResult => ({ costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: used, contextMax: max, ...(estimated ? { contextEstimated: true } : {}) });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  function nudger(ctx: OpencodeContext | undefined, ok = true) {
    const sent: Array<{ message: string; key: string; options: unknown }> = [];
    const n = new OpencodeContextNudger({ context: () => ctx, handleCronMessage: vi.fn(async (message, key, options) => { sent.push({ message, key, options }); return ok; }) });
    return { n, sent };
  }

  it("asks for a prune first when tool results hold enough, as a silent housekeeping turn", async () => {
    const ctx = context();
    ctx.view(conversation());
    const { n, sent } = nudger(ctx);
    n.maybeNudge("k", reading(Math.ceil((config.lcm.nudgeAtPct / 100) * 7_000), 7_000));
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain("lcm_prune");
    expect(sent[0]!.options).toEqual({ showTyping: false, suppressDelivery: true });
    // The ladder (decideContextNudge): the same reading next asks for a daily rollup, and then nothing more.
    n.maybeNudge("k", reading(Math.ceil((config.lcm.nudgeAtPct / 100) * 7_000), 7_000));
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.message).toContain('level "daily"');
    n.maybeNudge("k", reading(Math.ceil((config.lcm.nudgeAtPct / 100) * 7_000), 7_000));
    await settle();
    expect(sent).toHaveLength(2);
  });

  it("asks for rollups of the raw days at the compact rung", async () => {
    const ctx = context();
    ctx.view(conversation());
    const { n, sent } = nudger(ctx);
    n.maybeNudge("k", reading(9_500));
    await settle();
    expect(sent[0]!.message).toContain("lcm_rollup");
    expect(sent[0]!.message).toContain("2026-12-01");
  });

  it("does nothing below the line, without a window, or without an open conversation", async () => {
    const ctx = context();
    ctx.view(conversation());
    const { n, sent } = nudger(ctx);
    n.maybeNudge("k", reading(100));
    n.maybeNudge("k", reading(9_500, 0));
    n.maybeNudge("k", null);
    nudger(undefined).n.maybeNudge("k", reading(9_500));
    await settle();
    expect(sent).toHaveLength(0);
  });

  it("uses Tomo's estimate of the view when the provider gave no reading", async () => {
    const ctx = context();
    ctx.view(conversation());
    const { n, sent } = nudger(ctx);
    const estimate = ctx.viewTokens()!;
    n.maybeNudge("k", reading(0, Math.ceil(estimate / 0.9), true));
    await settle();
    expect(sent).toHaveLength(1);
  });

  it("never nudges an owner's task: it has no lcm tools, and its overflow is compacted for it", async () => {
    const ctx = context();
    ctx.view(conversation());
    const { n, sent } = nudger(ctx);
    n.maybeNudge("task:s1", reading(9_500));
    await settle();
    expect(sent).toHaveLength(0);
  });

  it("does not take an estimated reading for a measure: Tomo's own estimate of the view decides", async () => {
    const ctx = context();
    ctx.view(conversation());
    const { n, sent } = nudger(ctx);
    // The session's estimate (the turn's own tokens) says 95%; the view is far below the line.
    n.maybeNudge("k", reading(9_500, 10_000, true));
    await settle();
    expect(ctx.viewTokens()!).toBeLessThan(5_000);
    expect(sent).toHaveLength(0);
  });

  it("clears the latch when the nudge turn did not run, so the next turn nudges again", async () => {
    const ctx = context();
    ctx.view(conversation());
    const { n, sent } = nudger(ctx, false);
    n.maybeNudge("k", reading(9_500));
    await settle();
    n.maybeNudge("k", reading(9_500));
    await settle();
    expect(sent).toHaveLength(2);
  });
});
