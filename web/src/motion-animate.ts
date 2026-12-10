/**
 * Motion's imperative `animate()`, for a value let go by a finger (a swipe
 * springing back, a thrown window). Its own module so the chat's first chunk
 * never holds it: the Lightbox fetches it when it opens, the screen window's
 * chunk brings it.
 */
export { animate } from "motion/react";
