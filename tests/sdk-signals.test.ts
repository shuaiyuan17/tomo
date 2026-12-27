import { describe, expect, it } from "vitest";
import { cleanSuggestion, sdkSignalOf } from "../src/agent/sdk-signals.js";

describe("sdkSignalOf", () => {
  it("reads nothing from content, unknown or malformed events", () => {
    for (const event of [null, "x", {}, { type: "assistant", message: { content: [] } }, { type: "system", subtype: "status" },
      { type: "system", subtype: "api_retry" }, { type: "rate_limit_event" }, { type: "rate_limit_event", rate_limit_info: { status: "weird" } },
      { type: "tool_progress", tool_use_id: "t", tool_name: "Bash" }, { type: "prompt_suggestion", suggestion: "   " }]) {
      expect(sdkSignalOf(event)).toBeUndefined();
    }
  });

  it("never reads a subagent's event as the owner's turn", () => {
    expect(sdkSignalOf({ type: "assistant", error: "overloaded", parent_tool_use_id: "agent-1" })).toBeUndefined();
    expect(sdkSignalOf({ type: "system", subtype: "model_refusal_fallback", scope: "local", original_model: "a", fallback_model: "b" })).toBeUndefined();
  });

  it("names a typed API error, and an unrecognised one as unknown", () => {
    expect(sdkSignalOf({ type: "assistant", error: "billing_error", parent_tool_use_id: null })).toEqual({ kind: "error", error: "billing_error" });
    expect(sdkSignalOf({ type: "assistant", error: "something_new" })).toEqual({ kind: "error", error: "unknown" });
    // The CLI's mark for the plan's usage limit; any other `api_error` is no mark.
    expect(sdkSignalOf({ type: "assistant", error: "rate_limit", api_error: "usage_limit_reached" })).toEqual({ kind: "error", error: "rate_limit", planLimit: true });
    expect(sdkSignalOf({ type: "assistant", error: "rate_limit", api_error: "something_else" })).toEqual({ kind: "error", error: "rate_limit" });
    expect(sdkSignalOf({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 3, retry_delay_ms: -5, error_status: null, error: "odd" }))
      .toEqual({ kind: "retry", attempt: 1, maxRetries: 3, delayMs: 0, error: "unknown" });
  });

  it("reads a refusal with and without a fallback model", () => {
    expect(sdkSignalOf({ type: "system", subtype: "model_refusal_fallback", scope: "session", original_model: "claude-fable-5-1",
      fallback_model: "claude-opus-5-5", api_refusal_category: "cyber" }))
      .toEqual({ kind: "refusal", model: "claude-fable-5-1", fallbackModel: "claude-opus-5-5", category: "cyber" });
    expect(sdkSignalOf({ type: "system", subtype: "model_refusal_no_fallback", original_model: "claude-fable-5-1", api_refusal_category: null }))
      .toEqual({ kind: "refusal", model: "claude-fable-5-1" });
  });

  it("normalises rate-limit times to ms and utilisation to a percentage", () => {
    expect(sdkSignalOf({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: 1_800_000_000, utilization: 1, isUsingOverage: true } }))
      .toEqual({ kind: "rate_limit", status: "rejected", limit: "seven_day", resetsAt: 1_800_000_000_000, utilization: 100, rawUtilization: 1, overage: true });
    expect(sdkSignalOf({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1_800_000_000_000, utilization: 42 } }))
      .toEqual({ kind: "rate_limit", status: "allowed", resetsAt: 1_800_000_000_000, utilization: 42, rawUtilization: 42 });
  });
});

describe("sdkSignalOf: compaction status", () => {
  it("reads the SDK's compacting status for the home, and its end", () => {
    expect(sdkSignalOf({ type: "system", subtype: "status", status: "compacting" })).toEqual({ kind: "compacting", active: true });
    expect(sdkSignalOf({ type: "system", subtype: "status", status: null, compact_result: "success" })).toEqual({ kind: "compacting", active: false });
    expect(sdkSignalOf({ type: "system", subtype: "status", status: "requesting" })).toBeUndefined();
    expect(sdkSignalOf({ type: "system", subtype: "status" })).toBeUndefined();
  });
});

describe("cleanSuggestion", () => {
  it("drops the inbound stamp a predicted prompt can imitate, and bounds the text", () => {
    expect(cleanSuggestion("[imessage · Wed 09/02 20:50 PDT] what about Friday?")).toBe("what about Friday?");
    expect(cleanSuggestion("  run the\n tests  ")).toBe("run the tests");
    expect(cleanSuggestion("[web · now]")).toBeUndefined();
    expect(cleanSuggestion(42)).toBeUndefined();
    expect(cleanSuggestion("x".repeat(900))).toHaveLength(300);
  });
});

describe("cleanSuggestion: the CLI's \"nothing\" it lets through", () => {
  it.each([
    "Not sure there's an obvious next step to suggest here.",
    "Nothing to suggest right now",
  ])("drops %s", (text) => {
    expect(cleanSuggestion(text)).toBeUndefined();
    expect(sdkSignalOf({ type: "prompt_suggestion", suggestion: text })).toBeUndefined();
  });

  it.each(["run the tests", "what's the next step for the visa?", "suggest a few restaurants near me"])("keeps %s", (text) => {
    expect(cleanSuggestion(text)).toBe(text);
  });
});

describe("sdkSignalOf: every field read or left out", () => {
  it.each<[string, unknown, unknown]>([
    ["a retry with its HTTP status, max defaulting to the attempt", { type: "system", subtype: "api_retry", attempt: 2, error_status: 529, error: "overloaded" },
      { kind: "retry", attempt: 2, maxRetries: 2, delayMs: 0, error: "overloaded", status: 529 }],
    ["a refusal that names no model", { type: "system", subtype: "model_refusal_fallback", fallback_model: "b" }, undefined],
    ["another system subtype", { type: "system", subtype: "init" }, undefined],
    ["a rate limit with nothing but its status", { type: "rate_limit_event", rate_limit_info: { status: "allowed" } }, { kind: "rate_limit", status: "allowed" }],
    ["a rate limit with every field", { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1_700_000_000, utilization: 0.97, isUsingOverage: true } },
      { kind: "rate_limit", status: "rejected", limit: "five_hour", resetsAt: 1_700_000_000_000, utilization: 97, rawUtilization: 0.97, overage: true }],
    ["a rate limit with a negative utilisation", { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", utilization: -1 } }, { kind: "rate_limit", status: "allowed_warning" }],
    ["a tool still running", { type: "tool_progress", tool_use_id: " toolu_1 ", tool_name: "Bash", elapsed_time_seconds: 12.6 },
      { kind: "tool_progress", toolUseId: "toolu_1", tool: "Bash", elapsedSeconds: 13 }],
    ["a tool progress with a negative time", { type: "tool_progress", tool_use_id: "t", tool_name: "Bash", elapsed_time_seconds: -3 },
      { kind: "tool_progress", toolUseId: "t", tool: "Bash", elapsedSeconds: 0 }],
    ["a suggestion", { type: "prompt_suggestion", suggestion: "[web · Wed 09/02 20:50 PDT] run the tests" }, { kind: "suggestion", text: "run the tests" }],
    ["an assistant message with no error", { type: "assistant", error: 3 }, undefined],
  ])("%s", (_name, event, expected) => {
    expect(sdkSignalOf(event)).toEqual(expected);
  });
});
