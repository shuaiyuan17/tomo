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
 *
 * Whether two origins are one site takes the Public Suffix List, which this
 * script does not carry: it asks the web process (`ask`, `answer`;
 * src/browser-takeover/same-site.ts), and no answer counts as another site.
 */

/** What the bridge is told when it starts. */
export interface BridgeParams {
  space: string;
  tab: string;
  /** The space's id and the tab's target id when the owner was asked: a space or tab now under those names that is not these is refused. */
  spaceId: string;
  targetId: string;
  /** The tab's origin when the owner was asked: a tab on another site now starts held, showing both. */
  origin: string;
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
/** `v` on what acts on the page: the navigation the owner saw (`BridgeOutput`'s `v`); input meant for an older page is dropped. */
export type BridgeInput =
  | { t: "start" }
  | { t: "shot" }
  | { t: "mouse"; type: "move" | "down" | "up"; x: number; y: number; button: BridgeMouseButton; buttons: number; clickCount: number; modifiers: number; v?: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number; modifiers: number; v?: number }
  | { t: "key"; type: "down" | "up"; key: string; code: string; keyCode: number; text?: string; modifiers: number; location: number; commands?: string[]; v?: number }
  | { t: "text"; text: string; v?: number }
  | { t: "compose"; text: string; start: number; end: number; v?: number }
  | { t: "dialog"; accept: boolean; text?: string; v?: number }
  | { t: "release" }
  | { t: "url" }
  /** Go on after a hold: only the hold shown (its navigation and origin) is lifted, never a later one. */
  | { t: "resume"; v: number; origin: string }
  /** The web process's answer to `ask`; it never comes from the viewer. */
  | { t: "answer"; id: number; same: boolean }
  | { t: "stop" };

/**
 * Why input is held: the main frame went to another site (`origin`), the
 * view moved to a tab the page opened (`tab`), a frame loaded from another
 * site not seen on this one (`frame`), the tab was on another site when the bridge
 * started (`start`, `from`: the origin when asked), or input came for a page
 * the owner had not seen yet (`stale`).
 */
type BridgeHoldReason = "origin" | "tab" | "frame" | "start" | "stale";

interface BridgeFrameMeta { deviceWidth: number; deviceHeight: number; pageScaleFactor?: number; offsetTop?: number; timestamp?: number }
export type BridgeOutput =
  | { t: "ready"; url: string; label: string; v: number }
  | { t: "frame"; seq: number; data: string; meta: BridgeFrameMeta }
  | { t: "url"; url: string; label: string; v: number }
  | { t: "tab"; url: string; label: string; opened: boolean; v: number }
  | { t: "visible"; visible: boolean }
  | { t: "dialog"; kind: string; message: string; defaultPrompt?: string }
  | { t: "dialog-closed" }
  | { t: "hold"; url: string; origin: string; reason: BridgeHoldReason; v: number; from?: string }
  | { t: "resumed"; v: number }
  /** Are these two origins the same site? */
  | { t: "ask"; id: number; from: string; to: string }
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
  /** The origin the owner is working on (it follows the page within its site); a main-frame load on another site holds input until they say go on. */
  origin: string;
  /** Frame origins seen on this site (there at the start, or gone on with): a frame from any other holds input, unless it is the page's own site. */
  frames: Set<string>;
  /** Navigations of the shown tab so far (and tab moves, and holding frame loads): what `v` counts. */
  nav: number;
  /** Input is held until the owner goes on from exactly this: the tab, navigation and origin the hold showed. */
  held?: { targetId: string; v: number; origin: string; reason: BridgeHoldReason; out: BridgeOutput };
  /** Questions put to the web process so far, and the one waiting for its answer. */
  asked: number;
  asking?: { id: number; done(same: boolean): void };
  /** Input and the tab's events, one at a time in order: no input is sent past a navigation not yet looked at. */
  queue: Promise<void>;
  finish(reason: string): void;
}

function bridgeSend(b: BridgeState, value: BridgeOutput): boolean {
  if (!b.client || b.client.destroyed) return false;
  return b.client.write(`${JSON.stringify(value)}\n`);
}

