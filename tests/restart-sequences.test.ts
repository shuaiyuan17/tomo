import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { JourneyHarness, disposeJourneys } = await import("./helpers/channel-journey-harness.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { firstSlotSequences, parseSequence, runSequence, sampleSequences, sequenceLabel } = await import("./helpers/restart-sequences.js");
type Sequence = ReturnType<typeof parseSequence>;

/**
 * Restart sequences (docs/channel-journeys.md, "Restart sequences"). On every
 * PR: every sequence of one or two restarts, clean stops and kills mixed,
 * with each kind of traffic before the first (the rest quiet), the same for
 * three restarts with traffic still open at the restart, and a sample
 * of sequences with traffic in every slot. The nightly runs a larger sample
 * on its own seed (`RESTART_SEQ_RUNS`, `RESTART_SEQ_SEED`). A failure prints
 * the sequence; `RESTART_SEQ_ONLY="<it>"` runs that one alone.
 */

const SEED = Number(process.env.RESTART_SEQ_SEED ?? process.env.FC_SEED ?? 20261227);
const RUNS = Number(process.env.RESTART_SEQ_RUNS ?? 12);
const ONLY = process.env.RESTART_SEQ_ONLY;

afterEach(() => {
  disposeJourneys();
  vi.useRealTimers();
});

async function failuresOf(sequences: readonly Sequence[]): Promise<string[]> {
  const out: string[] = [];
  for (const s of sequences) {
    const r = await runSequence(s);
    disposeJourneys();
    if (r.codes.length > 0) out.push(`RESTART_SEQ_ONLY="${r.label}": ${r.codes.join(" ")}`);
  }
  return out;
}

describe("restart sequences: every restart checked, every message accounted for, then two idle restarts that change nothing", () => {
  if (ONLY) {
    it(`only ${ONLY}`, async () => {
      expect(await failuresOf([parseSequence(ONLY)])).toEqual([]);
    }, 120_000);
    return;
  }

  for (const n of [1, 2]) {
    it(`every sequence of ${n} restart${n > 1 ? "s" : ""}, each kind of traffic before the first`, async () => {
      const sequences = firstSlotSequences(n);
      expect(sequences).toHaveLength(2 ** n * 6);
      expect(await failuresOf(sequences)).toEqual([]);
    }, 120_000);
  }

  // Three restarts with work still open across all of them: what a restart counts or gives up on shows only there.
  it("every sequence of 3 restarts, each kind of traffic open across a restart before the first", async () => {
    const sequences = firstSlotSequences(3, ["imQueued", "turn", "cli"]);
    expect(sequences).toHaveLength(2 ** 3 * 3);
    expect(await failuresOf(sequences)).toEqual([]);
  }, 120_000);

  it(`${RUNS} sampled sequences, traffic in every slot (RESTART_SEQ_SEED=${SEED})`, async () => {
    const sequences = sampleSequences(SEED, RUNS);
    expect(new Set(sequences.map(sequenceLabel)).size, "the sample is not one sequence repeated").toBeGreaterThan(1);
    expect(await failuresOf(sequences)).toEqual([]);
  }, Math.max(120_000, RUNS * 5_000));
});

describe("restart sequences: what each check catches", () => {
  it("a turn a clean stop cut short before it said anything is told to the next start as having sent nothing", async () => {
    // The cut-short turn records the manager's NO_REPLY; the note must not read it as something sent.
    const h = new JourneyHarness();
    await h.boot({ untilStarted: true });
    scriptedSdk.script([{ hang: true }]);
    h.telegramOwner("hotel cut short");
    await h.idle();
    await h.stop();
    await h.boot({ untilStarted: true });
    await h.advance(60_000);
    const wake = h.prompts("dm:owner").find((p) => p.includes('name="interrupted"'));
    expect(wake).toContain("hotel cut short");
    expect(wake).toContain("its record showed nothing sent after it");
    expect(wake).not.toContain("showed something sent");
    expect(h.check()).toEqual([]);
    expect((await runSequence(parseSequence("turn stop none"))).codes).toEqual([]);
  }, 60_000);

  it("the sequence space parses back from its labels", () => {
    for (const s of [...firstSlotSequences(2), ...sampleSequences(SEED, 20)]) expect(parseSequence(sequenceLabel(s))).toEqual(s);
    expect(() => parseSequence("tg stop")).toThrow(/ends with traffic/);
    expect(() => parseSequence("tg pause none")).toThrow(/not a restart/);
    expect(() => parseSequence("tg stop turn")).toThrow(/settles/);
  });
});
