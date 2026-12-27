/**
 * RollupRunner: which due period a tick nudges, the gates in front of it, and
 * that the nudge turn is silent.
 *
 * (Cooldown persistence is rollup-cooldown.test.ts; the default store's
 * wiring is rollup-cooldown-wiring.test.ts.)
 *
 * LCM rollup nudge turns are silent by construction. The rollup prompt ends
 * with "reply NO_REPLY", but each completed block ships as it closes, so the
 * token comes too late to stop an earlier narration block ("Rolling up
 * 2026-08-27…"), which is already on the owner's phone. So the nudge sets
 * `suppressDelivery` unconditionally rather than trusting the model to say the
 * right word, and for DM sessions too: a flag computed as
 * `isGroupSessionKey(sessionKey)` is `false` for the owner's DM and leaks there.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryRuns } from "../src/memory/runs.js";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
// What the two collaborators answer, per test: by default every session is on
// LCM compaction and one daily period is due.
const fixture = vi.hoisted(() => ({
  lcm: ((_key: string) => true) as (key: string) => boolean,
  due: [] as Array<{ level: "daily" | "weekly" | "monthly" | "yearly"; period: string; childCount: number }>,
  dueCalls: 0,
  rollupLands: true,
  /** Throw from findDuePromotions from this call on (1-based); 0: never. */
  dueThrowsFrom: 0,
}));
vi.mock("../src/agent/sdk-options.js", () => ({ usesLcmCompact: (key: string) => fixture.lcm(key) }));
vi.mock("../src/lcm/blocks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lcm/blocks.js")>()),
  findDuePromotions: () => {
    fixture.dueCalls++;
    if (fixture.dueThrowsFrom > 0 && fixture.dueCalls >= fixture.dueThrowsFrom) throw new Error("EIO");
    return fixture.due;
  },
}));

const { RollupRunner } = await import("../src/lcm/runner.js");
const { NudgeCooldownStore } = await import("../src/lcm/nudge-cooldown-store.js");

interface Nudge { text: string; sessionKey: string; options: { suppressDelivery?: boolean; dropIf?: () => boolean; memoryOrigin?: string } }

/** What the runner records in `memory_runs`, in order. */
type RunEvent = { begin: string } | { finish: number; outcome: string; reason?: string; failed?: true } | { skipped: string; reason: string };
/** Each call that closes the last process's runs: the cutoff it was given, and whether it failed. */
type CloseEvent = { upToId: number; exclude: number[]; failed?: true };

interface RunnerOptions {
  summoned?: () => boolean;
  memory?: ConstructorParameters<typeof RollupRunner>[2];
  turnOk?: () => boolean;
  hasBackgroundWork?: () => boolean;
  /** Are the session's automated turns held for a full context (default no)? */
  contextBlocked?: () => boolean;
  /** Does the run record's finish write succeed (default yes)? */
  finishOk?: () => boolean;
  /** Does closing the last process's runs succeed (default yes)? */
  closeOk?: () => boolean;
  /** The highest run id in the record, or undefined when it can't be read (default 7). */
  lastRunId?: () => number | undefined;
}

