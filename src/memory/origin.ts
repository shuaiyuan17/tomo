// Who made a memory write, as the ledger records it (`memory_writes.origin`).
// Resolved per tool call beside MemoryAccess (mcp/internal-server.ts): a dm:
// session's turn changes from one call to the next.

import { taskSessionKey } from "../sessions/keys.js";

/** The two memory jobs that run inside a rollup turn of the owner's DM. */
export type MemoryRunJob = "pass" | "upkeep";

/** A turn on the owner's DM session that a message started (any channel). */
export const TURN_ORIGIN = "turn";

/**
 * A turn on the owner's DM session that nobody sent (a cron job, a heartbeat,
 * continuity) and no message joined: what it saves it read or concluded, so
 * the nightly check does not look for the owner's words behind it.
 */
export const UNSENT_ORIGIN = "auto";

/**
 * `pass:<YYYY-MM-DD>` (the daily memory pass for that day) or
 * `upkeep:<YYYY-Www>` (the weekly upkeep for that week).
 */
export function memoryRunOrigin(job: MemoryRunJob, period: string): string {
  return `${job}:${period}`;
}

/** A group's turn: its own session, or its turn on the owner's session while summoned. Without one group (a batch spanning several chats): `group:mixed`. */
export function groupOrigin(groupKey: string | undefined): string {
  return `group:${groupKey ?? "mixed"}`;
}

/** A sub-session's write (`task:s12`). */
export function taskOrigin(id: string): string {
  return taskSessionKey(id);
}

/** An edit made outside the memory tools: recorded without text, never checked. */
export const OUTSIDE_ORIGIN = "outside";
