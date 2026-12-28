import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
const fixture = vi.hoisted(() => ({ prunableChars: 0 }));
vi.mock("../src/lcm/index.js", () => ({ pruneTools: () => ({ success: true, totalCharsRemoved: fixture.prunableChars }) }));
vi.mock("../src/lcm/blocks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lcm/blocks.js")>()),
  resolveBlockRange: () => ({ blockTag: "daily 2026-12-14" }),
}));

const { ContextNudger } = await import("../src/agent/context-nudger.js");

const OWNER = "dm:alex";
const GROUP = "telegram:-100";
/** Usage as a completed turn reports it: 75% asks for the daily rollup, 90% for the compact skill (thresholds 70 and 80). */
const at = (pct: number) => ({ contextUsed: pct * 2_000, contextMax: 200_000 }) as never;
const settle = () => new Promise((r) => setTimeout(r, 0));

type Outcome = "landed" | "busy" | "none";
/** `recorded`: the usage the session records when a nudge is re-sent after a hand-over. */
function nudgerWith(dueRollup?: (key: string) => Promise<Outcome>, recorded?: () => { contextUsed: number; contextMax: number } | undefined) {
  const nudges: Array<{ key: string; name: string }> = [];
  const nudger = new ContextNudger({ getSdkSessionId: () => "sdk-1", getEntry: () => ({ stats: recorded?.() }) } as never, async (message, key) => {
    nudges.push({ key, name: /name="([^"]+)"/.exec(message)![1] });
    return true;
  });
  const handed: string[] = [];
  if (dueRollup) nudger.dueDailyRollup = (key) => { handed.push(key); return dueRollup(key); };
  return { nudger, nudges, handed };
}

describe("a context nudge on the owner's DM hands a past day's due rollup to the rollup runner first", () => {
  beforeEach(() => { fixture.prunableChars = 0; });

  it("the runner's rollup landed: no nudge of its own, and no latch, so the next turn over the threshold is judged afresh", async () => {
    const { nudger, nudges, handed } = nudgerWith(async () => "landed");
    nudger.maybeNudgeCompact(OWNER, at(75));
    await settle();
    expect(handed).toEqual([OWNER]);
    expect(nudges).toEqual([]);
    nudger.maybeNudgeCompact(OWNER, at(90));
    await settle();
    expect(handed).toEqual([OWNER, OWNER]);
    expect(nudges).toEqual([]);
  });

  it("nothing was due, or the runner's turn did not run or threw: the nudge goes out as before, once", async () => {
    for (const outcome of [async () => "none" as const, async (): Promise<Outcome> => { throw new Error("disk"); }]) {
      const { nudger, nudges, handed } = nudgerWith(outcome);
      nudger.maybeNudgeCompact(OWNER, at(75));
      await settle();
      expect(nudges).toEqual([{ key: OWNER, name: "daily" }]);
      // Latched as before: the same level is not asked for again.
      nudger.maybeNudgeCompact(OWNER, at(75));
      await settle();
      expect(handed).toEqual([OWNER]);
      expect(nudges).toHaveLength(1);
      // The next level asks the runner again before the compact skill.
      nudger.maybeNudgeCompact(OWNER, at(90));
      await settle();
      expect(handed).toEqual([OWNER, OWNER]);
      expect(nudges.map((n) => n.name)).toEqual(["daily", "compact"]);
    }
  });

  it("while the runner's turn is in flight, turns that end meanwhile queue no nudge behind it", async () => {
    let finish!: (outcome: Outcome) => void;
    const { nudger, nudges, handed } = nudgerWith(() => new Promise<Outcome>((r) => { finish = r; }));
    nudger.maybeNudgeCompact(OWNER, at(75));
    nudger.maybeNudgeCompact(OWNER, at(76));
    nudger.maybeNudgeCompact(OWNER, at(90));
    await settle();
    expect(handed).toEqual([OWNER]);
    expect(nudges).toEqual([]);
    finish("none");
    await settle();
    expect(nudges).toEqual([{ key: OWNER, name: "daily" }]);
  });

  it("the runner is already nudging this session: nothing is sent, and nothing latched", async () => {
    const { nudger, nudges, handed } = nudgerWith(async () => "busy");
    nudger.maybeNudgeCompact(OWNER, at(75));
    await settle();
    nudger.maybeNudgeCompact(OWNER, at(75));
    await settle();
    expect(handed).toEqual([OWNER, OWNER]);
    expect(nudges).toEqual([]);
  });

  it("a nudge sent after a hand-over that did not land is judged on the usage recorded by then, not the reading from before", async () => {
    // The runner's turn freed enough: nothing to ask for any more.
    const freed = nudgerWith(async () => "none", () => ({ contextUsed: 80_000, contextMax: 200_000 }));
    freed.nudger.maybeNudgeCompact(OWNER, at(75));
    await settle();
    expect(freed.nudges).toEqual([]);
    // It grew past the compact threshold meanwhile: that is what is asked for.
    const grew = nudgerWith(async () => "none", () => ({ contextUsed: 180_000, contextMax: 200_000 }));
    grew.nudger.maybeNudgeCompact(OWNER, at(75));
    await settle();
    expect(grew.nudges).toEqual([{ key: OWNER, name: "compact" }]);
  });

  it("a group's nudge, a prune nudge, and a nudger with no runner are as they were", async () => {
    const group = nudgerWith(async () => "landed");
    group.nudger.maybeNudgeCompact(GROUP, at(75));
    await settle();
    expect(group.handed).toEqual([]);
    expect(group.nudges).toEqual([{ key: GROUP, name: "daily" }]);

    fixture.prunableChars = 200_000;
    const prune = nudgerWith(async () => "landed");
    prune.nudger.maybeNudgeCompact(OWNER, at(75));
    await settle();
    expect(prune.handed).toEqual([]);
    expect(prune.nudges).toEqual([{ key: OWNER, name: "prune" }]);

    fixture.prunableChars = 0;
    const alone = nudgerWith();
    alone.nudger.maybeNudgeCompact(OWNER, at(75));
    await settle();
    expect(alone.nudges).toEqual([{ key: OWNER, name: "daily" }]);
  });
});
