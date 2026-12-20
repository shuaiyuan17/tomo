import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// `budget.dailyUsd` and `model` in a group's policy (#1076): the check, the
// day's spend as the cap counts it, what a group over its cap gets (one
// fixed line, the owner one notice, no turn), and the model a group's
// session runs on.
// ---------------------------------------------------------------------------

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { installAgentTestHooks, mockConfig, mockSdk } from "./helpers/agent-harness.js";
import { GROUP, OTHER, boot, optionsOf, setPolicies, stopAll, telegramGroup } from "./helpers/group-session.js";
import { GroupBudget } from "../src/agent/group-budget.js";
import { groupSpending } from "../src/permissions/group-policy.js";
import { groupPolicyProblems } from "../src/permissions/policy-config.js";
import { canonicalPolicy } from "../src/permissions/policy-levels.js";
import { ledgerFileName } from "../src/usage/ledger.js";
import { usageDataDir } from "../src/usage/dir.js";
import { currentSessionModel } from "../src/agent/model-switch.js";

installAgentTestHooks();
afterEach(stopAll);

/** One ledger row, as the ledger writes it. */
function spend(dir: string, sessionKey: string, costUsd: number, ts = Date.now(), extra: Record<string, unknown> = {}): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, ledgerFileName(ts)), `${JSON.stringify({ v: 1, ts, sessionKey, source: "group", costUsd, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreated: 0 }, ...extra })}\n`);
}

describe("the check", () => {
  it("takes a cap from more than 0 up to the maximum, and a Claude model or alias, beside any preset", () => {
    expect(groupPolicyProblems({ budget: { dailyUsd: 5 }, model: "sonnet" })).toEqual([]);
    expect(groupPolicyProblems({ preset: "owner", budget: { dailyUsd: 5 }, model: "claude-sonnet-4-6" })).toEqual([]);
    for (const dailyUsd of [0, -1, 1e9, Number.NaN]) {
      expect(groupPolicyProblems({ budget: { dailyUsd } }).map((p) => p.code)).toEqual(["budget_amount"]);
    }
    expect(groupPolicyProblems({ model: "openai/gpt-5" }).map((p) => p.code)).toEqual(["model_unknown"]);
    // The editor's canonical form keeps them, at any level.
    expect(canonicalPolicy({ preset: "owner", budget: { dailyUsd: 5 }, model: "sonnet" })).toEqual({ preset: "owner", budget: { dailyUsd: 5 }, model: "sonnet" });
    expect(canonicalPolicy({ shell: "sandboxed", budget: { dailyUsd: 2 } })).toEqual({ budget: { dailyUsd: 2 } });
  });

  it("unset: no cap and no model; one a hand-edited file got past the check reads as nothing to spend", () => {
    expect(groupSpending(GROUP, {})).toEqual({});
    expect(groupSpending(GROUP, { groupPolicies: { [GROUP]: { shell: "off" } } })).toEqual({});
    expect(groupSpending(GROUP, { groupPolicies: { [GROUP]: { budget: { dailyUsd: -3 } } } })).toEqual({ dailyUsd: 0 });
    expect(groupSpending(GROUP, { groupPolicies: { [GROUP]: { model: "not a model" } } })).toEqual({});
    expect(groupSpending(GROUP, { groupPolicies: { [GROUP]: { model: "sonnet" } } }).model).toMatch(/^claude-sonnet/);
  });
});

