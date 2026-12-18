import { useEffect, type ReactNode } from "react";
import { LazyMotion, MotionConfig, MotionGlobalConfig } from "motion/react";
import { chunk } from "./chunk.js";
import { motionLoaded } from "./motion.js";

/**
 * Motion's features arrive after the first paint, in a chunk of their own:
 * the chat's first chunk holds only the small `m` components and
 * AnimatePresence. `domLayout` (animations, exits, gestures and layout
 * animation, which the sidebar's selection highlight needs) loads as the app
 * starts. Until it has, or if it cannot be fetched, an `m` element renders in
 * place, without animating (`entrance` in motion.ts).
 */
const loadFeatures = chunk(() => import("./motion-features.js").then((m) => { motionLoaded(); return m.domLayout; }));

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
  return <LazyMotion features={loadFeatures} strict>
    <MotionConfig reducedMotion="user">{children}</MotionConfig>
  </LazyMotion>;
}

