// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebBootstrap, WebStreamSnapshot } from "../src/web/protocol.js";
import type { StreamHandlers } from "../web/src/api.js";

const catalog = vi.fn(async () => makeBootstrap().sessions);
const apiCalls: string[] = [];
let bootstrapImpl: () => Promise<WebBootstrap>;
let streamImpl: (cursor: string, signal: AbortSignal, handlers: StreamHandlers) => Promise<void>;

vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => {
    apiCalls.push(path);
    return catalog().then((sessions) => ({ sessions, ownerId: "owner-id", setupRequired: false }));
  },
  readBootstrap: () => bootstrapImpl(),
  stream: (cursor: string, signal: AbortSignal, handlers: StreamHandlers) => streamImpl(cursor, signal, handlers),
}));

const { useWebStore } = await import("../web/src/use-web.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBootstrap(cursor = "epoch-1:10", epoch = "epoch-1"): WebBootstrap {
  return {
    epoch,
    cursor,
    csrfToken: "csrf-1",
    ownerId: "owner-id",
    setupRequired: false,
    sessions: [{ id: "owner-id", title: "Owner", kind: "dm", writable: true, lastActiveAt: 1, lastReplyAt: null, stats: { contextUsed: 0, contextMax: 0 } }],
    blocks: [],
    requests: [],
    reactions: {},
    tasks: [],
    credentialRequest: null,
    permissionRequests: [],
    suggestions: {},
    agentName: "Tomo",
  };
}

function makeSnapshot(cursor = "epoch-1:10", epoch = "epoch-1", resync = false): WebStreamSnapshot {
  return {
    epoch,
    cursor,
    blocks: [],
    requests: [],
    reactions: {},
    tasks: [],
    credentialRequest: null,
    permissionRequests: [],
    suggestions: {},
    resync,
  };
}

let root: Root;
let host: HTMLElement;
let store: ReturnType<typeof useWebStore>;

function Probe() {
  store = useWebStore();
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  apiCalls.length = 0;
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useWebStore startup and reconnect snapshot deduplication", () => {
  it("applies bootstrap + matching initial SSE snapshot once without extra /sessions or revision bumps", async () => {
    bootstrapImpl = () => Promise.resolve(makeBootstrap("epoch-1:10"));
    streamImpl = (_cursor, _signal, handlers) => {
      handlers.snapshot(makeSnapshot("epoch-1:10", "epoch-1", false));
      return new Promise(() => {});
    };

    await act(async () => {
      root.render(createElement(Probe));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(250);
    });

    const state = store.getState();
    expect(state.connection).toBe("live");
    expect(state.revision).toBe(0);
    expect(state.cronRevision).toBe(1);
    expect(state.subsessionRevision).toBe(1);
    expect(state.settingsRevision).toBe(1);
    expect(state.home.revision).toBe(1);
    expect(apiCalls).toEqual([]);
  });

  it("refreshes when the initial SSE snapshot moved past bootstrap or requested resync", async () => {
    bootstrapImpl = () => Promise.resolve(makeBootstrap("epoch-1:10"));
    streamImpl = (_cursor, _signal, handlers) => {
      handlers.snapshot(makeSnapshot("epoch-1:11", "epoch-1", false));
      return new Promise(() => {});
    };

    await act(async () => {
      root.render(createElement(Probe));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(250);
    });

    const state = store.getState();
    expect(state.revision).toBe(1);
    expect(state.cronRevision).toBe(2);
    expect(state.subsessionRevision).toBe(2);
    expect(state.settingsRevision).toBe(2);
    expect(state.home.revision).toBe(2);
    expect(apiCalls).toEqual(["/sessions"]);
  });

  it.each(["refresh", "reconnect"])("ignores a late catalog after a newer %s", async (next) => {
    let feed!: StreamHandlers;
    let disconnect!: (error: Error) => void;
    bootstrapImpl = async () => ({ ...makeBootstrap(), sessions: [] });
    streamImpl = (_cursor, _signal, handlers) => {
      feed = handlers;
      return new Promise((_resolve, reject) => { disconnect = reject; });
    };
    let finish!: (sessions: WebBootstrap["sessions"]) => void;
    catalog.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => root.render(createElement(Probe)));
    feed.update({ type: "invalidate" });
    await vi.advanceTimersByTimeAsync(150);
    if (next === "refresh") feed.update({ type: "invalidate" });
    else {
      bootstrapImpl = async () => makeBootstrap();
      disconnect(new Error("offline"));
    }
    await vi.advanceTimersByTimeAsync(1_200);
    expect(apiCalls).toHaveLength(next === "refresh" ? 2 : 1);
    expect(store.getState().bootstrap?.sessions).toHaveLength(1);
    finish([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().bootstrap?.sessions).toEqual(makeBootstrap().sessions);
  });

  it("drops a frame an aborted stream delivers after unmount", async () => {
    let feed!: StreamHandlers;
    let streamSignal!: AbortSignal;
    bootstrapImpl = async () => makeBootstrap();
    streamImpl = (_cursor, signal, handlers) => {
      feed = handlers;
      streamSignal = signal;
      return new Promise(() => {});
    };
    await act(async () => root.render(createElement(Probe)));
    act(() => root.unmount());
    expect(streamSignal.aborted).toBe(true);
    feed.update({ type: "invalidate" });
    feed.snapshot(makeSnapshot("epoch-1:99", "epoch-1", true));
    await vi.advanceTimersByTimeAsync(500);
    expect(apiCalls).toEqual([]);
    root = createRoot(host);
  });

  it("bumps revision once on reconnect without re-fetching /sessions when the SSE cursor matches", async () => {
    let attempt = 0;
    let dropStream!: (err: Error) => void;
    bootstrapImpl = () => Promise.resolve(makeBootstrap(attempt === 0 ? "epoch-1:10" : "epoch-1:20"));
    streamImpl = (_cursor, _signal, handlers) => {
      const current = attempt++;
      if (current === 0) {
        handlers.snapshot(makeSnapshot("epoch-1:10", "epoch-1", false));
        return new Promise((_resolve, reject) => { dropStream = reject; });
      }
      handlers.snapshot(makeSnapshot("epoch-1:20", "epoch-1", false));
      return new Promise(() => {});
    };

    await act(async () => {
      root.render(createElement(Probe));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.getState().revision).toBe(0);

    await act(async () => {
      dropStream(new Error("disconnected"));
      await Promise.resolve();
    });
    expect(store.getState().connection).toBe("reconnecting");

    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(250);
    });

    const state = store.getState();
    expect(state.connection).toBe("live");
    expect(state.revision).toBe(1);
    expect(state.cronRevision).toBe(2);
    expect(state.subsessionRevision).toBe(2);
    expect(state.settingsRevision).toBe(2);
    expect(state.home.revision).toBe(2);
    expect(apiCalls).toEqual([]);
  });
});

