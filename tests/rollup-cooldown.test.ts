/**
 * The rollup nudge cooldown must survive a daemon restart.
 *
 * `RollupRunner` nudges a due period at most once per 6h. That window used to
 * live in a bare in-memory Map, so every restart re-armed every period.
 * Observed in prod on 2026-08-29: daemon restarted 08:14, runner re-nudged
 * `daily 2026-08-28` at 08:16 — one hour after the 07:15 nudge. Each nudge is a
 * full model turn that rewrites the whole day summary, so the duplicate is not
 * free.
 *
 * A restart is modelled here the way the process does it: throw the runner away
 * and build a NEW one over a NEW store reading the SAME file.
 *
 * (The store is injected in this file so the store's own contracts can be
 * exercised directly. `rollup-cooldown-wiring.test.ts` covers the other half:
 * that production actually wires the default store up.)
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/agent/sdk-options.js", () => ({ usesLcmCompact: () => true }));
vi.mock("../src/lcm/blocks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lcm/blocks.js")>()),
  findDuePromotions: () => [{ level: "daily", period: "2026-08-28", childCount: 46 }],
}));

const { RollupRunner } = await import("../src/lcm/runner.js");
const {
  NudgeCooldownStore,
  nudgeCooldownStore,
  resetNudgeCooldownStores,
  NUDGE_COOLDOWN_RETENTION_MS,
  NUDGE_COOLDOWN_FUTURE_SLACK_MS,
} = await import("../src/lcm/nudge-cooldown-store.js");
const { log } = await import("../src/logger.js");

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-rollup-cooldown-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const FILE = join(TEST_DIR, "nudge-cooldown.json");
const SESSION = "dm:owner";
const KEY = `${SESSION}:daily:2026-08-28`;
const T0715 = new Date("2026-08-29T07:15:00").getTime();

type Store = InstanceType<typeof NudgeCooldownStore>;

/** A daemon lifetime: one runner over one store. */
function bootRunner(
  store: Store,
  opts: { deliver?: boolean; rejects?: boolean } = {},
): { runner: InstanceType<typeof RollupRunner>; nudges: string[] } {
  const nudges: string[] = [];
  const agent = {
    listActiveSessions: () => [[SESSION, "sdk-session-1"]] as Array<[string, string]>,
    hasBackgroundWork: () => false,
    hasActiveSummonInto: () => false,
    // `false` is how handleCronMessage reports a turn that never happened —
    // no deliverable target, an error result, a throw inside the queue. It
    // does not reject.
    handleCronMessage: async (text: string) => {
      nudges.push(text);
      if (opts.rejects) throw new Error("session queue exploded");
      return opts.deliver ?? true;
    },
  };
  return { runner: new RollupRunner(agent as never, store), nudges };
}

/** `checkAll` is private; the scheduler is the only production caller. */
const checkAll = (runner: InstanceType<typeof RollupRunner>) =>
  (runner as unknown as { checkAll(): Promise<void> }).checkAll();

const onDisk = (): Record<string, number> => JSON.parse(readFileSync(FILE, "utf-8")).nudged;
/** The store's own warnings (a nudge turn logs others). */
const cooldownWarnings = (): number =>
  vi.mocked(log.warn).mock.calls.filter((call) => String(call[1]).includes("nudge cooldowns")).length;

