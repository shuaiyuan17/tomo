import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CornerDownLeft, Delete, Minimize2 } from "lucide-react";
import type { WebTakeoverEvent, WebTakeoverInputEvent } from "../../src/web/takeover-protocol.js";
import { ApiError, type WebBootstrap } from "./api.js";
import { useAgentName } from "./agent-name.js";
import { finishTakeover, InputQueue, inputSender, keyInput, modifierBits, MOUSE_BUTTONS, pagePoint, readTakeover, takeoverTicket } from "./takeover-stream.js";
import { openTakeover, type OpenTakeover } from "./takeover-open.js";
import { takeover as enTakeover } from "./i18n/catalogs/en/takeover.js";
import { takeover as zhTakeover } from "./i18n/catalogs/zh-Hans/takeover.js";
import { registerNamespace, useTranslation } from "./i18n/index.js";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

registerNamespace("takeover", enTakeover, zhTakeover);

// i18n-dynamic: takeover:ended.*
// i18n-dynamic: takeover:dialog.*
// i18n-dynamic: takeover:error.*
// i18n-dynamic: takeover:hold.*

type Status = "connecting" | "live" | "reconnecting" | "ended";
type Ended = "done" | "expired" | "closed" | "replaced";
type Frame = { src: string; width: number; height: number };
type Dialog = Extract<WebTakeoverEvent, { type: "dialog" }>;
type Hold = Extract<WebTakeoverEvent, { type: "hold" }>;
type Send = (event: WebTakeoverInputEvent) => void;
type At = (clientX: number, clientY: number) => { x: number; y: number } | undefined;
type Zoom = { scale: number; x: number; y: number };
const RECONNECT_MS = [500, 1_000, 2_000, 4_000];
/** Two fingers that land within this of each other are a gesture, never a press. */
const TOUCH_PRESS_DELAY_MS = 90;
const MAX_ZOOM = 4;
const NO_ZOOM: Zoom = { scale: 1, x: 0, y: 0 };
const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const gone = (err: unknown) => err instanceof ApiError && (err.code === "takeover_closed" || err.status === 404);

/** The stream, reopened with a fresh ticket when it drops, and what it says. */
function useTakeoverStream(open: OpenTakeover, refresh: () => Promise<WebBootstrap>, boot: RefObject<WebBootstrap | undefined>) {
  const [status, setStatus] = useState<Status>("connecting");
  const [frame, setFrame] = useState<Frame>();
  const [page, setPage] = useState<{ url: string; label: string }>();
  /** The label of a tab the page opened, shown as a notice. */
  const [newTab, setNewTab] = useState<string>();
  const [hidden, setHidden] = useState(false);
  const [dialog, setDialog] = useState<Dialog>();
  const [hold, setHold] = useState<Hold>();
  const [ended, setEnded] = useState<Ended>();
  const viewer = useRef<string | undefined>(undefined);
  /** The newest page `v` shown: what input is meant for (the bridge drops input for an older page). */
  const nav = useRef(0);
  const frameSize = useRef<{ width: number; height: number } | undefined>(undefined);
  const end = useCallback((why: Ended) => { viewer.current = undefined; setEnded(why); setStatus("ended"); }, []);
  const id = open.id;

  useEffect(() => {
    const controller = new AbortController();
    let ticket = open.ticket.token;
    let stop = false;
    const onEvent = (event: WebTakeoverEvent) => {
      switch (event.type) {
        case "viewer": viewer.current = event.viewer; setStatus("live"); return;
        case "frame":
          frameSize.current = { width: event.width, height: event.height };
          setFrame({ src: `data:image/jpeg;base64,${event.jpeg}`, width: event.width, height: event.height });
          return;
        case "page": nav.current = Math.max(nav.current, event.v); setPage({ url: event.url, label: event.label }); if (event.opened) setNewTab(event.label); return;
        case "visible": setHidden(!event.visible); return;
        case "dialog": setDialog(event); return;
        case "dialog-closed": setDialog(undefined); return;
        case "hold": nav.current = Math.max(nav.current, event.v); setHold(event); return;
        case "resumed": nav.current = Math.max(nav.current, event.v); setHold(undefined); return;
        case "ended": stop = true; end(event.reason === "finished" ? "done" : "expired"); return;
        case "replaced": stop = true; end("replaced"); return;
      }
    };
    void (async () => {
      for (let attempt = 0; !stop && !controller.signal.aborted; attempt++) {
        try { await readTakeover(id, ticket, controller.signal, onEvent); }
        catch (err) { if (controller.signal.aborted) return; if (gone(err)) { end("closed"); return; } }
        if (stop || controller.signal.aborted) return;
        viewer.current = undefined;
        setStatus("reconnecting");
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS[Math.min(attempt, RECONNECT_MS.length - 1)]));
        const current = boot.current;
        if (!current || controller.signal.aborted) continue;
        try { ticket = (await takeoverTicket(id, current, refresh)).token; }
        catch (err) { if (gone(err)) { end("closed"); return; } }
      }
    })();
    return () => { controller.abort(); };
  }, [id, open.ticket.token, refresh, boot, end]);

  return { status, frame, page, newTab, hidden, dialog, setDialog, hold, ended, end, viewer, nav, frameSize };
}

