// No imports: the web process's tool-card parser reads these without loading the store (and config.ts).
/** The todo primitive's value lists. The store's types, its zod schemas and the tool schemas all derive from these. */

/** Who makes the next move. */
export const WAITING_ON = ["me", "owner", "external"] as const;
export type WaitingOn = (typeof WAITING_ON)[number];

/** Who added an item, or resolved it. */
export const TODO_SOURCES = ["owner", "self"] as const;
export type TodoSource = (typeof TODO_SOURCES)[number];

/** What `todo_resolve` can do to an item. */
export const TODO_ACTIONS = ["done", "drop", "snooze", "handoff"] as const;
export type TodoAction = (typeof TODO_ACTIONS)[number];

/** How a finished item was closed (a line of `done.ndjson`). */
export const TODO_RESOLUTIONS = ["done", "drop"] as const;
export type TodoResolutionKind = (typeof TODO_RESOLUTIONS)[number];
