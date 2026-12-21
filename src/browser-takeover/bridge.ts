/**
 * The bridge: a script ego-browser runs in its embedded Node runtime (ego has
 * no debugging port; `ego-browser nodejs` is the only way to its CDP). It binds
 * one tab of one task space, streams that tab with `Page.startScreencast` and
 * turns a closed set of input messages into `Input.*` calls. It never uses
 * `task.cdp()` (which reaches every tab in the browser) and never accepts a raw
 * CDP command.
 *
 * `bridgeMain` is sent as source (`bridgeScript`), so it must not reference
 * anything outside its own body: everything it needs comes in `env`.
 *
 * Wire format on the unix socket, one JSON object per line. In: `BridgeInput`.
 * Out: `BridgeOutput`. The first connection is the only one ever served; when
 * it closes, or none comes within `connectMs`, or `maxMs` passes, the bridge
 * stops the screencast, removes its socket and returns.
 */

/** What the bridge is told when it starts. */
export interface BridgeParams {
  space: string;
  tab: string;
  /** The space's id and the tab's target id when the owner was asked: a space or tab now under those names that is not these is refused. */
  spaceId: string;
  targetId: string;
  socket: string;
  /** The bridge ends after this long whatever happens. */
  maxMs: number;
  /** How long it waits for its one connection. */
  connectMs: number;
  /** Frames per second at most (frames are acked no faster). */
  fps: number;
  quality: number;
  maxWidth: number;
  maxHeight: number;
}

/** The part of ego's API the bridge uses (a fake implements it in tests). */
interface BridgePage {
  cdp(method: string, params?: Record<string, unknown>): Promise<unknown>;
  events(): Promise<unknown[]>;
}
interface BridgeTab { label?: string; targetId: string; url: string; title?: string; active?: boolean }
interface BridgeSpace {
  spaceId?: unknown;
  page(label: string): BridgePage;
  tabs(): Promise<BridgeTab[]>;
}
interface BridgeEnv {
  listTaskSpaces(): Promise<Array<{ id?: unknown; name: string; ownership: string }>>;
  useTaskSpace(name: string): Promise<BridgeSpace>;
  net: typeof import("node:net");
  fs: { unlinkSync(path: string): void; chmodSync(path: string, mode: number): void };
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  now(): number;
}

type BridgeMouseButton = "none" | "left" | "middle" | "right";
export type BridgeInput =
  | { t: "start" }
  | { t: "shot" }
  | { t: "mouse"; type: "move" | "down" | "up"; x: number; y: number; button: BridgeMouseButton; buttons: number; clickCount: number; modifiers: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number; modifiers: number }
  | { t: "key"; type: "down" | "up"; key: string; code: string; keyCode: number; text?: string; modifiers: number; location: number; commands?: string[] }
  | { t: "text"; text: string }
  | { t: "compose"; text: string; start: number; end: number }
  | { t: "dialog"; accept: boolean; text?: string }
  | { t: "release" }
  | { t: "url" }
  | { t: "resume" }
  | { t: "stop" };

interface BridgeFrameMeta { deviceWidth: number; deviceHeight: number; pageScaleFactor?: number; offsetTop?: number; timestamp?: number }
export type BridgeOutput =
  | { t: "ready"; url: string; label: string }
  | { t: "frame"; seq: number; data: string; meta: BridgeFrameMeta }
  | { t: "url"; url: string; label: string }
  | { t: "tab"; url: string; label: string; opened: boolean }
  | { t: "visible"; visible: boolean }
  | { t: "dialog"; kind: string; message: string; defaultPrompt?: string }
  | { t: "dialog-closed" }
  | { t: "hold"; url: string; reason: "origin" | "tab" }
  | { t: "resumed" }
  | { t: "gone" }
  | { t: "stopped"; url: string; label: string; reason: string }
  | { t: "error"; code: string };

