import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { getSdkSessionPath } from "../src/sessions/index.js";
import { sdkSessionsDirForWorkspace } from "../src/runtime-paths.js";
import { getCompactTriggerPath } from "../src/lcm/compact.js";
import { computeContextStats, estimateTokens } from "../src/lcm/stats.js";
import {
  forceArchivePlaceholder, forceCompactSession, renderEventForSummary, selectOldestStretch, summaryRejection, type StretchForSummary,
} from "../src/lcm/force-compact.js";
import { SummaryCallError } from "../src/lcm/summary-failure.js";
import { ForceCompactor, SUMMARY_WAIT_MS, type ForceCompactorDeps } from "../src/agent/force-compactor.js";
import type { ForceCompactReport } from "../src/lcm/force-compact.js";
import { capStaleUsage, capStaleUsageInFile } from "../src/lcm/stale-usage.js";
import { cliAnchorUsage } from "./helpers/cli-usage-reading.js";

/**
 * The disk half of a forced compaction against the INSTALLED SDK's loader
 * (the same chain check every LCM rewrite goes through), with a scripted
 * summary function in place of the model call.
 */

let root: string;
let workspace: string;
let sdkSessionsDir: string;
let sessionsDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-force-compact-")));
  const home = join(root, "home");
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  sdkSessionsDir = sdkSessionsDirForWorkspace(workspace, home);
  mkdirSync(sdkSessionsDir, { recursive: true });
  sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const DAY = (d: number, h: number, m: number) => new Date(2026, 10, d, h, m, 0).toISOString();

interface Built { sessionId: string; uuidsByDay: Map<number, string[]>; lastAssistantUuid: string }

/**
 * Three days of conversation (Nov 22–24), each `perDay` exchanges of ~`chars`
 * characters; a tool round inside day 22; the last assistant reply carries a
 * huge stale usage reading, which the CLI takes as its anchor. Optional giant
 * tool result in the last day.
 */
function build(opts: { perDay?: number; chars?: number; giantToolResult?: number; usage?: number } = {}): Built {
  const sessionId = randomUUID();
  const perDay = opts.perDay ?? 6;
  const chars = opts.chars ?? 2000;
  const envelope = { isSidechain: false, userType: "external", entrypoint: "sdk-ts", cwd: workspace, sessionId, version: "2.1.330", gitBranch: "main" };
  const lines: string[] = [];
  const uuidsByDay = new Map<number, string[]>();
  let parent: string | null = null;
  let n = 0;
  let lastAssistantUuid = "";
  const push = (type: "user" | "assistant", day: number, minute: number, content: unknown, usage?: Record<string, unknown>) => {
    const uuid = randomUUID();
    n++;
    lines.push(JSON.stringify({
      parentUuid: parent, ...envelope, type, uuid, timestamp: DAY(day, 9, minute),
      message: type === "assistant"
        ? { model: "claude-opus-5-5", id: `msg_${n}`, type: "message", role: "assistant", content, stop_reason: "end_turn", usage: usage ?? { input_tokens: 100, output_tokens: 10 } }
        : { role: "user", content },
    }));
    parent = uuid;
    uuidsByDay.set(day, [...(uuidsByDay.get(day) ?? []), uuid]);
    if (type === "assistant") lastAssistantUuid = uuid;
    return uuid;
  };
  const filler = (tag: string) => `${tag} ${"lorem ipsum dolor sit amet ".repeat(Math.ceil(chars / 27))}`.slice(0, chars);
  for (const day of [22, 23, 24]) {
    for (let i = 0; i < perDay; i++) {
      push("user", day, i * 2, [{ type: "text", text: filler(`[telegram · day ${day} #${i}] question`) }]);
      if (day === 22 && i === 1) {
        push("assistant", day, i * 2, [{ type: "tool_use", id: `toolu_${day}_${i}`, name: "Bash", input: { command: "ls" } }]);
        push("user", day, i * 2, [{ type: "tool_result", tool_use_id: `toolu_${day}_${i}`, content: "a\nb\nc" }]);
      }
      if (day === 24 && i === perDay - 1 && opts.giantToolResult) {
        push("assistant", day, i * 2 + 1, [{ type: "tool_use", id: "toolu_giant", name: "Read", input: { file_path: "/big" } }]);
        push("user", day, i * 2 + 1, [{ type: "tool_result", tool_use_id: "toolu_giant", content: "x".repeat(opts.giantToolResult) }]);
      }
      const last = day === 24 && i === perDay - 1;
      push("assistant", day, i * 2 + 1, [{ type: "text", text: filler(`answer day ${day} #${i}`) }],
        last && opts.usage ? { input_tokens: 3, cache_read_input_tokens: opts.usage, cache_creation_input_tokens: 0, output_tokens: 200, iterations: [{ type: "message", input_tokens: 3, cache_read_input_tokens: opts.usage, cache_creation_input_tokens: 0, output_tokens: 200 }] } : undefined);
    }
  }
  writeFileSync(getSdkSessionPath(sessionId, sdkSessionsDir), lines.join("\n") + "\n");
  return { sessionId, uuidsByDay, lastAssistantUuid };
}

