// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HistoryMessage, HistoryPage, WebRequest } from "../src/web/protocol.js";

const calls: { path: string; settle: { resolve: (page: HistoryPage) => void; reject: (error: unknown) => void } }[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => new Promise((resolve, reject) => { calls.push({ path, settle: { resolve, reject } }); }),
}));
const { ApiError } = await import("../web/src/api.js");
const { useHistory } = await import("../web/src/use-history.js");
const { pendingUserMessages, recordedReplyIds } = await import("../web/src/pending.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const msg = (id: string): HistoryMessage => ({ id, role: "user", content: id, channel: "web", timestamp: Number(id.replace(/\D/g, "")) });
const page = (ids: string[], nextCursor: string | null, revision: string): HistoryPage => ({ messages: ids.map(msg), nextCursor, revision });

let root: Root;
let host: HTMLElement;
let state: ReturnType<typeof useHistory>;
const commits: string[][] = [];
function Probe({ revision, session = "s1", catchUp }: { revision: number; session?: string; catchUp?: number }) {
  state = useHistory(session, revision, catchUp);
  useLayoutEffect(() => { commits.push(state.history.messages.map((m) => m.id)); });
  return null;
}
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

it("never commits another session's rows or accepts a pending page on return", async () => {
  render(0);
  await act(async () => calls[0].settle.resolve(page(["m2"], "c", "r")));
  let older!: Promise<void>;
  act(() => { older = state.loadOlder(); });
  commits.length = 0;
  act(() => root.render(createElement(Probe, { revision: 0, session: "s2" })));
  expect(commits.flat()).toEqual([]);
  render(0);
  await act(async () => { calls[1].settle.resolve(page(["m1"], null, "r")); await older; });
  expect(state.status).toBe("loading");
  await act(async () => calls[3].settle.resolve(page(["m3"], "c", "r")));
  expect(state.history.messages.map((m) => m.id)).toEqual(["m3"]);
});

it("keeps the history handle stable across unrelated renders and unchanged reads", async () => {
  render(0);
  await act(async () => calls[0].settle.resolve(page(["m2"], "c", "r")));
  const before = state;
  render(1);
  expect(state).toBe(before);
  await act(async () => calls[1].settle.resolve(page(["m2"], "c", "r")));
  expect(state).toBe(before);
});

describe("useHistory: letting go of a long history", () => {
  const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `m${from + i}`);
  const shown = () => state.history.messages.map((m) => m.id);
  /** The latest page again and again, half a page on each time. */
  const upTo = async (last: number) => {
    for (let end = 100; end <= last; end += 50) { render(end); await act(async () => calls.at(-1)!.settle.resolve(page(ids(end - 99, end), end === 100 ? "c1" : `c${end - 99}`, "r1"))); }
  };

  it("offers to only past two pages, keeps the latest one, and reads on from where that begins", async () => {
    await upTo(200);
    expect(state.cut).toBeUndefined();
    await upTo(250);
    expect(shown()).toEqual(ids(1, 250));
    const kept = state.history.messages[150];
    expect(state.cut).toBe(kept);
    act(() => state.letGo());
    expect(shown()).toEqual(ids(151, 250));
    expect(state.history.messages[0]).toBe(kept);
    expect(state.cut).toBeUndefined();
    act(() => { void state.loadOlder(); });
    expect(calls.at(-1)!.path).toContain("cursor=c151");
    await act(async () => calls.at(-1)!.settle.resolve(page(ids(51, 150), "c51", "r1")));
    expect(shown()).toEqual(ids(51, 250));
  });

  it("not while an earlier page is on its way", async () => {
    await upTo(250);
    act(() => { void state.loadOlder(); });
    expect(state.cut).toBeUndefined();
    act(() => state.letGo());
    expect(shown()).toHaveLength(250);
  });

  it("a conversation loaded whole, from its first message on, too: what went is read from the latest page's cursor", async () => {
    render(0);
    await act(async () => calls.at(-1)!.settle.resolve(page(ids(1, 60), null, "r1")));
    render(1);
    await act(async () => calls.at(-1)!.settle.resolve(page(ids(51, 150), "c51", "r1")));
    render(2);
    await act(async () => calls.at(-1)!.settle.resolve(page(ids(141, 240), "c141", "r1")));
    expect(state.history.nextCursor).toBeNull();
    expect(state.cut?.id).toBe("m141");
    act(() => state.letGo());
    expect(shown()).toEqual(ids(141, 240));
    act(() => { void state.loadOlder(); });
    expect(calls.at(-1)!.path).toContain("cursor=c141");
    await act(async () => calls.at(-1)!.settle.resolve(page(ids(41, 140), "c41", "r1")));
    act(() => { void state.loadOlder(); });
    await act(async () => calls.at(-1)!.settle.resolve(page(ids(1, 40), null, "r1")));
    expect(shown()).toEqual(ids(1, 240));
  });

  it("the message before the first one goes with whichever page begins the history", async () => {
    const from = (first: number, last: number, cursor: string | null, at?: number) => ({ ...page(ids(first, last), cursor, "r1"), ...(at !== undefined ? { previous: { id: `m${first - 1}`, role: "user" as const, at } } : {}) });
    render(0);
    await act(async () => calls.at(-1)!.settle.resolve(from(101, 200, "c101", 1_000)));
    expect(state.history.previous?.at).toBe(1_000);
    render(1);
    await act(async () => calls.at(-1)!.settle.resolve(from(191, 290, "c191", 1_900)));
    render(2);
    await act(async () => calls.at(-1)!.settle.resolve(from(281, 380, "c281", 2_800)));
    expect(state.history.previous?.at).toBe(1_000);
    act(() => state.letGo());
    expect(state.history).toMatchObject({ nextCursor: "c281", previous: { id: "m280", at: 2_800 } });
    act(() => { void state.loadOlder(); });
    await act(async () => calls.at(-1)!.settle.resolve(from(1, 280, null)));
    expect(state.history.previous).toBeUndefined();
  });

  it("remembers which requests and replies it let go are recorded, each for what it is", async () => {
    await upTo(200);
    render(1); // A page whose first messages carry their ids.
    const asked = { ...msg("m120"), requestId: "q1", turnId: "t1" }, answered: HistoryMessage = { ...msg("m121"), role: "assistant", requestId: "q0", turnId: "t0" };
    const with2 = page(ids(101, 200), "c101", "r1");
    with2.messages[19] = asked; with2.messages[20] = answered;
    await act(async () => calls.at(-1)!.settle.resolve(with2));
    await act(async () => { render(2); });
    await act(async () => calls.at(-1)!.settle.resolve(page(ids(151, 250), "c151", "r1")));
    act(() => state.letGo());
    expect(shown()).toEqual(ids(151, 250));
    expect([...state.gone.sent]).toEqual(["q1"]);
    expect([...state.gone.replies].sort()).toEqual(["q0", "t0"]);
    const request = (requestId: string): WebRequest => ({ requestId, sessionId: "s1", state: "completed", text: "x", timestamp: 1 });
    expect(pendingUserMessages([request("q1"), request("q2")], state.history, "s1", undefined, state.gone).map((r) => r.requestId)).toEqual(["q2"]);
    // The question is recorded, its reply is not: a block of it still shows.
    expect(recordedReplyIds(state.history, state.gone)).toEqual(new Set(["q0", "t0"]));
  });
});

