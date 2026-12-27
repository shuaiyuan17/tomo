import { describe, expect, it } from "vitest";
import { classifyTurnError, isContextOverflowError, isNotLoggedIn, isUsageLimitError } from "../src/agent/api-errors.js";
import { isAgentErrorResponse } from "../src/agent/delivery-pipeline.js";
import { usageLimitResetAt } from "../src/agent/usage-limit-reset.js";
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
const MISSES = {
  // delivery-pipeline.ts isAgentErrorResponse: reached only by a response with no blocks
  // (LiveSessionManager's fallbacks); the turn's typed `error` path handles the frame itself.
  agentErrorResponse: [
    "API Error: Request rejected (429) · This request would exceed the rate limit for your organization of 50,000 input tokens per minute.",
    "API Error: Server is temporarily limiting requests (not your usage limit) · Number of concurrent connections has exceeded your rate limit.",
    "You've hit your 5-hour limit · resets 7:30pm (Asia/Tokyo)",
    "You've hit your usage limit",
    "You've hit your monthly spend limit",
    "You've hit your 5-hour limit · resets 10:30pm (America/Los_Angeles)",
    "You've hit your weekly limit · resets Dec 28, 6am",
  ],
};

describe("CLI prose Tomo parses, against a corpus of real lines", () => {
  it("usage limits: every line is a usage limit, an owner notice's 'usage-limit', and a reset time when it names one", () => {
    for (const line of lines("usage-limit")) {
      expect(isUsageLimitError(line), line).toBe(true);
      expect(classifyTurnError(line), line).toBe("usage-limit");
      if (line.includes(" resets ")) expect(usageLimitResetAt(line, NOW, "UTC"), line).toEqual(expect.any(Number));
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

  it("an error response with no blocks: shipped as an error notice, except the pinned misses", () => {
    const all = ["api-error", "usage-limit", "auth", "prompt-too-long", "billing"].flatMap(lines);
    const errorLike = ["api-error", "usage-limit"].flatMap(lines);
    expect(errorLike.filter((line) => !isAgentErrorResponse(line))).toEqual(MISSES.agentErrorResponse);
    // Auth, overflow and billing lines are handled before delivery, never as a reply's text.
    expect(all.filter((line) => !errorLike.includes(line) && isAgentErrorResponse(line))).toEqual([]);
  });
});