/** Splice records into a chain at `at`, re-linking parentUuid so they stay on it. */
type ChainRecord = { uuid?: unknown; parentUuid?: unknown; [key: string]: unknown };
function insertOnChain(events: ChainRecord[], at: number, ...records: ChainRecord[]): void {
  let parent: unknown = at > 0 ? events[at - 1].uuid : null;
  for (const r of records) { r.parentUuid = parent; parent = r.uuid; }
  if (events[at]) events[at].parentUuid = parent;
  events.splice(at, 0, ...records);
}
const fileEvents = (sessionId: string) => readFileSync(getSdkSessionPath(sessionId, sdkSessionsDir), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const chain = async (sessionId: string) => (await getSessionMessages(sessionId, { dir: workspace })).map((m) => m.uuid);
const estimate = (sessionId: string) => computeContextStats(sessionId, sdkSessionsDir)!.totalTokens;

/** A window that puts `contextUsed` (content + 2000 overhead) at `pct` %. */
function windowAt(sessionId: string, pct: number) {
  const contextUsed = estimate(sessionId) + 2000;
  return { contextUsed, contextMax: Math.ceil(contextUsed / (pct / 100)) };
}

describe("stale usage cap (the CLI's local window check)", () => {
  it("reads the newest real assistant usage the way the CLI does: iterations, skip zero and synthetic, stop at a boundary", () => {
    const a = (usage: unknown, model = "claude-opus-5-5") => ({ type: "assistant", message: { model, usage } });
    expect(cliAnchorUsage([a({ input_tokens: 10, output_tokens: 1 }), a({ input_tokens: 0, output_tokens: 0 })])).toBe(11);
    expect(cliAnchorUsage([a({ input_tokens: 10, output_tokens: 1 }), a({ input_tokens: 999, output_tokens: 1 }, "<synthetic>")])).toBe(11);
    expect(cliAnchorUsage([a({ input_tokens: 5, cache_read_input_tokens: 900, output_tokens: 1, iterations: [{ type: "message", input_tokens: 1, cache_read_input_tokens: 970_000, cache_creation_input_tokens: 0, output_tokens: 6 }] })])).toBe(970_007);
    expect(cliAnchorUsage([a({ input_tokens: 10, output_tokens: 1 }), { type: "system", subtype: "compact_boundary" }])).toBe(0);
    expect(cliAnchorUsage([{ type: "user", message: { content: "x" } }])).toBeUndefined();
  });

  it("caps every reading above the ceiling (zeroing would only fall through to the next stale one)", () => {
    const entries = [
      { type: "assistant", uuid: "a", message: { model: "m", usage: { input_tokens: 1, cache_read_input_tokens: 960_000, output_tokens: 100 } } },
      { type: "assistant", uuid: "b", message: { model: "m", usage: { input_tokens: 2, cache_read_input_tokens: 977_000, output_tokens: 300, iterations: [{ type: "message", input_tokens: 2, cache_read_input_tokens: 977_000, cache_creation_input_tokens: 0, output_tokens: 300 }] } } },
      { type: "assistant", uuid: "c", message: { model: "m", usage: { input_tokens: 50, output_tokens: 5 } } },
    ] as never[];
    expect(cliAnchorUsage(entries)).toBe(55);
    const zeroed = structuredClone(entries) as Array<{ message: { usage: Record<string, number> } }>;
    zeroed[2].message.usage = { input_tokens: 0, output_tokens: 0 };
    zeroed[1].message.usage = { input_tokens: 0, output_tokens: 0 } as never;
    expect(cliAnchorUsage(zeroed as never)).toBe(960_101); // why zeroing is not a fix
    const capped = capStaleUsage(entries, 50_000);
    expect(capped).toBe(2);
    expect(cliAnchorUsage(entries.slice(0, 2))).toBeLessThanOrEqual(50_000);
    const b = (entries[1] as { message: { usage: Record<string, unknown> }; tomoUsageCapped?: { from: number } });
    expect(b.message.usage.iterations).toBeUndefined();
    expect(b.tomoUsageCapped?.from).toBe(977_302);
    expect((entries[2] as { message: { usage: Record<string, number> } }).message.usage.input_tokens).toBe(50);
  });

  it("rewrites the file with only usage changed (the loader's chain is identical)", async () => {
    const b = build({ usage: 977_000 });
    const before = await chain(b.sessionId);
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBe(977_203);
    const r = capStaleUsageInFile({ sdkSessionId: b.sessionId, sdkSessionsDir, overhead: 2_000 });
    expect(r).toEqual({ success: true, capped: 1 });
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBe(2_000 + estimate(b.sessionId));
    expect(await chain(b.sessionId)).toEqual(before);
    expect(capStaleUsageInFile({ sdkSessionId: b.sessionId, sdkSessionsDir, overhead: 2_000 })).toEqual({ success: true, capped: 0 });
  });

  it("caps the anchor at what the context held THROUGH it: the CLI adds the tail after it itself", () => {
    const b = build({ usage: 977_000 });
    const path = getSdkSessionPath(b.sessionId, sdkSessionsDir);
    const events = fileEvents(b.sessionId);
    const tail = { ...events.find((e) => e.type === "user"), uuid: randomUUID(), parentUuid: events.at(-1).uuid, timestamp: DAY(24, 23, 0), message: { role: "user", content: "x".repeat(40_000) } };
    writeFileSync(path, [...events, tail].map((e) => JSON.stringify(e)).join("\n") + "\n");
    capStaleUsageInFile({ sdkSessionId: b.sessionId, sdkSessionsDir, overhead: 2_000 });
    const after = fileEvents(b.sessionId);
    const anchor = cliAnchorUsage(after)!;
    const tailTokens = estimateTokens("x".repeat(40_000));
    expect(anchor).toBe(2_000 + estimate(b.sessionId) - tailTokens);
    // What the CLI checks — anchor + its estimate of what follows — is the whole conversation once, not the tail twice.
    expect(anchor + tailTokens).toBe(2_000 + estimate(b.sessionId));
  });

  it("leaves a reading uncapped when its ancestry does not resolve (a missing parent): a partial sum would cap it too low", () => {
    const b = build({ usage: 977_000 });
    const path = getSdkSessionPath(b.sessionId, sdkSessionsDir);
    const events = fileEvents(b.sessionId);
    // Day 24 loses its link to day 23: the walk from the stale reading stops short of a root.
    const firstOf24 = events.find((e) => e.uuid === b.uuidsByDay.get(24)![0]);
    firstOf24.parentUuid = randomUUID();
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const r = capStaleUsageInFile({ sdkSessionId: b.sessionId, sdkSessionsDir, overhead: 2_000 });
    expect(r.success).toBe(true);
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBe(977_000 + 3 + 200);
  });
});

describe("selectOldestStretch", () => {
  it("takes the oldest whole day, outside the fresh tail", () => {
    const b = build();
    const s = selectOldestStretch(fileEvents(b.sessionId), { freshTail: 4, maxInputTokens: 150_000 })!;
    expect(s.blockTag).toBe("daily 2026-11-22");
    expect(s.label).toBe("whole day 2026-11-22");
    expect(s.firstUuid).toBe(b.uuidsByDay.get(22)![0]);
    expect(s.lastUuid).toBe(b.uuidsByDay.get(22)!.at(-1));
    expect(s.text).toContain("day 22 #0");
    expect(s.text).not.toContain("day 23");
  });

  it("cuts a day over the input cap to a prefix, never right before a tool result", () => {
    const b = build({ chars: 4000 });
    const events = fileEvents(b.sessionId);
    const conv = events.filter((e) => e.type === "user" || e.type === "assistant");
    const callAt = conv.findIndex((e) => JSON.stringify(e.message.content).includes("tool_use"));
    // A cap that ends the stretch exactly on the tool call: its result would be left behind, orphaned.
    const cap = conv.slice(0, callAt + 1).reduce((sum, e) => sum + estimateTokens(renderEventForSummary(e)), 0);
    const s = selectOldestStretch(events, { freshTail: 4, maxInputTokens: cap })!;
    expect(s.label).toBe("part of 2026-11-22");
    expect(s.lastUuid).not.toBe(conv[callAt].uuid);
    expect(s.lastUuid).toBe(conv[callAt - 1].uuid);
    const kept = events.slice(events.findIndex((e) => e.uuid === s.lastUuid) + 1).find((e) => e.type === "user" || e.type === "assistant");
    expect(JSON.stringify(kept.message.content)).not.toContain("tool_result");
  });

  it("stops before an unrelated summary block, and merges the same day's own block", () => {
    const b = build({ perDay: 2 });
    const events = fileEvents(b.sessionId);
    const firstOf23 = events.findIndex((e) => e.uuid === b.uuidsByDay.get(23)![0]);
    insertOnChain(events, firstOf23, { type: "user", uuid: "blk", isCompactSummary: true, blockTag: "weekly 2026-W47", timestamp: DAY(23, 0, 0), message: { role: "user", content: "[weekly]" } });
    const s = selectOldestStretch(events, { freshTail: 1, maxInputTokens: 150_000 })!;
    expect(s.blockTag).toBe("daily 2026-11-22");
    expect(s.text).not.toContain("[weekly]");

    const own = fileEvents(b.sessionId);
    insertOnChain(own, 0, { type: "user", uuid: "own", isCompactSummary: true, blockTag: "daily 2026-11-22", timestamp: DAY(22, 8, 0), message: { role: "user", content: "[daily 2026-11-22 — 9 events summarized]\n\nMorning: decided X." } });
    const s2 = selectOldestStretch(own, { freshTail: 1, maxInputTokens: 150_000 })!;
    expect(s2.existingBlock).toBe("Morning: decided X.");
    expect(s2.text).toContain("Morning: decided X.");
  });

  it("takes only a run of raw events: stops at any block, and never tags it so a later same-day block is absorbed", () => {
    const b = build({ chars: 4000 });
    const events = fileEvents(b.sessionId);
    const day22 = b.uuidsByDay.get(22)!;
    const at = events.findIndex((e) => e.uuid === day22[6]);
    insertOnChain(events, at,
      { type: "user", uuid: "wk", isCompactSummary: true, blockTag: "weekly 2026-W47", timestamp: DAY(22, 12, 0), message: { role: "user", content: "[weekly]\n\nWEEKLY-TEXT" } },
      { type: "user", uuid: "late", isCompactSummary: true, blockTag: "daily 2026-11-22", timestamp: DAY(22, 12, 1), message: { role: "user", content: "[daily]\n\nevening" } });
    const s = selectOldestStretch(events, { freshTail: 4, maxInputTokens: 150_000 })!;
    const range = events.slice(events.findIndex((e) => e.uuid === s.firstUuid), events.findIndex((e) => e.uuid === s.lastUuid) + 1);
    expect(range.some((e) => e.isCompactSummary)).toBe(false);
    expect(s.lastUuid).toBe(day22[5]);
    // The day's own block sits after the run: the day's tag would make the rewrite absorb it (and the weekly between).
    expect(s.blockTag).toBeUndefined();
    expect(s.text).not.toContain("WEEKLY-TEXT");
  });

  it("does not end a run on a tool call whose result sits behind a summary block", () => {
    const b = build({ chars: 4000 });
    const events = fileEvents(b.sessionId);
    const resultAt = events.findIndex((e) => JSON.stringify(e.message?.content ?? "").includes("tool_result"));
    events.splice(resultAt, 0, { type: "user", uuid: "blk", isCompactSummary: true, blockTag: "weekly 2026-W47", timestamp: DAY(22, 9, 2), message: { role: "user", content: "[weekly]" } });
    const s = selectOldestStretch(events, { freshTail: 4, maxInputTokens: 150_000 });
    const call = events[resultAt - 1];
    expect(JSON.stringify(call.message.content)).toContain("tool_use");
    expect(s?.lastUuid).not.toBe(call.uuid);
  });

  it("skips an uncuttable oldest run (call | block | result) and takes the next safe one", () => {
    const b = build({ chars: 4000 });
    const all = fileEvents(b.sessionId);
    const resultAt = all.findIndex((e) => JSON.stringify(e.message?.content ?? "").includes("tool_result"));
    const events = all.slice(resultAt - 1);
    insertOnChain(events, 1, { type: "user", uuid: "blk", isCompactSummary: true, blockTag: "weekly 2026-W47", timestamp: DAY(22, 9, 2), message: { role: "user", content: "[weekly]" } });
    const s = selectOldestStretch(events, { freshTail: 4, maxInputTokens: 150_000 })!;
    expect(s).not.toBeNull();
    const firstAt = events.findIndex((e) => e.uuid === s.firstUuid);
    expect(firstAt).toBeGreaterThan(2);
  });

  it("never starts on the second record of a split assistant message, even with a block between the records", () => {
    const b = build();
    const events = fileEvents(b.sessionId);
    const callAt = events.findIndex((e) => JSON.stringify(e.message?.content ?? "").includes("tool_use"));
    const call = events[callAt];
    const second = { ...call, uuid: randomUUID(), parentUuid: "blk", message: { ...call.message, content: [{ type: "tool_use", id: "toolu_b", name: "Bash", input: {} }] } };
    const blk = { type: "user", uuid: "blk", isCompactSummary: true, blockTag: "weekly 2026-W47", timestamp: call.timestamp, message: { role: "user", content: "[weekly]" } };
    const sliced = [call, blk, second, ...events.slice(callAt + 1)];
    const s = selectOldestStretch(sliced, { freshTail: 4, maxInputTokens: 150_000 })!;
    expect(s.firstUuid).not.toBe(second.uuid);
  });

  it("aims at the active chain: an abandoned branch is neither a start nor summary input", () => {
    const b = build({ perDay: 2 });
    const events = fileEvents(b.sessionId);
    const orphan = { ...events[0], uuid: randomUUID(), parentUuid: null, timestamp: DAY(21, 9, 0), message: { role: "user", content: "ABANDONED-BRANCH" } };
    const s = selectOldestStretch([orphan, ...events], { freshTail: 1, maxInputTokens: 150_000 })!;
    expect(s.blockTag).toBe("daily 2026-11-22");
    expect(s.text).not.toContain("ABANDONED-BRANCH");
  });

  it("starts on a turn boundary, never on a leftover tool result", () => {
    const b = build();
    const events = fileEvents(b.sessionId);
    const resultAt = events.findIndex((e) => JSON.stringify(e.message?.content ?? "").includes("tool_result"));
    const s = selectOldestStretch(events.slice(resultAt), { freshTail: 4, maxInputTokens: 150_000 })!;
    expect(s.firstUuid).not.toBe(events[resultAt].uuid);
  });

  it("starts after the last SDK compact boundary (nothing before it is on the chain)", () => {
    const b = build({ perDay: 2 });
    const events = fileEvents(b.sessionId);
    const at = events.findIndex((e) => e.uuid === b.uuidsByDay.get(23)![0]);
    // As the SDK writes one: the boundary starts a new chain, the next record hangs off it.
    events.splice(at, 0, { type: "system", subtype: "compact_boundary", uuid: "bnd", parentUuid: null, timestamp: DAY(23, 0, 0) });
    events[at + 1].parentUuid = "bnd";
    expect(selectOldestStretch(events, { freshTail: 1, maxInputTokens: 150_000 })!.blockTag).toBe("daily 2026-11-23");
  });

  it("refuses a summary that is empty, an error, or far too long", () => {
    expect(summaryRejection("")).toMatch(/empty/);
    expect(summaryRejection("Prompt is too long")).toMatch(/short|error/);
    expect(summaryRejection("API Error: 529 overloaded — the summary model is unavailable right now, try later")).toMatch(/error/);
    expect(summaryRejection(`Error: the build failed all morning. ${"The owner and Tomo traced it to a stale lock file. ".repeat(12)}`)).toBeNull();
    expect(summaryRejection("x ".repeat(40_000))).toMatch(/over/);
    expect(summaryRejection("2026-11-22: owner asked about the release; decided to ship Friday.")).toBeNull();
  });
});

describe("forceCompactSession", () => {
  const common = () => ({ sdkSessionsDir, sessionsDir, workspaceDir: workspace, freshTail: 4 });

  it("stops after prune when that alone gets under the safe line (no model call)", async () => {
    const b = build({ giantToolResult: 200_000, usage: 977_000 });
    const w = windowAt(b.sessionId, 96);
    const summarize = vi.fn(async () => "never");
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...w, summarize });
    expect(summarize).not.toHaveBeenCalled();
    expect(r.pruned?.entries).toBeGreaterThan(0);
    expect(r.reachedSafe).toBe(true);
    expect(r.summarized).toEqual([]);
    // Even after a prune-only run, the stale reading is capped at the estimate of what is left.
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBe(r.afterTokens);
    expect(r.afterTokens).toBeLessThanOrEqual(Math.floor(w.contextMax * 0.7));
    expect(existsSync(getCompactTriggerPath(b.sessionId, sdkSessionsDir))).toBe(false);
  });

  it("summarizes the oldest day with a separate call fed only that day, through the checked rewrite", async () => {
    const b = build({ usage: 977_000 });
    const w = windowAt(b.sessionId, 96);
    const before = await chain(b.sessionId);
    const seen: StretchForSummary[] = [];
    const summarize = vi.fn(async (s: StretchForSummary) => { seen.push(s); return `Summary of ${s.from}–${s.to}: the owner asked questions; Tomo answered.`; });
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...w, summarize });

    expect(r.summarized.length).toBeGreaterThanOrEqual(1);
    expect(r.summarized[0].blockTag).toBe("daily 2026-11-22");
    expect(seen[0].text).toContain("day 22 #0");
    expect(seen[0].text).not.toContain("day 24");
    expect(r.reachedSafe).toBe(true);
    expect(r.archived).toEqual([]);

    const after = await chain(b.sessionId);
    const day22 = new Set(b.uuidsByDay.get(22));
    expect(after.some((u) => day22.has(u))).toBe(false);
    const block = fileEvents(b.sessionId).find((e) => e.isCompactSummary && e.blockTag === "daily 2026-11-22");
    // One round was enough here: the new block heads the chain, and the rest of it is intact, in order.
    expect(r.summarized).toHaveLength(1);
    expect(after).toEqual([block.uuid, ...before.filter((u) => !day22.has(u))]);
    expect(block.message.content).toContain("Forced compaction");
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBeLessThanOrEqual(Math.floor(w.contextMax * 0.7));
    // The originals are in the archive (searchable), the trigger is gone.
    expect(readFileSync(join(sessionsDir, `_archive_${b.sessionId}.jsonl`), "utf8")).toContain("day 22 #0");
    expect(existsSync(getCompactTriggerPath(b.sessionId, sdkSessionsDir))).toBe(false);
  });

  it.each([
    ["the summary is refused for its text", async () => { throw new SummaryCallError("too long", "never"); }],
    ["the summary is the CLI's refusal of its size", async () => "Prompt is too long · the request is ~1012000 tokens (limit 1000000)"],
    ["the summary is empty", async () => ""],
  ])("archives the stretch with a placeholder when %s", async (_label, impl) => {
    const b = build();
    const w = windowAt(b.sessionId, 96);
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...w, summarize: vi.fn(impl), maxRounds: 1 });
    expect(r.summarized).toEqual([]);
    expect(r.archived).toHaveLength(1);
    const block = fileEvents(b.sessionId).find((e) => e.isCompactSummary && e.blockTag === "daily 2026-11-22");
    expect(block.message.content).toContain("[force-archived");
    expect(block.message.content).toContain("tomo lcm search");
    expect(readFileSync(join(sessionsDir, `_archive_${b.sessionId}.jsonl`), "utf8")).toContain("day 22 #0");
    expect((await chain(b.sessionId))[0]).toBe(block.uuid);
  });

  it.each([
    ["the account is at its limit", async () => { throw new SummaryCallError("limit", "later", 5_000); }, { reason: "limit", unclear: false, resetsAt: 5_000 }],
    ["the limit's line comes as the summary", async () => "You've hit your 5-hour limit · resets 5pm", { reason: expect.stringContaining("resets 5pm"), unclear: false }],
    ["an outage's line comes as the summary", async () => "API Error: 529 overloaded_error: the service is overloaded, try later", { reason: expect.stringContaining("529"), unclear: false }],
    ["it fails for no known reason", async () => { throw new Error("odd"); }, { reason: "odd", unclear: true }],
  ])("stops without archiving when no summary can be had now, and keeps the days already summarized: %s", async (_label, fail, unavailable) => {
    const b = build({ usage: 977_000 });
    const before = await chain(b.sessionId);
    const summarize = vi.fn(async (s: StretchForSummary) => (s.from.startsWith("2026-11-22") ? `Summary of ${s.from}–${s.to}: the owner asked questions; Tomo answered.` : fail()));
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...windowAt(b.sessionId, 96), safePct: 10, summarize });
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(r.summarized.map((x) => x.blockTag)).toEqual(["daily 2026-11-22"]);
    expect(r.archived).toEqual([]);
    expect(r.summaryUnavailable).toEqual(unavailable);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("summary temporarily unavailable");
    expect(JSON.stringify(fileEvents(b.sessionId))).not.toContain("[force-archived");
    const day22 = new Set(b.uuidsByDay.get(22));
    expect((await chain(b.sessionId)).slice(1)).toEqual(before.filter((u) => !day22.has(u)));
    // The stale reading must not keep the CLI from asking the API meanwhile.
    expect(r.usageCurrent).toBe(true);
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBe(r.afterTokens);
  });

  it.each(["Error: ", "API Error: 529 ", "Prompt is too long, ", "Failed to authenticate, ", "Not logged in, ", "You've hit your weekly limit, "])("takes a long summary that opens with %j for what it is", async (opening) => {
    const b = build({ usage: 977_000 });
    const text = `${opening}said the log all morning. ${"The owner and Tomo traced it to a stale lock file. ".repeat(12)}`;
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...windowAt(b.sessionId, 96), summarize: async () => text });
    expect(r.errors).toEqual([]);
    expect(r.summarized.map((x) => x.blockTag)).toEqual(["daily 2026-11-22"]);
    expect(JSON.stringify(fileEvents(b.sessionId))).toContain("traced it to a stale lock file");
  });

  it("takes a long API error with its body for an error", async () => {
    const b = build({ usage: 977_000 });
    const text = `API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"${"overloaded ".repeat(40)}"}}`;
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...windowAt(b.sessionId, 96), summarize: async () => text });
    expect(r.summarized).toEqual([]);
    expect(r.archived).toEqual([]);
    expect(r.summaryUnavailable).toMatchObject({ unclear: false });
  });

  it("prunes all the same when no summary can be had", async () => {
    const b = build({ giantToolResult: 200_000 });
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...windowAt(b.sessionId, 96), safePct: 5, summarize: async () => { throw new SummaryCallError("limit", "later"); } });
    expect(r.pruned?.entries).toBeGreaterThan(0);
    expect(r.archived).toEqual([]);
  });

  it("archives one stretch, not more, on failures of unclear cause once told to, and never on a limit", async () => {
    const run = (error: Error) => {
      const b = build({ usage: 977_000 });
      return forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...windowAt(b.sessionId, 96), safePct: 10, archiveUnclear: true, summarize: async () => { throw error; } });
    };
    const unclear = await run(new SummaryCallError("odd", "unclear"));
    expect(unclear.archived.map((x) => x.blockTag)).toEqual(["daily 2026-11-22"]);
    expect(unclear.summaryUnavailable).toMatchObject({ unclear: true });
    expect((await run(new SummaryCallError("limit", "later"))).archived).toEqual([]);
  });

  it("fails closed when the chain check refuses: no block, nothing archived", async () => {
    const b = build({ usage: 977_000 });
    const w = windowAt(b.sessionId, 96);
    const original = readFileSync(getSdkSessionPath(b.sessionId, sdkSessionsDir), "utf8");
    const r = await forceCompactSession({
      ...common(), sdkSessionId: b.sessionId, ...w,
      summarize: async () => "A perfectly good summary of the day, long enough to pass.",
      loadChain: async () => { throw new Error("loader broke"); },
    });
    expect(r.summarized).toEqual([]);
    expect(r.archived).toEqual([]);
    expect(r.errors.join("\n")).toMatch(/archive rewrite/);
    // Not even the usage cap: that would only hide a session still too big from the CLI's check.
    expect(r.usageCapped).toBe(0);
    expect(r.ok).toBe(false);
    expect(readFileSync(getSdkSessionPath(b.sessionId, sdkSessionsDir), "utf8")).toBe(original);
  });

  it("caps at the honest estimate of what is left, and does nothing once shutdown has begun", async () => {
    const b = build({ usage: 977_000 });
    const w = windowAt(b.sessionId, 96);
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...w, summarize: async () => "Summary: the owner asked; Tomo answered; nothing open.", maxRounds: 1, safePct: 10 });
    expect(r.ok).toBe(true);
    expect(r.reachedSafe).toBe(false);
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBe(r.afterTokens);

    const c = build({ usage: 977_000 });
    const original = readFileSync(getSdkSessionPath(c.sessionId, sdkSessionsDir), "utf8");
    const ac = new AbortController();
    ac.abort();
    const summarize = vi.fn(async () => "never");
    const r2 = await forceCompactSession({ ...common(), sdkSessionId: c.sessionId, ...windowAt(c.sessionId, 96), summarize, signal: ac.signal });
    expect(summarize).not.toHaveBeenCalled();
    expect(r2.ok).toBe(false);
    expect(readFileSync(getSdkSessionPath(c.sessionId, sdkSessionsDir), "utf8")).toBe(original);
  });

  it("estimates the active chain only (nothing before an SDK compact boundary), and calls a run that changed nothing a failure", async () => {
    const b = build({ perDay: 2 });
    const path = getSdkSessionPath(b.sessionId, sdkSessionsDir);
    const events = fileEvents(b.sessionId);
    // Everything so far sits before a boundary; after it, one small exchange.
    const boundary = { type: "system", subtype: "compact_boundary", uuid: randomUUID(), parentUuid: null, timestamp: DAY(25, 9, 0), sessionId: b.sessionId };
    const u = { ...events[0], uuid: randomUUID(), parentUuid: boundary.uuid, timestamp: DAY(25, 9, 1), message: { role: "user", content: "hi" } };
    writeFileSync(path, [...events, boundary, u].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const summarize = vi.fn(async () => "never");
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, contextMax: 100_000, summarize });
    expect(r.afterTokens).toBeLessThan(25_000); // default overhead + the active chain, not the whole file
    expect(summarize).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual([expect.stringMatching(/^nothing done: .* already under the 70% line, so nothing was summarized$/)]);
  });

  it("says so when it is over the line but only the fresh tail is left", async () => {
    const b = build({ perDay: 1 });
    const summarize = vi.fn(async () => "never");
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, contextMax: 4_000, summarize, safePct: 10, freshTail: 50, maxRounds: 0 });
    expect(r.reachedSafe).toBe(false);
    expect(r.errors).toEqual([expect.stringMatching(/^nothing done: .* no stretch older than the last 4 messages can be summarized/)]);
  });

  it("works on the active chain end to end: abandoned branches (a large one before the run, one inside a later day) shift no range and inflate no ceiling", async () => {
    const b = build({ usage: 977_000 });
    // The window is sized on the active conversation only: the branches below must not count.
    const w = windowAt(b.sessionId, 96);
    const events = fileEvents(b.sessionId);
    const env = { isSidechain: false, userType: "external", entrypoint: "sdk-ts", cwd: workspace, sessionId: b.sessionId, version: "2.1.330", gitBranch: "main" };
    // An earlier day already rolled up: its block heads the chain.
    const head = { ...env, type: "user", uuid: randomUUID(), isCompactSummary: true, blockTag: "daily 2026-11-21", timestamp: DAY(21, 9, 0), message: { role: "user", content: "[daily 2026-11-21 — 4 events summarized]\n\nNov 21: nothing open." } };
    insertOnChain(events, 0, head);
    // A large abandoned branch off that block (a rewind): ~100K tokens and a huge reading of its own, in the file before day 22.
    const bigU = { ...env, type: "user", uuid: randomUUID(), parentUuid: head.uuid, timestamp: DAY(22, 8, 0), message: { role: "user", content: "ABANDONED-BIG question" } };
    const bigA = {
      ...env, type: "assistant", uuid: randomUUID(), parentUuid: bigU.uuid, timestamp: DAY(22, 8, 1),
      message: { model: "claude-opus-5-5", id: "msg_big", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: `ABANDONED-BIG ${"x".repeat(400_000)}` }], usage: { input_tokens: 5, cache_read_input_tokens: 950_000, output_tokens: 100 } },
    };
    events.splice(1, 0, bigU, bigA);
    // A small one in the middle of day 23, off one of its records.
    const day23 = b.uuidsByDay.get(23)!;
    const midAt = events.findIndex((e) => e.uuid === day23[3]);
    const midU = { ...env, type: "user", uuid: randomUUID(), parentUuid: day23[3], timestamp: DAY(23, 9, 4), message: { role: "user", content: "ABANDONED-MID question" } };
    const midA = { ...env, type: "assistant", uuid: randomUUID(), parentUuid: midU.uuid, timestamp: DAY(23, 9, 4), message: { model: "claude-opus-5-5", id: "msg_mid", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ABANDONED-MID answer" }], usage: { input_tokens: 5, output_tokens: 10 } } };
    events.splice(midAt + 1, 0, midU, midA);
    writeFileSync(getSdkSessionPath(b.sessionId, sdkSessionsDir), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const before = await chain(b.sessionId);
    expect(before).not.toContain(bigU.uuid);
    expect(before).not.toContain(midU.uuid);

    const seen: StretchForSummary[] = [];
    const r = await forceCompactSession({
      ...common(), sdkSessionId: b.sessionId, ...w, safePct: 40,
      summarize: async (st) => { seen.push(st); return `Summary of ${st.from}–${st.to}: the owner asked questions; Tomo answered.`; },
    });
    // Both rewrites published (by uuid: positions among all records would have been shifted by the branch).
    expect(r.errors).toEqual([]);
    expect(r.archived).toEqual([]);
    expect(r.summarized.map((x) => x.blockTag)).toEqual(["daily 2026-11-22", "daily 2026-11-23"]);
    expect(r.ok).toBe(true);
    for (const st of seen) expect(st.text).not.toMatch(/ABANDONED/);
    for (const st of seen) expect(`${st.from} ${st.to}`).toMatch(/^2026-11-2[23] \d\d:\d\d 2026-11-2[23] \d\d:\d\d$/);

    const after = await chain(b.sessionId);
    const file = fileEvents(b.sessionId);
    const blocks = ["daily 2026-11-21", "daily 2026-11-22", "daily 2026-11-23"].map((t) => file.find((e) => e.isCompactSummary && e.blockTag === t)?.uuid);
    expect(after).toEqual([...blocks, ...before.filter((u) => b.uuidsByDay.get(24)!.includes(u))]);
    // The mid-day branch sat inside day 23's span: archived with it, not summarized.
    expect(file.some((e) => e.uuid === midU.uuid)).toBe(false);
    // The large branch was before every run: left as it was.
    expect(file.find((e) => e.uuid === bigA.uuid)).toBeDefined();
    // The CLI's anchor is capped at the active chain's estimate, not at one inflated by the big branch.
    expect(r.afterTokens).toBeLessThanOrEqual(Math.floor(w.contextMax * 0.4));
    expect(cliAnchorUsage(file)).toBe(r.afterTokens);
    expect(r.usageCapped).toBeGreaterThan(0);
  });

  it("fails closed on a broken active chain (a missing parent): no rewrite, no cap, a failure", async () => {
    const b = build({ usage: 977_000 });
    const w = windowAt(b.sessionId, 96);
    const path = getSdkSessionPath(b.sessionId, sdkSessionsDir);
    const events = fileEvents(b.sessionId);
    events.find((e) => e.uuid === b.uuidsByDay.get(24)![0]).parentUuid = randomUUID();
    const original = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(path, original);
    const summarize = vi.fn(async () => "A perfectly good summary of the day, long enough to pass.");
    const r = await forceCompactSession({ ...common(), sdkSessionId: b.sessionId, ...w, summarize });
    expect(summarize).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/active chain broken/);
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("scales the whole run to the window when the estimate is proven low: summary input, stop line and usage ceiling", async () => {
    const b = build({ perDay: 20, usage: 977_000 });
    const content = estimate(b.sessionId);
    const contextMax = Math.ceil(content / 0.45); // with the fixed part, the plain estimate is 65%
    const fixed = Math.floor(contextMax * 0.2);
    const scale = (contextMax - fixed) / content;
    const seen: StretchForSummary[] = [];
    const run = (over: Partial<Parameters<typeof forceCompactSession>[0]>) => forceCompactSession({
      ...common(), sdkSessionId: b.sessionId, contextMax, provenOver: true, maxInputTokens: 10_000,
      summarize: async (s) => { seen.push(s); return `Summary of ${s.from}–${s.to}: the owner asked questions; Tomo answered.`; }, ...over,
    });

    // Cut short of the line: the report says so, the reading left for the CLI does not block the next turn by itself.
    const part = await run({ maxRounds: 1 });
    expect(part.beforeTokens).toBe(contextMax);
    expect(part.reachedSafe).toBe(false);
    expect(part.afterTokens).toBe(Math.floor(fixed + scale * estimate(b.sessionId)));
    expect(cliAnchorUsage(fileEvents(b.sessionId))).toBe(Math.floor(contextMax * 0.7));

    const c = build({ perDay: 20, usage: 977_000 });
    const full = await run({ sdkSessionId: c.sessionId });
    expect(full.reachedSafe).toBe(true);
    expect(cliAnchorUsage(fileEvents(c.sessionId))).toBe(full.afterTokens);
    expect(full.afterTokens).toBe(Math.floor(fixed + scale * estimate(c.sessionId)));
    for (const s of seen) expect(estimateTokens(s.text)).toBeLessThanOrEqual(10_000 / scale * 1.05);
  });

  it("writes the placeholder line the brief asks for", () => {
    expect(forceArchivePlaceholder({ events: 12, from: "2026-11-22 09:00", to: "2026-11-22 18:00" }))
      .toBe("[force-archived 12 events from 2026-11-22 09:00 to 2026-11-22 18:00; use `tomo lcm search` to recall]");
  });

  it("reads a message to the summary call with its local time, a long tool call and a long result cut", () => {
    const at = new Date(2026, 10, 22, 9, 5).toISOString();
    const render = (content: unknown, timestamp: string | undefined = at) =>
      renderEventForSummary({ type: "user", uuid: "u", timestamp, message: { role: "user", content } } as Parameters<typeof renderEventForSummary>[0]);
    const input = { q: "x".repeat(400) };
    expect(render([{ type: "tool_use", name: "Read", input }])).toBe(`[2026-11-22 09:05] user: [called Read ${JSON.stringify(input).slice(0, 300)}… [108 more chars]]`);
    expect(render([{ type: "tool_result", is_error: true, content: "y".repeat(1_600) }])).toBe(`[2026-11-22 09:05] user: [tool result (error): ${"y".repeat(1_500)}… [100 more chars]]`);
    expect(render([{ type: "tool_result", content: "y".repeat(1_500) }])).toBe(`[2026-11-22 09:05] user: [tool result: ${"y".repeat(1_500)}]`);
    expect(render([{ type: "tool_use" }])).toBe("[2026-11-22 09:05] user: [called tool {}]");
    expect(render("hi", "not a time")).toBe("[?] user: hi");
  });
});