/** The bridge's state, shared by its parts (each part is sent as source too: see `bridgeScript`). */
interface BridgeState {
  params: BridgeParams;
  env: BridgeEnv;
  task: BridgeSpace;
  /** Tabs seen and not followed (present when it started, or not opened by a shown tab). */
  ignored: Set<string>;
  /** The bound tab and any opened while it runs, in order. */
  allowed: Array<{ label: string; targetId: string }>;
  current: { label: string; targetId: string; page: BridgePage; url: string };
  client?: import("node:net").Socket;
  served: boolean;
  streaming: boolean;
  ended: boolean;
  endReason: string;
  seq: number;
  lastFrameAt: number;
  pendingAck?: string | number;
  ackTimer?: ReturnType<typeof setTimeout>;
  /** Mouse buttons pressed through the bridge, released if the viewer goes. */
  pressed: Set<string>;
  lastPointer: { x: number; y: number };
  /** The origin the owner is working on; a main-frame load elsewhere holds input until they say go on. */
  origin: string;
  /** Input is held (another origin, another tab) until `resume`. */
  held: boolean;
  finish(reason: string): void;
}

function bridgeSend(b: BridgeState, value: BridgeOutput): boolean {
  if (!b.client || b.client.destroyed) return false;
  return b.client.write(`${JSON.stringify(value)}\n`);
}

/** A URL's origin ("" when it has none): what a navigation is judged by. */
function bridgeOrigin(url: string): string {
  try { const parsed = new URL(url); return parsed.origin === "null" ? `${parsed.protocol}${parsed.pathname}` : parsed.origin; } catch { return ""; }
}

/** Stops input reaching the tab until the owner, shown where it went, says go on (`resume`). */
async function bridgeHold(b: BridgeState, url: string, reason: "origin" | "tab"): Promise<void> {
  if (b.held) return;
  b.held = true;
  await bridgeRelease(b);
  bridgeSend(b, { t: "hold", url, reason });
}

/** Acks the frame in hand once the frame interval has passed (Chrome sends the next only after an ack). */
function bridgeAck(b: BridgeState): void {
  if (b.pendingAck === undefined || !b.streaming) return;
  const wait = Math.max(0, b.lastFrameAt + 1000 / b.params.fps - b.env.now());
  b.env.clearTimeout(b.ackTimer);
  b.ackTimer = b.env.setTimeout(() => {
    const id = b.pendingAck;
    b.pendingAck = undefined;
    if (id !== undefined && b.streaming) void b.current.page.cdp("Page.screencastFrameAck", { sessionId: id }).catch(() => {});
  }, wait);
}

async function bridgeCast(b: BridgeState, on: boolean): Promise<void> {
  const page = b.current.page;
  if (on) {
    await page.cdp("Page.bringToFront").catch(() => {});
    await page.cdp("Page.startScreencast", { format: "jpeg", quality: b.params.quality, maxWidth: b.params.maxWidth, maxHeight: b.params.maxHeight, everyNthFrame: 1 });
    b.streaming = true;
    return;
  }
  if (!b.streaming) return;
  b.streaming = false;
  b.pendingAck = undefined;
  b.env.clearTimeout(b.ackTimer);
  await page.cdp("Page.stopScreencast").catch(() => {});
}

/** A still page sends no frames: a screenshot stands in for one. */
async function bridgeShot(b: BridgeState): Promise<void> {
  const page = b.current.page;
  const metrics = await page.cdp("Page.getLayoutMetrics").catch(() => undefined) as { cssVisualViewport?: { clientWidth: number; clientHeight: number } } | undefined;
  const view = metrics?.cssVisualViewport;
  const result = await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: b.params.quality }).catch(() => undefined) as { data?: string } | undefined;
  if (result?.data && view) bridgeSend(b, { t: "frame", seq: ++b.seq, data: result.data, meta: { deviceWidth: view.clientWidth, deviceHeight: view.clientHeight } });
}

async function bridgeRelease(b: BridgeState): Promise<void> {
  for (const button of [...b.pressed]) {
    b.pressed.delete(button);
    await b.current.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.lastPointer.x, y: b.lastPointer.y, button, clickCount: 1 }).catch(() => {});
  }
}

async function bridgeSwitch(b: BridgeState, tab: { label: string; targetId: string; url: string }, opened: boolean): Promise<void> {
  const wasStreaming = b.streaming;
  await bridgeRelease(b);
  await bridgeCast(b, false);
  b.current = { label: tab.label, targetId: tab.targetId, page: b.task.page(tab.label), url: tab.url };
  bridgeSend(b, { t: "tab", url: tab.url, label: tab.label, opened });
  await bridgeHold(b, tab.url, "tab");
  if (wasStreaming) { await bridgeCast(b, true).catch(() => {}); await bridgeShot(b); }
}

