import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Transition } from "motion/react";

/**
 * Small helpers so things animate when they APPEAR, not when a page first
 * renders or reloads (no page-entrance animation), and the presets every
 * Motion animation takes its timing from.
 */

/**
 * The shared durations, in ms: the `--motion-*` tokens in styles.css, which
 * stay the one source (tests/web-motion.test.ts holds the two equal). CSS
 * animations read the tokens; Motion springs and tweens read these.
 */
export const MOTION_MS = { quick: 150, enter: 180, rise: 260, move: 200, grow: 240, view: 160, wait: 300 } as const;
/** `--ease-soft` and `--ease-enter` as Motion cubic-bezier points. */
export const EASE_SOFT = [0.2, 0.8, 0.2, 1] as const;
export const EASE_ENTER = [0.33, 1, 0.68, 1] as const;

const s = (ms: number) => ms / 1000;
/**
 * Motion presets. Interactive motion (overlays opening and closing, the
 * Study tab underline, paging and throwing) is a spring: interrupted
 * midway, it turns back from where it is, at the speed it had. A spring's
 * `visualDuration` is one of the duration tokens, so it reads as long as the
 * CSS motion beside it.
 */
export const SPRING = {
  /** An overlay opening: a popover, a menu, the palette, a dialog. Restrained: next to no overshoot. */
  pop: { type: "spring", visualDuration: s(MOTION_MS.enter), bounce: 0.03 },
  /** Something sliding to a new place: the tab underline. */
  glide: { type: "spring", visualDuration: s(MOTION_MS.move), bounce: 0.14 },
  /** A picture let go mid-swipe, settling or turning the page at the finger's speed. */
  page: { type: "spring", visualDuration: s(MOTION_MS.rise), bounce: 0.06 },
} as const satisfies Record<string, Transition>;
/** Fades: opacity eases (a spring would overshoot it), closing quicker than opening. */
export const FADE = {
  in: { type: "tween", duration: s(MOTION_MS.enter), ease: EASE_SOFT },
  out: { type: "tween", duration: s(MOTION_MS.quick), ease: EASE_SOFT },
} as const satisfies Record<string, Transition>;
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
let canAnimate = false;
/** Motion's features have loaded (motion-provider.tsx): from now on an `m` element can leave where it starts. */
export function motionLoaded(): void { canAnimate = true; }
/**
 * The `initial` of an element that animates in: where it starts, or `false` (it mounts where it ends) when
 * nothing would play. Every `initial` goes through this, read as the element renders, never once at load.
 *
 * - With reduced motion. Motion's instant animations are not enough: React commits the starting style first
 *   and Motion sets the final one a frame or more later (an effect, then its own frame), so an overlay was
 *   painted see-through and small until then, longer on a busy machine.
 * - Until Motion's features have loaded, or if they never do (the chunk's request failed). Nothing would move
 *   the element on from its start: a dialog would hold the page, invisible.
 */
export function entrance<T>(initial: T): T | false {
  return canAnimate && !reducedMotion() ? initial : false;
}
/**
 * An overlay's motion: it scales up from `scale` (from its trigger: the
 * transform origin) and fades in on opening; on closing it eases back,
 * quicker. Reopened while closing, it springs back from where it is.
 * Called as the element renders (see `entrance`), as `tipMotion` is.
 */
export function popMotion(scale = 0.96, y = 0) {
  return {
    initial: entrance({ opacity: 0, scale, y }),
    animate: { opacity: 1, scale: 1, y: 0, transition: { default: SPRING.pop, opacity: FADE.in } },
    exit: { opacity: 0, scale, y, transition: { default: FADE.out, opacity: FADE.out } },
  } as const;
}
/**
 * A tooltip's motion: no spring (nothing to overshoot), only a short ease. It
 * fades in while moving `shift` px away from its trigger (the side it is on:
 * the `--tip-shift` the tooltip's translate reads), and fades out quicker.
 */