describe("catchUp: what the next read brings may have come unseen", () => {
  const setHidden = (hidden: boolean) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event("visibilitychange"));
  };
  afterEach(() => { Reflect.deleteProperty(document, "hidden"); });

  async function connected(): Promise<{ drop: (error: Error) => void; streams: () => number }> {
    let drop!: (error: Error) => void, streams = 0;
    bootstrapImpl = async () => makeBootstrap();
    streamImpl = () => { streams++; return new Promise((_resolve, reject) => { drop = reject; }); };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(store.getState().connection).toBe("live");
    return { drop: (error) => drop(error), streams: () => streams };
  }

  it("a stream that goes down bumps it before the reconnect's revision bump sets off the read", async () => {
    const { drop } = await connected();
    expect(store.getState().catchUp).toBe(0);
    await act(async () => { drop(new Error("disconnected")); await vi.advanceTimersByTimeAsync(0); });
    expect(store.getState()).toMatchObject({ connection: "reconnecting", catchUp: 1, revision: 0 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(store.getState()).toMatchObject({ connection: "live", catchUp: 1, revision: 1 });
  });

  it("not before a first bootstrap: that one sets off no read that would end it", async () => {
    let fail = true;
    bootstrapImpl = () => fail ? Promise.reject(new Error("offline")) : Promise.resolve(makeBootstrap());
    streamImpl = () => new Promise(() => {});
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(store.getState()).toMatchObject({ connection: "reconnecting", catchUp: 0 });
    fail = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(store.getState()).toMatchObject({ connection: "live", catchUp: 0, revision: 0 });
  });

  it("back after the reconnect threshold, or from the back/forward cache: bumped, and the stream reconnects; after a brief tab switch: neither", async () => {
    const { streams } = await connected();
    await act(async () => { setHidden(true); await vi.advanceTimersByTimeAsync(4_000); setHidden(false); await vi.advanceTimersByTimeAsync(0); });
    expect(store.getState().catchUp).toBe(0);
    expect(streams()).toBe(1);
    await act(async () => { setHidden(true); await vi.advanceTimersByTimeAsync(6_000); setHidden(false); await vi.advanceTimersByTimeAsync(0); });
    expect(store.getState()).toMatchObject({ catchUp: 1, revision: 1 });
    expect(streams()).toBe(2);
    await act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); await vi.advanceTimersByTimeAsync(0); });
    expect(store.getState()).toMatchObject({ catchUp: 2, revision: 2 });
    expect(streams()).toBe(3);
  });
});
