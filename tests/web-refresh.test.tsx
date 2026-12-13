// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebBootstrap, WebSubsession } from "../src/web/protocol.js";
import type { StreamHandlers } from "../web/src/api.js";
import { conversationRevision, useWebSelector, useWebStore, type WebStore } from "../web/src/use-web.js";
import { useHistory } from "../web/src/use-history.js";
import { useSubsessions } from "../web/src/subsessions.js";
import { SubsessionView } from "../web/src/subsession-view.js";
import { Conversation } from "../web/src/conversation.js";
import { TooltipProvider } from "../web/src/components/ui/tooltip.js";
import { MotionProvider } from "../web/src/motion-provider.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const session = { id: "dm", kind: "dm" as const, title: "Chat", writable: true, lastActiveAt: 1, stats: { contextUsed: 0, contextMax: 200_000 } };
const boot: WebBootstrap = { ownerId: "dm", sessions: [session], setupRequired: false,
  epoch: "a", cursor: "a:1", csrfToken: "fake", blocks: [], requests: [], tasks: [] };
const streams: StreamHandlers[] = [];
const calls: Array<{ path: string; signal: AbortSignal; resolve: (result: unknown) => void }> = [];
const reads = (path: string) => calls.filter((c) => c.path === path);
const messages = "/sessions/dm/messages";
const list = "/subsessions";
let resume: (hiddenFor: number) => void;
vi.mock("../web/src/resume.js", async (get) => ({
  ...await get<typeof import("../web/src/resume.js")>(),
  onResume: (fn: typeof resume) => { resume = fn; return () => {}; },
}));
vi.mock("../web/src/api.js", async (get) => ({
  ...await get<typeof import("../web/src/api.js")>(),
  readBootstrap: async () => boot,
  stream: (_cursor: string, _signal: AbortSignal, handlers: StreamHandlers) => {
    streams.push(handlers);
    return new Promise(() => {});
  },
  // Deliberately settle even after abort to exercise the generation guards.
  api: (path: string, { signal }: { signal: AbortSignal }) =>
    new Promise((resolve) => { calls.push({ path, signal, resolve }); }),
}));

const counts = vi.hoisted(() => ({ rows: 0, markdown: 0 }));
vi.mock("../web/src/components/ui/message-scroller.js", async (get) => {
  const mod = await get<typeof import("../web/src/components/ui/message-scroller.js")>();
  return { ...mod, MessageScrollerItem(props: ComponentProps<typeof mod.MessageScrollerItem>) {
    counts.rows++;
    return createElement(mod.MessageScrollerItem, props);
  } };
});
vi.mock("react-markdown", async (get) => {
  const mod = await get<typeof import("react-markdown")>();
  return { ...mod, default: (props: ComponentProps<typeof mod.default>) => {
    counts.markdown++;
    return createElement(mod.default, props);
  } };
});