describe("a day's spend", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-budget-")); });
  afterEach(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });

  // 2026-03-10 12:00 in Tokyo (UTC+9, no DST).
  const NOON_TOKYO = Date.UTC(2026, 2, 10, 3, 0, 0);
  const budget = (now = NOON_TOKYO) => new GroupBudget({ usageDir: () => dir, timeZone: () => "Asia/Tokyo", now: () => now,
    groupOfTask: (key) => (key === "task:s7" ? GROUP : undefined) });

  it("is the group's own session and its tasks, over the owner's day, cloud tasks and other chats aside", () => {
    spend(dir, GROUP, 1);
    spend(dir, GROUP, 2, NOON_TOKYO - 60_000);
    spend(dir, "task:s7", 0.5, NOON_TOKYO - 60_000, { source: "task" });
    spend(dir, "task:s8", 9, NOON_TOKYO - 60_000, { source: "task" });
    spend(dir, OTHER, 9, NOON_TOKYO - 60_000);
    spend(dir, GROUP, 9, NOON_TOKYO - 60_000, { cloud: true });
    // 23:30 the evening before in Tokyo: yesterday's, though the same UTC date.
    spend(dir, GROUP, 9, Date.UTC(2026, 2, 9, 14, 30, 0));
    // 00:30 today in Tokyo: today's, though the UTC date before.
    spend(dir, GROUP, 0.25, Date.UTC(2026, 2, 9, 15, 30, 0));
    // The first row is at the real now: tomorrow or later as Tokyo counts this test's day, so not today's.
    expect(budget().spentToday(GROUP)).toBeCloseTo(2.75, 6);
  });

  it("once over: the first refusal answers and tells, the rest of the day says nothing, a restart included; the next day starts again", () => {
    spend(dir, GROUP, 3, NOON_TOKYO - 60_000);
    expect(budget().check(GROUP, 5)).toEqual({ over: false, spentUsd: 3 });
    spend(dir, GROUP, 2, NOON_TOKYO - 30_000);
    const first = budget();
    expect(first.check(GROUP, 5)).toEqual({ over: true, spentUsd: 5, reply: true, notify: true });
    expect(first.check(GROUP, 5)).toEqual({ over: true, spentUsd: 5, reply: false, notify: false });
    expect(budget().check(GROUP, 5)).toMatchObject({ over: true, reply: false, notify: false });
    // Another group's day is its own.
    spend(dir, OTHER, 1, NOON_TOKYO - 30_000);
    expect(budget().check(OTHER, 1)).toMatchObject({ over: true, reply: true, notify: true });
    expect(budget(NOON_TOKYO + 24 * 3600_000).check(GROUP, 5)).toEqual({ over: false, spentUsd: 0 });
  });

  it("never writes over a notices file it cannot read; this process still says it once", () => {
    spend(dir, GROUP, 5, NOON_TOKYO - 60_000);
    writeFileSync(join(dir, "budget-notices.json"), "{ not json");
    const b = budget();
    expect(b.check(GROUP, 5)).toMatchObject({ over: true, reply: true, notify: true });
    expect(b.check(GROUP, 5)).toMatchObject({ over: true, reply: false, notify: false });
    expect(readFileSync(join(dir, "budget-notices.json"), "utf8")).toBe("{ not json");
  });

  it("fails closed: a ledger it can't read counts as spent", () => {
    spend(dir, GROUP, 0.1, NOON_TOKYO - 60_000);
    chmodSync(join(dir, ledgerFileName(NOON_TOKYO - 60_000)), 0o000);
    expect(budget().spentToday(GROUP)).toBeNull();
    expect(budget().check(GROUP, 5)).toMatchObject({ over: true, spentUsd: null, reply: true });
    const file = join(dir, "not-a-dir");
    writeFileSync(file, "");
    const broken = new GroupBudget({ usageDir: () => file, timeZone: () => "Asia/Tokyo", now: () => NOON_TOKYO, groupOfTask: () => undefined });
    expect(broken.spentToday(GROUP)).toBeNull();
    // A directory where this month's file goes reads as no rows: not as nothing spent.
    const odd = join(dir, "odd");
    mkdirSync(join(odd, ledgerFileName(NOON_TOKYO)), { recursive: true });
    const dirFile = new GroupBudget({ usageDir: () => odd, timeZone: () => "Asia/Tokyo", now: () => NOON_TOKYO, groupOfTask: () => undefined });
    expect(dirFile.spentToday(GROUP)).toBeNull();
    // No ledger yet is nothing spent.
    const none = new GroupBudget({ usageDir: () => join(dir, "absent"), timeZone: () => "Asia/Tokyo", now: () => NOON_TOKYO, groupOfTask: () => undefined });
    expect(none.spentToday(GROUP)).toBe(0);
  });
});

