import { Check, Minus, Pause, X } from "lucide-react";
import type { WebTask } from "../../src/web/protocol.js";
import type { subsessionState } from "./subsessions.js";

/**
 * What a row of the Tasks rail is doing, as one small mark in front of its title. Each state has a
 * shape of its own, so none is told from another by colour alone: `running` a solid dot in a halo
 * that breathes (still under reduced motion), `active` the dot alone, `queued` a hollow ring,
 * `waiting` a pause, `needsYou` a filled badge with "!", `done` a check, `failed` a cross,
 * `stopped` a dash. At work with a plan, the dot is a disc filled as far as the plan has got. The mark is decoration: the row says its state in words beside it.
 */
export type MarkStatus = "running" | "active" | "queued" | "waiting" | "needsYou" | "done" | "failed" | "stopped";

const TASK_MARKS = { running: "running", completed: "done", failed: "failed", stopped: "stopped", ended: "stopped" } as const satisfies Record<WebTask["state"], MarkStatus>;
/** A task's mark; one that ended while work it started still runs is running. */
export function taskMark(state: WebTask["state"], childrenRunning = false): MarkStatus {
  return childrenRunning ? "running" : TASK_MARKS[state];
}

const SUBSESSION_MARKS = {
  working: "running", background: "running", active: "active", queued: "queued", waitingOwner: "needsYou", needsYou: "needsYou",
  waiting: "waiting", finished: "done", cancelled: "stopped", failed: "failed",
} as const satisfies Record<ReturnType<typeof subsessionState>, MarkStatus>;
export function subsessionMark(state: ReturnType<typeof subsessionState>): MarkStatus { return SUBSESSION_MARKS[state]; }

const ICON = "size-3.5";
function shape(status: MarkStatus) {
  switch (status) {
    case "running": return <span className="status-breathe relative block size-2 rounded-full bg-primary" />;
    case "active": return <span className="block size-2 rounded-full bg-primary" />;
    case "queued": return <span className="block size-2 rounded-full border-[1.5px] border-muted-foreground" />;
    case "waiting": return <Pause className="size-3 text-muted-foreground" strokeWidth={2.25} />;
    case "needsYou": return <svg viewBox="0 0 14 14" className={`${ICON} text-warn`}><circle cx="7" cy="7" r="7" fill="currentColor" />
      <path d="M7 3.4v4.4" stroke="var(--background)" strokeWidth="1.7" strokeLinecap="round" /><circle cx="7" cy="10.3" r="1" fill="var(--background)" /></svg>;
    case "done": return <Check className={`${ICON} text-muted-foreground`} strokeWidth={2.25} />;
    case "failed": return <X className={`${ICON} text-destructive`} strokeWidth={2.25} />;
    case "stopped": return <Minus className={`${ICON} text-muted-foreground`} strokeWidth={2.25} />;
  }
}

/** A task at work with a plan: a disc that fills clockwise as its steps are done. */
function Progress({ done, total }: { done: number; total: number }) {
  return <svg viewBox="0 0 14 14" className="size-3.5 -rotate-90 text-primary" data-progress={`${done}/${total}`}>
    <circle cx="7" cy="7" r="6.5" fill="currentColor" opacity="0.25" />
    <circle cx="7" cy="7" r="3.25" fill="none" stroke="currentColor" strokeWidth="6.5" pathLength="100" strokeDasharray={`${(done / total) * 100} 100`} className="transition-[stroke-dasharray] duration-500" />
  </svg>;
}

/** The mark, in a column as wide as the widest of them and as tall as the title's first line, so titles line up. */
export function StatusMark({ status, progress }: { status: MarkStatus; progress?: { done: number; total: number } }) {
  return <span aria-hidden="true" data-status-mark={status} className="flex h-[19.5px] w-3.5 shrink-0 items-center justify-center">{progress && (status === "running" || status === "active") ? <Progress {...progress} /> : shape(status)}</span>;
}