export const TIP = {
  shift: 3,
  in: { type: "tween", duration: s(MOTION_MS.quick), ease: EASE_SOFT },
  out: { type: "tween", duration: 0.1, ease: EASE_SOFT },
} as const satisfies { shift: number; in: Transition; out: Transition };
export function tipMotion() {
  return {
    initial: entrance({ opacity: 0, "--tip-shift": `${TIP.shift}px` }),
    animate: { opacity: 1, "--tip-shift": "0px", transition: TIP.in },
    exit: { opacity: 0, "--tip-shift": `${TIP.shift}px`, transition: TIP.out },
  } as const;
}

/**
 * A disclosure's content (a collapsible, a section shown on demand): its
 * height opens to its own and it fades in, over `--motion-enter`; it closes
 * quicker. Toggled again mid-way, it turns back from the height it is at.
 */
export const REVEAL = {
  initial: { height: 0, opacity: 0 },
  animate: { height: "auto", opacity: 1, transition: FADE.in },
  exit: { height: 0, opacity: 0, transition: FADE.out },
} as const;
/** One small thing taking another's place (an icon: copy → copied, send → stop): the two cross-fade in place with a small scale. */
export const SWAP = {
  initial: { opacity: 0, scale: 0.8 },
  animate: { opacity: 1, scale: 1, transition: FADE.out },
  exit: { opacity: 0, scale: 0.8, transition: FADE.out },
} as const;
/** How far a changing digit travels (px): the old one leaves up, the new one comes from below (the other way round when it counts down). */
export const ROLL_PX = 6;
/** A count's digit changing; `custom` is the direction it counted (1 up, -1 down). */
export const ROLL = {
  initial: (way: number) => ({ opacity: 0, y: ROLL_PX * way }),
  animate: { opacity: 1, y: 0, transition: FADE.out },
  exit: (way: number) => ({ opacity: 0, y: -ROLL_PX * way, transition: FADE.out }),
} as const;
/**
 * Something above the composer (the reply strip, a suggestion, an
 * attachment) rising in over `--motion-rise`, as `.motion-enter` does, and
 * sinking back out, quicker, as it goes.
 */
export const RISE = {
  initial: { opacity: 0, y: 12 },
  animate: { opacity: 1, y: 0, transition: { type: "tween", duration: s(MOTION_MS.rise), ease: EASE_ENTER } },
  exit: { opacity: 0, y: 12, transition: FADE.out },
} as const;
/**
 * An attachment in the composer's tray: it rises in (RISE); removed, it sinks
 * out as its width closes, so the ones after it slide over to its place (its
 * margin takes back the tray's 8 px gap).
 */
export const TRAY_ITEM = {
  initial: RISE.initial,
  animate: RISE.animate,
  exit: { opacity: 0, y: 12, width: 0, paddingLeft: 0, paddingRight: 0, borderLeftWidth: 0, borderRightWidth: 0, marginRight: -8, transition: FADE.out },
} as const;
/** A small badge (the top bar's Tasks count) coming and going: it pops in from smaller and fades, and back. */
export const badgeMotion = () => popMotion(0.5);
/** What is gone at once: an exit while the page is still loading. */
export const INSTANT_EXIT = { opacity: 0, transition: { duration: 0 } } as const;

/** How long after a view is first ready its counts are still arriving with it (the bootstrap, the task list). */
export const SETTLE_MS = 1_000;
/**
 * True once `ready` has held for SETTLE_MS: before that, a count that
 * changes is the page loading, not news, and simply shows (nothing plays on
 * a load or a reload).
 */
export function useSettled(ready: boolean, ms = SETTLE_MS): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (settled || !ready) return;
    const timer = setTimeout(() => setSettled(true), ms);
    return () => clearTimeout(timer);
  }, [ready, settled, ms]);
  return settled;
}

const cubic = (points: readonly number[]) => `cubic-bezier(${points.join(", ")})`;

