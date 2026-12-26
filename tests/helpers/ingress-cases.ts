import { afterEach, describe, expect, it, vi } from "vitest";
import { checkIngress, factsOf } from "./ingress-checker.js";
import { allSchedules } from "./interleavings.js";
import { IngressHarness, OWNER_KEY, groupMsg, ownerMsg } from "./ingress-harness.js";
import { INGRESS_FAKE_TIMERS, describeTally, enumerateCrashes, enumerateFaults, pinnedIngress, withHarness, type Scenario } from "./ingress-runner.js";
import * as S from "./ingress-scenarios.js";
import { scriptedSdk } from "./scripted-sdk.js";

/**
 * The enumerated cases of the ingress harness (docs/ingress-recovery-invariants.md),
 * each pinned to the codes it produces and the finding behind each code: a
 * new code is a regression, a missing one a fix (flip the pin and update the
 * doc). Each test file runs a few of them, so vitest runs the files side by
 * side; the test files register the module mocks (ingress-harness.ts).
 */

const SCENARIOS = {
  ONE_IMESSAGE: S.ONE_IMESSAGE,
  ONE_TELEGRAM: S.ONE_TELEGRAM,
  STEER: S.STEER,
  STEER_INTO_CRON: S.STEER_INTO_CRON,
  BATCH_BEHIND_CRON: S.BATCH_BEHIND_CRON,
  TWO_KEYS: S.TWO_KEYS,
  ACROSS_RESTART: S.ACROSS_RESTART,
} satisfies Record<string, Scenario>;
type ScenarioName = keyof typeof SCENARIOS;

/**
 * IR1 (exactly once) over every crash point: each scenario run once per point
 * it reaches, the process killed just before it, then recovered (restart,
 * clean stop and start) and the whole trace checked. `dry`: codes the run
 * with no crash has (a clean stop cuts a turn short too). `deep`: the codes
 * `INGRESS_CRASH_DEPTH=2` adds by killing the recovery too: a note's turn
 * killed before it settles has it read again (Q9), and a wake killed after
 * it took its note leaves that note for the session's next turn (Q10). The
 * wake turn after a start is such a turn for every message a kill left `started`.
 * F10: a kill after a reply reached the chat and before its transcript entry
 * leaves a note that cannot show it, and the wake answers again.
 */
const CRASHES: Record<ScenarioName, { codes: Record<string, string>; dry?: Record<string, string>; deep?: Record<string, string> }> = {
  ONE_IMESSAGE: { codes: { "delivered-twice:a1": "F10" }, deep: { "told-twice:a1": "Q9", "waiting:a1": "Q10" } },
  ONE_TELEGRAM: { codes: { "delivered-twice:t1": "F10" }, deep: { "told-twice:t1": "Q9", "waiting:t1": "Q10" } },
  STEER: { codes: { "order:s1:s2": "F1", "delivered-twice:s1": "F10" }, deep: { "told-twice:s1": "Q9", "told-twice:s2": "Q9", "waiting:s1": "Q10", "waiting:s2": "Q10", "delivered-twice:s2": "F10" } },
  STEER_INTO_CRON: { codes: {}, deep: { "told-twice:c1": "Q9", "waiting:c1": "Q10", "delivered-twice:c1": "F10" } },
  BATCH_BEHIND_CRON: { codes: { "order:b1:b2": "F1", "delivered-twice:b1": "F10", "delivered-twice:b2": "F10" }, deep: { "told-twice:b1": "Q9", "told-twice:b2": "Q9", "waiting:b1": "Q10", "waiting:b2": "Q10" } },
  TWO_KEYS: { codes: { "delivered-twice:k1": "F10", "delivered-twice:k2": "F10" }, deep: { "told-twice:k1": "Q9", "told-twice:k2": "Q9", "waiting:k1": "Q10", "waiting:k2": "Q10" } },
  // A kill while the wake turn that took r1's note runs: no second wake; the note waits for the
  // owner's next turn (Q10), or, once its reply was out, is read by that turn again (Q9).
  ACROSS_RESTART: { codes: { "order:r1:r3": "F1", "told-twice:r1": "Q9", "waiting:r1": "Q10", "delivered-twice:r2": "F10", "delivered-twice:r3": "F10" }, deep: { "told-twice:r2": "Q9", "told-twice:r3": "Q9", "waiting:r2": "Q10", "waiting:r3": "Q10", "delivered-twice:r1": "F10" } },
};

const findingsOf = (codes: Record<string, string>): string => [...new Set(Object.values(codes))].join(", ") || "none";

