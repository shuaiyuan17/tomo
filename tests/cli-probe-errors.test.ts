import { afterEach, describe, expect, it } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { sdkSignalOf } from "../src/agent/sdk-signals.js";
import { describeResultFailure, typedApiErrorOf, type SdkResultLike } from "../src/agent/sdk-result.js";
import { classifyTurnError, isContextOverflowError, isUsageLimitError } from "../src/agent/api-errors.js";
import { isAgentErrorResponse } from "../src/agent/delivery-pipeline.js";
import { usageLimitResetAt } from "../src/agent/usage-limit-reset.js";
import { closeProbes, fakeApi, openCli, probeDirs, probeEnv, type ModelReply } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";
import { corpusLine, readCorpus } from "./helpers/cli-prose-corpus.js";

// How the Messages API's errors reach Tomo through the REAL CLI: the typed
// fields on the error frame and the result, which Tomo should key on, and the
// line of prose the CLI writes, which some of Tomo still parses
// (docs/cli-contract.md, "Errors"). The bodies are the API's own shapes.
// Each line the CLI writes must be in tests/fixtures/cli-prose/: a new
// wording fails here, and tests/cli-prose-corpus.test.ts then says which of
// Tomo's parsers read it.

afterEach(closeProbes);

type AssistantFrame = Extract<SDKMessage, { type: "assistant" }> & Record<string, unknown>;
type ResultFrame = Extract<SDKMessage, { type: "result" }> & Record<string, unknown>;

const error = (status: number, type: string, message: string, headers: Record<string, string> = {}): ModelReply => ({ status, headers, body: { type: "error", error: { type, message }, request_id: "req_probe" } });

/** One turn whose every model request fails with `reply`; one retry, at once (`retry-after: 0`), so a retried status is seen retried. */
async function failedTurn(reply: ModelReply, env: Record<string, string | undefined> = {}) {
  const api = await fakeApi();
  const dirs = probeDirs();
  for (let i = 0; i < 4; i++) api.reply(reply);
  const s = openCli(api, { dirs, env: probeEnv(dirs, api, { CLAUDE_CODE_MAX_RETRIES: "1", ...env }) });
  s.send("go");
  const result = await s.frame("the result", (frame) => frame.type === "result") as ResultFrame;
  const frame = s.frames.find((f) => f.type === "assistant") as AssistantFrame;
  const text = (frame.message.content as Array<{ type: string; text?: string }>).filter((block) => block.type === "text").map((block) => block.text).join("\n");
  const signal = sdkSignalOf(frame);
  const kind = signal?.kind === "error" ? signal.error : undefined;
  const planLimit = signal?.kind === "error" && signal.planLimit === true;
  // What LiveSession hands the error policy (live-session.ts, sdk-result.ts).
  const failure = describeResultFailure(result as unknown as SdkResultLike, kind ? { kind, text, nothingRan: true, ...(planLimit ? { planLimit } : {}) } : undefined);
  // What the owner notice and the usage-limit wake classify by (turn-runner.ts).
  const typed = typedApiErrorOf(failure);
  return { s, api, result, frame, text, kind, failure, typed, retries: s.frames.filter((f) => f.type === "system" && f.subtype === "api_retry") as Array<Record<string, unknown>> };
}

