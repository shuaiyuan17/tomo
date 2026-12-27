import { describe, expect, it, vi } from "vitest";
import { BackgroundTurns, type BackgroundTurnsDeps } from "../src/agent/background-turns.js";
import { SdkResultError } from "../src/agent/sdk-result.js";

/** A background turn the agent's own shutdown closes ("Session is closed") is expected: no error log, no owner notice. */
function harness(stopping: boolean) {
  const reportSuppressedError = vi.fn();
  const channel = { name: "imessage" };
  const deps = {
    routing: {
      resolveDeliveryTargetForSession: () => ({ channel, chatId: "c1" }),
      routeProactive: () => ({ channel, chatId: "c1" }),
      beginRoutedTurn: () => () => {},
      startTurnTyping: () => async () => {},
      isPassiveReplyTarget: () => false,
      appendAssistantRecord: () => {},
    },
    scope: { turnAudiences: { beginUnsent: () => 1, endUnsent: () => {} } },
    delivery: { createBlockSender: () => ({ deliver: async () => ({}) }) },
    access: { isPrivateMemoryBarred: () => false, isAttachmentBarred: () => false },
    ownerNoticeTarget: () => ({ kind: "owner" }),
    reportSuppressedError,
    isStopping: () => stopping,
  } as unknown as BackgroundTurnsDeps;
  return { turns: new BackgroundTurns(deps), reportSuppressedError };
}

describe("background turn ended by shutdown", () => {
  it("tells the owner nothing when the agent is stopping", async () => {
    const { turns, reportSuppressedError } = harness(true);
    const req = turns.createUnownedTurnRequest("dm:owner");
    await req!.reject(new Error("Session is closed"));
    expect(reportSuppressedError).not.toHaveBeenCalled();
  });

  it("still reports a real failure while running", async () => {
    const { turns, reportSuppressedError } = harness(false);
    const req = turns.createUnownedTurnRequest("dm:owner");
    await req!.reject(new Error("Session is closed"));
    expect(reportSuppressedError).toHaveBeenCalledTimes(1);
  });

  it("hands the owner notice the typed error the turn ended on, and none for an untyped one", async () => {
    const { turns, reportSuppressedError } = harness(false);
    await turns.createUnownedTurnRequest("dm:owner")!.reject(new SdkResultError("Worded some new way", "success", [], 1, { kind: "overloaded", nothingRan: true }));
    expect(reportSuppressedError).toHaveBeenLastCalledWith("dm:owner", { kind: "owner" }, "Worded some new way", { apiError: { kind: "overloaded" } });
    await turns.createUnownedTurnRequest("dm:owner")!.reject(new Error("boom"));
    expect(reportSuppressedError).toHaveBeenLastCalledWith("dm:owner", { kind: "owner" }, "boom", undefined);
  });
});