describe("a group over its cap", () => {
  const ledger = () => usageDataDir(mockConfig.tomoHome);
  const turns = () => mockSdk.userContents.length;
  const toGroup = (tg: { sent: Array<{ chatId: string; text?: string }> }) => tg.sent.filter((m) => m.chatId === GROUP.slice("telegram:".length));
  const toOwner = (tg: { sent: Array<{ chatId: string; text?: string }> }) => tg.sent.filter((m) => m.chatId === "12345");

  it("unset: spending changes nothing, every message is answered", async () => {
    const agent = await boot({ [GROUP]: { shell: "sandboxed" } });
    spend(ledger(), GROUP, 1000);
    const { tg, say } = telegramGroup(agent);
    await say("one");
    await say("two");
    expect(turns()).toBe(2);
    expect(toOwner(tg)).toEqual([]);
  });

  it("under it, answered; over it, one fixed line in the group and one notice to the owner, then silence; no turn starts", async () => {
    const agent = await boot({ [GROUP]: { budget: { dailyUsd: 5 } } });
    spend(ledger(), GROUP, 4);
    const { tg, say } = telegramGroup(agent);
    await say("under");
    expect(turns()).toBe(1);
    const answered = toGroup(tg).length;
    spend(ledger(), GROUP, 1.5);
    await say("over");
    await say("again");
    await say("and again");
    expect(turns()).toBe(1);
    const lines = toGroup(tg).slice(answered);
    expect(lines.map((m) => m.text)).toEqual(["This chat has used up today's allowance. I'll be back tomorrow."]);
    const notices = toOwner(tg);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain("$5.50 of $5.00");
    // Raised, it answers again at once.
    setPolicies({ [GROUP]: { budget: { dailyUsd: 50 } } });
    await say("raised");
    expect(turns()).toBe(2);
  });

  it("a scheduled job of the group is skipped past the cap, and runs under it", async () => {
    const agent = await boot({ [GROUP]: { budget: { dailyUsd: 5 } } });
    const { tg } = telegramGroup(agent);
    spend(ledger(), GROUP, 4);
    expect(await agent.handleCronMessage("water the plants", GROUP, { jobId: "j1" })).toBe(true);
    expect(turns()).toBe(1);
    spend(ledger(), GROUP, 1.5);
    expect(await agent.handleCronMessage("water the plants", GROUP, { jobId: "j1" })).toBe(true);
    expect(turns()).toBe(1);
    // Nothing said for it: the group's one line comes with a message of its own.
    expect(toGroup(tg).filter((m) => m.text?.includes("allowance"))).toEqual([]);
  });

  it("a ledger it can't read: refused, and the owner told why", async () => {
    const agent = await boot({ [GROUP]: { budget: { dailyUsd: 5 } } });
    spend(ledger(), GROUP, 0.01);
    chmodSync(join(ledger(), ledgerFileName(Date.now())), 0o000);
    const { tg, say } = telegramGroup(agent);
    try {
      await say("hi");
      expect(turns()).toBe(0);
      expect(toOwner(tg)[0]?.text).toContain("could not read today's spend");
    } finally {
      chmodSync(join(ledger(), ledgerFileName(Date.now())), 0o600);
    }
  });
});