describe("API errors through the real CLI", { timeout: 60_000 }, () => {
  it("prompt too long: an `invalid_request` frame, terminal_reason prompt_too_long, a line Tomo reads as a context overflow", async () => {
    const t = await failedTurn(error(400, "invalid_request_error", "prompt is too long: 215000 tokens > 200000 maximum"));
    expect(t.frame).toMatchObject({ error: "invalid_request", is_api_error_message: true, api_error_status: 400, api_error_type: "invalid_request_error" });
    expect(t.result).toMatchObject({ subtype: "success", is_error: true, terminal_reason: "prompt_too_long", api_error_status: 400 });
    expect(t.retries).toEqual([]);
    expect(t.kind).toBe("invalid_request");
    expect(t.failure?.message).toBe(t.text);
    expect(isContextOverflowError(t.text)).toBe(true);
    expect(readCorpus("prompt-too-long")).toContain(corpusLine(t.text));
  });

  it("an organisation rate limit (API key): retried, then a `rate_limit` frame with no plan mark; Tomo classes it transient", async () => {
    const t = await failedTurn(error(429, "rate_limit_error", "This request would exceed the rate limit for your organization of 50,000 input tokens per minute.", { "retry-after": "0" }));
    expect(t.retries).toMatchObject([{ attempt: 1, max_retries: 1, error_status: 429, error: "rate_limit" }]);
    expect(t.frame).toMatchObject({ error: "rate_limit", api_error_status: 429, api_error_type: "rate_limit_error" });
    expect(t.frame.api_error).toBeUndefined();
    expect(t.result).toMatchObject({ subtype: "success", is_error: true, terminal_reason: "api_error" });
    expect(t.typed).toEqual({ kind: "rate_limit" });
    expect(classifyTurnError(t.failure!.message, t.typed)).toBe("transient");
    expect(isAgentErrorResponse(t.text)).toBe(true);
    expect(readCorpus("api-error")).toContain(corpusLine(t.text));
  });

  it("a plain rate limit on a subscription (no unified status): the CLI says it is not a usage limit; Tomo classes it transient", async () => {
    const t = await failedTurn(error(429, "rate_limit_error", "Number of concurrent connections has exceeded your rate limit.", { "retry-after": "0" }), { ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-probe-not-a-token" });
    expect(t.frame).toMatchObject({ error: "rate_limit", api_error_status: 429, api_error_type: "rate_limit_error", api_error_params: { own_words: "API Error: Server is temporarily limiting requests (not your usage limit)" } });
    expect(t.frame.api_error).toBeUndefined();
    expect(t.result.api_error).toBeUndefined();
    // A rejected event, but with no window and no reset: not one Tomo fails over on (live-session.ts publishSignal).
    const event = t.s.frames.find((f) => f.type === "rate_limit_event") as { rate_limit_info?: Record<string, unknown> } | undefined;
    expect(event?.rate_limit_info).toEqual({ status: "rejected", isUsingOverage: false });
    expect(t.text).toBe("API Error: Server is temporarily limiting requests (not your usage limit) · Number of concurrent connections has exceeded your rate limit.");
    expect(t.typed).toEqual({ kind: "rate_limit" });
    expect(classifyTurnError(t.failure!.message, t.typed)).toBe("transient");
    expect(isAgentErrorResponse(t.text)).toBe(true);
    expect(readCorpus("api-error")).toContain(corpusLine(t.text));
  });

  it("a subscription usage limit: a rejected rate_limit_event, `usage_limit_reached` on the frame and the result, and the plan's limit line", async () => {
    const now = Date.now();
    // Two hours ahead, on a whole minute. The line names the reset's clock
    // time in the CLI's zone: one where that is about noon, so the reset is
    // never on another day than the run, whenever it runs.
    const resetsAt = Math.floor(now / 60_000) * 60 + 2 * 3600;
    const zone = noonZone(resetsAt);
    const headers = { "retry-after": "0", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetsAt), "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-reset": String(resetsAt) };
    const t = await failedTurn(error(429, "rate_limit_error", "Error", headers), { ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-probe-not-a-token", TZ: zone });
    const event = t.s.frames.find((f) => f.type === "rate_limit_event") as Record<string, unknown> | undefined;
    expect(event).toMatchObject({ rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" } });
    expect(sdkSignalOf(event)).toMatchObject({ kind: "rate_limit", status: "rejected", limit: "five_hour", resetsAt: resetsAt * 1000 });
    expect(t.frame).toMatchObject({ error: "rate_limit", api_error: "usage_limit_reached", api_error_params: { limit_kind: "session", rate_limit_info: { status: "rejected", resetsAt } } });
    expect(t.result).toMatchObject({ is_error: true, api_error: "usage_limit_reached", terminal_reason: "api_error" });
    expect((t.frame.api_error_params as { plan_limit_line?: string }).plan_limit_line).toBe(t.text);
    expect(t.text).toBe(`You've hit your 5-hour limit · resets ${clock(resetsAt, zone)} (${zone})`);
    expect(isUsageLimitError(t.text)).toBe(true);
    expect(t.typed).toEqual({ kind: "rate_limit", planLimit: true });
    expect(classifyTurnError(t.failure!.message, t.typed)).toBe("usage-limit");
    // The type alone decides it: the line is only the fallback.
    expect(classifyTurnError("", t.typed)).toBe("usage-limit");
    expect(usageLimitResetAt(t.text, now, "UTC")).toBe(resetsAt * 1000);
    expect(readCorpus("usage-limit")).toContain(corpusLine(t.text));
    expect(isAgentErrorResponse(t.text)).toBe(true);
  });

  it("a short rate limit and an overload are retried by the CLI itself under Tomo's options: its default count, waiting at least what retry-after asks", async () => {
    // The backoff a transient class relies on (api-errors.ts): Tomo adds no retry of its own after it.
    for (const [status, type] of [[429, "rate_limit_error"], [529, "overloaded_error"]] as const) {
      const api = await fakeApi();
      for (let i = 0; i < 3; i++) api.reply(error(status, type, "busy", { "retry-after": "1" }));
      const s = openTomoSession(api, "dm:owner");
      s.send("go");
      const retry = await s.frame("the first retry", (f) => f.type === "system" && f.subtype === "api_retry") as Record<string, unknown>;
      expect(retry).toMatchObject({ attempt: 1, max_retries: 10, error_status: status });
      expect(retry.retry_delay_ms as number).toBeGreaterThanOrEqual(1000);
      await closeProbes();
    }
  });

  it("an invalid key: retried, then an `authentication_failed` frame; Tomo classes it auth", async () => {
    const t = await failedTurn(error(401, "authentication_error", "invalid x-api-key"));
    expect(t.retries).toMatchObject([{ error_status: 401, error: "authentication_failed" }]);
    expect(t.frame).toMatchObject({ error: "authentication_failed", api_error_status: 401, api_error_type: "authentication_error" });
    expect(classifyTurnError(t.failure!.message, t.typed)).toBe("auth");
    expect(readCorpus("auth")).toContain(corpusLine(t.text));
  });

  it("overloaded (529): retried, then a frame whose kind is `server_error`, not `overloaded`; the API's type is on api_error_type; Tomo classes it transient", async () => {
    const t = await failedTurn(error(529, "overloaded_error", "Overloaded", { "retry-after": "0" }));
    expect(t.retries).toMatchObject([{ error_status: 529, error: "overloaded" }]);
    expect(t.frame).toMatchObject({ error: "server_error", api_error_status: 529, api_error_type: "overloaded_error" });
    expect(t.kind).toBe("server_error");
    expect(classifyTurnError(t.failure!.message, t.typed)).toBe("transient");
    expect(classifyTurnError("", t.typed)).toBe("transient");
    expect(readCorpus("api-error")).toContain(corpusLine(t.text));
  });

  it("a server error (500): retried, then a `server_error` frame; Tomo classes it transient", async () => {
    const t = await failedTurn(error(500, "api_error", "Internal server error", { "retry-after": "0" }));
    expect(t.frame).toMatchObject({ error: "server_error", api_error_status: 500, api_error_type: "api_error" });
    expect(classifyTurnError(t.failure!.message, t.typed)).toBe("transient");
    expect(readCorpus("api-error")).toContain(corpusLine(t.text));
  });

  it("no credit: a `billing_error` frame, not retried", async () => {
    const t = await failedTurn(error(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."));
    expect(t.retries).toEqual([]);
    expect(t.frame).toMatchObject({ error: "billing_error", api_error_status: 400 });
    expect(t.kind).toBe("billing_error");
    expect(readCorpus("billing")).toContain(corpusLine(t.text));
  });
});

/** Region zones a whole number of hours apart, from UTC-11 to UTC+14, none with a DST change. */
const ZONES = ["Pacific/Pago_Pago", "Pacific/Honolulu", "America/Phoenix", "America/Regina", "America/Bogota", "America/Caracas", "America/Sao_Paulo",
  "Atlantic/South_Georgia", "Atlantic/Cape_Verde", "Africa/Abidjan", "Africa/Lagos", "Africa/Johannesburg", "Europe/Istanbul", "Asia/Dubai", "Asia/Karachi",
  "Asia/Dhaka", "Asia/Bangkok", "Asia/Shanghai", "Asia/Tokyo", "Australia/Brisbane", "Pacific/Guadalcanal", "Pacific/Tarawa", "Pacific/Tongatapu", "Pacific/Kiritimati"];

/** A zone in which `at` (epoch seconds) is between 11am and 1pm. */
function noonZone(at: number): string {
  const hour = (zone: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(new Date(at * 1000)));
  const zone = ZONES.find((candidate) => hour(candidate) >= 11 && hour(candidate) <= 13);
  if (!zone) throw new Error(`no zone in the list has ${new Date(at * 1000).toISOString()} near noon`);
  return zone;
}

/** `at` as the CLI's limit line writes a clock time: "7pm", "7:33pm". */
function clock(at: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(new Date(at * 1000));
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("hour")}${part("minute") === "00" ? "" : `:${part("minute")}`}${part("dayPeriod").toLowerCase()}`;
}
