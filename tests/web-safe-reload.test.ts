import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handedDraft, keepDraft, reloadWhenSafe } from "../web/src/safe-reload.js";
import { updatePending } from "../web/src/subsessions.js";

/** What holds the page's own reload back beyond the composer (web/src/safe-reload.ts); the rest is in tests/e2e/stale-chunks.e2e.ts. */
const reload = vi.fn();
let leave: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  reload.mockClear();
  const kept = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } });
  vi.stubGlobal("document", { querySelectorAll: () => [], activeElement: null });
  vi.stubGlobal("window", { location: { reload }, addEventListener: (type: string, listener: () => void) => { if (type === "pagehide") leave = listener; } });
  vi.stubGlobal("fetch", async () => new Response('<script src="/assets/index-a1.js"></script>'));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("waits for a message to a sub-session that has not arrived: its text is only in this page", async () => {
  updatePending("s1", () => [{ requestId: "r", text: "keep me", state: "failed" }]);
  const held = vi.fn();
  void reloadWhenSafe(new AbortController().signal, () => true, held);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(held).toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  updatePending("s1", () => [{ requestId: "r", text: "keep me", state: "sent" }]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reload).toHaveBeenCalledOnce();
  // And not again: the second one within ten minutes is left to the owner.
  await reloadWhenSafe(new AbortController().signal, () => true, held);
  expect(reload).toHaveBeenCalledOnce();
});

it("takes along what was typed after the reload began", async () => {
  let text = "half";
  const done = keepDraft({ busy: () => false, draft: () => text });
  await reloadWhenSafe(new AbortController().signal, () => true, () => {});
  expect(reload).toHaveBeenCalledOnce();
  expect(handedDraft()).toBe("half");
  text = "half a thought";
  leave!();
  expect(handedDraft()).toBe("half a thought");
  done();
});