/** One message from the web process. Anything not in `BridgeInput` is dropped; every number is clamped. */
async function bridgeInput(b: BridgeState, raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object") return;
  const m = raw as Record<string, unknown>;
  const page = b.current.page;
  const num = (v: unknown, lo: number, hi: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0);
  const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
  const modifiers = num(m.modifiers, 0, 15);
  if (b.held && ["mouse", "wheel", "key", "text", "compose", "dialog"].includes(m.t as string)) return;
  switch (m.t) {
    case "start": if (!b.streaming) await bridgeCast(b, true); await bridgeShot(b); return;
    case "shot": await bridgeShot(b); return;
    case "mouse": {
      const type = m.type === "down" ? "mousePressed" : m.type === "up" ? "mouseReleased" : "mouseMoved";
      const button = ["left", "middle", "right"].includes(m.button as string) ? m.button as string : "none";
      const x = num(m.x, 0, 100_000), y = num(m.y, 0, 100_000);
      b.lastPointer = { x, y };
      if (type === "mousePressed" && button !== "none") b.pressed.add(button);
      if (type === "mouseReleased") b.pressed.delete(button);
      await page.cdp("Input.dispatchMouseEvent", { type, x, y, button, buttons: num(m.buttons, 0, 31), clickCount: num(m.clickCount, 0, 3), modifiers });
      return;
    }
    case "wheel":
      await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: num(m.x, 0, 100_000), y: num(m.y, 0, 100_000),
        deltaX: num(m.dx, -10_000, 10_000), deltaY: num(m.dy, -10_000, 10_000), modifiers });
      return;
    case "key": {
      const text = str(m.text, 8);
      const down = m.type !== "up";
      const commands = Array.isArray(m.commands) ? m.commands.filter((c) => ["selectAll", "undo", "redo", "cut", "copy", "paste"].includes(c as string)) : [];
      await page.cdp("Input.dispatchKeyEvent", {
        type: !down ? "keyUp" : text ? "keyDown" : "rawKeyDown",
        key: str(m.key, 32), code: str(m.code, 32), windowsVirtualKeyCode: num(m.keyCode, 0, 255),
        ...(down && text ? { text, unmodifiedText: text } : {}),
        modifiers, location: num(m.location, 0, 3),
        ...(down && commands.length ? { commands } : {}),
      });
      return;
    }
    case "text": { const text = str(m.text, 10_000); if (text) await page.cdp("Input.insertText", { text }); return; }
    case "compose": {
      const text = str(m.text, 1_000);
      await page.cdp("Input.imeSetComposition", { text, selectionStart: num(m.start, 0, text.length), selectionEnd: num(m.end, 0, text.length) });
      return;
    }
    case "dialog":
      await page.cdp("Page.handleJavaScriptDialog", { accept: m.accept === true, ...(typeof m.text === "string" ? { promptText: str(m.text, 10_000) } : {}) });
      bridgeSend(b, { t: "dialog-closed" });
      return;
    case "release": await bridgeRelease(b); return;
    case "url": bridgeSend(b, { t: "url", url: b.current.url, label: b.current.label }); return;
    case "resume": b.held = false; b.origin = bridgeOrigin(b.current.url); bridgeSend(b, { t: "resumed" }); return;
    case "stop": b.finish("stopped"); return;
    default: return;
  }
}