let root: Root, host: HTMLElement, store: WebStore;
function Probe({ showChat = false }: { showChat?: boolean }) {
  store = useWebStore();
  const id = useWebSelector(store, (state) => state.bootstrap?.ownerId ?? "");
  const history = useHistory(id, useWebSelector(store, (state) => conversationRevision(state, id)));
  const result = useSubsessions(useWebSelector(store, (state) => state.subsessionRevision),
    useWebSelector(store, (state) => state.taskGeneration));
  if (!showChat) return <span>{history.status}:{result.tasks[0]?.title}</span>;
  return <MotionProvider><TooltipProvider>
    <Conversation store={store} agent="Tomo" session={session} sessionId={id} ownerConversation history={history} hidden={false} inert={false} />
  </TooltipProvider></MotionProvider>;
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const render = (chat = false) => act(async () => { root.render(<Probe showChat={chat} />); });
const task: WebSubsession = { id: "s1", title: "Task", status: "active", working: true, createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  calls.length = streams.length = 0;
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

it.each([5, 175])("shares the initial history/list read even when the matching SSE snapshot arrives after %i ms", async (delay) => {
  await render();
  await tick(delay);
  act(() => streams[0].snapshot({ ...boot, suggestions: { dm: "new" } }));
  await tick(300);
  expect(reads(messages)).toHaveLength(1);
  expect(reads(messages)[0].signal.aborted).toBe(false);
  expect(reads(list)).toHaveLength(1);
  expect(reads("/sessions")).toHaveLength(0);
  expect(store.getState().suggestions.dm).toBe("new");
});

it.each([{ cursor: "a:2" }, { epoch: "b" }, { resync: true }])("refreshes after a changed snapshot: %o", async (change) => {
  await render();
  act(() => streams[0].snapshot({ ...boot, ...change }));
  await tick(100);
  expect(reads(messages)).toHaveLength(2);
  expect(reads(list)).toHaveLength(2);
});

it("refreshes catalog but not dm for another group; mixed and unscoped invalidations still reach dm", async () => {
  await render();
  const invalidate = (sessionId?: string) => streams[0].update({ type: "invalidate", sessionId });
  act(() => invalidate("g1"));
  await tick(100);
  expect(reads("/sessions")).toHaveLength(1);
  expect(reads(messages)).toHaveLength(1);
  expect(conversationRevision(store.getState(), "g1")).toBe(1);
  act(() => { invalidate("dm"); invalidate("g1"); });
  await tick(100);
  expect(reads(messages)).toHaveLength(2);
  act(() => invalidate());
  await tick(100);
  expect(reads(messages)).toHaveLength(3);
});

it("does not starve a slow list; reconnect rejects late results and still refreshes history", async () => {
  await render();
  const change = () => streams[0].update({ type: "subsessions" });
  act(change); act(change);
  expect(reads(list)).toHaveLength(1);
  await act(async () => reads(list)[0].resolve({ available: true, tasks: [task] }));
  expect(host.textContent).toContain("Task");
  expect(reads(list)).toHaveLength(2);
  await act(async () => resume(6_000));
  expect(reads(list)[1].signal.aborted).toBe(true);
  act(() => streams[1].snapshot(boot));
  await tick(100);
  expect(reads(messages)).toHaveLength(2);
  await act(async () => reads(list)[2].resolve({ available: true, tasks: [{ ...task, title: "new" }] }));
  await act(async () => reads(list)[1].resolve({ available: true, tasks: [{ ...task, title: "obsolete" }] }));
  expect(host.textContent).toContain("new");
});

it("lets detail publish then catches up once, and never publishes a superseded generation", async () => {
  const show = (revision: number, generation = 1) => act(() => root.render(
    <SubsessionView summary={task} revision={revision} generation={generation} onBack={() => {}} />));
  const detail = (brief: string) => ({ ...task, brief, conversation: [], updates: [] });
  show(1); show(2); show(3);
  expect(calls.map((c) => c.path)).toEqual(["/subsessions/s1"]);
  await act(async () => calls[0].resolve(detail("working")));
  expect(host.textContent).toContain("working");
  expect(calls).toHaveLength(2);
  show(4, 2);
  expect(calls[1].signal.aborted).toBe(true);
  await act(async () => calls[2].resolve(detail("current")));
  await act(async () => calls[1].resolve(detail("late")));
  expect(host.textContent).toContain("current");
  expect(host.textContent).not.toContain("late");
});

it("only renders the last scroller item as new reply blocks arrive; existing nodes stay mounted", async () => {
  await render(true);
  await act(async () => reads(messages)[0].resolve({ revision: "r", nextCursor: null,
    messages: Array.from({ length: 12 }, (_, i) => ({ id: "m" + i, channel: "web", role: i % 2 ? "user" : "assistant",
      content: "text " + i, timestamp: 1_700_000_000_000 + i * 1000 })) }));
  const rows = () => [...host.querySelectorAll("[data-slot=message-scroller-item]")];
  const before = rows();
  expect(before).toHaveLength(12);
  for (const id of ["b1", "b2"]) {
    counts.rows = counts.markdown = 0;
    await act(async () => streams[0].update({ type: "block", sessionId: "dm", requestId: "request", id, text: id }));
    expect(counts).toEqual({ rows: 1, markdown: 1 });
    expect(rows().every((element, index) => element === before[index])).toBe(true);
    expect(before.at(-1)?.textContent).toContain(id);
  }
});
