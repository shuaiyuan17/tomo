import { useEffect, useLayoutEffect, useState, type CSSProperties } from "react";

/**
 * The page's entrance on a cold start only: shell fades, then titles, then content rise. Shell and title
 * are CSS (`html[data-intro]` in styles.css); content decides when it is ready (`useIntro`) and just
 * appears if that is late. Off under reduced motion and in a background tab; over within INTRO_MS.
 */

export const INTRO_CONTENT_AT = 200;
/** `--intro-title-at` in styles.css, for a name mounted with its view's chunk. */
export const INTRO_TITLE_AT = 80;
/** `--intro-rise` in styles.css (a test keeps the two equal). */
export const INTRO_RISE_MS = 360;
/** `--intro-title` in styles.css. */
export const INTRO_TITLE_MS = 320;
export const INTRO_CONTENT_GAP = 60;
export const INTRO_WINDOW_MS = 180;
export const INTRO_MS = INTRO_WINDOW_MS + INTRO_CONTENT_GAP + INTRO_RISE_MS;

let startedAt: number | null = null;
let over = false;
const onEnd = new Set<() => void>();

/**
 * Once, just before the first render. The first input ends it at once (a transform mid-rise would also
 * trap a full-window layer like the image view), as does Back or Forward (a hidden view shown again must not rise).
 */
export function startIntro(win: Window = window): boolean {
  if (startedAt !== null) return false;
  const doc = win.document;
  if (doc.visibilityState !== "visible" || win.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  startedAt = win.performance.now();
  doc.documentElement.dataset.intro = "";
  const inputs = ["pointerdown", "keydown", "wheel", "touchstart", "hashchange", "popstate"] as const;
  const end = () => {
    if (over) return;
    over = true;
    for (const input of inputs) win.removeEventListener(input, end, true);
    delete doc.documentElement.dataset.intro;
    for (const animation of doc.getAnimations?.() ?? []) if ((animation as CSSAnimation).animationName?.startsWith("intro-")) animation.finish();
    for (const done of [...onEnd]) done();
  };
  for (const input of inputs) win.addEventListener(input, end, { capture: true, passive: true });
  win.setTimeout(end, INTRO_MS + 100);
  return true;
}

export type IntroPhase = { phase: "wait" } | { phase: "rise"; delay: number } | { phase: "done" };

/** Past its beat, content still follows the names that came with it by INTRO_CONTENT_GAP. */
export function introPhase(elapsed: number | null, ready: boolean, at = INTRO_CONTENT_AT, layer: "content" | "title" = "content"): IntroPhase {
  if (elapsed === null || elapsed > INTRO_WINDOW_MS) return { phase: "done" };
  if (!ready) return { phase: "wait" };
  return { phase: "rise", delay: Math.max(layer === "content" ? INTRO_CONTENT_GAP : 0, Math.round(at - elapsed)) };
}

const elapsedNow = () => startedAt === null || over ? null : performance.now() - startedAt;

/** The class is dropped once the rise is over, so a view coming back from `hidden` never replays it. */
export function useIntro(ready: boolean, at = INTRO_CONTENT_AT, layer: "content" | "title" = "content"): { className?: string; style?: CSSProperties } {
  const [state, setState] = useState<IntroPhase>(() => introPhase(elapsedNow(), ready, at, layer));
  useLayoutEffect(() => { if (state.phase === "wait" && ready) setState(introPhase(elapsedNow(), true, at, layer)); }, [state.phase, ready, at, layer]);
  // Ended early: done now, so no class is left to replay on a remount.
  useEffect(() => {
    if (state.phase === "done") return;
    const done = () => setState({ phase: "done" });
    if (over) { done(); return; }
    onEnd.add(done);
    return () => { onEnd.delete(done); };
  }, [state.phase]);
  useEffect(() => {
    if (state.phase === "done") return;
    const left = state.phase === "wait" ? INTRO_WINDOW_MS - (elapsedNow() ?? INTRO_WINDOW_MS) : state.delay + Math.max(INTRO_RISE_MS, INTRO_TITLE_MS) + 50;
    const timer = setTimeout(() => setState({ phase: "done" }), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [state]);
  if (state.phase === "wait") return { className: "intro-wait" };
  if (state.phase === "rise") return { className: layer === "title" ? "intro-title" : "intro-rise", style: { "--intro-delay": `${state.delay}ms` } as CSSProperties };
  return {};
}