/**
 * Pointer on the picture. A mouse as it is. Touch: a tap is a click, one finger
 * drags, two fingers scroll the page, or (pinched) zoom the picture here only,
 * and while zoomed they move it.
 */
function usePointer({ live, send, at, zoom, setZoom, picture, frameSize, focusKeys }: {
  live: boolean; send: Send; at: At; zoom: Zoom; setZoom: (update: (z: Zoom) => Zoom) => void;
  picture: RefObject<HTMLImageElement | null>; frameSize: RefObject<{ width: number; height: number } | undefined>; focusKeys: () => void;
}) {
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const press = useRef<{ pointerId: number; timer?: ReturnType<typeof setTimeout>; down: boolean; x: number; y: number } | null>(null);
  const gesture = useRef<{ mid: { x: number; y: number }; distance: number } | null>(null);
  const mouse = (type: "move" | "down" | "up", x: number, y: number, button: "none" | "left" | "middle" | "right", buttons: number, extra: { detail?: number; modifiers?: number } = {}) => {
    const point = at(x, y);
    if (point) send({ t: "mouse", type, ...point, button, buttons, clickCount: type === "move" ? 0 : Math.min(3, Math.max(1, extra.detail || 1)), modifiers: extra.modifiers ?? 0 });
  };
  const twoFingers = () => {
    const [a, b] = [...touches.current.values()];
    return a && b ? { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) } : null;
  };
  const touchDown = (e: ReactPointerEvent<HTMLImageElement>) => {
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.current.size === 1) {
      const held = { pointerId: e.pointerId, down: false, x: e.clientX, y: e.clientY, timer: undefined as ReturnType<typeof setTimeout> | undefined };
      held.timer = setTimeout(() => {
        if (press.current !== held) return;
        held.down = true;
        mouse("move", held.x, held.y, "none", 0);
        mouse("down", held.x, held.y, "left", 1);
      }, TOUCH_PRESS_DELAY_MS);
      press.current = held;
    } else if (touches.current.size === 2) {
      const held = press.current;
      if (held) { clearTimeout(held.timer); if (held.down) mouse("up", held.x, held.y, "left", 0); press.current = null; }
      gesture.current = twoFingers();
    }
  };
  const touchMove = (e: ReactPointerEvent<HTMLImageElement>) => {
    if (!touches.current.has(e.pointerId)) return;
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const held = press.current;
    if (held && held.pointerId === e.pointerId) { held.x = e.clientX; held.y = e.clientY; if (held.down) mouse("move", e.clientX, e.clientY, "left", 1); return; }
    const now = twoFingers(), before = gesture.current;
    if (!now || !before) return;
    gesture.current = now;
    const ratio = before.distance > 0 ? now.distance / before.distance : 1;
    const dx = now.mid.x - before.mid.x, dy = now.mid.y - before.mid.y;
    if (Math.abs(ratio - 1) > 0.015) setZoom((z) => { const scale = Math.min(MAX_ZOOM, Math.max(1, z.scale * ratio)); return scale === 1 ? NO_ZOOM : { ...z, scale }; });
    else if (zoom.scale > 1) setZoom((z) => ({ ...z, x: z.x + dx, y: z.y + dy }));
    else {
      const point = at(now.mid.x, now.mid.y), box = picture.current?.getBoundingClientRect(), size = frameSize.current;
      if (point && box && size) send({ t: "wheel", ...point, dx: clamp(-dx * size.width / box.width, 10_000), dy: clamp(-dy * size.height / box.height, 10_000), modifiers: 0 });
    }
  };
  const touchUp = (e: ReactPointerEvent<HTMLImageElement>) => {
    touches.current.delete(e.pointerId);
    const held = press.current;
    if (held && held.pointerId === e.pointerId) {
      clearTimeout(held.timer);
      press.current = null;
      // A tap shorter than the press delay: press and let go at once.
      if (!held.down) { mouse("move", e.clientX, e.clientY, "none", 0); mouse("down", e.clientX, e.clientY, "left", 1); }
      mouse("up", e.clientX, e.clientY, "left", 0);
    }
    if (touches.current.size < 2) gesture.current = null;
  };
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLImageElement>) => {
      if (!live) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      if (e.pointerType === "touch") { touchDown(e); return; }
      focusKeys();
      mouse("move", e.clientX, e.clientY, "none", 0, { modifiers: modifierBits(e) });
      mouse("down", e.clientX, e.clientY, MOUSE_BUTTONS[e.button] ?? "left", e.buttons, { detail: e.detail, modifiers: modifierBits(e) });
    },
    onPointerMove: (e: ReactPointerEvent<HTMLImageElement>) => {
      if (!live) return;
      if (e.pointerType === "touch") { touchMove(e); return; }
      mouse("move", e.clientX, e.clientY, e.buttons & 1 ? "left" : e.buttons & 2 ? "right" : e.buttons & 4 ? "middle" : "none", e.buttons, { modifiers: modifierBits(e) });
    },
    onPointerUp: (e: ReactPointerEvent<HTMLImageElement>) => {
      if (!live) return;
      if (e.pointerType === "touch") { touchUp(e); return; }
      mouse("up", e.clientX, e.clientY, MOUSE_BUTTONS[e.button] ?? "left", e.buttons, { detail: e.detail, modifiers: modifierBits(e) });
    },
    onPointerCancel: (e: ReactPointerEvent<HTMLImageElement>) => {
      touches.current.delete(e.pointerId);
      if (press.current?.pointerId === e.pointerId) { clearTimeout(press.current.timer); press.current = null; }
      if (touches.current.size < 2) gesture.current = null;
      send({ t: "release" });
    },
  };
}