describe("rollup nudge cooldown persistence", () => {
  beforeEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(TEST_DIR, { recursive: true });
    resetNudgeCooldownStores();
    // The runner skips outside 07:00–22:00; pin a daytime clock.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0715));
    vi.mocked(log.warn).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetNudgeCooldownStores();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("still holds the cooldown after a restart — the 08:14 → 08:16 re-nudge", async () => {
    const first = bootRunner(new NudgeCooldownStore(FILE));
    await checkAll(first.runner);
    expect(first.nudges).toHaveLength(1);

    // 08:14: daemon restarts. 08:16: first check of the new process.
    vi.setSystemTime(new Date("2026-08-29T08:16:00"));
    const afterRestart = bootRunner(new NudgeCooldownStore(FILE));
    await checkAll(afterRestart.runner);
    expect(afterRestart.nudges).toHaveLength(0);

    // ...and the window still expires normally (07:15 + 6h).
    vi.setSystemTime(new Date("2026-08-29T13:16:00"));
    const later = bootRunner(new NudgeCooldownStore(FILE));
    await checkAll(later.runner);
    expect(later.nudges).toHaveLength(1);
  });

  it("arms no cooldown when the nudge turn never ran", async () => {
    const store = new NudgeCooldownStore(FILE);
    const failed = bootRunner(store, { deliver: false });
    await checkAll(failed.runner);

    // It asked...
    expect(failed.nudges).toHaveLength(1);
    // ...but the ask did not land, so nothing is debounced: a 6h cooldown here
    // buys a 6h hole in which the rollup is due, un-nudged, and skipped by
    // every heartbeat.
    expect(store.size()).toBe(0);
    // Nothing on disk either — the cooldown is armed before the turn (so a
    // long turn is not re-nudged behind itself), so "not debounced" has to
    // mean the file no longer carries the entry, not merely that the map
    // does. The file may or may not exist at all, depending on whether
    // anything else has been written.
    expect(existsSync(FILE) ? onDisk() : {}).toEqual({});

    // The very next hourly check — well inside the 6h window — tries again.
    vi.setSystemTime(new Date("2026-08-29T08:15:00"));
    const retry = bootRunner(store);
    await checkAll(retry.runner);
    expect(retry.nudges).toHaveLength(1);
    expect(store.size()).toBe(1);
  });

  it("arms no cooldown when the nudge turn THREW, not just when it resolved false", async () => {
    // `handleCronMessage` funnels every failure into `false` through a
    // terminal `.catch(() => false)`, so today it cannot reject — which is
    // exactly the hidden dependency being removed. The cooldown giveback
    // lived only in the `!delivered` branch, so this loop's correctness
    // rested on an implementation detail of a method it does not own: narrow
    // that catch and an exception leaves a 6h debounce on work nobody did,
    // with the period due, un-nudged, and skipped by every heartbeat in the
    // window. Force the rejection directly.
    const store = new NudgeCooldownStore(FILE);
    const threw = bootRunner(store, { rejects: true });
    await checkAll(threw.runner);

    expect(threw.nudges).toHaveLength(1);
    expect(store.size()).toBe(0);
    expect(existsSync(FILE) ? onDisk() : {}).toEqual({});

    // The very next hourly check — well inside the 6h window — tries again.
    vi.setSystemTime(new Date("2026-08-29T08:15:00"));
    const retry = bootRunner(store);
    await checkAll(retry.runner);
    expect(retry.nudges).toHaveLength(1);
    expect(store.size()).toBe(1);
  });

  it("arms the cooldown before the turn, and skips a check while one is still running", async () => {
    const store = new NudgeCooldownStore(FILE);
    let release!: () => void;
    const turnRunning = new Promise<void>((resolve) => { release = resolve; });
    const nudges: string[] = [];
    const agent = {
      listActiveSessions: () => [[SESSION, "sdk-session-1"]] as Array<[string, string]>,
      hasBackgroundWork: () => false,
    hasActiveSummonInto: () => false,
      handleCronMessage: async (text: string) => {
        nudges.push(text);
        await turnRunning; // a rollup turn queued behind a long-running one
        return true;
      },
    };
    const runner = new RollupRunner(agent as never, store);

    const firstCheck = checkAll(runner);
    await Promise.resolve();
    expect(nudges).toHaveLength(1);

    // The debounce is in force WHILE the turn runs, not only once it lands:
    // written after the await, a rollup that sits in the session queue for
    // over an hour is asked for again by the next tick, and the duplicate
    // fires the moment the first one finishes — rewriting the whole period.
    expect(store.get(KEY, T0715)).toBe(T0715);
    expect(onDisk()[KEY]).toBe(T0715);

    // Seven hours on, the cooldown itself has expired but the turn is STILL
    // running. Nothing may start a second pass over the same sessions on top
    // of it — two `tomo lcm` runs close together race the SDK's in-memory
    // state, which is the whole reason for one nudge per tick.
    vi.setSystemTime(T0715 + 7 * 60 * 60 * 1000);
    await checkAll(runner);
    expect(nudges).toHaveLength(1);

    release();
    await firstCheck;
  });

  it("shares one store per path, so two runners in one process share one cooldown", async () => {
    expect(nudgeCooldownStore(FILE)).toBe(nudgeCooldownStore(FILE));

    const first = bootRunner(nudgeCooldownStore(FILE));
    await checkAll(first.runner);
    expect(first.nudges).toHaveLength(1);

    // No reload involved — the second runner reads the same live map.
    const second = bootRunner(nudgeCooldownStore(FILE));
    await checkAll(second.runner);
    expect(second.nudges).toHaveLength(0);
  });

  it("merges on write, so a second store over the same path can't erase the first's entries", () => {
    const a = new NudgeCooldownStore(FILE);
    const b = new NudgeCooldownStore(FILE); // independent snapshot, loaded empty

    a.set("dm:owner:daily:2026-08-27", T0715 - 1000);
    b.set(KEY, T0715); // b never saw a's entry; a naive rewrite would drop it

    expect(Object.keys(onDisk()).sort()).toEqual(["dm:owner:daily:2026-08-27", KEY].sort());

    // ...and the merge is symmetric: a's next write picks up b's entry.
    a.set("dm:owner:daily:2026-08-26", T0715);
    expect(Object.keys(onDisk()).sort())
      .toEqual(["dm:owner:daily:2026-08-26", "dm:owner:daily:2026-08-27", KEY].sort());
    expect(a.size()).toBe(3);

    // Newest timestamp per key wins, never the last writer's stale copy.
    b.set(KEY, T0715 + 60_000);
    a.set(KEY, T0715);
    expect(onDisk()[KEY]).toBe(T0715 + 60_000);
  });

  it("never writes over a cooldown file that will not parse, warns once, and keeps nudging from memory", async () => {
    writeFileSync(FILE, "{ this is not json");

    // Two runners, one shared store: the file is read once, so one warning.
    const first = bootRunner(nudgeCooldownStore(FILE));
    const second = bootRunner(nudgeCooldownStore(FILE));
    expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1);

    // Empty, not stuck: the period is nudged once, the cooldown held in
    // memory, and the file left as it was (still one warning).
    await checkAll(first.runner);
    expect(first.nudges).toHaveLength(1);
    await checkAll(second.runner);
    expect(second.nudges).toHaveLength(0);
    expect(readFileSync(FILE, "utf-8")).toBe("{ this is not json");
    expect(cooldownWarnings()).toBe(1);

    // Repaired by hand: the next write merges into it.
    writeFileSync(FILE, JSON.stringify({ version: 1, nudged: { "dm:owner:daily:2026-08-27": T0715 - 1000 } }));
    nudgeCooldownStore(FILE).set("dm:owner:daily:2026-08-26", T0715);
    expect(Object.keys(onDisk()).sort()).toEqual(["dm:owner:daily:2026-08-26", "dm:owner:daily:2026-08-27", KEY].sort());

    // A missing file is a first run, without the warning.
    rmSync(FILE);
    resetNudgeCooldownStores();
    vi.mocked(log.warn).mockClear();
    const fresh = bootRunner(nudgeCooldownStore(FILE));
    expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
    await checkAll(fresh.runner);
    expect(fresh.nudges).toHaveLength(1);
    expect(onDisk()[KEY]).toBe(T0715);
  });

  it.skipIf(process.getuid?.() === 0)("never writes over a cooldown file it may not read", async () => {
    writeFileSync(FILE, JSON.stringify({ version: 1, nudged: { [KEY]: T0715 - 1000 } }));
    chmodSync(FILE, 0o000);
    try {
      const { runner, nudges } = bootRunner(nudgeCooldownStore(FILE));
      expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1);
      await checkAll(runner);
      expect(nudges).toHaveLength(1);
    } finally {
      chmodSync(FILE, 0o600);
    }
    // Still the entry it held, not a file rebuilt from this process's view.
    expect(onDisk()).toEqual({ [KEY]: T0715 - 1000 });
  });

  // Another version, or a `nudged` that is not a record: written over as
  // version 1, what it holds would be lost.
  it.each(['{"version":2,"entries":{}}', '{"version":1,"nudged":[]}', "[]"])(
    "treats valid JSON of the wrong shape (%s) as unreadable too, and leaves it as it is",
    async (wrong) => {
      writeFileSync(FILE, wrong);
      resetNudgeCooldownStores();
      vi.mocked(log.warn).mockClear();
      const { runner, nudges } = bootRunner(nudgeCooldownStore(FILE));
      expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1);
      await checkAll(runner);
      expect(nudges).toHaveLength(1);
      expect(readFileSync(FILE, "utf-8")).toBe(wrong);
    },
  );

  it("ignores and drops future-dated entries — a backward clock correction can't suppress for years", async () => {
    // Written by a clock that was days fast; the clock has since been fixed.
    // `now - last` is negative, so a naive check suppresses until it catches up.
    writeFileSync(FILE, JSON.stringify({
      version: 1,
      nudged: { [KEY]: T0715 + 3 * 24 * 60 * 60 * 1000 },
    }));

    const { runner, nudges } = bootRunner(new NudgeCooldownStore(FILE));
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(onDisk()[KEY]).toBe(T0715); // replaced by a sane stamp, not kept

    // Ordinary small skew is still honoured as a cooldown.
    const skewed = T0715 + NUDGE_COOLDOWN_FUTURE_SLACK_MS - 1000;
    writeFileSync(FILE, JSON.stringify({ version: 1, nudged: { [KEY]: skewed } }));
    const tolerant = bootRunner(new NudgeCooldownStore(FILE));
    await checkAll(tolerant.runner);
    expect(tolerant.nudges).toHaveLength(0);
  });

  it("prunes entries older than the retention window", () => {
    const stale = T0715 - NUDGE_COOLDOWN_RETENTION_MS - 1;
    const recent = T0715 - NUDGE_COOLDOWN_RETENTION_MS + 60_000;
    writeFileSync(FILE, JSON.stringify({
      version: 1,
      nudged: { "dm:owner:daily:2026-08-01": stale, "dm:owner:daily:2026-08-22": recent },
    }));

    const store = new NudgeCooldownStore(FILE);
    expect(store.size()).toBe(1); // the stale one never makes it into memory
    store.set(KEY, T0715);

    expect(Object.keys(onDisk()).sort()).toEqual(["dm:owner:daily:2026-08-22", KEY].sort());
    expect(store.size()).toBe(2);
    expect(existsSync(FILE)).toBe(true);
  });

  it("works purely in memory with a null path", async () => {
    const { runner, nudges } = bootRunner(new NudgeCooldownStore(null));
    await checkAll(runner);
    expect(nudges).toHaveLength(1);
    expect(existsSync(FILE)).toBe(false);
  });
});