/**
 * Eases the height of an element that stays while what it shows changes
 * with `open` (a clamp lifted, the whole text in place of its start), from
 * the height it had to the one it has now: over `--motion-enter` opening,
 * `--motion-quick` closing. Toggled again mid-way it turns back from the
 * height it is at. Motion's height animation needs the element to come and
 * go, so this is a Web Animation, measured here. `clamp`: closing, the line
 * clamp `open` lifted is held off until the height is in, so the lines go
 * behind the edge rather than all at once. Under reduced motion, nothing.
 */
export function useToggleHeight(ref: RefObject<HTMLElement | null>, open: boolean, { clamp = false }: { clamp?: boolean } = {}): void {
  // The height it was last laid out at, kept current while it is not animating.
  const last = useRef<number | null>(null);
  const running = useRef<{ animation: Animation; restore: () => void } | null>(null);
  const was = useRef(open);
  // Watches whichever element the ref holds after each render (it may mount after the first: a brief that loads).
  const watched = useRef<{ el: HTMLElement; observer?: ResizeObserver } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (watched.current?.el === el) return;
    watched.current?.observer?.disconnect();
    watched.current = null;
    if (!el) return;
    last.current = el.getBoundingClientRect().height;
    const observer = typeof ResizeObserver === "undefined" ? undefined
      : new ResizeObserver(() => { if (!running.current) last.current = el.getBoundingClientRect().height; });
    observer?.observe(el);
    watched.current = { el, observer };
  });
  useEffect(() => () => { watched.current?.observer?.disconnect(); watched.current = null; }, []);
  useLayoutEffect(() => {
    if (was.current === open) return;
    was.current = open;
    const el = ref.current;
    if (!el || typeof el.animate !== "function") return;
    const before = running.current;
    // Caught mid-way: from where it is now (the animation still holds it there).
    const from = before ? el.getBoundingClientRect().height : last.current;
    running.current = null;
    before?.restore();
    before?.animation.cancel();
    const to = el.getBoundingClientRect().height;
    last.current = to;
    if (from === null || Math.abs(from - to) < 1 || reducedMotion()) return;
    const held = { overflow: el.style.overflow, clamp: el.style.getPropertyValue("-webkit-line-clamp") };
    el.style.overflow = "hidden";
    if (clamp && !open) el.style.setProperty("-webkit-line-clamp", "none");
    const restore = () => {
      el.style.overflow = held.overflow;
      if (held.clamp) el.style.setProperty("-webkit-line-clamp", held.clamp); else el.style.removeProperty("-webkit-line-clamp");
    };
    const animation = el.animate([{ height: `${from}px` }, { height: `${to}px` }],
      { duration: open ? MOTION_MS.enter : MOTION_MS.quick, easing: cubic(EASE_SOFT) });
    const mine = { animation, restore };
    running.current = mine;
    animation.addEventListener("finish", () => {
      if (running.current !== mine) return;
      running.current = null;
      restore();
      last.current = el.getBoundingClientRect().height;
    });
  }, [ref, open, clamp]);
  useEffect(() => () => { const mine = running.current; running.current = null; mine?.restore(); mine?.animation.cancel(); }, []);
}

/** Ids that are new and come after every id already known (appended, not paged in above). */
export function appendedIds(known: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const firstKnown = ids.findIndex((id) => known.has(id));
  return new Set(ids.filter((id, index) => index > firstKnown && !known.has(id)));
}

/** A new bubble's rise: `--motion-rise` in styles.css (a test keeps the two equal). */
export const ENTER_MS = MOTION_MS.rise;

/**
 * For an element that takes over from one already rising in (a streamed reply
 * block, replaced by the recorded message): the `animation-delay` (negative)
 * that carries the entrance on from where the first one was, or null when
 * that entrance is over and the new element should just be there.
 */
export function resumeDelay(shownAt: number, now: number, duration = ENTER_MS): number | null {
  const elapsed = Math.max(0, now - shownAt);
  return elapsed < duration ? 0 - Math.round(elapsed) : null;
}

