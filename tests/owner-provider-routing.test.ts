import { describe, expect, it, vi } from "vitest";
import { ownerTurnExecution } from "../src/agent/owner-provider-routing.js";
import { CodexOwnerTurnError } from "../src/agent/codex-owner-turn.js";
import { SdkResultError } from "../src/agent/sdk-result.js";
import type { ProviderQuota, SubscriptionProvider } from "../src/agent/provider-quotas.js";
import type { OpenTaskBridge } from "../src/agent/acp/task-bridge-server.js";

function scenario(first: SubscriptionProvider, exhausted = true) {
  const second = first === "claude" ? "codex" : "claude";
  const rows: ProviderQuota[] = [
    { provider: first, state: exhausted ? "exhausted" : "available", windows: [] },
    { provider: second, state: "available", windows: [] },
  ];
  const quota = { forTurn: async () => first, rows: () => rows, refresh: vi.fn(async () => {}), reject: vi.fn() };
  const controller = new AbortController();
  return { opts: { input: "owner text", history: [], quota, signal: controller.signal, canUse: () => true }, controller, quota };
}

describe("owner subscription handoff", () => {
  it("retries Claude on native Codex only after zero work and confirmed exhaustion", async () => {
    const { opts } = scenario("claude");
    const native = vi.fn(async () => "native answer");
    const execution = ownerTurnExecution({ ...opts, runCodex: native });
    expect(await execution.prepare()).toBe(true);
    const err = new SdkResultError("limited", "success", [], 0, { kind: "rate_limit", nothingRan: true });
    await expect(execution.run({ key: "dm:owner", prompt: "private harness notes" }, async () => { throw err; })).resolves.toBe("native answer");
    expect(native.mock.calls[0]).toEqual([expect.objectContaining({ text: "owner text", history: [] })]);
    expect(execution.usedLocalNotes()).toBe(false);
  });

  it("retries native Codex on the direct Claude session once", async () => {
    const { opts } = scenario("codex");
    const execution = ownerTurnExecution({ ...opts, runCodex: async () => { throw new CodexOwnerTurnError("quota", true); } });
    expect(await execution.prepare()).toBe(false);
    const claude = vi.fn(async () => "Claude answer");
    await expect(execution.run({ key: "dm:owner", prompt: "owner text" }, claude)).resolves.toBe("Claude answer");
    expect(claude).toHaveBeenCalledOnce();
  });

  it.each(["tool", "already shipped", "network", "auth"])("does not replay after %s", async (reason) => {
    const { opts } = scenario("codex", reason !== "network");
    const close = vi.fn(async () => {});
    const execution = ownerTurnExecution({
      ...opts,
      openBridge: async (mark) => {
        if (reason === "tool") mark();
        return { mcpServer: {}, close } as unknown as OpenTaskBridge;
      },
      runCodex: async () => { throw new CodexOwnerTurnError(reason === "auth" ? "auth" : "failed", true); },
    });
    await execution.prepare();
    const claude = vi.fn(async () => "");
    await expect(execution.run({ key: "dm:owner", prompt: "test", hasShipped: () => reason === "already shipped" }, claude))
      .rejects.toBeInstanceOf(CodexOwnerTurnError);
    expect(claude).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("leaves local files on the machine when a native reply invents a media tag", async () => {
    const { opts } = scenario("codex");
    const execution = ownerTurnExecution({ ...opts, runCodex: async () => "MEDIA:/some/path" });
    await execution.prepare();
    expect(await execution.run({ key: "dm:owner", prompt: "test" }, vi.fn())).not.toContain("MEDIA:");
  });
});
