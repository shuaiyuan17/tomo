import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Stage 3 of the memory loop ships behind `memory.verify.act`, default false
// (shadow). With it off, everything the model is handed must be exactly what
// stage 2 handed it: the daily and weekly memory steps, the rollup nudges
// the runner sends (with open findings in the table), and the owner DM's
// tool list. tests/fixtures/memory-close-shadow.json was written by THIS
// file run against stage 2's code, before stage 3 existed; a change to it is a change to shadow mode. Notes: stage 2 queues
// none, and in shadow the urgent notifier the daemon ticks queues none
// either (the second test; stage 2 had no notifier, so it is not in the
// fixture).
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-shadow-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const WS = join(ROOT, "workspace");
const MEM = join(WS, "memory");
const DB = join(ROOT, "data", "tomo.db");

const fixture = vi.hoisted(() => ({
  due: [] as Array<{ level: "daily" | "weekly" | "monthly" | "yearly"; period: string; childCount: number }>,
}));
vi.mock("../src/config.js", () => ({
  config: {
    workspaceDir: WS, tomoHome: ROOT, dbPath: DB,
    sessionsDir: join(ROOT, "data", "sessions"), sdkSessionsDir: join(ROOT, "sdk"),
    subsessions: {}, acp: { enabled: false }, runtimes: { opencode: { enabled: false, models: [] } },
    owner: { name: "alex" },
    lcm: { forceCompactAtPct: 95 },
    memory: { storeGuard: "enforce", contentFileRoots: [], verify: { enabled: true, model: "sonnet", act: false } },
  },
  TOMO_HOME: ROOT,
}));
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/agent/sdk-options.js", () => ({ usesLcmCompact: () => true }));
vi.mock("../src/lcm/blocks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lcm/blocks.js")>()),
  findDuePromotions: () => fixture.due,
}));

const { dailyMemoryPassText, weeklyMemoryUpkeepText, nudgeText, RollupRunner } = await import("../src/lcm/runner.js");
const { NudgeCooldownStore } = await import("../src/lcm/nudge-cooldown-store.js");
const { createTomoInternalMcpServer } = await import("../src/mcp/internal-server.js");
const { fakeToolPorts } = await import("./helpers/tool-ports.js");
const { openTomoDb, closeSharedTomoDbs } = await import("../src/db/index.js");
const { configuredUrgentNotifier } = await import("../src/memory/close.js");
const { MemoryVerifyScheduler } = await import("../src/memory/verify.js");

const today = "2026-12-14";
const said = {
  lines: [
    { path: "MEMORY.md", line: 4, text: "- 2026-12-08 [said] No calls before 9." },
    { path: "private/health.md", line: 7, text: "- 2026-12-09 [said] Walk every morning." },
  ],
  more: 2,
  truncated: false,
};
const coreStatus = "private/MEMORY.md is 3 lines / 0.1 KB and MEMORY.md is 9 lines / 0.4 KB (budget 200 lines or 16 KB each).";

/** The texts of the memory steps, called directly. */
function stepTexts(): Record<string, string> {
  return {
    daily: dailyMemoryPassText("2026-12-13"),
    weeklySaid: weeklyMemoryUpkeepText("2026-W50", { today, coreStatus, said }),
    weeklyNoSaid: weeklyMemoryUpkeepText("2026-W50", { today, coreStatus, said: { lines: [], more: 0, truncated: false } }),
    weeklySaidSkipped: weeklyMemoryUpkeepText("2026-W50", { today, coreStatus, saidSkipped: "the context is too full" }),
    weeklyScanFailed: weeklyMemoryUpkeepText("2026-W50", { today, coreStatus }),
    nudgeDaily: nudgeText({ level: "daily", period: "2026-12-13", childCount: 4 } as never, "sdk-1", "dm:alex", { today }),
    nudgeWeekly: nudgeText({ level: "weekly", period: "2026-W50", childCount: 7 } as never, "sdk-1", "dm:alex", { today, coreStatus, said }),
    nudgeSkip: nudgeText({ level: "daily", period: "2026-12-13", childCount: 4 } as never, "sdk-1", "dm:alex", { skip: "the context is too full" }),
    nudgeGroup: nudgeText({ level: "daily", period: "2026-12-13", childCount: 4 } as never, "sdk-1", "telegram:-100", { today }),
  };
}