/** The bound tab's buffered events: frames out (one unacked at a time), page dialogs and visibility. */
async function bridgeEvents(b: BridgeState): Promise<void> {
  const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
  for (const raw of await b.current.page.events()) {
    const e = raw as { method?: string; name?: string; params?: Record<string, unknown> };
    const method = e.method ?? e.name;
    const p = e.params ?? {};
    if (method === "Page.screencastFrame") {
      if (!b.streaming) continue;
      const meta = (p.metadata ?? {}) as BridgeFrameMeta;
      b.lastFrameAt = b.env.now();
      b.pendingAck = p.sessionId as string | number;
      // A viewer that has not drained the last frame skips this one; the ack waits for the drain.
      if (bridgeSend(b, { t: "frame", seq: ++b.seq, data: String(p.data ?? ""), meta: { deviceWidth: meta.deviceWidth, deviceHeight: meta.deviceHeight, pageScaleFactor: meta.pageScaleFactor, offsetTop: meta.offsetTop, timestamp: meta.timestamp } })) bridgeAck(b);
    } else if (method === "Page.screencastVisibilityChanged") {
      bridgeSend(b, { t: "visible", visible: p.visible === true });
    } else if (method === "Page.javascriptDialogOpening") {
      bridgeSend(b, { t: "dialog", kind: str(p.type, 16), message: str(p.message, 2_000), ...(typeof p.defaultPrompt === "string" ? { defaultPrompt: str(p.defaultPrompt, 2_000) } : {}) });
    } else if (method === "Page.javascriptDialogClosed") {
      bridgeSend(b, { t: "dialog-closed" });
    } else if (method === "Page.frameNavigated") {
      const frame = (p.frame ?? {}) as { parentId?: string; url?: string };
      if (frame.parentId === undefined && typeof frame.url === "string") await bridgeNavigated(b, frame.url);
    }
  }
}

/** The shown tab's main frame is at `url` now: another origin holds input. */
async function bridgeNavigated(b: BridgeState, url: string): Promise<void> {
  if (url === b.current.url) return;
  b.current.url = url;
  bridgeSend(b, { t: "url", url, label: b.current.label });
  if (bridgeOrigin(url) !== b.origin) await bridgeHold(b, url, "origin");
}

/**
 * The space's tabs: a tab one of the shown tabs opened (a popup, a
 * target=_blank link: its opener says so) is followed; any other new tab is
 * never shown. When the shown one closes, the last still open is shown again;
 * with none left the bridge ends. Moving to another tab holds input.
 */
async function bridgeTabs(b: BridgeState): Promise<void> {
  const tabs = await b.task.tabs();
  for (const tab of tabs) {
    if (b.ignored.has(tab.targetId) || b.allowed.some((a) => a.targetId === tab.targetId)) continue;
    const label = tab.label;
    const info = label ? await b.task.page(label).cdp("Target.getTargetInfo").catch(() => undefined) as { targetInfo?: { openerId?: string } } | undefined : undefined;
    const opener = info?.targetInfo?.openerId;
    if (!label || !opener || !b.allowed.some((a) => a.targetId === opener)) { b.ignored.add(tab.targetId); continue; }
    b.allowed.push({ label, targetId: tab.targetId });
    await bridgeSwitch(b, { label, targetId: tab.targetId, url: tab.url }, true);
  }
  const shown = tabs.find((t) => t.targetId === b.current.targetId);
  if (!shown) {
    const back = [...b.allowed].reverse().find((a) => a.targetId !== b.current.targetId && tabs.some((t) => t.targetId === a.targetId));
    const tab = back && tabs.find((t) => t.targetId === back.targetId);
    if (back && tab) await bridgeSwitch(b, { label: back.label, targetId: back.targetId, url: tab.url }, false);
    else { b.streaming = false; bridgeSend(b, { t: "gone" }); b.finish("gone"); }
  } else await bridgeNavigated(b, shown.url);
}

/** Serves the first connection only; its lines go to `bridgeInput` one at a time, in order. */
function bridgeServe(b: BridgeState): import("node:net").Server {
  return b.env.net.createServer((socket) => {
    if (b.served) { socket.destroy(); return; }
    b.served = true;
    b.client = socket;
    let buffer = "";
    let chain = Promise.resolve();
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 256 * 1024) { b.finish("protocol"); return; }
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let value: unknown;
        try { value = JSON.parse(line); } catch { continue; }
        // A click's press and release must not cross.
        chain = chain.then(() => bridgeInput(b, value)).catch(() => { bridgeSend(b, { t: "error", code: "input_failed" }); });
      }
    });
    socket.on("drain", () => bridgeAck(b));
    socket.on("close", () => { void bridgeRelease(b).finally(() => b.finish("disconnected")); });
    socket.on("error", () => {});
    bridgeSend(b, { t: "ready", url: b.current.url, label: b.current.label });
  });
}

