/** With no key, pointer or touch for this long the page does not count as in use: nobody can say whether anyone is still looking. */
export const IDLE_MS = 120_000;
/** Under the 45 s after which the daemon stops believing a report (src/push/presence.ts). */
export const REPORT_EVERY_MS = 30_000;
const NOTED_EVERY_MS = 1_000;

const INPUTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

/**
 * Is somebody at this page: visible, focused, touched in the last two minutes?
 * Reported while so, and once at once when it ends, so a notification goes to
 * the phone only when nobody is.
 */
export function watchPresence(report: (active: boolean) => void, win: Window = window): () => void {
  const doc = win.document;
  let touchedAt = Number.NEGATIVE_INFINITY;
  let reportedAt = Number.NEGATIVE_INFINITY;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const check = (leaving = false) => {
    clearTimeout(timer);
    const now = Date.now();
    const was = active;
    active = !leaving && doc.visibilityState === "visible" && doc.hasFocus() && now - touchedAt < IDLE_MS;
    if (active ? now - reportedAt >= REPORT_EVERY_MS || !was : was) {
      reportedAt = now;
      report(active);
    }
    if (active) timer = setTimeout(onChange, Math.min(reportedAt + REPORT_EVERY_MS, touchedAt + IDLE_MS) - now);
  };
  const onInput = () => {
    const now = Date.now();
    if (now - touchedAt < NOTED_EVERY_MS) return;
    touchedAt = now;
    if (!active) check();
  };
  const onChange = () => check();
  const onLeave = () => check(true);

  for (const type of INPUTS) win.addEventListener(type, onInput, { capture: true, passive: true });
  doc.addEventListener("visibilitychange", onChange);
  win.addEventListener("focus", onChange);
  win.addEventListener("blur", onLeave);
  win.addEventListener("pagehide", onLeave);
  return () => {
    onLeave();
    for (const type of INPUTS) win.removeEventListener(type, onInput, { capture: true });
    doc.removeEventListener("visibilitychange", onChange);
    win.removeEventListener("focus", onChange);
    win.removeEventListener("blur", onLeave);
    win.removeEventListener("pagehide", onLeave);
  };
}