/** A URL's origin ("" when it has none). */
function bridgeOrigin(url: string): string {
  try { const parsed = new URL(url); return parsed.origin === "null" ? `${parsed.protocol}${parsed.pathname}` : parsed.origin; } catch { return ""; }
}

/**
 * Whether `origin` is the site the owner is working on. Asked from within the
 * queue, so nothing reaches the page meanwhile; the answer comes past it
 * (`bridgeServe`).
 */
async function bridgeSameSite(b: BridgeState, origin: string): Promise<boolean> {
  if (origin === b.origin) return true;
  if (!b.client || b.client.destroyed) return false;
  const id = ++b.asked;
  const same = await new Promise<boolean>((resolve) => {
    const timer = b.env.setTimeout(() => resolve(false), 2_000);
    b.asking = { id, done: (answer) => { b.env.clearTimeout(timer); resolve(answer); } };
    bridgeSend(b, { t: "ask", id, from: b.origin, to: origin });
  });
  b.asking = undefined;
  return same;
}

/**
 * Stops input reaching the tab until the owner, shown where it went, says go
 * on (`resume`). Held again (another navigation), the newer hold replaces the
 * one shown, and going on from the old one does nothing.
 */
async function bridgeHold(b: BridgeState, url: string, reason: BridgeHoldReason, from?: string): Promise<void> {
  const origin = bridgeOrigin(url);
  const out: BridgeOutput = { t: "hold", url, origin, reason, v: b.nav, ...(from !== undefined ? { from } : {}) };
  b.held = { targetId: b.current.targetId, v: b.nav, origin, reason, out };
  await bridgeRelease(b);
  bridgeSend(b, out);
}

/** Runs `fn` after everything queued before it (input and the tab's events share the queue). */
function bridgeRun(b: BridgeState, fn: () => Promise<void>): Promise<void> {
  const next = b.queue.then(fn);
  b.queue = next.catch(() => {});
  return next;
}

/** Adds the origin of every frame the shown page has now (frames from another process are not listed: they hold when they load). */
async function bridgeSeedFrames(b: BridgeState): Promise<void> {
  const tree = await b.current.page.cdp("Page.getFrameTree").catch(() => undefined) as { frameTree?: unknown } | undefined;
  const walk = (node: unknown): void => {
    const n = (node ?? {}) as { frame?: { url?: unknown }; childFrames?: unknown[] };
    const url = typeof n.frame?.url === "string" ? n.frame.url : "";
    if (url && !/^about:/.test(url)) b.frames.add(bridgeOrigin(url));
    for (const child of Array.isArray(n.childFrames) ? n.childFrames : []) walk(child);
  };
  walk(tree?.frameTree);
}

/** A frame of the shown page loaded `url` (about:blank and srcdoc inherit their parent's origin). */
async function bridgeFrame(b: BridgeState, url: string): Promise<void> {
  if (!url || /^about:(blank|srcdoc)/.test(url)) return;
  const origin = bridgeOrigin(url);
  if (origin === b.origin || b.frames.has(origin)) return;
  // Shown already: an iframe's target reports the same address more than once.
  if (b.held?.reason === "frame" && b.held.origin === origin) return;
  if (await bridgeSameSite(b, origin)) { b.frames.add(origin); return; }
  b.nav++;
  await bridgeHold(b, url, "frame");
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
  // What the page buffered before it was shown is not news (its address comes from the tab list).
  await b.current.page.cdp("Page.enable").catch(() => {});
  await b.current.page.events().catch(() => []);
  b.nav++;
  bridgeSend(b, { t: "tab", url: tab.url, label: tab.label, opened, v: b.nav });
  await bridgeHold(b, tab.url, "tab");
  if (wasStreaming) { await bridgeCast(b, true).catch(() => {}); await bridgeShot(b); }
}

/** A number from the wire, clamped to [lo, hi]; 0 when it is not a finite number. */
function bridgeNum(v: unknown, lo: number, hi: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0;
}