function runnerFor(sessionKey: string, { summoned = () => false, memory, turnOk = () => true, hasBackgroundWork = () => false, contextBlocked = () => false, finishOk = () => true, closeOk = () => true, lastRunId = () => 7 }: RunnerOptions = {}): {
  runner: InstanceType<typeof RollupRunner>;
  nudges: Nudge[];
  cooldowns: InstanceType<typeof NudgeCooldownStore>;
  runs: RunEvent[];
  closes: CloseEvent[];
  agent: { handleCronMessage: (text: string, key: string, options: Nudge["options"]) => Promise<boolean> };
} {
  const nudges: Nudge[] = [];
  const runs: RunEvent[] = [];
  const closes: CloseEvent[] = [];
  let nextRun = 1;
  const recorder = {
    begin: (job: string, period: string) => { runs.push({ begin: `${job}:${period}` }); return nextRun++; },
    finish: (id: number | undefined, outcome: string, reason?: string) => {
      if (id === undefined) return true;
      const ok = finishOk();
      runs.push({ finish: id, outcome, ...(reason ? { reason } : {}), ...(ok ? {} : { failed: true as const }) });
      return ok;
    },
    skipped: (job: string, period: string, reason: string) => { runs.push({ skipped: `${job}:${period}`, reason }); },
    lastRunId: () => lastRunId(),
    closeInterrupted: (upToId: number, exclude: readonly number[] = []) => {
      const ok = closeOk();
      closes.push({ upToId, exclude: [...exclude], ...(ok ? {} : { failed: true as const }) });
      return ok ? 0 : undefined;
    },
  } satisfies Pick<MemoryRuns, "begin" | "finish" | "skipped" | "closeInterrupted" | "lastRunId">;
  const agent = {
    listActiveSessions: () => [[sessionKey, "sdk-session-1"]] as Array<[string, string]>,
    hasBackgroundWork: (_key: string) => hasBackgroundWork(),
    isContextBlocked: (_key: string) => contextBlocked(),
    hasActiveSummonInto: (key: string) => key === sessionKey && summoned(),
    handleCronMessage: async (text: string, key: string, options: Nudge["options"]) => {
      nudges.push({ text, sessionKey: key, options });
      // As the agent does: asked when the turn is about to run.
      if (options.dropIf?.()) return false;
      if (!turnOk()) return false;
      // The turn ran the rollup: its period is no longer due (unless a test says the command never ran).
      if (fixture.rollupLands) {
        const m = /name="(\w+) ([^"]+)"/.exec(text);
        if (m) fixture.due = fixture.due.filter((d) => !(d.level === m[1] && d.period === m[2]));
      }
      return true;
    },
  };
  // In-memory cooldown (null path): these cases nudge the same period, and
  // a shared file would let the first one's cooldown suppress the second.
  const cooldowns = new NudgeCooldownStore(null);
  return { runner: new RollupRunner(agent as never, cooldowns, { memoryDir: () => "/nonexistent-memory-root", ...memory }, recorder), nudges, cooldowns, runs, closes, agent };
}

/** `checkAll` is private; the scheduler is the only production caller. */
const checkAll = (runner: InstanceType<typeof RollupRunner>) =>
  (runner as unknown as { checkAll(): Promise<void> }).checkAll();

beforeEach(() => {
  // The runner skips outside 07:00–22:00; pin a daytime clock (local time,
  // which is what the runner reads).
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-28T12:00:00"));
  fixture.lcm = () => true;
  fixture.due = [{ level: "daily", period: "2026-08-27", childCount: 5 }];
  fixture.dueCalls = 0;
  fixture.rollupLands = true;
  fixture.dueThrowsFrom = 0;
});
afterEach(() => { vi.useRealTimers(); });

describe("rollup nudge delivery suppression", () => {
  // "dm:owner" is the session a group-only suppression leaks in.
  it.each(["dm:owner", "telegram:-1001234567"])("suppresses delivery for the rollup turn of %s", async (sessionKey) => {
    const { runner, nudges } = runnerFor(sessionKey);
    await checkAll(runner);

    expect(nudges).toHaveLength(1);
    expect(nudges[0].options.suppressDelivery).toBe(true);
  });
});

describe("while a group is summoned into the session", () => {
  it("defers the rollup without arming its cooldown, and asks on the first tick after the summon ends", async () => {
    let summoned = true;
    const { runner, nudges, cooldowns } = runnerFor("dm:owner", { summoned: () => summoned });

    await checkAll(runner);
    vi.setSystemTime(new Date("2026-08-28T13:00:00"));
    await checkAll(runner);
    expect(nudges).toHaveLength(0);
    // Not even looked up, and nothing armed: a deferral must not cost the 6h debounce.
    expect(fixture.dueCalls).toBe(0);
    expect(cooldowns.get("dm:owner:daily:2026-08-27", Date.now())).toBeUndefined();

    summoned = false;
    vi.setSystemTime(new Date("2026-08-28T14:00:00"));
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(nudges[0]).toMatchObject({ sessionKey: "dm:owner" });
    expect(nudges[0].text).toContain('name="daily 2026-08-27"');
  });
});

