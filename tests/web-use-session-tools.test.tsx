// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionTools } from "../src/web/protocol.js";

const calls: { path: string; resolve: (page: SessionTools) => void; reject: (error: unknown) => void }[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (path: string) => new Promise((resolve, reject) => { calls.push({ path, resolve, reject }); }),
}));
const { useSessionTools, TOOLS_POLL_MS } = await import("../web/src/use-session-tools.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const page = (transcript: string): SessionTools => ({ items: [], end: 10, transcript, complete: true });

let root: Root;
let state: ReturnType<typeof useSessionTools>;
let toolEvent: (id: string, picturesOf?: string) => void;
const onToolEvent = (listener: (id: string, picturesOf?: string) => void) => { toolEvent = listener; return () => {}; };
function Probe({ active, since, revision }: { active: boolean; since: number; revision: number }) { state = useSessionTools("s1", since, revision, active, onToolEvent); return null; }
const render = (active = false, since = 0, revision = 0) => act(() => root.render(createElement(Probe, { active, since, revision })));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
beforeEach(() => { vi.useFakeTimers(); calls.length = 0; root = createRoot(document.createElement("div")); });
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

describe("useSessionTools without a transcript to continue from", () => {
  it("scans again on the next tool event after the first scan failed", async () => {
    render();
    await act(async () => calls[0].reject(new Error("offline")));
    await act(async () => toolEvent("s1"));
    await pass(200);
    expect(calls.map((c) => c.path)).toEqual(["/sessions/s1/tools?from=0", "/sessions/s1/tools?from=0"]);
    await act(async () => calls[1].resolve(page("t1")));
    expect(state.transcript).toBe("t1");
  });

  it("finds the transcript a new conversation gets while its first turn runs", async () => {
    render(true);
    await act(async () => calls[0].resolve(page("")));
    await pass(200);
    expect(calls).toHaveLength(2);
    await act(async () => calls[1].resolve(page("t1")));
    await pass(TOOLS_POLL_MS + 10);
    expect(calls[2].path).toContain("after=10&transcript=t1");
  });

  it("leaves a slow scan alone", async () => {
    render(true);
    await pass(TOOLS_POLL_MS * 4);
    expect(calls).toHaveLength(1);
    await act(async () => calls[0].resolve(page("t1")));
    expect(state.transcript).toBe("t1");
  });
});

it("resumes active polling after a 409, without restarting a slow replacement scan", async () => {
  const { ApiError } = await import("../web/src/api.js");
  render(true);
  await act(async () => calls[0].resolve(page("t1")));
  await pass(200);
  await act(async () => calls[1].reject(new ApiError(409, "reset")));
  expect(calls[2].path).toContain("from=0");
  await pass(TOOLS_POLL_MS * 2);
  expect(calls).toHaveLength(3);
  await act(async () => calls[2].resolve(page("t2")));
  await pass(TOOLS_POLL_MS);
  expect(calls[3].path).toContain("after=10&transcript=t2");
});

it("a history that begins later reads nothing and keeps every call, also from a scan still on its way; one that begins earlier scans", async () => {
  const scans = () => calls.filter((c) => c.path.includes("from=")).map((c) => c.path.split("?")[1]);
  render(false, 500);
  render(false, 900);
  await act(async () => calls[0].resolve(page("t1")));
  expect(state.transcript).toBe("t1");
  const kept = state;
  render(false, 1_200);
  render(false, 500);
  expect(scans()).toEqual(["from=500"]);
  expect(state).toBe(kept);
  render(false, 100);
  expect(scans()).toEqual(["from=500", "from=100"]);
});

describe("a result whose pictures are kept after it was read", () => {
  const PICTURE = { id: "a".repeat(32), width: 40, height: 20 };
  const shot = (pictures?: (typeof PICTURE)[], ts = Date.now()): SessionTools => ({ ...page("t1"), end: 900, items: [
    { kind: "tool", id: "300:0", toolUseId: "r1", name: "Read", summary: "a.png", input: "", inputTruncated: false, ts },
    { kind: "result", id: "500:0", toolUseId: "r1", output: "", truncated: false, isError: false, images: 1, ts, ...(pictures ? { pictures } : {}) }] });
  const pictures = () => state.items.flatMap((item) => item.kind === "result" ? item.pictures ?? [] : []);
  const answer = (at: number, value: SessionTools) => act(async () => calls[at].resolve(value));
  const query = (at: number) => calls[at].path.split("?")[1];
  const long = () => Date.now() - 60 * 60_000;

  it("is read again, from its call, once told they are, however late, with no turn running", async () => {
    render();
    await answer(0, shot(undefined, long()));
    await pass(200);
    await answer(1, { ...page("t1"), end: 900 });
    await pass(60_000);
    expect(calls).toHaveLength(2);
    expect(pictures()).toEqual([]);
    await act(async () => toolEvent("s1", "r1"));
    await pass(200);
    await answer(2, { ...page("t1"), end: 900 });
    expect(query(3)).toBe("after=300&transcript=t1");
    await answer(3, shot([PICTURE], long()));
    expect(pictures()).toEqual([PICTURE]);
    expect(state.items).toHaveLength(2);
    await pass(60_000);
    expect(calls).toHaveLength(4);
  });

  it("goes on from where a capped page ended, a few pages at most, and stops where a page gets no further", async () => {
    // Its result is far past its call: the server's cap ends each page before it.
    const [call, result] = shot(undefined, long()).items;
    const far = { ...page("t1"), end: 9_000, items: [call, { ...result, id: "8000:0" }] };
    const ask = async (ends: (after: number) => number) => {
      const before = calls.length;
      await act(async () => toolEvent("s1", "r1"));
      await pass(200);
      await answer(before, { ...page("t1"), end: 9_000 });
      for (let i = before + 1; i < calls.length && i < before + 50; i++) await answer(i, { ...page("t1"), end: ends(Number(/after=(\d+)/.exec(calls[i].path)![1])) });
      const asked = calls.slice(before + 1).map((c) => Number(/after=(\d+)/.exec(c.path)![1]));
      // The conversation is over: nothing goes on asking.
      const settled = calls.length;
      await pass(60_000);
      expect(calls).toHaveLength(settled);
      return asked;
    };
    render();
    await answer(0, far);
    await pass(200);
    await answer(1, { ...page("t1"), end: 9_000 });
    expect(await ask((after) => after + 3_000)).toEqual([300, 3_300, 6_300]);
    expect(await ask((after) => after)).toEqual([300]);
    expect(await ask((after) => after + 100)).toEqual([300, 400, 500, 600, 700]);
  });

  it("told before the read that lacks them came back, it still asks", async () => {
    render();
    await pass(200);
    await act(async () => toolEvent("s1", "r1"));
    await pass(200);
    await answer(0, shot(undefined, long()));
    await pass(200);
    await answer(1, { ...page("t1"), end: 900 });
    expect(query(2)).toBe("after=300&transcript=t1");
    await answer(2, shot([PICTURE], long()));
    expect(pictures()).toEqual([PICTURE]);
  });

  it("a recent one is asked for once more when the stream comes back, in case the word was missed; never over and over", async () => {
    render();
    await answer(0, shot());
    await pass(200);
    await answer(1, { ...page("t1"), end: 900 });
    render(true);
    await pass(200);
    await answer(2, { ...page("t1"), end: 900 });
    expect(query(3)).toBe("after=300&transcript=t1");
    await answer(3, shot());
    await pass(TOOLS_POLL_MS + 10);
    await answer(4, { ...page("t1"), end: 900 });
    expect(calls).toHaveLength(5);
  });
});

it("does not scan an idle empty transcript twice, but still follows a tool event", async () => {
  render();
  await act(async () => calls[0].resolve(page("")));
  await pass(TOOLS_POLL_MS);
  expect(calls).toHaveLength(1);
  await act(async () => toolEvent("s1"));
  await pass(200);
  expect(calls).toHaveLength(2);
});

it("follows a tool event that arrived during a slow idle scan", async () => {
  render();
  await act(async () => toolEvent("s1"));
  await pass(200);
  expect(calls).toHaveLength(1);
  await act(async () => calls[0].resolve(page("")));
  await pass(200);
  expect(calls).toHaveLength(2);
});

it("stops rescanning when a picture event has no transcript to read", async () => {
  render();
  await act(async () => calls[0].resolve(page("")));
  await act(async () => toolEvent("s1", "picture"));
  await pass(200);
  await act(async () => calls[1].resolve(page("")));
  await pass(TOOLS_POLL_MS);
  expect(calls).toHaveLength(2);
});

it.each([0, 200])("keeps a reconnect during an idle scan that ends %i ms later", async (delay) => {
  render(false, 0, 5);
  render(false, 0, 6);
  render(false, 0, 7);
  await pass(delay);
  expect(calls).toHaveLength(1);
  await act(async () => calls[0].resolve(page("")));
  await pass(200);
  expect(calls).toHaveLength(2);
  await act(async () => calls[1].resolve(page("new-transcript")));
  expect(state.transcript).toBe("new-transcript");
  await pass(TOOLS_POLL_MS);
  expect(calls).toHaveLength(2);
});