/**
 * The daemon half driving the disk half on a 1M window, against a provider
 * that counts `ratio` tokens where the estimate counts one, and the CLI's own
 * check on the usage readings before it.
 */
describe("a session the estimate undercounts", () => {
  const WINDOW = 1_000_000;
  const FIXED = 40_000;

  function drive(b: Built, ratio: number, account: { limited: boolean; now: number } = { limited: false, now: 0 }) {
    const reports: ForceCompactReport[] = [];
    const stretches: StretchForSummary[] = [];
    const deps = {
      hold: (key: string) => ({ key, release: () => {} }),
      quiesce: async (_h: unknown, beforeClose: () => boolean) => (beforeClose() ? b.sessionId : null),
      sdkSessionId: () => b.sessionId, markInterrupted: () => [], sessionClosed: () => {}, queueNote: () => true, notifyOwner: async () => true,
      groupTitle: () => undefined, spaceName: () => "", reportInterrupted: () => {}, now: () => account.now,
      compact: async ({ key: _key, ...args }) => {
        const r = await forceCompactSession({
          sdkSessionsDir, sessionsDir, workspaceDir: workspace, freshTail: 4, ...args,
          summarize: async (s) => {
            if (account.limited) throw new SummaryCallError("You've hit your limit", "later");
            stretches.push(s);
            return `Summary of ${s.from}–${s.to}: the owner asked questions; Tomo answered.`;
          },
        });
        reports.push(r);
        return r;
      },
    } satisfies ForceCompactorDeps;
    const fc = new ForceCompactor(deps);
    const realSize = () => FIXED + ratio * estimate(b.sessionId);
    /** One turn: what refused it, if anything, and the forced compaction that follows. */
    const turn = async (): Promise<"refused locally" | "refused by the API" | "answered"> => {
      const local = (cliAnchorUsage(fileEvents(b.sessionId)) ?? 0) >= WINDOW * 0.97;
      const outcome = local ? "refused locally" : realSize() > WINDOW ? "refused by the API" : "answered";
      const answered = outcome === "answered";
      fc.maybeStart("dm:owner", {
        costUsd: 0, inputTokens: answered ? 500 : 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
        contextUsed: answered ? realSize() : 1_060_000, contextMax: WINDOW,
      }, answered ? "threshold" : "prompt-too-long");
      await fc.running("dm:owner");
      return outcome;
    };
    return { turn, realSize, reports, stretches };
  }

  it.each([1.6, 2])("refused again after a run that stopped at its estimate, it is summarized until it fits (%s tokens where one is counted)", async (ratio) => {
    // About 600K estimated: 64% of the window with the fixed part.
    const b = build({ perDay: 25, chars: 16_000, usage: 1_059_000 });
    const s = drive(b, ratio);
    expect(await s.turn()).toBe("refused locally");
    expect(s.reports[0].summarized).toEqual([]);
    expect(s.reports[0].reachedSafe).toBe(true);
    const tail = (await chain(b.sessionId)).slice(-4);

    expect(await s.turn()).toBe("refused by the API");
    expect(s.reports[1].summarized.length).toBeGreaterThan(0);
    expect(s.reports[1].errors).toEqual([]);
    expect(s.reports[1].reachedSafe).toBe(true);
    expect(s.reports[1].afterTokens).toBeLessThanOrEqual(WINDOW * 0.7);
    expect(s.realSize()).toBeLessThan(WINDOW);
    for (const st of s.stretches) expect(estimateTokens(st.text) * ratio).toBeLessThan(200_000);
    expect((await chain(b.sessionId)).slice(-4)).toEqual(tail);

    expect(await s.turn()).toBe("answered");
    expect(s.reports).toHaveLength(2);
  }, 30_000);

  it("out of quota it archives nothing and waits; with quota back the next refusal still summarizes it until it fits", async () => {
    const b = build({ perDay: 25, chars: 16_000, usage: 1_059_000 });
    const account = { limited: true, now: 1 };
    const s = drive(b, 2, account);
    await s.turn();
    const before = await chain(b.sessionId);
    for (let i = 0; i < 6; i++) expect(await s.turn()).toBe("refused by the API");
    expect(s.reports).toHaveLength(2);
    expect(s.reports[1].archived).toEqual([]);
    expect(await chain(b.sessionId)).toEqual(before);

    account.limited = false;
    account.now += SUMMARY_WAIT_MS;
    expect(await s.turn()).toBe("refused by the API");
    expect(s.reports[2].summarized.length).toBeGreaterThan(0);
    expect(s.reports[2].reachedSafe).toBe(true);
    expect(await s.turn()).toBe("answered");
  }, 30_000);

  it("refused only on the CLI's stale reading, it loses nothing: the cap is enough", async () => {
    const b = build({ perDay: 25, chars: 16_000, usage: 1_059_000 });
    const before = await chain(b.sessionId);
    const s = drive(b, 1);
    expect(await s.turn()).toBe("refused locally");
    expect(await s.turn()).toBe("answered");
    expect(s.reports).toHaveLength(1);
    expect(s.stretches).toEqual([]);
    expect(await chain(b.sessionId)).toEqual(before);
  }, 30_000);
});