/** A string from the wire, cut to `max`; "" when it is not a string. */
function bridgeStr(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/** One message from the web process. Anything not in `BridgeInput` is dropped; every number is clamped. */
async function bridgeInput(b: BridgeState, raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object") return;
  const m = raw as Record<string, unknown>;
  const page = b.current.page;
  const modifiers = bridgeNum(m.modifiers, 0, 15);
  if (["mouse", "wheel", "key", "text", "compose", "dialog"].includes(m.t as string) && !await bridgeForShownPage(b, m)) return;
  switch (m.t) {
    case "start": if (!b.streaming) await bridgeCast(b, true); await bridgeShot(b); return;
    case "shot": await bridgeShot(b); return;
    case "mouse": await bridgeMouse(b, page, m, modifiers); return;
    case "wheel":
      await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: bridgeNum(m.x, 0, 100_000), y: bridgeNum(m.y, 0, 100_000),
        deltaX: bridgeNum(m.dx, -10_000, 10_000), deltaY: bridgeNum(m.dy, -10_000, 10_000), modifiers });
      return;
    case "key": await bridgeKey(page, m, modifiers); return;
    case "text": { const text = bridgeStr(m.text, 10_000); if (text) await page.cdp("Input.insertText", { text }); return; }
    case "compose": {
      const text = bridgeStr(m.text, 1_000);
      await page.cdp("Input.imeSetComposition", { text, selectionStart: bridgeNum(m.start, 0, text.length), selectionEnd: bridgeNum(m.end, 0, text.length) });
      return;
    }
    case "dialog":
      await page.cdp("Page.handleJavaScriptDialog", { accept: m.accept === true, ...(typeof m.text === "string" ? { promptText: bridgeStr(m.text, 10_000) } : {}) });
      bridgeSend(b, { t: "dialog-closed" });
      return;
    case "release": await bridgeRelease(b); return;
    case "url": bridgeSend(b, { t: "url", url: b.current.url, label: b.current.label, v: b.nav }); return;
    case "resume": await bridgeResume(b, m); return;
    case "stop": b.finish("stopped"); return;
    default: return;
  }
}

/**
 * Whether input that acts on the page may go to it: nothing is held, and it
 * was meant for the page the owner sees. Input for a page they had not seen
 * yet is dropped and held so they look first; a stray move or scroll is only
 * dropped.
 */
async function bridgeForShownPage(b: BridgeState, m: Record<string, unknown>): Promise<boolean> {
  const move = (m.t === "mouse" && m.type !== "down" && m.type !== "up") || m.t === "wheel";
  // A navigation that already happened counts before this input (a pointer move needs no such care).
  // Waiting for an `ask` gives the page time to go on: look again until a look waited for nothing.
  // A page that keeps asking is not waited out (a stop is queued behind this input): the input is dropped.
  let settled = move;
  for (let looks = 0; !settled && !b.held && looks < 5; looks++) {
    const asked = b.asked;
    await bridgeEvents(b);
    settled = b.asked === asked;
  }
  if (b.held) return false;
  if (settled && m.v === b.nav) return true;
  if (!move) await bridgeHold(b, b.current.url, "stale");
  return false;
}

/** `page`: the one shown when the input arrived. */
async function bridgeMouse(b: BridgeState, page: BridgePage, m: Record<string, unknown>, modifiers: number): Promise<void> {
  const type = m.type === "down" ? "mousePressed" : m.type === "up" ? "mouseReleased" : "mouseMoved";
  const button = ["left", "middle", "right"].includes(m.button as string) ? m.button as string : "none";
  const x = bridgeNum(m.x, 0, 100_000), y = bridgeNum(m.y, 0, 100_000);
  b.lastPointer = { x, y };
  if (type === "mousePressed" && button !== "none") b.pressed.add(button);
  if (type === "mouseReleased") b.pressed.delete(button);
  await page.cdp("Input.dispatchMouseEvent", { type, x, y, button, buttons: bridgeNum(m.buttons, 0, 31), clickCount: bridgeNum(m.clickCount, 0, 3), modifiers });
}