async function bridgeMain(params: BridgeParams, env: BridgeEnv): Promise<string> {
  // The space and tab the owner agreed to, and no other now under those names.
  const named = (await env.listTaskSpaces()).filter((s) => s.name === params.space);
  const entry = named.find((s) => String(s.id) === params.spaceId);
  if (!entry || named.length !== 1) throw new Error("target_changed");
  // Only a space the agent operates: never the owner's own windows, nor one handed to them.
  if (entry.ownership !== "agent") throw new Error("that space is not under the agent's control");
  const task = await env.useTaskSpace(params.space);
  if (task.spaceId !== undefined && String(task.spaceId) !== params.spaceId) throw new Error("target_changed");
  const tabs = await task.tabs();
  const first = tabs.find((t) => t.label === params.tab);
  if (!first || !first.label || first.targetId !== params.targetId) throw new Error("target_changed");
  let finish: (reason: string) => void = () => {};
  const done = new Promise<void>((resolve) => { finish = (reason) => { if (!b.ended) { b.ended = true; b.endReason = reason; } resolve(); }; });
  const b: BridgeState = {
    params, env, task, ignored: new Set(tabs.filter((t) => t.targetId !== first.targetId).map((t) => t.targetId)), allowed: [{ label: first.label, targetId: first.targetId }],
    current: { label: first.label, targetId: first.targetId, page: task.page(first.label), url: first.url },
    served: false, streaming: false, ended: false, endReason: "stopped", seq: 0, lastFrameAt: 0, pressed: new Set(), lastPointer: { x: 0, y: 0 },
    origin: bridgeOrigin(first.url), held: false,
    finish: (reason) => finish(reason),
  };
  const server = bridgeServe(b);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(params.socket, () => resolve()); });
  try { env.fs.chmodSync(params.socket, 0o600); } catch { /* The directory is private already. */ }
  const connectTimer = env.setTimeout(() => { if (!b.served) b.finish("no_viewer"); }, params.connectMs);
  const maxTimer = env.setTimeout(() => b.finish("max_time"), params.maxMs);
  void (async () => {
    let tabsAt = 0;
    while (!b.ended) {
      try {
        await bridgeEvents(b);
        if (env.now() - tabsAt >= 1000) { tabsAt = env.now(); await bridgeTabs(b); }
      } catch { /* A failed poll is tried again on the next tick. */ }
      await new Promise((resolve) => env.setTimeout(resolve, 25));
    }
  })();
  await done;
  env.clearTimeout(connectTimer);
  env.clearTimeout(maxTimer);
  await bridgeRelease(b);
  await bridgeCast(b, false);
  bridgeSend(b, { t: "stopped", url: b.current.url, label: b.current.label, reason: b.endReason });
  await new Promise<void>((resolve) => { if (b.client && !b.client.destroyed) b.client.end(() => resolve()); else resolve(); env.setTimeout(resolve, 500); });
  b.client?.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try { env.fs.unlinkSync(params.socket); } catch { /* Gone already. */ }
  return b.endReason;
}

/** Every part of the bridge, sent as source; none may reference anything but its arguments and these. */
const BRIDGE_PARTS = [bridgeSend, bridgeOrigin, bridgeHold, bridgeNavigated, bridgeAck, bridgeCast, bridgeShot, bridgeRelease, bridgeSwitch, bridgeInput, bridgeEvents, bridgeTabs, bridgeServe, bridgeMain];

/** The text piped to `ego-browser nodejs`: the bridge with its parameters baked in (ego's runtime has no env of ours). */
export function bridgeScript(params: BridgeParams): string {
  return [
    // esbuild (tsx, vitest) wraps inner functions in a `__name` helper that would not exist in ego's runtime.
    "const __name = (fn) => fn;",
    ...BRIDGE_PARTS.map((part) => part.toString()),
    'const __net = await import("node:net");',
    'const __fs = await import("node:fs");',
    "let __reason;",
    // The marker line is how the web process learns why it did not start (target_changed).
    `try { __reason = await bridgeMain(${JSON.stringify(params)}, { listTaskSpaces, useTaskSpace, net: __net, fs: __fs, setTimeout, clearTimeout, now: () => Date.now() }); }`,
    'catch (error) { console.log("BRIDGE_ERROR " + String(error?.message ?? error)); throw error; }',
    "console.log(\"bridge ended:\", __reason);",
  ].join("\n");
}