describe("the group's model", () => {
  it("unset: the default; set: its session runs on it, unless /model chose another", async () => {
    const agent = await boot({ [GROUP]: { shell: "sandboxed" } });
    const { say } = telegramGroup(agent);
    await say();
    expect(optionsOf(GROUP).model).toBe(mockConfig.model);
    await agent.stop();

    const withModel = await boot({ [GROUP]: { model: "haiku" } });
    await telegramGroup(withModel).say();
    expect(String(optionsOf(GROUP).model)).toMatch(/^claude-haiku/);
    expect(currentSessionModel(new Map(), GROUP)).toMatch(/^claude-haiku/);
    expect(currentSessionModel(new Map([[GROUP, "claude-opus-4-1"]]), GROUP)).toBe("claude-opus-4-1");
    expect(currentSessionModel(new Map(), OTHER)).toBe(mockConfig.model);
  });

  it.each<[string, { preset?: "owner" }, Record<string, unknown>]>([
    ["a group with limits", {}, {}],
    ["the owner's equal by preset", { preset: "owner" }, {}],
    ["the owner's equal by groupFullAccess", {}, { groupFullAccess: [GROUP] }],
  ])("given, changed or taken away: %s's idle session is opened again on it", async (_name, base, extra) => {
    const agent = await boot({ [GROUP]: base }, extra);
    const { say } = telegramGroup(agent);
    await say();
    const family = (m: unknown) => String(m).replace(/-\d.*$/, "");
    const models = [family(optionsOf(GROUP).model)];
    for (const policy of [{ ...base, model: "haiku" }, { ...base, model: "sonnet" }, base]) {
      setPolicies({ [GROUP]: policy });
      await say();
      models.push(family(optionsOf(GROUP).model));
    }
    expect(models).toEqual([family(mockConfig.model), "claude-haiku", "claude-sonnet", family(mockConfig.model)]);
  });
});

describe("the Cost page's groups", () => {
  it("lists each group's spend with its tasks', today's against its cap; without groupOf, none", async () => {
    const { LedgerReader } = await import("../src/usage/ledger-reader.js");
    const { buildCostReport } = await import("../src/usage/cost-report.js");
    const dir = mkdtempSync(join(tmpdir(), "tomo-cost-groups-"));
    try {
      const now = Date.UTC(2026, 2, 10, 3, 0, 0);
      spend(dir, GROUP, 1, now - 60_000);
      spend(dir, "task:s7", 0.5, now - 60_000, { source: "task" });
      spend(dir, GROUP, 2, now - 3 * 24 * 3600_000);
      spend(dir, "dm:alex", 7, now - 60_000, { source: "owner" });
      const describeSession = (key: string) => ({ label: key === GROUP ? "Team" : key === OTHER ? "Quiet" : key, kind: "group" as const });
      const base = { from: "2026-03-01", to: "2026-03-10", timeZone: "Asia/Tokyo", now, describeSession };
      const report = buildCostReport(new LedgerReader(dir), { ...base,
        groupOf: (key) => (key.startsWith("telegram:") ? key : key === "task:s7" ? GROUP : undefined),
        dailyBudgets: new Map([[GROUP, 5], [OTHER, 1]]) });
      expect(report.groups).toEqual([
        { label: "Team", costUsd: 3.5, turns: 3, todayUsd: 1.5, dailyUsd: 5 },
        { label: "Quiet", costUsd: 0, turns: 0, todayUsd: 0, dailyUsd: 1 },
      ]);
      expect(buildCostReport(new LedgerReader(dir), base).groups).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("the check's model pattern takes what /model takes for a Claude session, and nothing else", async () => {
  const { POLICY_MODEL_RE } = await import("../src/permissions/policy-config.js");
  const { MODEL_ALIASES, resolveModelName } = await import("../src/models.js");
  for (const name of [...Object.keys(MODEL_ALIASES), ...Object.values(MODEL_ALIASES), "claude-opus-5-5[1m]", "openai/gpt-5", "not a model", "", "-x", "a[b c]"]) {
    expect(POLICY_MODEL_RE.test(name.trim()), name).toBe(resolveModelName(name) !== null);
  }
});