/** Holds the focus for keys: a hidden field, so input methods (composition) and paste work as they do anywhere. */
function KeyCatcher({ field, live, send }: { field: RefObject<HTMLTextAreaElement | null>; live: boolean; send: Send }) {
  const { t } = useTranslation("takeover");
  const composing = useRef(false);
  const onKey = (type: "down" | "up") => (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!live) return;
    const event = keyInput(type, { key: e.key, code: e.code, keyCode: e.keyCode, location: e.location, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
      isComposing: e.nativeEvent.isComposing || composing.current }, isMac());
    if (!event) return;
    e.preventDefault();
    send(event);
  };
  return <textarea ref={field} aria-label={t("type.label")} data-testid="takeover-keys" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
    className="absolute top-0 left-0 size-px resize-none opacity-0"
    onKeyDown={onKey("down")} onKeyUp={onKey("up")}
    onCompositionStart={() => { composing.current = true; }}
    onCompositionUpdate={(e) => { const text = e.data ?? ""; send({ t: "compose", text, start: text.length, end: text.length }); }}
    onCompositionEnd={(e) => { composing.current = false; const text = e.data ?? ""; if (text) send({ t: "text", text }); e.currentTarget.value = ""; }}
    onPaste={(e) => { e.preventDefault(); const text = e.clipboardData.getData("text/plain"); if (text) send({ t: "text", text: text.slice(0, 10_000) }); }}
    onInput={(e) => { const value = e.currentTarget; if (!composing.current && value.value) { send({ t: "text", text: value.value }); value.value = ""; } }} />;
}

