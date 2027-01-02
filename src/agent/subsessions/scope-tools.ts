import { isSpaceSessionKey } from "../../sessions/keys.js";

/**
 * What the session that owns a task calls its tools, for the notes that tell
 * it what to do next: a project's coordinator has tools of its own, every
 * other owning session the task_* ones. A note names only tools its reader has.
 */
export interface ScopeTools {
  spawn: string;
  message: string;
  cancel: string;
  /** Shows the brief and the whole report. */
  record: string;
  /** What a new task is briefed from when this one cannot go on. */
  soFar: string;
  /** Shows the last turns. */
  transcript: string;
  /** Takes a finished task out of "Needs you", on the owner's word. */
  done(id: string, report: number): string;
  /** How its words reach the owner when it is not answering them already. */
  tell: string;
  /** What to do when the owner still has to act on a finished task that no longer asks. */
  askAgain: string;
}

const OWNER: ScopeTools = {
  spawn: "task_spawn", message: "task_message", cancel: "task_cancel", record: "task_progress", transcript: "task_transcript",
  soFar: "its checkpoint (task_progress shows it)",
  done: (id, report) => `call task_done("${id}", ${report})`,
  tell: "send_message",
  askAgain: "put it back with task_needs_owner",
};

const PROJECT: ScopeTools = {
  spawn: "start_task", message: "message_task", cancel: "cancel_task", record: "read_task", transcript: "read_task",
  soFar: "its messages (read_task shows them)",
  done: (id, report) => `call set_task_resolved with task_id "${id}", resolved true and owner_done ${report}`,
  tell: "your reply here",
  askAgain: "tell the task with message_task, and it asks again",
};

export const scopeTools = (parentKey: string): ScopeTools => isSpaceSessionKey(parentKey) ? PROJECT : OWNER;
