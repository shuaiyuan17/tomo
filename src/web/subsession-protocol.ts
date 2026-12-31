/**
 * What a sub-session's page shows of its plan, its updates and its reports
 * (part of WebSubsessionDetail), apart so protocol.ts stays readable. Every
 * client imports them from protocol.ts, which re-exports them.
 */
/** `by`: "main" (its session asked), "limit" (configured size), "auto" (the SDK's). Token counts when known. */
export interface WebSubsessionCompaction { at: number; by: "main" | "limit" | "auto"; before?: number; after?: number }
/** A step of a task's plan not done (task_plan). `left`: not done when the task finished; stays so after a reopen until the task sets a new plan. */
export interface WebSubsessionPlanStep { text: string; status: "pending" | "in_progress" | "left" }
/** A plan step the task marked done, with its one-line result. */
/** `earlier`: done before the task was last reopened, so not counted in `progress`. */
export interface WebSubsessionDoneStep { at: number; text: string; result?: string; earlier?: true }
/** A lifecycle milestone shown among a task's updates (drawn from its status changes). */
export type WebSubsessionMilestone = "started" | "waitingOwner" | "finished" | "reopened" | "cancelled" | "failed";
/** One entry of "Decisions and updates": a line the task recorded (task_update), or a milestone of its lifecycle. */
export type WebSubsessionUpdate =
  /** `plan`: the reason the task gave for changing its plan. */
  | { at: number; kind: "update"; text: string; plan?: true }
  /** `reason`: why it was cancelled or failed, when the record says. */
  | { at: number; kind: "milestone"; milestone: WebSubsessionMilestone; reason?: string };
export interface WebSubsessionEarlierReport { seq: number; text: string; truncated?: true }
/** A file a report carries (task_finish `attachments`), served by `GET /api/v1/subsessions/<task id>/attachments/<id>`; `image`: a picture (else a download). `gone`: the store no longer has it (pruned by age or size), so there is nothing to open. */
export interface WebSubsessionAttachment { id: string; name: string; title?: string; size: number; image?: true; gone?: true }
export interface WebSubsessionPastReport { round: number; at?: number; after?: number; text: string; truncated?: true; attachments?: WebSubsessionAttachment[] }

/** `sessionId`: the group's conversation, as the sessions list names it. */
export interface WebSubsessionGroup { sessionId: string; title?: string }
/** `sessionId`: the project's conversation, as the sessions list names it. */
export interface WebSubsessionParent { kind: "project"; sessionId: string; title?: string }
