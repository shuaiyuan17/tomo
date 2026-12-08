import { describe, expect, it } from "vitest";
import { initialUsageCounters, stepUsage, type UsageCounters } from "../src/agent/usage-counters.js";
import type { SdkResultLike, TokenTotals } from "../src/agent/sdk-result.js";
import type { ModelCounters, UsageBaseline } from "../src/sessions/types.js";

/**
 * The SDK reports cost and tokens as running totals; these two functions turn
 * them into what one turn cost. Every case below is one way that conversion
 * could quietly charge a turn twice, charge a session's lifetime to one turn,
 * or record a negative amount. Costs are binary-exact so deltas compare with
 * toEqual.
 */

/** input, output, cacheRead, cacheCreated */
type Tok = [number, number, number, number];

const tok = ([input, output, cacheRead, cacheCreated]: Tok): TokenTotals => ({ input, output, cacheRead, cacheCreated });

/** One model's cumulative entry, as the SDK reports it. */
const reported = (t: Tok, costUSD: number) => ({
  inputTokens: t[0], outputTokens: t[1], cacheReadInputTokens: t[2], cacheCreationInputTokens: t[3], costUSD,
});

/** The same entry (or a turn's share of it) as tomo keeps it. */
const kept = (t: Tok, costUsd: number): ModelCounters => ({ ...tok(t), webSearch: 0, costUsd });

const sdkResult = (totalCost: number, modelUsage?: SdkResultLike["modelUsage"], usage?: Tok): SdkResultLike => ({
  subtype: "success",
  total_cost_usd: totalCost,
  ...(modelUsage ? { modelUsage } : {}),
  ...(usage ? { usage: { input_tokens: usage[0], output_tokens: usage[1], cache_read_input_tokens: usage[2], cache_creation_input_tokens: usage[3] } } : {}),
});

const SESSION = "sdk-session-1";

/** A session's first result: $0.50 over two models. */
const FIRST = sdkResult(0.5, { main: reported([100, 50, 1000, 200], 0.375), helper: reported([10, 5, 0, 0], 0.125) });
const FIRST_TOKENS = tok([110, 55, 1000, 200]);
const FIRST_MODELS = { main: kept([100, 50, 1000, 200], 0.375), helper: kept([10, 5, 0, 0], 0.125) };

/** The counters once FIRST has been accounted for. */
const afterFirst = (): UsageCounters => stepUsage(initialUsageCounters(), FIRST, SESSION).next;

/** The baseline FIRST leaves for the next resume of SESSION. */
const baselineAfterFirst = (): UsageBaseline => {
  const baseline = stepUsage(initialUsageCounters(), FIRST, SESSION).baseline;
  if (!baseline) throw new Error("the first result of a session must leave a baseline");
  return baseline;
};

/** The same baseline as stored before per-model counters were recorded: totals only. */
const totalsOnlyBaseline = (): UsageBaseline => {
  const { sdkSessionId, totalCostUsd, tokens } = baselineAfterFirst();
  return { sdkSessionId, totalCostUsd, tokens };
};

describe("initialUsageCounters", () => {
  const ZERO: UsageCounters = { totalCost: 0, tokens: null, models: null, resume: null, modelsMissing: false };

  it("a fresh session starts from zero and is not a resume", () => {
    expect(initialUsageCounters()).toEqual(ZERO);
  });

  it.each([
    ["no baseline was saved", undefined],
    ["the saved baseline was measured on a different SDK session", { ...baselineAfterFirst(), sdkSessionId: "some-other-session" }],
  ])("a resume starts from zero with the carried totals unknown when %s", (_label, baseline) => {
    expect(initialUsageCounters({ sdkSessionId: SESSION, baseline })).toEqual({ ...ZERO, resume: "unknown" });
  });

  it("a resume with a baseline for the same SDK session starts from that baseline", () => {
    expect(initialUsageCounters({ sdkSessionId: SESSION, baseline: baselineAfterFirst() })).toEqual({
      totalCost: 0.5, tokens: FIRST_TOKENS, models: FIRST_MODELS, resume: "baseline", modelsMissing: false,
    });
  });

  it("a baseline with totals but no per-model counters seeds the totals and says the per-model counters are missing", () => {
    expect(initialUsageCounters({ sdkSessionId: SESSION, baseline: totalsOnlyBaseline() })).toEqual({
      totalCost: 0.5, tokens: FIRST_TOKENS, models: null, resume: "baseline", modelsMissing: true,
    });
  });

  it("the seeded counters are copies: changing them leaves the stored baseline as it was", () => {
    const baseline = baselineAfterFirst();
    const counters = initialUsageCounters({ sdkSessionId: SESSION, baseline });
    counters.tokens!.input += 1;
    counters.models!.main.input += 1;
    expect(baseline).toEqual(baselineAfterFirst());
  });
});