/** How long an id stays "appeared": longer than any entrance (see the `--motion-*` durations in styles.css). */
export const APPEARED_HOLD_MS = 400;

/** The ids that appeared less than `hold` ms before `now`. */
export function heldIds(appearedAt: ReadonlyMap<string, number>, now: number, hold = APPEARED_HOLD_MS): string[] {
  return [...appearedAt].filter(([, at]) => now - at < hold).map(([id]) => id);
}

/**
 * The ids to animate: appended since the list was first shown for `scope`
 * (a session, a panel). The first non-empty render, and every change of
 * scope, animates nothing.
 *
 * Nor does what comes while the page is in the background: it is simply there
 * on return. (The browser holds a hidden page's animations, so whether it
 * played used to hang on how long before the return it came.)
 *
 * An id stays in the set for APPEARED_HOLD_MS, not for one render: the
 * entrance class must outlive the renders that follow at once (a streamed
 * block, a status tick), or the animation is cut off as it starts. Then it
 * leaves (one re-render), so an element shown again later (a hidden page
 * coming back) does not play it a second time.
 */
export function useAppeared(ids: readonly string[], scope: string, ready = true, { anywhere = false }: {
  /** Any id not there before counts, wherever it is in the list (a set of tapbacks), not only those appended at its end. */ anywhere?: boolean } = {}): Set<string> {
  const known = useRef<{ scope: string; ids: Set<string>; appearedAt: Map<string, number> } | null>(null);
  const [, rerender] = useState(0);
  const sameScope = ready && known.current?.scope === scope ? known.current : null;
  const added = (seen: ReadonlySet<string>) => document.hidden ? new Set<string>() : anywhere ? new Set(ids.filter((id) => !seen.has(id))) : appendedIds(seen, ids);
  const fresh = sameScope ? added(sameScope.ids) : new Set<string>();
  if (sameScope) for (const id of heldIds(sameScope.appearedAt, performance.now())) fresh.add(id);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    if (!ready) return;
    if (!known.current || known.current.scope !== scope) { known.current = { scope, ids: new Set(ids), appearedAt: new Map() }; return; }
    const { ids: seen, appearedAt } = known.current;
    const now = performance.now();
    for (const [id, at] of appearedAt) if (now - at >= APPEARED_HOLD_MS) appearedAt.delete(id);
    const appeared = added(seen);
    // `anywhere`: what is there now (one that went and came back is new again); else all ever seen.
    if (anywhere) seen.clear();
    for (const id of ids) seen.add(id);
    if (!appeared.size) return;
    for (const id of appeared) appearedAt.set(id, now);
    const timer = setTimeout(() => { timers.current.delete(timer); rerender((n) => n + 1); }, APPEARED_HOLD_MS + 20);
    timers.current.add(timer);
  });
  useEffect(() => { const all = timers.current; return () => { for (const timer of all) clearTimeout(timer); all.clear(); }; }, []);
  return fresh;
}

/** How long an arrival may wait for its fade to end (a lazy view's chunk included) before it settles regardless. */
export const ARRIVAL_SETTLE_MS = 2_000;

/**
 * The value (a view, a Study page) that has just arrived by a switch, while its
 * fade-in (`view-fade` in styles.css) plays; undefined otherwise. The first
 * value never arrives (the page's first render belongs to the entrance in
 * intro.ts), nor one that comes while that entrance still plays or under
 * reduced motion (nothing would end the fade); re-renders of
 * the same value change nothing. Set from the render that switches, so the new
 * view's first paint already carries it. `settle` drops it once the fade is
 * over (or after ARRIVAL_SETTLE_MS, whichever is first), so showing
 * something again later in the same view (a rail, the conversation beside
 * Home) does not replay it.
 */
