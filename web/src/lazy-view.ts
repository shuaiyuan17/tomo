import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import type { Chunk } from "./chunk.js";

/**
 * React.lazy over a chunk() that does not suspend once the chunk is here. React keeps a Suspense fallback up for
 * 300 ms, so suspending even for one tick makes a preloaded view wait that long. React.lazy takes any thenable,
 * and reads the result at once when `then` calls back at once; a promise never does.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the constraint React.lazy itself has
export function lazyView<T, C extends ComponentType<any>>(load: Chunk<T>, pick: (module: T) => C): LazyExoticComponent<C> {
  return lazy(() => {
    const here = load.loaded();
    if (here === undefined) return load().then((module) => ({ default: pick(module) }));
    return { then: (done: (value: { default: C }) => void) => { done({ default: pick(here) }); } } as Promise<{ default: C }>;
  });
}
