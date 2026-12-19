import type { SubsessionServiceDeps } from "./service-types.js";
import type { SubsessionRecord } from "./types.js";

/** A record as far as picking its backend needs it. */
export type TaskRef = Pick<SubsessionRecord, "id" | "sessionKey"> & { backend?: SubsessionRecord["backend"] };

/**
 * What every collaborator of SubsessionService reads from it. Each one gets a
 * host object of its own: these members, and the few more it needs. All read
 * at call time.
 */
export interface ServiceHost {
  deps(): SubsessionServiceDeps;
  now(): number;
  /** A task's record, undefined when it has none or the table cannot be read. */
  safeGet(id: string): SubsessionRecord | undefined;
  /** The same by session key; undefined too for a key that is not a task's. */
  safeByKey(key: string): SubsessionRecord | undefined;
  /** Runs it; a throw is logged, never passed on. */
  safely(fn: () => void, what: string): void;
  /** Run an outward effect now, or once the service is live (SubsessionService.outward). */
  outward(effect: () => void): void;
}
