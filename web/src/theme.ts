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

/** A newer switch takes over its clean-up (and skips its crossfade). */
let latestSwitch = 0;
let runningFade: ViewTransition | null = null;

/**
 * `apply` must change the `dark` class synchronously. `data-theme-switch` turns per-element transitions off
 * meanwhile, so no control trails in its own colour fade; with View Transitions (and motion allowed) the
 * page crossfades, else it flips in one frame.
 */
function switchTheme(apply: () => void): void {
  const root = document.documentElement;
  const id = ++latestSwitch;
  const done = () => { if (id !== latestSwitch) return; delete root.dataset.themeSwitch; runningFade = null; };
  runningFade?.skipTransition();
  runningFade = null;
  const reduced = typeof window.matchMedia === "function" && window.matchMedia(REDUCED_QUERY).matches;
  if (!reduced && typeof document.startViewTransition === "function" && document.visibilityState === "visible") {
    root.dataset.themeSwitch = "fade";
    try {
      // An overtaken switch's update still runs later: it must not flip the page before the newest took its old picture.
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

  // A crossfade's update applies the latest choice when it runs, so an overtaken switch ends on the newest.
  const target = useRef({ theme, systemDark });
  const change = useCallback((next: Partial<{ theme: Theme; systemDark: boolean }>) => {
    const after = { ...target.current, ...next };
    target.current = after;
    const commit = () => { setThemeState(target.current.theme); setSystemDark(target.current.systemDark); };
    // Measured against the page, not the last choice: a switch whose update has not run still shows the old theme.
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