/** A touch screen's typing: compose the words here, then send them whole. */
function TypeBar({ send }: { send: Send }) {
  const { t } = useTranslation("takeover");
  const [typed, setTyped] = useState("");
  const tapKey = (key: "Enter" | "Backspace") => {
    const keyCode = key === "Enter" ? 13 : 8;
    send({ t: "key", type: "down", key, code: key, keyCode, modifiers: 0, location: 0, ...(key === "Enter" ? { text: "\r" } : {}) });
    send({ t: "key", type: "up", key, code: key, keyCode, modifiers: 0, location: 0 });
  };
  return <form className="flex shrink-0 items-center gap-1.5 border-t px-2 py-2" onSubmit={(e) => { e.preventDefault(); if (typed) { send({ t: "text", text: typed }); setTyped(""); } }}>
    <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t("type.label")} placeholder={t("type.placeholder")} data-testid="takeover-type"
      autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} className="h-9 min-w-0 flex-1 rounded-lg border bg-background px-2.5 text-[16px]" />
    <Button type="submit" size="sm" className="h-9 rounded-lg" disabled={!typed}>{t("type.send")}</Button>
    <Button type="button" size="icon" variant="ghost" className="size-9 rounded-lg" aria-label={t("type.backspace")} onClick={() => tapKey("Backspace")}><Delete className="size-4" /></Button>
    <Button type="button" size="icon" variant="ghost" className="size-9 rounded-lg" aria-label={t("type.enter")} onClick={() => tapKey("Enter")}><CornerDownLeft className="size-4" /></Button>
  </form>;
}

/** Input is held (another site, a tab the page opened, a frame from elsewhere, a page changed since asked or since the owner last saw it). Nothing reaches it until the owner goes on from this hold. */
function HoldDialog({ hold, resume }: { hold: Hold; resume: () => void }) {
  const { t } = useTranslation("takeover");
  return <div className="absolute inset-x-0 top-6 mx-auto w-[min(440px,calc(100%-2rem))] rounded-2xl border bg-card px-4 py-3 shadow-lg" role="alertdialog" aria-label={t(`hold.${hold.reason}`, { from: hold.from ?? "" })} data-testid="takeover-hold">
    <p className="m-0 text-[12px] font-medium text-muted-foreground">{t(`hold.${hold.reason}`, { from: hold.from ?? "" })}</p>
    <p className="m-0 mt-1 font-mono text-[12.5px] [overflow-wrap:anywhere]">{hold.url}</p>
    <p className="m-0 mt-1 text-[12px] text-muted-foreground">{t("hold.ask")}</p>
    <div className="mt-3 flex justify-end">
      <Button type="button" size="sm" className="h-8 rounded-lg" onClick={resume}>{t("hold.go")}</Button>
    </div>
  </div>;
}

