import { afterEach, describe, expect, it, vi } from "vitest";
import { disposeJourneys } from "./channel-journey-harness.js";
import { describeAdapterTally, enumerateAdapterPoints, type AdapterScenario } from "./adapter-runner.js";
import * as S from "./adapter-scenarios.js";

/**
 * The enumerated cases of the adapter points (docs/channel-journeys.md,
 * "Adapter points"), each pinned to the codes it produces and why: a new
 * code is a regression, a missing one a fix (flip the pin and update the
 * doc). The test files register the module mocks (as the journeys do) and
 * run a few scenarios each, so vitest runs them side by side.
 *
 * Why a code is expected:
 * - IM-START: imsg's first subscribe must succeed or the start fails
 *   (`ImsgRpcClient.startOnce` says so: a missing binary or Full Disk
 *   Access should fail loudly); launchd paces the next start.
 * - FRESH: on a home where no imsg subscribe ever wrote its floor, a start
 *   begins at chat.db's newest row, so a message sent while the first start
 *   died before its floor was written is taken as history (`firstSubscribeFloor`).
 *   A second kill after the next start wrote that floor leaves the cursor
 *   past the message too (`acked-unheld:`).
 * - Q9 (docs/ingress-recovery-invariants.md): a note's turn killed before it
 *   settles has the note read again, so the message is told as interrupted twice.
 */

const SCENARIOS = {
  TG_ONE: S.TG_ONE,
  TG_BATCH: S.TG_BATCH,
  TG_PHOTO: S.TG_PHOTO,
  IM_ONE: S.IM_ONE,
  IM_TWO: S.IM_TWO,
  IM_PHOTO: S.IM_PHOTO,
  IM_WHILE_DOWN: S.IM_WHILE_DOWN,
} satisfies Record<string, AdapterScenario>;
type ScenarioName = keyof typeof SCENARIOS;

const CASES: Record<ScenarioName, Record<string, string>> = {
  TG_ONE: { "start-failed:w1": "IM-START" },
  TG_BATCH: { "start-failed:w1": "IM-START" },
  TG_PHOTO: { "start-failed:w1": "IM-START" },
  IM_ONE: { "lost:FAKE-GUID-2": "FRESH", "start-failed:w1": "IM-START" },
  IM_TWO: { "lost:FAKE-GUID-2": "FRESH", "lost:FAKE-GUID-3": "FRESH", "start-failed:w1": "IM-START" },
  IM_PHOTO: { "lost:FAKE-GUID-2": "FRESH", "start-failed:w1": "IM-START" },
  IM_WHILE_DOWN: { "start-failed:w2": "IM-START" },
};

/**
 * Codes only `ADAPTER_CRASH_DEPTH=2` produces: a scenario's earlier worlds
 * (`fromWorld`), and a second kill in each recovery.
 */
const DEEP_CASES: Record<ScenarioName, Record<string, string>> = {
  TG_ONE: { "told-twice:5000": "Q9" },
  TG_BATCH: { "told-twice:5000": "Q9", "told-twice:5001": "Q9" },
  TG_PHOTO: { "told-twice:5000": "Q9" },
  IM_ONE: { "acked-unheld:FAKE-GUID-2": "FRESH", "told-twice:FAKE-GUID-2": "Q9" },
  IM_TWO: { "acked-unheld:FAKE-GUID-2": "FRESH", "acked-unheld:FAKE-GUID-3": "FRESH", "told-twice:FAKE-GUID-2": "Q9", "told-twice:FAKE-GUID-3": "Q9" },
  IM_PHOTO: { "acked-unheld:FAKE-GUID-2": "FRESH", "told-twice:FAKE-GUID-2": "Q9" },
  IM_WHILE_DOWN: {
    "lost:FAKE-GUID-2": "FRESH", "lost:FAKE-GUID-3": "FRESH", "acked-unheld:FAKE-GUID-2": "FRESH",
    "acked-unheld:FAKE-GUID-3": "FRESH", "start-failed:w1": "IM-START", "told-twice:FAKE-GUID-4": "Q9",
  },
};

/** Where each expected code may come from: a code from anywhere else is a regression too. */
const WHERE: Record<string, RegExp> = {
  "IM-START": /:im\.call\(watch\.subscribe\)!fault$/,
  FRESH: /^w1#\d+:(tg\.call\(getMe\)(\+landed)?|im\.cursor\(1\)|im\.call\(watch\.subscribe\))$/,
  Q9: / then /,
};

const deep = (): boolean => Number(process.env.ADAPTER_CRASH_DEPTH ?? "1") >= 2;

function pinnedAdapter(finding: string): string {
  return `${finding} (current behaviour, docs/channel-journeys.md "Adapter points"): fixed? update the doc and flip this test`;
}

/**
 * `names` run on every PR; `deepNames` too at `ADAPTER_CRASH_DEPTH=2` (the
 * nightly), which also kills each recovery process at its own points.
 */
export function describeAdapterPoints(names: readonly ScenarioName[], deepNames: readonly ScenarioName[] = []): void {
  afterEach(() => {
    disposeJourneys();
    vi.useRealTimers();
  });
  describe("every adapter point of every scenario: a kill before it (and after a transport call was carried out), a fault where one applies", () => {
    for (const name of [...names, ...(deep() ? deepNames : [])]) {
      const codes = { ...CASES[name], ...(deep() ? DEEP_CASES[name] : {}) };
      it(SCENARIOS[name].name, async () => {
        const { tally, points, runs } = await enumerateAdapterPoints(SCENARIOS[name]);
        expect(points.length, "the dry run reached adapter points").toBeGreaterThan(5);
        expect([...tally].filter(([, where]) => where.includes("none")).map(([code]) => code), "the dry run is clean").toEqual([]);
        const findings = [...new Set(Object.values(codes))].join(", ");
        expect([...tally.keys()].sort(), `${pinnedAdapter(findings)}\n${describeAdapterTally(tally)}`).toEqual(Object.keys(codes).sort());
        for (const [code, where] of tally) {
          const why = codes[code]!;
          const from = (w: string): boolean => WHERE[why]!.test(w) || w.split(" then ").some((part) => WHERE[why]!.test(part));
          expect(where.filter((w) => !from(w)), `${code} (${why}) from a point it does not come from`).toEqual([]);
        }
        expect(runs).toBeGreaterThan(points.length);
      }, deep() ? 1_800_000 : 60_000);
    }
  });
}
