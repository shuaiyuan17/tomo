import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CheckIcon, CopyIcon, ExternalLink, Link2, Reply, TextSelect } from "lucide-react";
import { DropdownMenu as Primitive } from "radix-ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { WebReaction } from "../../src/web/protocol.js";
import { inputModality } from "./input-modality.js";
import { useTranslation } from "./i18n/index.js";
import { spendPress, useLongPress, type HoldPoint } from "./long-press.js";
import { REACTIONS } from "./reactions.js";

/** What a message offers; the same as its toolbar (MessageActions), which a pointer, the keyboard and a screen reader use. */
export interface MessageOffer {
  reply?: () => void; react?: (kind: WebReaction) => void; current?: WebReaction;
  /** Its words, or "" for one with none. */ text: string;
}

/**
 * A message whose menu a held finger opens. `data-held` styles it (styles.css): "press" while the finger may yet
 * be a hold, "open" under its menu, "select" while its text can be selected.
 */
export function HoldableMessage({ offer, children, ...article }: { offer: MessageOffer; id: string; className: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [held, setHeld] = useState<"press" | "open" | "select">();
  const [at, setAt] = useState<HoldPoint>();
  const canCopy = !!navigator.clipboard?.writeText;
  const offers = !!offer.reply || !!offer.react || !!offer.text;
  const press = useLongPress((point) => { setAt(point); setHeld("open"); }, { mouse: false,
    leave: (target) => held === "select" || leftToTheBrowser(target),
    onHold: (holding) => setHeld((now) => now === "select" ? now : holding ? "press" : undefined) });
  const done = useCallback(() => setHeld((now) => now === "open" ? undefined : now), []);
  useSelecting(ref, held === "select", useCallback(() => setHeld(undefined), []));
  return <article ref={ref} tabIndex={-1} data-message-menu={offers || undefined} data-held={held} {...article} {...(offers ? press : {})}
    className={cn("relative", article.className)}>
    {children}
    {at && <MessageMenu message={ref} at={at} open={held === "open"} onClose={done} onSelectText={() => setHeld("select")} offer={offer} canCopy={canCopy} />}
  </article>;
}

/** An address in a sentence keeps the browser's menu (preview, copy, share); steps, activity cards and a file open over the page keep their text to select. */
const leftToTheBrowser = (target: Element) => (!!target.closest("a[href]") && !target.closest("[data-link-card]"))
  || !!target.closest("[role=dialog], [data-slot=turn-block], [data-activity-card], [data-slot=message-actions], video, audio, iframe, input, textarea");

const ROW = "min-h-11 gap-3 rounded-[10px] px-3 text-[15px] [&_svg:not([class*='size-'])]:size-[18px]";
const COPIED_MS = 700;
/** Where a message's words are: a person's bubble, each stretch of a reply between its steps. */
const WORDS = ":is([data-slot=user-bubble], .markdown):not([data-slot=turn-block] *, [role=dialog] *)";

/** The menu's rows: what the message offers, and what is under the finger (code, a link's card). */
function useRows({ offer: { reply, text }, at, hasWords, canCopy, onSelectText }: { offer: MessageOffer; at: HoldPoint; hasWords: boolean; canCopy: boolean; onSelectText: () => void }) {
  const { t } = useTranslation("chat");
  const code = at.target.closest("[data-slot=code-block]")?.querySelector("pre")?.textContent ?? "";
  const link = at.target.closest("[data-link-card]")?.querySelector<HTMLAnchorElement>("a[href]")?.href;
  return [
    reply && { key: "reply", icon: <Reply strokeWidth={1.75} />, label: t("actions.reply"), run: reply },
    canCopy && text && { key: "text", icon: <CopyIcon strokeWidth={1.75} />, label: t("actions.copy"), copies: text },
    canCopy && code && { key: "code", icon: <CopyIcon strokeWidth={1.75} />, label: t("actions.copyCode"), copies: code },
    text && hasWords && { key: "select", icon: <TextSelect strokeWidth={1.75} />, label: t("actions.selectText"), run: onSelectText },
    canCopy && link && { key: "copy-link", icon: <Link2 strokeWidth={1.75} />, label: t("linkCard.copy"), copies: link },
    link && { key: "open-link", icon: <ExternalLink strokeWidth={1.75} />, label: t("actions.openLink"), run: () => { window.open(link, "_blank", "noopener,noreferrer"); } },
  ].filter((row) => !!row);
}

function MessageMenu({ message, at, open, onClose, onSelectText, offer, canCopy }: {
  message: { current: HTMLElement | null }; at: HoldPoint; open: boolean; onClose: () => void; onSelectText: () => void; offer: MessageOffer; canCopy: boolean;
}) {
  const { t } = useTranslation("chat");
  const { react, current } = offer;
  // A picture sent alone has a text to copy (its marker), and none to select.
  const hasWords = open && !!message.current?.querySelector(WORDS);
  const [copied, setCopied] = useState<string>();
  const [place, setPlace] = useState<Place & { at: HoldPoint }>();
  const rows = useRows({ offer, at, hasWords, canCopy, onSelectText });
  useLayoutEffect(() => {
    if (!open || !message.current) return;
    setCopied(undefined);
    setPlace({ at, ...placeFor(message.current, at, (react ? 61 : 0) + rows.length * 44 + 8) });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- placed as it opens: what changes under it does not move it
  }, [open, at]);
  useEffect(() => { if (open) return closeOnPageTouch(onClose); }, [open, onClose]);
  const anchor = useRef<HTMLSpanElement>(null);
  const shown = open && place?.at === at;
  // It goes with its message as the list moves under a new one or the keyboard, until that has left the list.
  useEffect(() => {
    if (!shown || !anchor.current) return;
    const seen = new IntersectionObserver((entries) => { if (!entries.at(-1)!.isIntersecting) onClose(); },
      { root: anchor.current.closest("[data-slot=message-scroller-viewport]") });
    seen.observe(anchor.current);
    return () => seen.disconnect();
  }, [shown, onClose]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(onClose, COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied, onClose]);
  const copy = (key: string, value: string) => { navigator.clipboard.writeText(value).then(() => setCopied(key), onClose); };
  return <DropdownMenu modal={false} open={shown} onOpenChange={(next) => { if (!next) onClose(); }}>
    <DropdownMenuTrigger asChild><span ref={anchor} aria-hidden="true" className="pointer-events-none absolute" style={place?.box} /></DropdownMenuTrigger>
    <DropdownMenuContent data-message-menu-content="" aria-labelledby={undefined} aria-label={t("message.actions")} side={place?.side} align={place?.align} sideOffset={8} collisionPadding={8} updatePositionStrategy="always"
      className="w-64 rounded-2xl border-0 p-1 [-webkit-touch-callout:none]"
      onFocusOutside={(e) => e.preventDefault()}
      onCloseAutoFocus={(e) => { e.preventDefault(); if (inputModality() === "keyboard" && document.activeElement === document.body) message.current?.focus({ preventScroll: true }); }}>
      {react && <><Primitive.RadioGroup value={current ?? ""} aria-label={t("actions.reactions")} className="grid grid-cols-6">
        {REACTIONS.map(({ kind, label, emoji }) => <Primitive.RadioItem key={kind} value={kind} aria-label={label} data-press="icon"
          onSelect={() => { if (current !== kind) react(kind); }}
          className={cn("grid h-11 cursor-default place-items-center rounded-[10px] text-[23px] leading-none outline-hidden transition-[background-color,scale] select-none focus:bg-accent", current === kind && "bg-primary/15")}>
          <span aria-hidden="true">{emoji}</span></Primitive.RadioItem>)}</Primitive.RadioGroup>
        {rows.length > 0 && <DropdownMenuSeparator />}</>}
      {rows.map((row) => <DropdownMenuItem key={row.key} className={ROW} onSelect={(e) => {
        if (row.copies === undefined) { row.run(); return; }
        e.preventDefault(); copy(row.key, row.copies);
      }}>{copied === row.key ? <CheckIcon strokeWidth={2} /> : row.icon}{copied === row.key ? t("actions.copied") : row.label}</DropdownMenuItem>)}
      <span aria-live="polite" className="sr-only">{copied ? t("actions.copied") : ""}</span>
    </DropdownMenuContent>
  </DropdownMenu>;
}

interface Place { box: CSSProperties; side: "top" | "bottom"; align: "start" | "end" }

/**
 * Under the piece that was held, or over it; where neither has the room (a message taller than the screen, the
 * keyboard up), under the finger, moved up as far as it takes. `box` is within the message, so it goes where that goes.
 */
function placeFor(message: HTMLElement, { target, y }: HoldPoint, height: number): Place {
  const within = message.getBoundingClientRect();
  const column = target.closest("[data-slot=owner-column]");
  const piece = (column?.querySelector("[data-slot=owner-bubble]") ?? target.closest(".markdown") ?? message).getBoundingClientRect();
  const top = (column ?? message).getBoundingClientRect().top;
  const list = message.closest("[data-slot=message-scroller-viewport]")?.getBoundingClientRect();
  const screen = window.visualViewport;
  const view = { top: Math.max(list?.top ?? 0, screen?.offsetTop ?? 0), bottom: (screen?.offsetTop ?? 0) + (screen?.height ?? innerHeight) };
  const from = Math.max(top, view.top), to = Math.min(piece.bottom, list?.bottom ?? view.bottom, view.bottom);
  const room = height + 16;
  const box = (start: number, end: number): CSSProperties => ({ left: piece.left - within.left, width: piece.width, top: start - within.top, height: Math.max(0, end - start) });
  const align = column ? "end" : "start";
  if (view.bottom - to >= room) return { box: box(from, to), side: "bottom", align };
  if (from - view.top >= room) return { box: box(from, to), side: "top", align };
  const point = Math.max(view.top, Math.min(y, view.bottom - room));
  return { box: box(point, point), side: "bottom", align };
}

/**
 * A touch, a click or a wheel anywhere else closes the menu as it lands, and does nothing more: Radix waits for a
 * touch's click, which a scroll never sends, and lets that click through to what is under it.
 */
function closeOnPageTouch(close: () => void): () => void {
  const outside = (e: Event) => !(e.target instanceof Element && e.target.closest("[data-message-menu-content]"));
  const down = (e: PointerEvent) => {
    if (!outside(e)) return;
    close();
    spendPress(e);
    stopClickOf(e);
  };
  const wheel = (e: Event) => { if (outside(e)) close(); };
  document.addEventListener("pointerdown", down, true);
  document.addEventListener("wheel", wheel, { capture: true, passive: true });
  return () => { document.removeEventListener("pointerdown", down, true); document.removeEventListener("wheel", wheel, true); };
}

/** A touch's click can come a moment after the finger is up; one that scrolled has none, and the next press has its own. */
function stopClickOf(press: PointerEvent): void {
  const over = new AbortController(), on = { capture: true, signal: over.signal }, done = () => over.abort();
  document.addEventListener("click", (click) => { click.preventDefault(); click.stopPropagation(); done(); }, on);
  document.addEventListener("pointerdown", done, on);
  document.addEventListener("pointercancel", (e) => { if (e.pointerId === press.pointerId) done(); }, on);
  document.addEventListener("pointerup", (e) => { if (e.pointerId === press.pointerId) setTimeout(done, 350); }, on);
}

/** All of its words selected to begin with, for the reader to narrow; a touch elsewhere or Escape ends it. */
function useSelecting(message: { current: HTMLElement | null }, on: boolean, end: () => void): void {
  useEffect(() => {
    const article = message.current;
    if (!on || !article) return;
    // From the first stretch to the last: the steps between them are left out of it by styles.css.
    const words = [...article.querySelectorAll<HTMLElement>(WORDS)].filter((el) => !el.parentElement?.closest(WORDS));
    const selection = window.getSelection();
    const first = words[0], last = words.at(-1);
    if (first && last) {
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(last, last.childNodes.length);
      const quote = first.querySelector(":scope > [data-slot=reply-quote]");
      if (quote) range.setStartAfter(quote);
      selection?.removeAllRanges(); selection?.addRange(range);
    }
    const down = (e: Event) => { if (!(e.target instanceof Node && article.contains(e.target))) end(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); end(); } };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down, true); document.removeEventListener("keydown", key, true);
      if (selection?.anchorNode && article.contains(selection.anchorNode)) selection.removeAllRanges();
    };
  }, [message, on, end]);
}