/** A JavaScript dialog the page opened, answered here (it is not in the picture). */
function PageDialog({ dialog, answer }: { dialog: Dialog; answer: (accept: boolean, text?: string) => void }) {
  const { t } = useTranslation("takeover");
  const [prompt, setPrompt] = useState(dialog.defaultPrompt ?? "");
  const kind = dialog.kind === "confirm" || dialog.kind === "prompt" || dialog.kind === "beforeunload" ? dialog.kind : "alert";
  return <div className="absolute inset-x-0 top-6 mx-auto w-[min(420px,calc(100%-2rem))] rounded-2xl border bg-card px-4 py-3 shadow-lg" role="alertdialog" aria-label={t(`dialog.${kind}`)}>
    <p className="m-0 text-[12px] font-medium text-muted-foreground">{t(`dialog.${kind}`)}</p>
    <p className="m-0 mt-1 text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">{dialog.message}</p>
    {kind === "prompt" && <input value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label={t("dialog.answer")} className="mt-2 h-8 w-full rounded-lg border bg-background px-2 text-[13px]" />}
    <div className="mt-3 flex justify-end gap-2">
      {kind !== "alert" && <Button type="button" size="sm" variant="ghost" className="h-8 rounded-lg" onClick={() => answer(false)}>{t("dialog.cancel")}</Button>}
      <Button type="button" size="sm" className="h-8 rounded-lg" onClick={() => answer(true, kind === "prompt" ? prompt : undefined)}>{t("dialog.ok")}</Button>
    </div>
  </div>;
}

/**
 * The one tab an agent asked the owner to operate, full screen: its live
 * picture, the owner's pointer, keys, text and scrolling sent to it, the
 * address on top, and two ways out: give it back, or say it can't be done.
 */
