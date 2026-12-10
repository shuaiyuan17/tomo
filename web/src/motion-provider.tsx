import { useEffect, type ReactNode } from "react";
import { LazyMotion, MotionConfig, MotionGlobalConfig } from "motion/react";

/**
 * Motion's features arrive after the first paint, in chunks of their own:
 * the chat's first chunk holds only the small `m` components and
 * AnimatePresence. `domAnimation` (animations, exits, gestures) loads as the
 * app starts; `domLayout` (layout animation) only with the views that use it.
 */
const loadAnimation = () => import("./motion-features.js").then((m) => m.domAnimation);
export const loadLayout = () => import("./motion-layout.js").then((m) => m.domLayout);

/** With `prefers-reduced-motion: reduce`, every Motion animation (springs, fades, exits, imperative `animate()`) completes at once, as CSS ones do. */
export function syncReducedMotion(): () => void {
  const query = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
  if (!query) return () => {};
  const apply = () => { MotionGlobalConfig.instantAnimations = query.matches; };
  apply();
  query.addEventListener("change", apply);
  return () => query.removeEventListener("change", apply);
}

/** Wraps the app: `m` components only (strict), and reduced motion honoured. */
export function MotionProvider({ children }: { children: ReactNode }) {
  useEffect(() => syncReducedMotion(), []);
  return <LazyMotion features={loadAnimation} strict>
    <MotionConfig reducedMotion="user">{children}</MotionConfig>
  </LazyMotion>;
}

/** Around a view that animates layout (the Study's tab underline): fetches the layout feature with it. */
export function LayoutMotion({ children }: { children: ReactNode }) {
  return <LazyMotion features={loadLayout}>{children}</LazyMotion>;
}