/** Seed the database with open findings (and the ledger rows they point at), as stage 2 leaves them. */
function seedFindings(): void {
  mkdirSync(join(ROOT, "data"), { recursive: true });
  const db = openTomoDb(DB);
  try {
    const at = new Date(2026, 11, 13, 10, 0).getTime();
    db.run("INSERT INTO memory_writes (at, origin, tool, path, removed, added, verified) VALUES (?, 'turn', 'write', 'notes.md', '', '- x', 'verified')", at);
    for (const [lens, verdict] of [["evidence", "fail"], ["placement", "fail"], ["preservation", "hold"]]) {
      db.run(
        `INSERT INTO memory_checks (created_at, run_id, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status, times_listed)
         VALUES (?, NULL, '[1]', ?, 'notes.md', '- x', ?, ?, 'SECRET-REASON', 'DM 12-13', 'open', 0)`,
        at + 3_600_000, at, lens, verdict,
      );
    }
  } finally { db.close(); }
}

/** The nudges the runner sends for the owner's DM, one tick per due period. */
async function runnerNudges(): Promise<string[]> {
  const texts: string[] = [];
  const agent = {
    listActiveSessions: () => [["dm:alex", "sdk-1"]] as Array<[string, string]>,
    hasBackgroundWork: () => false,
    isContextBlocked: () => false,
    hasActiveSummonInto: () => false,
    handleCronMessage: async (text: string) => { texts.push(text); return true; },
  };
  const recorder = { begin: () => 1, finish: () => true, skipped: () => undefined, lastRunId: () => 0, closeInterrupted: () => 0 };
  for (const due of [
    { level: "daily" as const, period: "2026-12-13", childCount: 4 },
    { level: "weekly" as const, period: "2026-W50", childCount: 7 },
  ]) {
    fixture.due = [due];
    const runner = new RollupRunner(agent as never, new NudgeCooldownStore(null), { memoryDir: () => MEM, now: () => new Date(2026, 11, 14, 12, 0) }, recorder as never);
    await (runner as unknown as { checkAll(): Promise<void> }).checkAll();
  }
  return texts;
}

/** The tomo-internal tool names of a session, as the server registers them. */
function toolNames(key: string): string[] {
  const ports = fakeToolPorts({
    access: { isPrivateMemoryBarred: () => false },
    turns: { isOwnAudienceTurn: () => true, scopedCallerKey: (k: string) => k },
    memoryOriginFor: () => undefined,
    sessions: { getSdkSessionId: () => undefined },
    ownerFullPromptTurn: () => true,
    permissionBroker: { requestAction: async () => ({ status: "denied", reason: "no" }) },
  });
  return (createTomoInternalMcpServer(ports, key) as unknown as { tools: Array<{ name: string; description: string }> }).tools
    .map((t) => `${t.name}: ${t.description}`);
}

beforeEach(() => {
  closeSharedTomoDbs();
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(join(MEM, "private"), { recursive: true });
  writeFileSync(join(MEM, "MEMORY.md"), "## Rules\n- 2026-12-08 [said] No calls before 9.\n");
  writeFileSync(join(MEM, "private", "health.md"), "---\ndescription: Health.\n---\n- 2026-12-09 [said] Walk every morning.\n");
  writeFileSync(join(MEM, "nodesc.md"), "- a topic file without a description\n");
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 14, 12, 0));
});
afterEach(() => { vi.useRealTimers(); closeSharedTomoDbs(); });

