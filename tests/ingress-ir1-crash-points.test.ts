import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { enumerateCrashes, describeTally, pinnedIngress, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const S = await import("./helpers/ingress-scenarios.js");

/**
 * IR1 (exactly once) over every crash point: each scenario is run once per
 * point it reaches, the process killed just before that point, then
 * recovered (restart, settle, clean stop and start, settle), and the whole
 * trace checked (tests/helpers/ingress-checker.ts). The codes each scenario
 * produces are pinned exactly: a new code is a regression, a missing one a
 * fix (flip the pin and update docs/ingress-recovery-invariants.md).
 */

afterEach(() => { vi.useRealTimers(); });

/** `dry`: codes the run with no crash has (a clean stop cuts a turn short too). */
const cases: Array<{ scenario: typeof S.ONE_IMESSAGE; codes: Record<string, string>; dry?: string[] }> = [
  { scenario: S.ONE_IMESSAGE, codes: { "transcript-twice:a1": "Q1", "waiting:a1": "F3" } },
  { scenario: S.ONE_TELEGRAM, codes: { "transcript-twice:t1": "Q1", "waiting:t1": "F3" } },
  { scenario: S.STEER, codes: { "order:s1:s2": "F1", "transcript-twice:s1": "Q1", "transcript-twice:s2": "Q1", "waiting:s1": "F3", "waiting:s2": "F3" } },
  { scenario: S.STEER_INTO_CRON, codes: { "transcript-twice:c1": "Q1", "waiting:c1": "F3" } },
  { scenario: S.BATCH_BEHIND_CRON, codes: { "order:b1:b2": "F1", "transcript-twice:b1": "Q1", "transcript-twice:b2": "Q1", "waiting:b1": "F3", "waiting:b2": "F3" } },
  { scenario: S.TWO_KEYS, codes: { "transcript-twice:k1": "Q1", "transcript-twice:k2": "Q1", "waiting:k1": "F3", "waiting:k2": "F3" } },
  { scenario: S.ACROSS_RESTART, codes: { "order:r1:r3": "F1", "transcript-twice:r1": "Q1", "transcript-twice:r2": "Q1", "transcript-twice:r3": "Q1", "waiting:r1": "F3", "waiting:r2": "F3", "waiting:r3": "F3" }, dry: ["waiting:r1"] },
];

describe("IR1: every crash point of every scenario", () => {
  for (const { scenario, codes, dry = [] } of cases) {
    it(scenario.name, async () => {
      vi.useFakeTimers(INGRESS_FAKE_TIMERS);
      const { tally, points, runs } = await enumerateCrashes(scenario);
      expect(runs).toBe(points.length + 1);
      expect([...tally].filter(([, where]) => where.includes("none")).map(([code]) => code), pinnedIngress("F3")).toEqual(dry);
      const findings = [...new Set(Object.values(codes))].join(", ");
      expect([...tally.keys()].sort(), `${pinnedIngress(findings)}\n${describeTally(tally)}`).toEqual(Object.keys(codes).sort());
      // Q1's window is exactly the gap between the entry and its mark, F1's the gap before the start mark.
      for (const [code, where] of tally) {
        if (code.startsWith("transcript-twice:")) expect(where.every((w) => /:inbox\.recorded\(/.test(w)), `${code}: ${where.join(" | ")}`).toBe(true);
        if (code.startsWith("order:")) expect(where.every((w) => !/:(inbox\.done|send|pull)\(/.test(w)), `${code}: ${where.join(" | ")}`).toBe(true);
      }
    }, 60_000);
  }
});