describe("stepUsage on a fresh session", () => {
  it("the first result's cumulative figures are that turn's own, and become the baseline for a resume", () => {
    expect(stepUsage(initialUsageCounters(), FIRST, SESSION)).toEqual({
      costUsd: 0.5,
      totalCost: 0.5,
      tokens: FIRST_TOKENS,
      models: FIRST_MODELS,
      noBaseline: false,
      baseline: { sdkSessionId: SESSION, totalCostUsd: 0.5, tokens: FIRST_TOKENS, models: FIRST_MODELS },
      next: { totalCost: 0.5, tokens: FIRST_TOKENS, models: FIRST_MODELS, resume: null, modelsMissing: false },
    });
  });

  it("a later result is charged only what was added since the previous one, per model, and idle models are left out", () => {
    // `usage` (main loop only) is ignored while the result has modelUsage.
    const second = sdkResult(0.75, { main: reported([150, 70, 3000, 200], 0.625), helper: reported([10, 5, 0, 0], 0.125) }, [7, 7, 7, 7]);
    const step = stepUsage(afterFirst(), second, SESSION);
    expect(step).toMatchObject({ costUsd: 0.25, totalCost: 0.75, tokens: tok([50, 20, 2000, 0]), noBaseline: false });
    expect(step.models).toEqual({ main: kept([50, 20, 2000, 0], 0.25) });
    expect(step.baseline).toEqual({
      sdkSessionId: SESSION,
      totalCostUsd: 0.75,
      tokens: tok([160, 75, 3000, 200]),
      models: { main: kept([150, 70, 3000, 200], 0.625), helper: kept([10, 5, 0, 0], 0.125) },
    });
  });

  it("a result whose totals did not move is a free turn, not a reset", () => {
    const step = stepUsage(afterFirst(), FIRST, SESSION);
    expect(step).toMatchObject({ costUsd: 0, tokens: tok([0, 0, 0, 0]), models: {}, noBaseline: false });
    expect(step.baseline).toMatchObject({ sdkSessionId: SESSION, totalCostUsd: 0.5 });
  });

  describe("a counter that went backwards is a reset, never a negative turn", () => {
    // After a reset every cumulative figure is this turn's own, even one that
    // happens to come back larger than it was: the reset is decided once for
    // the whole result, not per field.
    it.each<[string, number, Tok]>([
      ["the cost went backwards and every token counter is smaller", 0.125, [20, 10, 30, 5]],
      ["the cost went backwards while every token counter came back larger", 0.125, [500, 500, 5000, 500]],
      ["only the input counter went backwards", 0.75, [109, 500, 5000, 500]],
      ["only the output counter went backwards", 0.75, [500, 54, 5000, 500]],
      ["only the cache-read counter went backwards", 0.75, [500, 500, 999, 500]],
      ["only the cache-creation counter went backwards", 0.75, [500, 500, 5000, 199]],
    ])("%s", (_label, totalCost, tokens) => {
      const step = stepUsage(afterFirst(), sdkResult(totalCost, { main: reported(tokens, totalCost) }), SESSION);
      expect(step).toMatchObject({ costUsd: totalCost, totalCost, tokens: tok(tokens), noBaseline: false });
      expect(step.models).toEqual({ main: kept(tokens, totalCost) });
    });

    it("what the SDK transcript saved is unknown after a reset, so no baseline is offered for the next resume", () => {
      const step = stepUsage(afterFirst(), sdkResult(0.125, { main: reported([20, 10, 30, 5], 0.125) }), SESSION);
      expect(step.baseline).toBeNull();
    });

    it("the turn after a reset is measured against the restarted counters", () => {
      const reset = stepUsage(afterFirst(), sdkResult(0.125, { main: reported([20, 10, 30, 5], 0.125) }), SESSION);
      const step = stepUsage(reset.next, sdkResult(0.25, { main: reported([30, 15, 40, 5], 0.25) }), SESSION);
      expect(step).toMatchObject({ costUsd: 0.125, tokens: tok([10, 5, 10, 0]), models: { main: kept([10, 5, 10, 0], 0.125) } });
      expect(step.baseline).toMatchObject({ sdkSessionId: SESSION, totalCostUsd: 0.25 });
    });
  });

  describe("a result without modelUsage", () => {
    it("falls back to `usage` for its tokens, has no per-model split, and still charges the cost delta", () => {
      const step = stepUsage(afterFirst(), sdkResult(0.75, undefined, [9, 8, 7, 6]), SESSION);
      expect(step).toMatchObject({ costUsd: 0.25, totalCost: 0.75, tokens: tok([9, 8, 7, 6]), noBaseline: false });
      expect(step.models).toBeUndefined();
    });

    it("reads as zero tokens when it has no `usage` either", () => {
      expect(stepUsage(initialUsageCounters(), sdkResult(0.25), SESSION).tokens).toEqual(tok([0, 0, 0, 0]));
    });

    it("cannot be a baseline: it has no cumulative tokens to resume from", () => {
      expect(stepUsage(afterFirst(), sdkResult(0.75, undefined, [9, 8, 7, 6]), SESSION).baseline).toBeNull();
    });

    it("leaves the token and per-model counters where the last result that had them put them", () => {
      const step = stepUsage(afterFirst(), sdkResult(0.75, undefined, [9, 8, 7, 6]), SESSION);
      expect(step.next).toEqual({ totalCost: 0.75, tokens: FIRST_TOKENS, models: FIRST_MODELS, resume: null, modelsMissing: false });
    });

    it("a zeroed crash result records nothing negative, and the restarted counters after it are still seen as a reset", () => {
      const crash = stepUsage(afterFirst(), { subtype: "error_during_execution", total_cost_usd: 0 }, SESSION);
      expect(crash).toMatchObject({ costUsd: 0, tokens: tok([0, 0, 0, 0]), noBaseline: false, baseline: null });
      expect(crash.models).toBeUndefined();

      const restarted = stepUsage(crash.next, sdkResult(0.125, { main: reported([20, 10, 30, 5], 0.125) }), SESSION);
      expect(restarted).toMatchObject({ costUsd: 0.125, tokens: tok([20, 10, 30, 5]) });
      expect(restarted.models).toEqual({ main: kept([20, 10, 30, 5], 0.125) });
    });
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["empty", ""],
  ])("offers no baseline while the SDK session id is %s: a baseline is only good for the session it was measured on", (_label, sessionId) => {
    const step = stepUsage(initialUsageCounters(), FIRST, sessionId);
    expect(step.baseline).toBeNull();
    expect(step).toMatchObject({ costUsd: 0.5, tokens: FIRST_TOKENS, noBaseline: false });
  });

  it("the offered baseline is its own copy: changing it does not move the counters the next turn is measured against", () => {
    const step = stepUsage(initialUsageCounters(), FIRST, SESSION);
    step.baseline!.tokens.input += 1;
    step.baseline!.models!.main.input += 1;
    expect(step.next).toEqual({ totalCost: 0.5, tokens: FIRST_TOKENS, models: FIRST_MODELS, resume: null, modelsMissing: false });
  });

  it("per-model counters the CLI reported carry through, with the price table that was used", () => {
    const first = sdkResult(0.5, { main: { ...reported([100, 50, 1000, 200], 0.5), cacheCreationEphemeral1hInputTokens: 200, thinkingTokens: 20, webSearchRequests: 1, costBasis: "list" } });
    const second = sdkResult(0.75, { main: { ...reported([150, 70, 1000, 300], 0.75), cacheCreationEphemeral1hInputTokens: 300, thinkingTokens: 25, webSearchRequests: 3, costBasis: "list" } });
    const step = stepUsage(stepUsage(initialUsageCounters(), first, SESSION).next, second, SESSION);
    expect(step.models).toEqual({
      main: { input: 50, output: 20, cacheRead: 0, cacheCreated: 100, cacheCreated1h: 100, thinking: 5, webSearch: 2, costUsd: 0.25, costBasis: "list" },
    });
  });
});

