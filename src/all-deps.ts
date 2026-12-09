/**
 * For the place production builds a deps object: `{ … } satisfies AllDeps<T>`.
 * Optional deps are optional for the tests' sake; one forgotten in production
 * compiles and quietly turns a feature off. Here every key has to be written
 * (its value may still be undefined). `MayOmit`: keys production leaves out.
 */
export type AllDeps<T, MayOmit extends keyof T = never> =
  { [K in Exclude<keyof T, MayOmit>]: T[K] } & Pick<T, MayOmit>;