describe("shadow mode (memory.verify.act off) is stage 2, byte for byte", () => {
  it("the memory steps, the runner's nudges with open findings in the table, and the owner DM's and a group's tools", async () => {
    seedFindings();
    const snapshot = {
      steps: stepTexts(),
      runnerNudges: await runnerNudges(),
      ownerTools: toolNames("dm:alex"),
      groupTools: toolNames("telegram:-100"),
    };
    // The envelope's time carries the machine's UTC offset: not part of what is pinned.
    snapshot.runnerNudges = snapshot.runnerNudges.map((t) => t.replace(/ ts="[^"]*"/, ' ts="<ts>"'));
    snapshot.steps = Object.fromEntries(Object.entries(snapshot.steps).map(([k, t]) => [k, t.replace(/ ts="[^"]*"/, ' ts="<ts>"')]));
    // Nothing of a finding reaches a nudge in shadow mode.
    expect(JSON.stringify(snapshot.runnerNudges)).not.toContain("SECRET-REASON");
    await expect(JSON.stringify(snapshot, null, 2)).toMatchFileSnapshot("./fixtures/memory-close-shadow.json");
  });

  it("stage 4's data changes none of it: a re-check finding, an outside edit and a recognised correction in the tables", async () => {
    seedFindings();
    const db = openTomoDb(DB);
    try {
      const at = new Date(2026, 11, 14, 3, 30).getTime();
      db.run(
        `INSERT INTO memory_checks (created_at, run_id, kind, write_ids, first_write_at, path, lines, lens, verdict, reason, status, times_listed)
         VALUES (?, NULL, 'recheck', '[]', ?, 'private/health.md', '- RECHECK-SECRET next week', 'temporal', 'fail', 'RECHECK-REASON', 'open', 0)`,
        at, at,
      );
      db.run("INSERT INTO memory_writes (at, origin, tool, path, removed, added, verified) VALUES (?, 'outside', 'write', 'private/health.md', NULL, NULL, 'not-checked')", at);
      db.run("UPDATE memory_writes SET correction = 1, corrects_write = NULL WHERE id = 1");
    } finally { db.close(); }
    const snapshot = {
      steps: stepTexts(),
      runnerNudges: await runnerNudges(),
      ownerTools: toolNames("dm:alex"),
      groupTools: toolNames("telegram:-100"),
    };
    snapshot.runnerNudges = snapshot.runnerNudges.map((t) => t.replace(/ ts="[^"]*"/, ' ts="<ts>"'));
    snapshot.steps = Object.fromEntries(Object.entries(snapshot.steps).map(([k, t]) => [k, t.replace(/ ts="[^"]*"/, ' ts="<ts>"')]));
    expect(JSON.stringify(snapshot)).not.toContain("RECHECK");
    await expect(JSON.stringify(snapshot, null, 2)).toMatchFileSnapshot("./fixtures/memory-close-shadow.json");
  });

  it("no note: the urgent notifier the daemon ticks queues nothing and marks nothing, with an urgent finding open", async () => {
    seedFindings();
    const queued: string[] = [];
    const agent = { hasQueuedMemoryCheckNote: () => false, queueMemoryCheckNoteWith: (body: string, also: () => void) => { also(); queued.push(body); return true; } };
    const scheduler = new MemoryVerifyScheduler({ enabled: () => true, due: () => false, run: async () => undefined, notify: configuredUrgentNotifier(agent) });
    scheduler.tick();
    await scheduler.stop();
    expect(configuredUrgentNotifier(agent)()).toBe(false);
    expect(queued).toEqual([]);
    const db = openTomoDb(DB, { readOnly: true });
    try {
      expect(db.all("SELECT notified_at, times_listed, last_listed_day FROM memory_checks")).toEqual(
        Array(3).fill({ notified_at: null, times_listed: 0, last_listed_day: null }),
      );
    } finally { db.close(); }
  });
});