export function useArrival<T>(value: T): [arriving: T | undefined, settle: () => void] {
  const [state, setState] = useState<{ value: T; arriving?: T }>({ value });
  let current = state;
  if (state.value !== value) {
    const still = document.documentElement.dataset.intro !== undefined || !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    current = { value, arriving: still ? undefined : value };
    setState(current);
  }
  const settle = useCallback(() => setState((old) => old.arriving === undefined ? old : { value: old.value }), []);
  // A fade that never ends (cancelled: reduced motion turned on mid-way; a view whose chunk failed) settles anyway.
  // A view whose chunk takes longer than that then simply appears, like late content in the entrance (intro.ts).
  useEffect(() => {
    if (state.arriving === undefined) return;
    const timer = setTimeout(settle, ARRIVAL_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [state, settle]);
  return [current.arriving, settle];
}

/**
 * Whether content that has just come after a wait should fade in: the wait
 * lasted long enough for its placeholder to show (`motion-wait`: held back
 * `wait` ms). Content that took that long fades in (`motion-fade`); content
 * that came sooner is simply there, so a quick load never blinks. Decided once
 * per wait (a refresh in the background, with no wait, changes nothing), and
 * true only for `hold` ms after the content came, longer than the fade: an
 * element of it mounted again later (a breakpoint, a rewritten transcript)
 * does not fade a second time. False while waiting.
 */
export function useWaitShown(waiting: boolean, wait: number = MOTION_MS.wait, hold = APPEARED_HOLD_MS): boolean {
  const [state, setState] = useState<{ since: number | null; fading: boolean }>(() => ({ since: waiting ? performance.now() : null, fading: false }));
  let current = state;
  if (waiting && state.since === null) current = { since: performance.now(), fading: false };
  else if (!waiting && state.since !== null) current = { since: null, fading: performance.now() - state.since >= wait };
  if (current !== state) setState(current);
  useEffect(() => {
    if (!state.fading) return;
    const timer = setTimeout(() => setState((old) => old.fading ? { ...old, fading: false } : old), hold);
    return () => clearTimeout(timer);
  }, [state.fading, hold]);
  return !waiting && current.fading;
}

/**
 * Items that just left `items` stay for `ms` (flagged `exiting`) so they can
 * fade and collapse instead of vanishing and making the list jump.
 */
export function useExiting<T>(items: readonly T[], key: (item: T) => string, ms = 200): Array<{ item: T; exiting: boolean }> {
  const [leaving, setLeaving] = useState<Map<string, { item: T; index: number }>>(new Map());
  const previous = useRef<readonly T[]>(items);
  // One removal timer per leaving item, kept across renders. A parent that re-renders with a fresh
  // `items` array (the Tasks panel does every second) must not cancel them: an item whose timer was
  // cancelled stayed in the list for good, as an invisible row holding open a gap.
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // Compute newly departed items synchronously so they stay mounted on the very frame they leave
  // (updating only in useEffect unmounted them for one frame and made the list jump before exiting).
  const nowKeys = new Set(items.map(key));
  const freshGone = previous.current.map((item, index) => ({ item, index })).filter(({ item }) => !nowKeys.has(key(item)));
  useEffect(() => {
    const now = new Set(items.map(key));
    const gone = previous.current.map((item, index) => ({ item, index })).filter(({ item }) => !now.has(key(item)));
    previous.current = items;
    const back = [...timers.current.keys()].filter((k) => now.has(k));
    for (const k of back) { clearTimeout(timers.current.get(k)); timers.current.delete(k); }
    if (!gone.length && !back.length) return;
    setLeaving((old) => {
      const next = new Map(old);
      for (const k of back) next.delete(k);
      for (const g of gone) next.set(key(g.item), g);
      return next;
    });
    for (const g of gone) {
      const k = key(g.item);
      clearTimeout(timers.current.get(k));
      timers.current.set(k, setTimeout(() => {
        timers.current.delete(k);
        setLeaving((old) => { const next = new Map(old); next.delete(k); return next; });
      }, ms));
    }
  }, [items, key, ms]);
  useEffect(() => { const all = timers.current; return () => { for (const t of all.values()) clearTimeout(t); all.clear(); }; }, []);
  // Under reduced motion there is no exit to play: what left is gone at once.
  if (reducedMotion()) return items.map((item) => ({ item, exiting: false }));
  const exitingMap = new Map(leaving);
  for (const k of nowKeys) exitingMap.delete(k);
  for (const g of freshGone) exitingMap.set(key(g.item), g);
  const out: Array<{ item: T; exiting: boolean }> = items.map((item) => ({ item, exiting: false }));
  for (const { item, index } of [...exitingMap.values()].sort((a, b) => a.index - b.index)) {
    if (!out.some((o) => key(o.item) === key(item))) out.splice(Math.min(index, out.length), 0, { item, exiting: true });
  }
  return out;
}

/** The class of a card in a list (`useExiting`, `useAppeared`): one going fades and collapses (clicks pass through it), one new rises in. */
export function listMotion(exiting: boolean, appeared: boolean): string | undefined {
  return exiting ? "motion-exit pointer-events-none" : appeared ? "motion-enter" : undefined;
}

/**
 * Mounted while open plus `ms` after closing, so a panel can animate out.
 *
 * Something already open when it first renders is simply shown (a rail the
 * page reopens with: no page-entrance animation). `enter`: it is mounted BY
 * being opened (a lazy chunk that arrives with `open` already true, the
 * command palette's first ⌘K), so it starts closed and plays its entrance.
 * `toggled` says it has been opened or closed since: an entrance from
 * @starting-style (which a slow first render cannot skip) is gated on it, so
 * what the page loads with open still just shows.
 */
export function useMountedFor(open: boolean, ms = 220, { enter = false }: { enter?: boolean } = {}): { mounted: boolean; shown: boolean; toggled: boolean } {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open && !enter);
  // `toggled`: opened or closed at least once since the first render (so not just what the page loaded with).
  const [first] = useState(open);
  const [toggled, setToggled] = useState(false);
  if (!toggled && open !== first) setToggled(true);
  useEffect(() => {
    if (open) {
      setMounted(true);
      // Next frame: let the closed state paint first, then transition to open.
      let frame2 = 0;
      const frame1 = requestAnimationFrame(() => { frame2 = requestAnimationFrame(() => setShown(true)); });
      return () => { cancelAnimationFrame(frame1); cancelAnimationFrame(frame2); };
    }
    setShown(false);
    const timer = setTimeout(() => setMounted(false), ms);
    return () => clearTimeout(timer);
  }, [open, ms]);
  return { mounted, shown, toggled };
}

/**
 * Ref for an element starting its exit: records its real height so the
 * collapse starts from there (not from a guessed maximum).
 */
export function measureExit(el: HTMLElement | null): void {
  if (el) el.style.setProperty("--motion-exit-from", `${el.offsetHeight}px`);
}

/** How far back a release looks for the pointer's speed; a pointer still for longer than `REST_MS` was let go at rest. */
const VELOCITY_WINDOW_MS = 100;
const REST_MS = 60;
/**
 * The speed (px/s) a dragged thing is let go with, from the pointer's own
 * moves: Motion's value velocity is sampled per frame and reads zero when the
 * last move came a little before the release, so a throw is measured here.
 */
export function pointerVelocity() {
  const samples: Array<{ x: number; y: number; t: number }> = [];
  return {
    add(x: number, y: number, t: number): void {
      samples.push({ x, y, t });
      while (samples.length > 2 && t - samples[0]!.t > VELOCITY_WINDOW_MS) samples.shift();
    },
    /** At `now` (the release): px/s on each axis; zero when it had come to rest. */
    at(now: number): { x: number; y: number } {
      const last = samples.at(-1), first = samples[0];
      if (!last || !first || last === first || now - last.t > REST_MS) return { x: 0, y: 0 };
      const dt = (last.t - first.t) / 1000;
      return dt > 0 ? { x: (last.x - first.x) / dt, y: (last.y - first.y) / dt } : { x: 0, y: 0 };
    },
  };
}
