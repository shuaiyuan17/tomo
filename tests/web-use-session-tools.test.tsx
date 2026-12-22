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
let toolEvent: (id: string) => void;
const onToolEvent = (listener: (id: string) => void) => { toolEvent = listener; return () => {}; };
function Probe({ active, since }: { active: boolean; since: number }) { state = useSessionTools("s1", since, 0, active, onToolEvent); return null; }
const render = (active = false, since = 0) => act(() => root.render(createElement(Probe, { active, since })));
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