/** `page`: the one shown when the input arrived. */
async function bridgeKey(page: BridgePage, m: Record<string, unknown>, modifiers: number): Promise<void> {
  const text = bridgeStr(m.text, 8);
  const down = m.type !== "up";
  const commands = Array.isArray(m.commands) ? m.commands.filter((c) => ["selectAll", "undo", "redo", "cut", "copy", "paste"].includes(c as string)) : [];
  await page.cdp("Input.dispatchKeyEvent", {
    type: !down ? "keyUp" : text ? "keyDown" : "rawKeyDown",
    key: bridgeStr(m.key, 32), code: bridgeStr(m.code, 32), windowsVirtualKeyCode: bridgeNum(m.keyCode, 0, 255),
    ...(down && text ? { text, unmodifiedText: text } : {}),
    modifiers, location: bridgeNum(m.location, 0, 3),
    ...(down && commands.length ? { commands } : {}),
  });
}

/** Lifts the hold only when `m` names exactly the hold shown: its tab, navigation and origin. */
async function bridgeResume(b: BridgeState, m: Record<string, unknown>): Promise<void> {
  const held = b.held;
  if (!held || m.v !== held.v || held.v !== b.nav || m.origin !== held.origin || held.targetId !== b.current.targetId) return;
  b.held = undefined;
  if (held.reason === "frame") b.frames.add(held.origin);
  else { b.origin = held.origin; b.frames = new Set(); }
  await bridgeSeedFrames(b);
  bridgeSend(b, { t: "resumed", v: b.nav });
}

/** The bound tab's buffered events: frames out (one unacked at a time), page dialogs and visibility. */
async function bridgeEvents(b: BridgeState): Promise<void> {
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
      bridgeSend(b, { t: "dialog", kind: bridgeStr(p.type, 16), message: bridgeStr(p.message, 2_000), ...(typeof p.defaultPrompt === "string" ? { defaultPrompt: bridgeStr(p.defaultPrompt, 2_000) } : {}) });
    } else if (method === "Page.javascriptDialogClosed") {
      bridgeSend(b, { t: "dialog-closed" });
    } else if (method === "Page.frameNavigated") {
      const frame = (p.frame ?? {}) as { parentId?: string; url?: string };
      if (typeof frame.url !== "string") continue;
      if (frame.parentId === undefined) await bridgeNavigated(b, frame.url);
      else await bridgeFrame(b, frame.url);
    } else if (method === "Target.attachedToTarget" || method === "Target.targetInfoChanged") {
      // A frame from another process (another site) is its own target: its loads come only this way.
      const info = (p.targetInfo ?? {}) as { type?: string; url?: string };
      if (info.type === "iframe" && typeof info.url === "string") await bridgeFrame(b, info.url);
    }
  }
}

/** The shown tab's main frame loaded `url`: one more navigation; another site holds input, and so does any load while held. */
async function bridgeNavigated(b: BridgeState, url: string): Promise<void> {
  b.nav++;
  b.current.url = url;
  bridgeSend(b, { t: "url", url, label: b.current.label, v: b.nav });
  const origin = bridgeOrigin(url);
  const elsewhere = !await bridgeSameSite(b, origin);
  // Held already: the newer hold says the page changed again (a frame's hold no longer describes it).
  if (elsewhere || b.held) await bridgeHold(b, url, elsewhere ? "origin" : b.held!.reason === "frame" ? "stale" : b.held!.reason);
  else {
    // Let in on an http page, an http frame is not let in on an https one.
    if (/^https:/.test(origin) && !/^https:/.test(b.origin)) for (const frame of [...b.frames]) if (/^http:/.test(frame)) b.frames.delete(frame);
    b.origin = origin;
  }
}

/** The tab list's address for the shown tab: a change within the page (history.pushState) is shown, one to another origin counts as a navigation. */
async function bridgeUrlSeen(b: BridgeState, url: string): Promise<void> {
  if (url === b.current.url) return;
  if (bridgeOrigin(url) !== bridgeOrigin(b.current.url)) { await bridgeNavigated(b, url); return; }
  b.current.url = url;
  bridgeSend(b, { t: "url", url, label: b.current.label, v: b.nav });
}

