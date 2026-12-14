// Who made a memory write, as the ledger records it (`memory_writes.origin`).
// Resolved per tool call beside MemoryAccess (mcp/internal-server.ts): a dm:
// session's turn changes from one call to the next.

/** The two memory jobs that run inside a rollup turn of the owner's DM. */
export type MemoryRunJob = "pass" | "upkeep";

/** The owner's own turn on their DM session (any channel, their cron jobs and heartbeats too). */
export const TURN_ORIGIN = "turn";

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
  return `task:${id}`;
}

/**
 * A change made outside the memory tools (by hand, by a script), found by the
 * nightly scan (memory/outside.ts): the file's version on disk is not the one
 * the ledger and the last scan account for. Recorded without text, never
 * checked by the nightly check, counted by status.
 */
export const OUTSIDE_ORIGIN = "outside";