describe("which period a tick nudges", () => {
  // findDuePromotions answers in no particular order; the runner picks ONE per
  // tick (two `tomo lcm` runs back to back race the SDK's in-memory state),
  // lowest level first and, within a level, the oldest period first, so the
  // chain drains bottom-up: a week is only complete once its days are rolled.
  it.each([
    ["the lowest level wins over an older period of a higher level", [
      { level: "monthly", period: "2026-06", childCount: 4 },
      { level: "weekly", period: "2026-W30", childCount: 7 },
      { level: "daily", period: "2026-08-26", childCount: 9 },
      { level: "yearly", period: "2025", childCount: 12 },
    ], "daily 2026-08-26"],
    ["within a level, the oldest period first", [
      { level: "daily", period: "2026-08-27", childCount: 5 },
      { level: "daily", period: "2026-08-25", childCount: 5 },
      { level: "daily", period: "2026-08-26", childCount: 5 },
    ], "daily 2026-08-25"],
    ["weekly before monthly before yearly", [
      { level: "yearly", period: "2025", childCount: 12 },
      { level: "monthly", period: "2026-07", childCount: 4 },
      { level: "weekly", period: "2026-W34", childCount: 7 },
    ], "weekly 2026-W34"],
  ] as const)("%s", async (_label, due, picked) => {
    fixture.due = due.map((d) => ({ ...d }));
    const { runner, nudges, cooldowns } = runnerFor("dm:owner");

    await checkAll(runner);

    expect(nudges).toHaveLength(1);
    expect(nudges[0].text).toContain(`name="${picked}"`);
    // Only the picked one is armed; the rest stay due for the next tick.
    const now = Date.now();
    for (const d of due) {
      const armed = cooldowns.get(`dm:owner:${d.level}:${d.period}`, now) !== undefined;
      expect(armed, `${d.level} ${d.period}`).toBe(`${d.level} ${d.period}` === picked);
    }
  });

  it("the next tick skips the armed period and picks the next one", async () => {
    fixture.due = [
      { level: "daily", period: "2026-08-26", childCount: 5 },
      { level: "daily", period: "2026-08-27", childCount: 5 },
    ];
    // The rollup never lands, so the first period stays due: only its cooldown
    // can make the next tick pass it over.
    fixture.rollupLands = false;
    const { runner, nudges } = runnerFor("dm:owner");
    await checkAll(runner);
    // Within the 6h cooldown the first is skipped, so the second is asked for
    // at once on the next tick.
    vi.setSystemTime(new Date("2026-08-28T13:00:00"));
    await checkAll(runner);

    expect(nudges.map((n) => /name="([^"]+)"/.exec(n.text)?.[1])).toEqual(["daily 2026-08-26", "daily 2026-08-27"]);
  });
});