describe("stepUsage on the first result after a resume", () => {
  /** The resumed SDK session carries FIRST's totals and adds this turn: $0.25 on `main`. */
  const CARRIED = sdkResult(0.75, { main: reported([150, 70, 3000, 200], 0.625), helper: reported([10, 5, 0, 0], 0.125) }, [40, 15, 900, 0]);
  const CARRIED_BASELINE: UsageBaseline = {
    sdkSessionId: SESSION,
    totalCostUsd: 0.75,
    tokens: tok([160, 75, 3000, 200]),
    models: { main: kept([150, 70, 3000, 200], 0.625), helper: kept([10, 5, 0, 0], 0.125) },
  };

  it("with a baseline, the turn is charged only what it added to the carried totals", () => {
    const step = stepUsage(initialUsageCounters({ sdkSessionId: SESSION, baseline: baselineAfterFirst() }), CARRIED, SESSION);
    expect(step).toMatchObject({ costUsd: 0.25, totalCost: 0.75, tokens: tok([50, 20, 2000, 0]), noBaseline: false });
    expect(step.models).toEqual({ main: kept([50, 20, 2000, 0], 0.25) });
    expect(step.baseline).toEqual(CARRIED_BASELINE);
    expect(step.next).toEqual({ totalCost: 0.75, tokens: CARRIED_BASELINE.tokens, models: CARRIED_BASELINE.models, resume: null, modelsMissing: false });
  });

  describe("without a usable baseline the carried total is unknown: the turn costs 0 instead of the session's lifetime", () => {
    it.each([
      ["no baseline was saved", undefined],
      ["the saved baseline belongs to a different SDK session", { ...baselineAfterFirst(), sdkSessionId: "some-other-session" }],
    ])("when %s", (_label, baseline) => {
      const step = stepUsage(initialUsageCounters({ sdkSessionId: SESSION, baseline }), CARRIED, SESSION);
      // Tokens are the per-turn `usage`, not the carried cumulative.
      expect(step).toMatchObject({ costUsd: 0, totalCost: 0.75, tokens: tok([40, 15, 900, 0]), noBaseline: true });
      expect(step.models).toBeUndefined();
      expect(step.baseline).toEqual(CARRIED_BASELINE);
    });

    it("only that one turn is undercounted: the next one is a normal delta from the totals it carried", () => {
      const first = stepUsage(initialUsageCounters({ sdkSessionId: SESSION }), CARRIED, SESSION);
      const next = sdkResult(1, { main: reported([160, 80, 3500, 200], 0.875), helper: reported([10, 5, 0, 0], 0.125) });
      const step = stepUsage(first.next, next, SESSION);
      expect(step).toMatchObject({ costUsd: 0.25, tokens: tok([10, 10, 500, 0]), noBaseline: false });
      expect(step.models).toEqual({ main: kept([10, 10, 500, 0], 0.25) });
    });
  });

  describe("a carried total below the baseline is an older transcript total, not a reset: the turn costs 0, not the whole carried total", () => {
    it.each<[string, number, Tok]>([
      ["the carried cost is below the baseline", 0.25, [200, 100, 2000, 400]],
      ["a carried token counter is below the baseline", 0.75, [100, 50, 1000, 100]],
    ])("when %s", (_label, totalCost, tokens) => {
      const counters = initialUsageCounters({ sdkSessionId: SESSION, baseline: baselineAfterFirst() });
      const step = stepUsage(counters, sdkResult(totalCost, { main: reported(tokens, totalCost) }, [4, 3, 2, 1]), SESSION);
      expect(step).toMatchObject({ costUsd: 0, totalCost, tokens: tok([4, 3, 2, 1]), noBaseline: true });
      expect(step.models).toBeUndefined();
      // The carried totals are what the transcript holds now, so they are the new baseline.
      expect(step.baseline).toEqual({ sdkSessionId: SESSION, totalCostUsd: totalCost, tokens: tok(tokens), models: { main: kept(tokens, totalCost) } });
    });
  });

  describe("which no-baseline result may become the baseline", () => {
    it.each<[string, SdkResultLike, boolean]>([
      ["a zeroed crash result without modelUsage is none", { subtype: "error_during_execution", total_cost_usd: 0 }, false],
      ["a zeroed crash result whose modelUsage is all zeros is none", { ...sdkResult(0, { main: reported([0, 0, 0, 0], 0) }), subtype: "error_during_execution" }, false],
      ["a zero-cost result with real cumulative tokens is one (a route that reports no price)", sdkResult(0, { main: reported([100, 50, 0, 0], 0) }), true],
      ["a priced result with modelUsage is one", sdkResult(0.25, { main: reported([100, 50, 0, 0], 0.25) }), true],
      ["a priced result without modelUsage is none: there are no cumulative tokens to resume from", sdkResult(0.25, undefined, [1, 1, 1, 1]), false],
    ])("%s", (_label, result, trusted) => {
      const step = stepUsage(initialUsageCounters({ sdkSessionId: SESSION }), result, SESSION);
      expect(step).toMatchObject({ costUsd: 0, noBaseline: true });
      expect(step.baseline !== null).toBe(trusted);
    });
  });

  describe("resuming from a baseline that has totals but no per-model counters", () => {
    const resumed = (): UsageCounters => initialUsageCounters({ sdkSessionId: SESSION, baseline: totalsOnlyBaseline() });

    it("the first turn's totals are exact, but it has no per-model split (nothing to subtract per model)", () => {
      const step = stepUsage(resumed(), CARRIED, SESSION);
      expect(step).toMatchObject({ costUsd: 0.25, tokens: tok([50, 20, 2000, 0]), noBaseline: false });
      expect(step.models).toBeUndefined();
      expect(step.baseline).toEqual(CARRIED_BASELINE);
    });

    it("the turn after it is split per model again", () => {
      const first = stepUsage(resumed(), CARRIED, SESSION);
      const next = sdkResult(1, { main: reported([160, 80, 3500, 200], 0.875), helper: reported([10, 5, 0, 0], 0.125) });
      expect(stepUsage(first.next, next, SESSION).models).toEqual({ main: kept([10, 10, 500, 0], 0.25) });
    });
  });
});
