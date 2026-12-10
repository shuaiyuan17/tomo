import { useEffect, useLayoutEffect, useState, type CSSProperties } from "react";

/**
 * The page's entrance when it is first opened (a cold start: a new tab, a reload),
 * never when moving around in it. Three layers, each a few px and a fade:
 *
 * 1. shell: the frame (top bar, sidebar, composer) fades in at once;
 * 2. title: names (the top bar's title, the sidebar's places, the Study's tabs) rise in a moment later;
 * 3. content: what was loaded (the conversation, the sidebar's list, a Study page, Home) rises in last.
 *
 * Shell and title are CSS (`html[data-intro] [data-intro=…]` in styles.css), on while `data-intro`
 * is on <html>: from the first render until the whole entrance is over. Content comes from data that
 * may arrive after the first paint, so each piece decides when it is ready (`useIntro`): ready in the
 * first moment, it rises in on the same beat; ready later, it simply appears, as it always did.
 *
 * Off under reduced motion and in a tab opened in the background (nobody watches it come in).
 * Everything is over within INTRO_MS of the first render.
 */

/** When content starts rising, after the first render (ms). */
export const INTRO_CONTENT_AT = 200;
/** When names start rising (`--intro-title-at` in styles.css), for a name mounted with its view's chunk (the Study's tabs). */
export const INTRO_TITLE_AT = 80;
/** The content's rise (ms): `--intro-rise` in styles.css (a test keeps the two equal). */
export const INTRO_RISE_MS = 360;
/** A name's rise (ms): `--intro-title` in styles.css. */
export const INTRO_TITLE_MS = 320;
/** Content ready after its beat still follows the names by this much (a view whose chunk brings both). */
export const INTRO_CONTENT_GAP = 60;
/** Content ready later than this after the first render just appears: its rise would end past INTRO_MS. */
export const INTRO_WINDOW_MS = 180;
/** The whole entrance, every layer included. */
export const INTRO_MS = INTRO_WINDOW_MS + INTRO_CONTENT_GAP + INTRO_RISE_MS;

let startedAt: number | null = null;
let over = false;
/** Pieces of content still in the entrance, told when it ends early. */
const onEnd = new Set<() => void>();

/**
 * Starts the entrance, once, just before the first render. False when it does not play.
 * The owner's first touch, click, key or scroll ends it at once: what they reach for is where it
 * belongs, and nothing is left moving (or, mid-rise, offset: a transform would also hold a full-window
 * layer opened inside it, like the image view, to its box). So does a move to another view by the
 * browser's Back or Forward (a hidden view shown again must not start a rise).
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

/**
 * A piece of content's part in the entrance, `elapsed` ms after it started (null: no entrance):
 * hidden while it waits for its data in the first moment, rising in once ready (on the beat `at`,
 * or, when that beat has passed, at once for a name and a moment later for content, so content
 * that comes with its names still follows them), or simply there.
 */
export function introPhase(elapsed: number | null, ready: boolean, at = INTRO_CONTENT_AT, layer: "content" | "title" = "content"): IntroPhase {
  if (elapsed === null || elapsed > INTRO_WINDOW_MS) return { phase: "done" };
  if (!ready) return { phase: "wait" };
  return { phase: "rise", delay: Math.max(layer === "content" ? INTRO_CONTENT_GAP : 0, Math.round(at - elapsed)) };
}

const elapsedNow = () => startedAt === null || over ? null : performance.now() - startedAt;

/**
 * Props for a piece of content's element: it rises in with the entrance when its data is there in the
 * first moment. The class is dropped once the rise is over, so showing the element again later (a
 * view coming back from `hidden`) never replays it.
 */
export function useIntro(ready: boolean, at = INTRO_CONTENT_AT, layer: "content" | "title" = "content"): { className?: string; style?: CSSProperties } {
  const [state, setState] = useState<IntroPhase>(() => introPhase(elapsedNow(), ready, at, layer));
  // Ready while waiting: rising from this render on, before it is painted.
  useLayoutEffect(() => { if (state.phase === "wait" && ready) setState(introPhase(elapsedNow(), true, at, layer)); }, [state.phase, ready, at, layer]);
  // The entrance ended early (the owner's first input): done now, so no class is left to replay on a remount.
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