describe("the gates in front of a nudge", () => {
  it("skips a session on SDK auto-compact without reading its blocks", async () => {
    fixture.lcm = (key) => key !== "telegram:-1001234567";
    const { runner, nudges, cooldowns } = runnerFor("telegram:-1001234567");

    await checkAll(runner);

    expect(nudges).toEqual([]);
    expect(fixture.dueCalls).toBe(0);
    expect(cooldowns.get("telegram:-1001234567:daily:2026-08-27", Date.now())).toBeUndefined();
  });

  it.each([
    ["03:00, before the day starts", "2026-08-28T03:00:00"],
    ["06:59, a minute before 07:00", "2026-08-28T06:59:00"],
    ["22:00, the end of the day", "2026-08-28T22:00:00"],
  ])("does nothing at %s: no check, no nudge, no cooldown", async (_label, at) => {
    vi.setSystemTime(new Date(at));
    const { runner, nudges, cooldowns } = runnerFor("dm:owner");

    await checkAll(runner);

    expect(nudges).toEqual([]);
    expect(fixture.dueCalls).toBe(0);
    expect(cooldowns.get("dm:owner:daily:2026-08-27", Date.now())).toBeUndefined();
  });

  // A rollup rewrites the session file and the reload that follows closes the
  // live session, killing its background subagents and shells: the runner does
  // not even nudge while any run (compact-background-gate.test.ts has the CLI's gate).
  it("skips a session with background tasks running, and nudges on the next tick once they finish", async () => {
    let busy = true;
    const { runner, nudges, cooldowns } = runnerFor("dm:owner", { hasBackgroundWork: () => busy });

    await checkAll(runner);
    expect(nudges).toEqual([]);
    expect(fixture.dueCalls).toBe(0);
    expect(cooldowns.get("dm:owner:daily:2026-08-27", Date.now())).toBeUndefined();

    busy = false;
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(nudges[0].text).toContain('name="daily 2026-08-27"');
  });

  // The turn would be refused for size before it read the nudge (agent/context-block.ts).
  it("skips a session whose automated turns are held for a full context: no cooldown, and the nudge goes out once it reopens", async () => {
    let blocked = true;
    const { runner, nudges, cooldowns } = runnerFor("dm:owner", { contextBlocked: () => blocked });

    await checkAll(runner);
    expect(nudges).toEqual([]);
    expect(fixture.dueCalls).toBe(0);
    expect(cooldowns.get("dm:owner:daily:2026-08-27", Date.now())).toBeUndefined();

    blocked = false;
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
  });

  it("runs at 07:00, the first daytime hour", async () => {
    vi.setSystemTime(new Date("2026-08-28T07:00:00"));
    const { runner, nudges } = runnerFor("dm:owner");
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
  });
});