it("caughtUp: the store's catchUp a read was asked under, once that read lands, even with nothing new; a bump alone reads nothing", async () => {
  const at = (revision: number, catchUp: number) => act(() => root.render(createElement(Probe, { revision, catchUp })));
  at(0, 0);
  await act(async () => calls[0].settle.resolve(page(["m1"], null, "r")));
  expect(state.caughtUp).toBe(0);
  // Back from a suspension: bumped as the page shows; the read comes with the reconnect's revision bump.
  at(0, 1);
  expect(calls).toHaveLength(1);
  expect(state.caughtUp).toBe(0);
  at(1, 1);
  await act(async () => calls[1].settle.resolve(page(["m1", "m2"], null, "r")));
  expect(state.caughtUp).toBe(1);
  // Asked before the next bump, landing after it: not caught up.
  at(2, 1);
  at(2, 2);
  await act(async () => calls[2].settle.resolve(page(["m1", "m2"], null, "r")));
  expect(state.caughtUp).toBe(1);
  at(3, 2);
  await act(async () => calls[3].settle.resolve(page(["m1", "m2"], null, "r")));
  expect(state.caughtUp).toBe(2);
  expect(state.history.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
  // Nor a read that failed.
  at(4, 3);
  await act(async () => calls[4].settle.reject(new ApiError(503, "unavailable")));
  expect(state.caughtUp).toBe(2);
});
