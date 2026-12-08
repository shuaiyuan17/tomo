import { describe, expect, it, vi } from "vitest";
import { Resources } from "../web/src/home/three/resources.js";
import { mergeLatest } from "../web/src/use-history.js";
import { i18n } from "../web/src/i18n/index.js";
import type { HistoryMessage, HistoryPage } from "../src/web/protocol.js";

describe("web performance & hygiene regressions", () => {
  it("releases and disposes visitor-owned Three.js resources without touching kept ones", () => {
    const pool = new Resources((name) => name, () => {});
    const kept = pool.own("#112233");
    const leavingA = pool.own("#445566");
    const leavingB = pool.own("#778899");
    const keptDispose = vi.spyOn(kept, "dispose");
    const aDispose = vi.spyOn(leavingA, "dispose");
    const bDispose = vi.spyOn(leavingB, "dispose");

    pool.release([leavingA, leavingB]);
    expect(aDispose).toHaveBeenCalledTimes(1);
    expect(bDispose).toHaveBeenCalledTimes(1);
    expect(keptDispose).not.toHaveBeenCalled();

    // Disposing the pool later does not double-dispose already released items.
    pool.dispose();
    expect(keptDispose).toHaveBeenCalledTimes(1);
    expect(aDispose).toHaveBeenCalledTimes(1);
    expect(bDispose).toHaveBeenCalledTimes(1);
  });

  it("preserves HistoryMessage identity when unchanged and updates when any optional field changes", () => {
    const base: HistoryMessage = {
      id: "m1",
      role: "assistant",
      content: "hello",
      channel: "web",
      timestamp: 1_000,
      requestId: "r1",
      turnId: "t1",
      mediaRef: "ref1",
      senderName: "Tomo",
      seq: 3,
      sdkMessageUuid: "u1",
      toolsUsed: ["Read", "Bash"],
      toolCallCount: 2,
    };
    const old: HistoryPage = { revision: "rev-1", messages: [base], nextCursor: null };

    // Identical clone keeps the original object reference (and page reference).
    const same = mergeLatest(old, { revision: "rev-1", messages: [{ ...base, toolsUsed: ["Read", "Bash"] }], nextCursor: null });
    expect(same).toBe(old);
    expect(same.messages[0]).toBe(base);

    // Changing any optional field produces a new message reference.
    for (const patch of [
      { mediaRef: "ref2" },
      { senderName: "Other" },
      { seq: 4 },
      { sdkMessageUuid: "u2" },
      { toolCallCount: 3 },
      { toolsUsed: ["Read"] },
      { toolsUsed: ["Read", "Edit"] },
    ] as Partial<HistoryMessage>[]) {
      const updated = mergeLatest(old, { revision: "rev-1", messages: [{ ...base, ...patch }], nextCursor: null });
      expect(updated).not.toBe(old);
      expect(updated.messages[0]).not.toBe(base);
    }
  });

  it("registers lazy-route i18n namespaces synchronously on module import in both locales", async () => {
    await import("../web/src/todos.js");
    await import("../web/src/cost.js");
    await import("../web/src/context-view.js");
    await import("../web/src/model-picker.js");
    await import("../web/src/screen-stream.js");
    await import("../web/src/i18n/ns-cron.js");

    for (const ns of ["todos", "cost", "context", "model", "screen", "cron"]) {
      expect(i18n.hasResourceBundle("en", ns)).toBe(true);
      expect(i18n.hasResourceBundle("zh-Hans", ns)).toBe(true);
    }
  });
});