export function describeCrashes(names: readonly ScenarioName[]): void {
  afterEach(() => { vi.useRealTimers(); });
  describe("IR1: every crash point of every scenario", () => {
    for (const name of names) {
      const { codes: shallow, dry = {}, deep = {} } = CRASHES[name];
      const codes = process.env.INGRESS_CRASH_DEPTH === "2" ? { ...shallow, ...deep } : shallow;
      const scenario = SCENARIOS[name];
      it(scenario.name, async () => {
        vi.useFakeTimers(INGRESS_FAKE_TIMERS);
        const { tally, points, runs } = await enumerateCrashes(scenario);
        // One run per point, and the dry run (INGRESS_CRASH_DEPTH=2 adds the recovery's own points).
        if (process.env.INGRESS_CRASH_DEPTH === undefined) expect(runs).toBe(points.length + 1);
        expect([...tally].filter(([, where]) => where.includes("none")).map(([code]) => code), pinnedIngress(findingsOf(dry))).toEqual(Object.keys(dry));
        expect([...tally.keys()].sort(), `${pinnedIngress(findingsOf(codes))}\n${describeTally(tally)}`).toEqual(Object.keys(codes).sort());
        // F1's window is exactly the gap before the start mark (each label is one kill point; at depth 2 a label is two).
        for (const [code, where] of process.env.INGRESS_CRASH_DEPTH === "2" ? [] : tally) {
          if (code.startsWith("order:")) expect(where.every((w) => !/:(inbox\.done|send|pull)\(/.test(w)), `${code}: ${where.join(" | ")}`).toBe(true);
        }
      }, process.env.INGRESS_CRASH_DEPTH === undefined ? 60_000 : 600_000);
    }
  });
}

/**
 * Storage and channel faults at every point of every scenario: each inbox
 * write fails as SQLite would, each transcript or notes write with ENOSPC,
 * each acknowledgement is lost, each delivery throws, each CLI dies as it
 * takes a prompt. One fault per run; the process goes on, then the same
 * recovery as a crash run, and the checks.
 */
const FAULTS: Record<ScenarioName, Record<string, string>> = {
  // A done mark that fails is held and written with the next inbox write, so no answered message is told as cut short.
  ONE_IMESSAGE: {},
  ONE_TELEGRAM: {},
  // s1's entry cannot be written (F2): s1 waits for the next start while s2 is answered.
  STEER: { "order:s1:s2": "F2" },
  STEER_INTO_CRON: {},
  BATCH_BEHIND_CRON: {},
  TWO_KEYS: {},
  // r1's entry cannot be written (F2), so the stop leaves it for replay, and r3 overtakes the replay (F1).
  // The wake turn's settle write fails: its note is read again after the next start (Q9).
  ACROSS_RESTART: { "order:r1:r3": "F1", "told-twice:r1": "Q9" },
};

export function describeFaults(names: readonly ScenarioName[]): void {
  afterEach(() => { vi.useRealTimers(); });
  describe("faults at every point of every scenario", () => {
    for (const name of names) {
      const codes = FAULTS[name];
      const scenario = SCENARIOS[name];
      it(scenario.name, async () => {
        vi.useFakeTimers(INGRESS_FAKE_TIMERS);
        const { tally } = await enumerateFaults(scenario);
        expect([...tally.keys()].sort(), `${pinnedIngress(findingsOf(codes))}\n${describeTally(tally)}`).toEqual(Object.keys(codes).sort());
      }, 60_000);
    }
  });
}

/**
 * Concurrency on the ingress path, enumerated: the owner's first message is
 * held mid-turn (a tool round behind gate g1), and every interleaving of
 * releasing it with a set of actions is run (`allSchedules`), then recovered
 * and checked like a crash run.
 */
type Act = "msg2" | "msgB" | "startStop" | "kill" | "redeliver" | "cron" | "newSession" | "stopTurn" | "rewind";

const ACTS: Record<Act, (h: IngressHarness) => Promise<void> | void> = {
  msg2: (h) => h.send(ownerMsg("m2", "mike two")),
  msgB: (h) => h.send(groupMsg("mb", "mike group")),
  startStop: (h) => { h.startStop(); },
  kill: (h) => { h.kill("schedule"); },
  redeliver: (h) => h.redeliver("imessage"),
  cron: (h) => { h.cron(OWNER_KEY, "CRON tick"); },
  newSession: (h) => { h.newSession(); },
  stopTurn: (h) => { h.stopTurn(OWNER_KEY); },
  rewind: (h) => { h.rewind(); },
};

async function runSchedule(schedule: ReturnType<typeof allSchedules<Act>>[number]): Promise<string[]> {
  return withHarness({}, async (h) => {
    scriptedSdk.script(S.heldTurn("g1"));
    await h.boot();
    await h.send(ownerMsg("m1", "mike one"));
    for (const st of schedule) {
      if ("gate" in st) scriptedSdk.gates.release("g1");
      else if (!h.dead || st.action === "msg2" || st.action === "msgB") await ACTS[st.action](h);
      await h.quiesce();
    }
    if (!h.dead) scriptedSdk.gates.release("g1");
    await h.quiesce();
    for (let i = 0; i < 3 && h.dead; i++) await h.boot();
    await h.stop();
    await h.boot();
    const codes = checkIngress(factsOf(h), { final: true });
    await h.stop();
    return codes;
  });
}

/** m1 and m2 are owner messages a cut-short turn leaves in an interrupted note; the next start's wake turn reads it. */
const INTERLEAVINGS: ReadonlyArray<{ acts: Act[]; codes: Record<string, string> }> = [
  { acts: ["msg2", "msgB", "startStop"], codes: {} },
  { acts: ["msg2", "kill", "redeliver"], codes: {} },
  { acts: ["msg2", "cron", "newSession"], codes: {} },
  { acts: ["msg2", "rewind", "kill"], codes: {} },
  { acts: ["msg2", "stopTurn", "startStop"], codes: {} },
];

export function describeInterleavings(which: readonly number[]): void {
  afterEach(() => { vi.useRealTimers(); });
  describe("interleavings around a held turn", () => {
    for (const { acts, codes } of which.map((i) => INTERLEAVINGS[i]!)) {
      it(acts.join(", "), async () => {
        vi.useFakeTimers(INGRESS_FAKE_TIMERS);
        const tally = new Map<string, string[]>();
        for (const schedule of allSchedules<Act>(1, acts)) {
          const label = schedule.map((s) => ("gate" in s ? "g1" : s.action)).join(">");
          for (const code of await runSchedule(schedule)) tally.set(code, [...(tally.get(code) ?? []), label]);
        }
        expect([...tally.keys()].sort(), `${pinnedIngress(findingsOf(codes))}\n${describeTally(tally, 4)}`).toEqual(Object.keys(codes).sort());
      }, 60_000);
    }
  });
}