describe("the memory step never costs the rollup (§4.2)", () => {
  let memDir: string;
  beforeEach(() => {
    memDir = mkdtempSync(join(tmpdir(), "runner-memory-"));
    writeFileSync(join(memDir, "MEMORY.md"), "## Rules\n- 2026-08-18 [said] No calls before 9.\n- 2026-08-10 [said] An older week's rule.\n");
    fixture.due = [{ level: "weekly", period: "2026-W34", childCount: 7 }];
  });
  afterEach(() => { rmSync(memDir, { recursive: true, force: true }); });

  it("a DM weekly nudge carries the harness's list of that week's said lines", async () => {
    const { runner, nudges } = runnerFor("dm:owner", { memory: { memoryDir: () => memDir } });
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(nudges[0].text).toContain("- MEMORY.md:2: - 2026-08-18 [said] No calls before 9.");
    expect(nudges[0].text).not.toContain("An older week's rule");
    expect(nudges[0].text).toContain("MEMORY.md is 3 lines");
  });

  it("when the memory root can't be resolved, the nudge still goes out with the rollup command", async () => {
    const { runner, nudges, cooldowns } = runnerFor("dm:owner", { memory: { memoryDir: () => { throw new Error("boom"); } } });
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(nudges[0].text).toContain("tomo lcm weekly --session-id sdk-session-1 --week 2026-W34");
    expect(nudges[0].text).toContain("could not be listed this time");
    expect(cooldowns.get("dm:owner:weekly:2026-W34", Date.now())).toBeDefined();
  });

  it("when the context usage can't be read, it assumes room rather than dropping the nudge", async () => {
    const { runner, nudges } = runnerFor("dm:owner", { memory: { memoryDir: () => memDir, contextUsage: () => { throw new Error("boom"); } } });
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(nudges[0].text).toContain("No calls before 9.");
  });

  it("near the forced-compaction line the said check is left out, and nearer still the whole step", async () => {
    fixture.rollupLands = false; // several runners read the same due list: only the text is under test
    const at = (used: number) => runnerFor("dm:owner", { memory: { memoryDir: () => memDir, contextUsage: () => ({ used, max: 1_000_000 }), forceCompactAtPct: () => 95 } });
    const roomy = at(500_000);
    await checkAll(roomy.runner);
    expect(roomy.nudges[0].text).toContain("No calls before 9.");

    const tight = at(950_000 - 100_000);
    await checkAll(tight.runner);
    expect(tight.nudges[0].text).toContain("memory upkeep for 2026-W34");
    expect(tight.nudges[0].text).toContain("not checked this time: the context is too full");
    expect(tight.nudges[0].text).not.toContain("No calls before 9.");

    const full = at(950_000 - 10_000);
    await checkAll(full.runner);
    expect(full.nudges[0].text).toContain("`memory: skipped (the context is too full)`");
    expect(full.nudges[0].text).not.toContain("memory upkeep for");
    expect(full.nudges[0].text).toContain("tomo lcm weekly --session-id sdk-session-1");
  });

  it("a nudge with the step is dropped when a group was summoned in while it waited, and asked again later with the step", async () => {
    let summonedAtRun = false;
    // The summon starts between the check (which saw none) and the turn.
    const late = runnerFor("dm:owner", { summoned: () => summonedAtRun, memory: { memoryDir: () => memDir } });
    const original = late.nudges.push.bind(late.nudges);
    late.nudges.push = (...items: Nudge[]) => { summonedAtRun = true; return original(...items); };
    await checkAll(late.runner);
    expect(late.nudges).toHaveLength(1);
    // Not delivered: no cooldown, so the first tick after the summon asks again...
    expect(late.cooldowns.get("dm:owner:weekly:2026-W34", Date.now())).toBeUndefined();
    summonedAtRun = false;
    late.nudges.push = original;
    await checkAll(late.runner);
    // ...with the step still in it: a summon is not the step's failure.
    expect(late.nudges[1].text).toContain("No calls before 9.");
  });

  it("a nudge without the step is never dropped at run time", async () => {
    const { runner, nudges } = runnerFor("telegram:-1001234567", { memory: { memoryDir: () => memDir } });
    await checkAll(runner);
    expect(nudges[0].options.dropIf).toBeUndefined();
  });

  it("after a nudge with the step fails, the period is asked again without it, then with it once a rollup lands", async () => {
    let ok = false;
    const { runner, nudges, cooldowns } = runnerFor("dm:owner", { memory: { memoryDir: () => memDir }, turnOk: () => ok });
    await checkAll(runner);
    expect(nudges[0].text).toContain("No calls before 9.");
    expect(cooldowns.get("dm:owner:weekly:2026-W34", Date.now())).toBeUndefined();
    ok = true;
    await checkAll(runner);
    expect(nudges[1].text).toContain("`memory: skipped (the last attempt at this rollup did not finish)`");
    expect(nudges[1].text).not.toContain("No calls before 9.");
    expect(nudges[1].text).toContain("tomo lcm weekly --session-id sdk-session-1 --week 2026-W34");
    // That one landed: a later nudge for the period (a rebuild) has the step again.
    fixture.due = [{ level: "weekly", period: "2026-W34", childCount: 7 }];
    cooldowns.clear("dm:owner:weekly:2026-W34");
    await checkAll(runner);
    expect(nudges[2].text).toContain("No calls before 9.");
  });

  it("a turn that completed without the rollup landing is asked again, after the usual cooldown, without the step", async () => {
    fixture.rollupLands = false;
    const { runner, nudges, cooldowns } = runnerFor("dm:owner", { memory: { memoryDir: () => memDir } });
    await checkAll(runner);
    expect(nudges[0].text).toContain("No calls before 9.");
    // The cooldown holds: a completed turn arms it whether or not the rollup landed.
    expect(cooldowns.get("dm:owner:weekly:2026-W34", Date.now())).toBeDefined();
    cooldowns.clear("dm:owner:weekly:2026-W34");
    fixture.rollupLands = true;
    await checkAll(runner);
    expect(nudges[1].text).toContain("`memory: skipped (the last attempt at this rollup did not finish)`");
    expect(cooldowns.get("dm:owner:weekly:2026-W34", Date.now())).toBeDefined();
  });

  it("a nudge without the step keeps the old behaviour: a completed turn holds the cooldown even if still due", async () => {
    fixture.rollupLands = false;
    const { runner, cooldowns } = runnerFor("telegram:-1001234567", { memory: { memoryDir: () => memDir } });
    await checkAll(runner);
    expect(cooldowns.get("telegram:-1001234567:weekly:2026-W34", Date.now())).toBeDefined();
  });

  it("with forced compaction off (0 or 100), room is measured to the window, not to zero", async () => {
    fixture.rollupLands = false; // several runners read the same due list: only the text is under test
    for (const pct of [0, 100]) {
      const { runner, nudges } = runnerFor("dm:owner", { memory: { memoryDir: () => memDir, contextUsage: () => ({ used: 100_000, max: 1_000_000 }), forceCompactAtPct: () => pct } });
      await checkAll(runner);
      expect(nudges[0].text).toContain("No calls before 9.");
    }
  });

  it("a group session's nudge has no memory step and no said lines", async () => {
    const { runner, nudges } = runnerFor("telegram:-1001234567", { memory: { memoryDir: () => memDir } });
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(nudges[0].text).not.toContain("memory upkeep");
    expect(nudges[0].text).not.toContain("No calls before 9.");
  });
});