export function TakeoverViewer({ open, bootstrap, refresh, touch, closed }: {
  open: OpenTakeover; bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap>;
  /** A coarse pointer: the bottom text field and the touch gestures. */ touch: boolean;
  /** The daemon no longer lists this takeover. */ closed: boolean;
}) {
  const { t } = useTranslation("takeover");
  const agent = useAgentName();
  const boot = useRef(bootstrap);
  boot.current = bootstrap;
  const stream = useTakeoverStream(open, refresh, boot);
  const { status, frame, page, newTab, hidden, dialog, hold, ended, viewer, nav, frameSize } = stream;
  const [error, setError] = useState<"input" | "finish">();
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState<Zoom>(NO_ZOOM);
  const picture = useRef<HTMLImageElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const id = open.id;
  const live = status === "live" && !dialog && !hold;

  const [queue] = useState(() => new InputQueue(inputSender(id, () => viewer.current, () => boot.current, refresh), (err) => {
    if (!(err instanceof ApiError && (err.code === "takeover_closed" || err.code === "takeover_viewer"))) setError("input");
  }));
  const send = useCallback<Send>((event) => { if (viewer.current) queue.push(event, nav.current); }, [queue, viewer, nav]);
  const at = useCallback<At>((x, y) => {
    const box = picture.current?.getBoundingClientRect(), size = frameSize.current;
    return box && size ? pagePoint(x, y, box, size) : undefined;
  }, [frameSize]);
  const focusKeys = () => keys.current?.focus({ preventScroll: true });
  const pointer = usePointer({ live, send, at, zoom, setZoom, picture, frameSize, focusKeys });

  useEffect(() => { if (closed && status !== "ended") stream.end("closed"); }, [closed, status, stream]);
  useEffect(() => { if (!touch && live) keys.current?.focus({ preventScroll: true }); }, [touch, live]);
  // Losing the window loses the buttons held in it: let go of them in the tab too.
  useEffect(() => {
    const blur = () => send({ t: "release" });
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, [send]);
  const hasFrame = frame !== undefined;
  // The wheel's default (scrolling this page) is taken back, so the listener cannot be passive.
  useEffect(() => {
    const element = picture.current;
    if (!element) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const point = at(e.clientX, e.clientY);
      const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      if (point && live) send({ t: "wheel", ...point, dx: clamp(e.deltaX * scale, 10_000), dy: clamp(e.deltaY * scale, 10_000), modifiers: modifierBits(e) });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [at, send, live, hasFrame]);

  const finish = async (result: "done" | "failed") => {
    if (!bootstrap || busy) return;
    setBusy(true); setError(undefined);
    try { await finishTakeover(id, result, bootstrap, refresh); openTakeover(null); }
    catch (err) {
      if (err instanceof ApiError && (err.code === "takeover_closed" || err.code === "takeover_not_running")) { openTakeover(null); return; }
      setError("finish");
    } finally { setBusy(false); }
  };
  const answer = (accept: boolean, text?: string) => {
    send({ t: "dialog", accept, ...(text !== undefined ? { text } : {}) });
    stream.setDialog(undefined);
    focusKeys();
  };

  const statusText = status === "ended" ? t("status.ended") : status === "connecting" ? t("status.connecting") : status === "reconnecting" ? t("status.reconnecting")
    : hidden ? t("status.hidden") : t("status.live");
  const notice = newTab ? t("newTab", { label: newTab }) : "";
  const line = (error && t(`error.${error}`)) || (status === "ended" ? t(`ended.${ended ?? "closed"}`) : status !== "live" ? statusText : hidden ? t("status.hidden") : notice);
  return createPortal(<div role="dialog" aria-modal="true" aria-label={t("label")} data-testid="takeover-viewer"
    className="fixed inset-0 z-50 flex flex-col bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
    <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
      <i aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full border border-muted-foreground", status === "live" && !hidden && "border-primary bg-primary")} />
      <span className="sr-only" role="status" aria-live="polite">{statusText}</span>
      <p className="m-0 min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground" aria-label={t("address")} title={page?.url} data-testid="takeover-url">{page?.url ?? ""}</p>
      {status === "ended"
        ? <Button type="button" size="sm" className="h-8 shrink-0 rounded-lg" onClick={() => openTakeover(null)}>{t("close")}</Button>
        : <>
          <Button type="button" size="sm" className="h-8 shrink-0 rounded-lg" disabled={busy} onClick={() => void finish("done")}>{t("giveBack", { agent })}</Button>
          <Button type="button" size="sm" variant="ghost" className="h-8 shrink-0 rounded-lg text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => void finish("failed")}>{t("cantDo")}</Button>
        </>}
    </div>
    {line && <p role="status" className={cn("m-0 shrink-0 border-b px-3 py-1.5 text-[12px]", error ? "text-destructive" : "text-muted-foreground")}>{line}</p>}
    <div className="relative min-h-0 flex-1 overflow-hidden bg-black/[0.04] dark:bg-black/30">
      <div className="absolute inset-0 flex items-center justify-center">
        {frame
          ? <img ref={picture} src={frame.src} alt={t("alt")} draggable={false} data-testid="takeover-picture"
            style={zoom.scale > 1 ? { transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})` } : undefined}
            {...pointer} onLostPointerCapture={() => { if (!touch) send({ t: "release" }); }} onContextMenu={(e) => e.preventDefault()}
            className={cn("block max-h-full max-w-full touch-none select-none", status !== "live" && "opacity-50 grayscale")} />
          : <p className="m-0 px-6 text-center text-[13px] text-muted-foreground">{statusText}</p>}
      </div>
      {!touch && <KeyCatcher field={keys} live={live} send={send} />}
      {zoom.scale > 1 && <Button type="button" variant="secondary" size="icon" className="absolute right-3 bottom-3 size-9 rounded-full shadow" aria-label={t("fit")} title={t("fit")}
        onClick={() => setZoom(NO_ZOOM)}><Minimize2 className="size-4" /></Button>}
      {hold ? <HoldDialog hold={hold} resume={() => { send({ t: "resume", v: hold.v, origin: hold.origin }); focusKeys(); }} />
        : dialog && <PageDialog key={dialog.message} dialog={dialog} answer={answer} />}
    </div>
    {touch && status === "live" && !hold && <TypeBar send={send} />}
  </div>, document.body);
}

function clamp(value: number, limit: number): number {
  return Math.round(Math.min(limit, Math.max(-limit, value)));
}
