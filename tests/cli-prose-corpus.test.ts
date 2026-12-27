import { describe, expect, it } from "vitest";
import { classifyTurnError, isContextOverflowError, isNotLoggedIn, isUsageLimitError } from "../src/agent/api-errors.js";
import { isAgentErrorResponse } from "../src/agent/delivery-pipeline.js";
import { usageLimitResetAt } from "../src/agent/usage-limit-reset.js";
import { isErrorLine, summaryRetryOf } from "../src/lcm/summary-failure.js";
import { concreteLine, readCorpus } from "./helpers/cli-prose-corpus.js";

// Every line in tests/fixtures/cli-prose/ (real CLI text: captured by the
// probes on the pinned CLI, or quoted where Tomo met it) against the regexes
// Tomo reads CLI prose with. A line a regex misses today is pinned in
// MISSES: a fix to the regex, or a CLI that stops writing the line, flips it.
// docs/cli-contract.md, "Text Tomo parses", names the typed field each should
// move to.

const NOW = Date.UTC(2026, 11, 26, 12, 0);
const lines = (name: string) => readCorpus(name).map(concreteLine);

/** Lines a regex Tomo uses does not match today (docs/cli-contract.md, Findings). */
const MISSES: { agentErrorResponse: string[]; summaryErrorLine: string[] } = {
  // delivery-pipeline.ts isAgentErrorResponse: reached only by a response with no blocks
  // (LiveSessionManager's fallbacks); the turn's typed `error` path handles the frame itself.
  agentErrorResponse: [],
  // summary-failure.ts isErrorLine: asked only of a summary call's successful answer. These
  // come as an error result or a typed error frame, which the summarizer judges by
  // summaryRetryOf; as a plain answer they would be turned down as too short (`never`).
  summaryErrorLine: ["Invalid API key · Fix external API key", "Invalid API key · Please run /login", "Credit balance is too low"],
};

describe("CLI prose Tomo parses, against a corpus of real lines", () => {
  it("a forced compaction's failed summary call: a limit, an overload, a login or billing waits; a refusal for size archives", () => {
    for (const name of ["usage-limit", "api-error", "auth", "billing"]) {
      for (const line of lines(name)) expect(summaryRetryOf(line), line).toBe("later");
    }
    for (const line of lines("prompt-too-long")) expect(summaryRetryOf(line), line).toBe("never");
    const all = ["usage-limit", "api-error", "auth", "billing", "prompt-too-long"].flatMap(lines);
    expect(all.filter((line) => !isErrorLine(line))).toEqual(MISSES.summaryErrorLine);
  });

  it("usage limits: every line is a usage limit, an owner notice's 'usage-limit', and a reset time when it names one", () => {
    for (const line of lines("usage-limit")) {
      expect(isUsageLimitError(line), line).toBe(true);
      expect(classifyTurnError(line), line).toBe("usage-limit");
      if (line.includes(" resets ")) expect(usageLimitResetAt(line, NOW, "UTC"), line).toEqual(expect.any(Number));
    }
  });

  it("a 429 that is not the plan's limit, an overload, a server error: transient, never a usage limit (the fallback when no typed kind came with it)", () => {
    for (const line of lines("api-error")) {
      expect(isUsageLimitError(line), line).toBe(false);
      expect(classifyTurnError(line), line).toBe("transient");
    }
  });

  it("context overflow: every line forces a compaction", () => {
    for (const line of lines("prompt-too-long")) expect(isContextOverflowError(line), line).toBe(true);
  });

  it("auth: every line is an 'auth' notice; 'Not logged in' is read as such", () => {
    for (const line of lines("auth")) expect(classifyTurnError(line), line).toBe("auth");
    expect(lines("auth").filter(isNotLoggedIn)).toEqual(["Not logged in · Please run /login"]);
  });

  it("a resume with no conversation: what turn-attempts.ts and sdk-result.ts look for is in the line", () => {
    for (const line of lines("no-conversation")) expect(line.includes("No conversation found"), line).toBe(true);
  });

  it("billing: not a limit and not auth; an owner notice's 'other' (the typed error is billing_error)", () => {
    for (const line of lines("billing")) expect(classifyTurnError(line), line).toBe("other");
  });

  it("an error response with no blocks: shipped as an error notice", () => {
    const all = ["api-error", "usage-limit", "auth", "prompt-too-long", "billing"].flatMap(lines);
    const errorLike = ["api-error", "usage-limit"].flatMap(lines);
    expect(errorLike.filter((line) => !isAgentErrorResponse(line))).toEqual(MISSES.agentErrorResponse);
    // A model's reply that begins like a limit line is a reply: only the CLI's whole line is its error.
    for (const reply of [
      "You've hit your daily limit on Twitter; it resets at midnight UTC, so try again tomorrow.",
      "You've hit the limit of what the free plan allows.",
      "You've hit your credit card limit for this month.",
      "You’ve hit the rate limit on GitHub's API.",
      "You've hit your weekly limit. Try again on Monday.",
    ]) {
      expect(isAgentErrorResponse(reply), reply).toBe(false);
      expect(isUsageLimitError(reply), reply).toBe(false);
    }
    // Auth, overflow and billing lines are handled before delivery, never as a reply's text.
    expect(all.filter((line) => !errorLike.includes(line) && isAgentErrorResponse(line))).toEqual([]);
  });
});