describe("the memory step's run record (memory_runs) and the ledger origin", () => {
  it("a DM daily nudge with the step runs under pass:<day> and is recorded as begun, then done", async () => {
    const { runner, nudges, runs } = runnerFor("dm:owner");
    await checkAll(runner);
    expect(nudges[0].options.memoryOrigin).toBe("pass:2026-08-27");
    expect(runs).toEqual([{ begin: "pass:2026-08-27" }, { finish: 1, outcome: "done" }]);
  });

  it("a weekly nudge runs under upkeep:<week>", async () => {
    fixture.due = [{ level: "weekly", period: "2026-W34", childCount: 7 }];
    const { runner, nudges, runs } = runnerFor("dm:owner");
    await checkAll(runner);
    expect(nudges[0].options.memoryOrigin).toBe("upkeep:2026-W34");
    expect(runs).toEqual([{ begin: "upkeep:2026-W34" }, { finish: 1, outcome: "done" }]);
  });

  it("a step skipped for a full context is recorded as skipped with that reason, and the nudge carries no origin", async () => {
    const { runner, nudges, runs } = runnerFor("dm:owner", { memory: { contextUsage: () => ({ used: 180_000, max: 200_000 }), forceCompactAtPct: () => 95 } });
    await checkAll(runner);
    expect(nudges[0].options.memoryOrigin).toBeUndefined();
    expect(runs).toEqual([{ skipped: "pass:2026-08-27", reason: "the context is too full" }]);
  });

  it("a turn that fails is recorded as failed, and the rollup-only retry records nothing: the day keeps that attempt", async () => {
    let ok = false;
    const { runner, runs, nudges } = runnerFor("dm:owner", { turnOk: () => ok });
    await checkAll(runner);
    expect(runs).toEqual([{ begin: "pass:2026-08-27" }, { finish: 1, outcome: "failed", reason: "the turn did not complete" }]);
    ok = true;
    vi.setSystemTime(new Date("2026-08-28T13:00:00"));
    await checkAll(runner);
    expect(nudges).toHaveLength(2);
    expect(nudges[1].options.memoryOrigin).toBeUndefined();
    expect(runs).toHaveLength(2);
  });

  it("a turn that completed without the rollup is `ran`, told apart from a turn that did not complete", async () => {
    fixture.rollupLands = false;
    const { runner, runs } = runnerFor("dm:owner");
    await checkAll(runner);
    expect(runs).toEqual([{ begin: "pass:2026-08-27" }, { finish: 1, outcome: "ran", reason: "the rollup did not land" }]);
  });

  it("when what is due can't be re-read after the turn, the run is `ran` (not confirmed), while the nudge still treats it as landed", async () => {
    fixture.rollupLands = false;
    // The first read picks the nudge; the re-read after the turn fails.
    fixture.dueThrowsFrom = 2;
    const { runner, runs, nudges, cooldowns } = runnerFor("dm:owner");
    await checkAll(runner);
    expect(runs).toEqual([{ begin: "pass:2026-08-27" }, { finish: 1, outcome: "ran", reason: "could not confirm the rollup landed" }]);
    // The nudge treats it as landed: the cooldown holds, and the next ask still carries the step (no rollup-only retry).
    expect(cooldowns.get("dm:owner:daily:2026-08-27", Date.now())).toBeDefined();
    fixture.dueThrowsFrom = 0;
    vi.setSystemTime(new Date("2026-08-28T19:00:00"));
    await checkAll(runner);
    expect(nudges).toHaveLength(2);
    expect(nudges[1].options.memoryOrigin).toBe("pass:2026-08-27");
  });

  it("a finish that could not be written is kept and written on the next check, once per check", async () => {
    let ok = false;
    const { runner, runs } = runnerFor("dm:owner", { finishOk: () => ok });
    await checkAll(runner);
    expect(runs).toEqual([{ begin: "pass:2026-08-27" }, { finish: 1, outcome: "done", failed: true }]);
    // The next tick, outside the rollup hours too: tried once more, still failing.
    vi.setSystemTime(new Date("2026-08-28T23:00:00"));
    await checkAll(runner);
    expect(runs.slice(2)).toEqual([{ finish: 1, outcome: "done", failed: true }]);
    ok = true;
    vi.setSystemTime(new Date("2026-08-29T00:00:00"));
    await checkAll(runner);
    vi.setSystemTime(new Date("2026-08-29T01:00:00"));
    await checkAll(runner);
    expect(runs.slice(3)).toEqual([{ finish: 1, outcome: "done" }]);
  });

  it("a nudge dropped because a group was summoned in is recorded as skipped", async () => {
    let summoned = false;
    const { runner, runs, agent } = runnerFor("dm:owner", { summoned: () => summoned });
    const real = agent.handleCronMessage;
    agent.handleCronMessage = (t, k, o) => { summoned = true; return real(t, k, o); };
    await checkAll(runner);
    expect(runs).toEqual([{ begin: "pass:2026-08-27" }, { finish: 1, outcome: "skipped", reason: "a group was summoned in before it ran" }]);
  });

  it("a group's nudge and a monthly one record nothing and carry no origin", async () => {
    const group = runnerFor("telegram:-1001234567");
    await checkAll(group.runner);
    expect(group.nudges[0].options.memoryOrigin).toBeUndefined();
    expect(group.runs).toEqual([]);
    fixture.due = [{ level: "monthly", period: "2026-07", childCount: 4 }];
    const monthly = runnerFor("dm:owner");
    await checkAll(monthly.runner);
    expect(monthly.nudges[0].options.memoryOrigin).toBeUndefined();
    expect(monthly.runs).toEqual([]);
  });

  it("start() closes the runs the last process left running, by the last id read at start", () => {
    const { runner, closes } = runnerFor("dm:owner");
    runner.start();
    runner.stop();
    expect(closes).toEqual([{ upToId: 7, exclude: [] }]);
  });

  it("when that fails at start it is tried at each check until it succeeds once, with the start's id", async () => {
    let ok = false;
    const { runner, closes } = runnerFor("dm:owner", { closeOk: () => ok });
    runner.start();
    runner.stop();
    vi.setSystemTime(new Date("2026-08-28T13:00:00"));
    await checkAll(runner);
    ok = true;
    vi.setSystemTime(new Date("2026-08-28T14:00:00"));
    await checkAll(runner);
    vi.setSystemTime(new Date("2026-08-28T15:00:00"));
    await checkAll(runner);
    // The run begun at 13:00 (id 1 in this recorder) is this process's: left out.
    expect(closes).toEqual([{ upToId: 7, exclude: [], failed: true }, { upToId: 7, exclude: [], failed: true }, { upToId: 7, exclude: [1] }]);
  });

  it("when the last id can't be read at start, it is read on a later check, leaving out the runs this process began", async () => {
    let readable = false;
    const { runner, closes, runs } = runnerFor("dm:owner", { lastRunId: () => (readable ? 42 : undefined) });
    runner.start();
    runner.stop();
    vi.setSystemTime(new Date("2026-08-28T13:00:00"));
    await checkAll(runner);
    expect(closes).toEqual([]);
    expect(runs[0]).toEqual({ begin: "pass:2026-08-27" });
    readable = true;
    vi.setSystemTime(new Date("2026-08-28T14:00:00"));
    await checkAll(runner);
    expect(closes).toEqual([{ upToId: 42, exclude: [1] }]);
  });
});
