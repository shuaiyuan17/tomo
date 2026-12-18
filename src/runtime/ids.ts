// The agent runtimes a session can run on. Neutral ground: no SDK imports, so
// the session registry and the CLI can name a runtime without loading one.

export const RUNTIME_IDS = ["claude", "opencode"] as const;
export type RuntimeId = typeof RUNTIME_IDS[number];
export const DEFAULT_RUNTIME: RuntimeId = "claude";

/**
 * The runtimes whose links the session store treats as its own: the ones
 * `getSdkSessionId` and `listSdkSessionIds` answer with, `hasSessionLink`
 * counts as a conversation to resume, and `cleanupExpired` may end
 * (sessions/store.ts, store-support.ts). NOT the runtimes this build opens
 * sessions on: OpenCode sessions are opened (runtime/select.ts) but are left
 * out on purpose, because the Claude path opens the SDK's files under
 * whatever `getSdkSessionId` returns and must never be handed an OpenCode
 * id (src/agent/CLAUDE.md); the OpenCode side reads its link with
 * `sessionIdOn(key, "opencode")`. It widens only once the store can end an
 * OpenCode session (src/sessions/CLAUDE.md). A runtime known by name alone
 * (its links read and kept) is not in it either.
 */
export const SESSION_RUNTIMES: readonly RuntimeId[] = ["claude"];

/** `raw` as a runtime this build knows, else undefined. */
export function parseRuntimeId(raw: unknown): RuntimeId | undefined {
  return (RUNTIME_IDS as readonly unknown[]).includes(raw) ? raw as RuntimeId : undefined;
}
