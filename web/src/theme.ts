import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

export type Theme = "system" | "light" | "dark";
/** The page background per theme (`--background` in styles.css), for `<meta name="theme-color">`. */
const THEME_COLORS = { light: "#f4efe6", dark: "#1e1c1b" } as const;
const DARK_QUERY = "(prefers-color-scheme: dark)";
const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

function storedTheme(): Theme {
  try { const theme = localStorage.getItem("tomo-theme"); return theme === "light" || theme === "dark" ? theme : "system"; }
  catch { return "system"; }
}

/** The switch in flight: a newer one takes over its clean-up (and skips its crossfade). */
let latestSwitch = 0;
let runningFade: ViewTransition | null = null;

/**
 * Changes the theme as ONE surface: `apply` must change the document
 * synchronously (the `dark` class). While it does, `data-theme-switch` on
 * `<html>` switches off every per-element CSS transition (styles.css), so no
 * control trails behind the page in its own ~120 ms colour fade. Where the
 * View Transitions API exists (and motion is not reduced) the old and new
 * page crossfade (`data-theme-switch="fade"`, `--motion-move`); elsewhere
 * everything flips in the same frame. The attribute goes when the crossfade
 * has finished (or was skipped), or on the next frame after a flip.
 */
export function switchTheme(apply: () => void): void {
  const root = document.documentElement;
  const id = ++latestSwitch;
  const done = () => { if (id !== latestSwitch) return; delete root.dataset.themeSwitch; runningFade = null; };
  runningFade?.skipTransition();
  runningFade = null;
  const reduced = typeof window.matchMedia === "function" && window.matchMedia(REDUCED_QUERY).matches;
  if (!reduced && typeof document.startViewTransition === "function" && document.visibilityState === "visible") {
    root.dataset.themeSwitch = "fade";
    try {
      // Only the newest switch changes the page: an overtaken one's update (which the browser still runs,
      // later) must not flip it before the newest has taken its old picture.
      const fade = document.startViewTransition(() => { if (id === latestSwitch) apply(); });
      runningFade = fade;
      // Skipped (a newer switch, a hidden tab) or failed: the promises reject; the clean-up runs either way.
      fade.ready.catch(() => {});
      fade.updateCallbackDone.catch(() => {});
      fade.finished.then(done, done);
      return;
    } catch { /* The API is there but refused: flip instead. */ }
  }
  root.dataset.themeSwitch = "";
  apply();
  // Style the change now, with transitions off; only then may they come back.
  void root.offsetWidth;
  requestAnimationFrame(done);
}

const isDark = ({ theme, systemDark }: { theme: Theme; systemDark: boolean }) => theme === "dark" || (theme === "system" && systemDark);

/** The chosen color theme, applied to the document (and the browser's own chrome) and remembered. */
export function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setThemeState] = useState<Theme>(storedTheme);
  const [systemDark, setSystemDark] = useState(() => typeof window.matchMedia === "function" && window.matchMedia(DARK_QUERY).matches);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", isDark({ theme, systemDark }));
    // The browser's own chrome (tab strip, phone status bar) follows the chosen theme, not only the OS one.
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
      const dark = theme === "system" ? meta.media.includes("dark") : theme === "dark";
      meta.content = dark ? THEME_COLORS.dark : THEME_COLORS.light;
    }
    try { localStorage.setItem("tomo-theme", theme); } catch { /* Storage can be unavailable. */ }
  }, [theme, systemDark]);

  // What the page is to show: the latest choice, which a crossfade's update applies when it runs
  // (so a switch overtaken by a newer one still ends on the newest).
  const target = useRef({ theme, systemDark });
  const change = useCallback((next: Partial<{ theme: Theme; systemDark: boolean }>) => {
    const after = { ...target.current, ...next };
    target.current = after;
    const commit = () => { setThemeState(target.current.theme); setSystemDark(target.current.systemDark); };
    // The page keeps the colours it shows now (light ↔ system on a light OS): nothing to switch. Measured
    // against the page, not the last choice: a switch whose update has not run yet still shows the old theme.
    if (document.documentElement.classList.contains("dark") === isDark(after)) commit();
    else switchTheme(() => flushSync(commit));
  }, []);

  // The OS theme: a change takes the same path as a chosen one.
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(DARK_QUERY);
    const update = () => { if (list.matches !== target.current.systemDark) change({ systemDark: list.matches }); };
    // Changed before this ran (no switch in an effect: nothing has been seen yet).
    if (list.matches !== target.current.systemDark) { target.current = { ...target.current, systemDark: list.matches }; setSystemDark(list.matches); }
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [change]);

  const choose = useCallback((next: Theme) => change({ theme: next }), [change]);
  return [theme, choose];
}

/** Whether the page is in the dark theme now (the `dark` class useTheme sets), following every change. */
export function useDarkTheme(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => {
    const root = document.documentElement;
    const update = () => setDark(root.classList.contains("dark"));
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    update();
    return () => observer.disconnect();
  }, []);
  return dark;
}
