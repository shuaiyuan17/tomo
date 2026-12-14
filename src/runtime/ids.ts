// The agent runtimes a session can run on. Neutral ground: no SDK imports, so
// the session registry and the CLI can name a runtime without loading one.

export const RUNTIME_IDS = ["claude", "opencode"] as const;
export type RuntimeId = typeof RUNTIME_IDS[number];
export const DEFAULT_RUNTIME: RuntimeId = "claude";

/**
 * The runtimes this build can open a session on. A runtime can be known by
 * name (its registry links are read and kept) before any session runs on it:
 * a link on such a runtime is not a conversation this build can resume.
 */
export const SESSION_RUNTIMES: readonly RuntimeId[] = ["claude"];

/** `raw` as a runtime this build knows, else undefined. */
export function parseRuntimeId(raw: unknown): RuntimeId | undefined {
  return (RUNTIME_IDS as readonly unknown[]).includes(raw) ? raw as RuntimeId : undefined;
}
