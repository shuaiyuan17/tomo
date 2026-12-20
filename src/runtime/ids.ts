// The agent runtimes a session can run on. Neutral ground: no SDK imports, so
// the session registry and the CLI can name a runtime without loading one.

export const RUNTIME_IDS = ["claude", "opencode"] as const;
export type RuntimeId = typeof RUNTIME_IDS[number];
export const DEFAULT_RUNTIME: RuntimeId = "claude";

/**
 * The runtimes whose links the session store treats as its own (resume,
 * `getSdkSessionId`, `cleanupExpired`). Not OpenCode: the Claude path opens SDK
 * files under whatever `getSdkSessionId` returns and must never get an
 * OpenCode id; OpenCode reads its link with `sessionIdOn(key, "opencode")`.
 */
export const SESSION_RUNTIMES: readonly RuntimeId[] = ["claude"];

/** `raw` as a runtime this build knows, else undefined. */
export function parseRuntimeId(raw: unknown): RuntimeId | undefined {
  return (RUNTIME_IDS as readonly unknown[]).includes(raw) ? raw as RuntimeId : undefined;
}
