// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HistoryMessage, HistoryPage } from "../src/web/protocol.js";

const calls: { path: string; settle: { resolve: (page: HistoryPage) => void; reject: (error: unknown) => void } }[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => new Promise((resolve, reject) => { calls.push({ path, settle: { resolve, reject } }); }),
}));
const { ApiError } = await import("../web/src/api.js");
const { useHistory } = await import("../web/src/use-history.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const msg = (id: string): HistoryMessage => ({ id, role: "user", content: id, channel: "web", timestamp: Number(id.replace(/\D/g, "")) });
const page = (ids: string[], nextCursor: string | null, revision: string): HistoryPage => ({ messages: ids.map(msg), nextCursor, revision });

let root: Root;
let host: HTMLElement;
let state: ReturnType<typeof useHistory>;
function Probe({ revision }: { revision: number }) { state = useHistory("s1", revision); return null; }
const render = (revision: number) => act(() => root.render(createElement(Probe, { revision })));
beforeEach(() => { calls.length = 0; host = document.createElement("div"); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); });

describe("useHistory: an older page that settles after the history moved on", () => {
  it("a late 409 does not wipe the history that replaced it", async () => {
    render(0);
    await act(async () => calls[0].settle.resolve(page(["m11", "m12"], "c-r1", "r1")));
    let older!: Promise<void>;
    act(() => { older = state.loadOlder(); });
    expect(calls[1].path).toContain("cursor=c-r1");
    // The transcript was rewritten; the event stream's invalidation reads the new latest page first.
    render(1);
    await act(async () => calls[2].settle.resolve(page(["m21", "m22"], "c-r2", "r2")));
    await act(async () => { calls[1].settle.reject(new ApiError(409, "history_changed")); await older; });
    expect(state.history.messages.map((m) => m.id)).toEqual(["m21", "m22"]);
    expect(state.history.nextCursor).toBe("c-r2");
    expect(state.status).toBe("ready");
    // Nothing to start again from: the history shown is not the one the 409 was about.
    expect(calls).toHaveLength(3);
  });

  it("a late 409 settling in the same tick as the replacing page, before any render, does not wipe it", async () => {
    render(0);
    await act(async () => calls[0].settle.resolve(page(["m11", "m12"], "c-r1", "r1")));
    let older!: Promise<void>;
    act(() => { older = state.loadOlder(); });
    render(1);
    await act(async () => {
      calls[2].settle.resolve(page(["m21", "m22"], "c-r2", "r2"));
      calls[1].settle.reject(new ApiError(409, "history_changed"));
      await older;
    });
    expect(state.history.messages.map((m) => m.id)).toEqual(["m21", "m22"]);
    expect(state.status).toBe("ready");
    expect(calls).toHaveLength(3);
  });

  it("keeps \"Load earlier\" disabled while an older page is on its way, even when the latest page is read again", async () => {
    render(0);
    await act(async () => calls[0].settle.resolve(page(["m11", "m12"], "c-r1", "r1")));
    act(() => { void state.loadOlder(); });
    render(1);
    await act(async () => calls[2].settle.resolve(page(["m11", "m12", "m13"], "c-r1", "r1")));
    expect(state.status).toBe("loading-older");
    await act(async () => { await state.loadOlder(); });
    expect(calls).toHaveLength(3);
  });

  it("a replacing latest page re-enables \"Load earlier\" for itself, even while the obsolete request hangs", async () => {
    render(0);
    await act(async () => calls[0].settle.resolve(page(["m11", "m12"], "c-r1", "r1")));
    act(() => { void state.loadOlder(); });
    render(1);
    await act(async () => calls[2].settle.resolve(page(["m21", "m22"], "c-r2", "r2")));
    expect(state.status).toBe("ready");
    // Its own older page loads; the hung one, settling at last, changes nothing.
    let older!: Promise<void>;
    act(() => { older = state.loadOlder(); });
    expect(calls[3].path).toContain("cursor=c-r2");
    await act(async () => { calls[3].settle.resolve(page(["m19", "m20"], null, "r2")); await older; });
    await act(async () => calls[1].settle.resolve(page(["m9", "m10"], null, "r1")));
    expect(state.history).toEqual(page(["m19", "m20", "m21", "m22"], null, "r2"));
    expect(state.status).toBe("ready");
  });

  it("an older page landing after the latest page failed to load keeps the failure shown", async () => {
    render(0);
    await act(async () => calls[0].settle.resolve(page(["m11", "m12"], "c-r1", "r1")));
    let older!: Promise<void>;
    act(() => { older = state.loadOlder(); });
    render(1);
    await act(async () => calls[2].settle.reject(new ApiError(503, "unavailable")));
    expect(state.status).toBe("error");
    await act(async () => { calls[1].settle.resolve(page(["m9", "m10"], null, "r1")); await older; });
    expect(state.history.messages.map((m) => m.id)).toEqual(["m9", "m10", "m11", "m12"]);
    expect(state.status).toBe("error");
  });

  it("a late page from the old revision is not mixed in", async () => {
    render(0);
    await act(async () => calls[0].settle.resolve(page(["m11", "m12"], "c-r1", "r1")));
    let older!: Promise<void>;
    act(() => { older = state.loadOlder(); });
    render(1);
    await act(async () => calls[2].settle.resolve(page(["m21", "m22"], "c-r2", "r2")));
    await act(async () => { calls[1].settle.resolve(page(["m9", "m10"], null, "r1")); await older; });
    expect(state.history).toEqual(page(["m21", "m22"], "c-r2", "r2"));
    expect(state.status).toBe("ready");
  });

  it("a 409 for the history still shown starts again from the latest page", async () => {
    render(0);
    await act(async () => calls[0].settle.resolve(page(["m11", "m12"], "c-r1", "r1")));
    let older!: Promise<void>;
    act(() => { older = state.loadOlder(); });
    await act(async () => { calls[1].settle.reject(new ApiError(409, "history_changed")); await older; });
    expect(state.history.messages).toEqual([]);
    expect(calls).toHaveLength(3);
    expect(calls[2].path).toBe("/sessions/s1/messages");
  });
});