/**
 * The space's tabs: a tab the shown tab opened (a popup, a target=_blank
 * link: its opener says so) is followed; any other new tab is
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
    if (!label || !opener || opener !== b.current.targetId) { b.ignored.add(tab.targetId); continue; }
    b.allowed.push({ label, targetId: tab.targetId });
    await bridgeSwitch(b, { label, targetId: tab.targetId, url: tab.url }, true);
  }
  const shown = tabs.find((t) => t.targetId === b.current.targetId);
  if (!shown) {
    const back = [...b.allowed].reverse().find((a) => a.targetId !== b.current.targetId && tabs.some((t) => t.targetId === a.targetId));
    const tab = back && tabs.find((t) => t.targetId === back.targetId);
    if (back && tab) await bridgeSwitch(b, { label: back.label, targetId: back.targetId, url: tab.url }, false);
    else { b.streaming = false; bridgeSend(b, { t: "gone" }); b.finish("gone"); }
  } else await bridgeUrlSeen(b, shown.url);
}

/** Serves the first connection only; its lines go to `bridgeInput` one at a time, in order. */
function bridgeServe(b: BridgeState): import("node:net").Server {
  return b.env.net.createServer((socket) => {
    if (b.served) { socket.destroy(); return; }
    b.served = true;
    b.client = socket;
    let buffer = "";
    // First in the queue: no input goes ahead of it.
    void bridgeRun(b, () => bridgeStartedOn(b));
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
        const answer = value as { t?: unknown; id?: unknown; same?: unknown } | null;
        // The queue is waiting for it, so it cannot wait in the queue.
        if (answer?.t === "answer") { if (b.asking && b.asking.id === answer.id) b.asking.done(answer.same === true); continue; }
        // A click's press and release must not cross, nor input and a navigation.
        void bridgeRun(b, () => bridgeInput(b, value)).catch(() => { bridgeSend(b, { t: "error", code: "input_failed" }); });
      }
    });
    socket.on("drain", () => bridgeAck(b));
    socket.on("close", () => { void bridgeRelease(b).finally(() => b.finish("disconnected")); });
    socket.on("error", () => {});
    bridgeSend(b, { t: "ready", url: b.current.url, label: b.current.label, v: b.nav });
  });
}

/** Moved to another site since the owner was asked: they see from where to where before anything reaches it. */
async function bridgeStartedOn(b: BridgeState): Promise<void> {
  const origin = bridgeOrigin(b.current.url);
  if (await bridgeSameSite(b, origin)) b.origin = origin;
  else await bridgeHold(b, b.current.url, "start", b.origin);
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
    origin: params.origin, frames: new Set(), nav: 0, asked: 0, queue: Promise.resolve(),
    finish: (reason) => finish(reason),
  };
  // Events from before the owner was asked are not news; the frames there now are what the page is.
  await b.current.page.cdp("Page.enable").catch(() => {});
  await b.current.page.events().catch(() => []);
  await bridgeSeedFrames(b);
  const server = bridgeServe(b);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(params.socket, () => resolve()); });
  try { env.fs.chmodSync(params.socket, 0o600); } catch { /* The directory is private already. */ }
  const connectTimer = env.setTimeout(() => { if (!b.served) b.finish("no_viewer"); }, params.connectMs);
  const maxTimer = env.setTimeout(() => b.finish("max_time"), params.maxMs);
  void (async () => {
    let tabsAt = 0;
    while (!b.ended) {
      // Until the web process is there to answer `ask`, the tab's events wait in its buffer.
      if (b.served) try {
        await bridgeRun(b, async () => {
          await bridgeEvents(b);
          if (env.now() - tabsAt >= 1000) { tabsAt = env.now(); await bridgeTabs(b); }
        });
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
const BRIDGE_PARTS = [bridgeSend, bridgeOrigin, bridgeSameSite, bridgeHold, bridgeRun, bridgeSeedFrames, bridgeFrame, bridgeNavigated, bridgeUrlSeen, bridgeAck, bridgeCast, bridgeShot, bridgeRelease, bridgeSwitch, bridgeNum, bridgeStr, bridgeInput, bridgeForShownPage, bridgeMouse, bridgeKey, bridgeResume, bridgeEvents, bridgeTabs, bridgeStartedOn, bridgeServe, bridgeMain];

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
