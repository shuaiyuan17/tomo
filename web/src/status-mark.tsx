import type { WebTask } from "../../src/web/protocol.js";
import type { subsessionState } from "./subsessions.js";

/**
 * What a row is doing, as one small mark in front of its title. The marks are one family: a ring
 * of one size and one stroke, told apart by what is in it, so none is told from another by colour
 * alone. `queued` the ring dashed and empty; `active` a dot in it; `running` the dot in a halo that
 * breathes (still under reduced motion); `waiting` two bars; `done` a check, `failed` a cross,
 * `stopped` a dash. Only `needsYou` is filled, with "!". At work with a plan, the ring is drawn as
 * far round as the plan has got. The mark is decoration: the row says its state in words beside it.
 */
export type MarkStatus = "running" | "active" | "queued" | "waiting" | "needsYou" | "done" | "failed" | "stopped";

const TASK_MARKS = { running: "running", completed: "done", failed: "failed", stopped: "stopped", ended: "stopped" } as const satisfies Record<WebTask["state"], MarkStatus>;
/** A task's mark; one that ended while work it started still runs is running. */
export function taskMark(state: WebTask["state"], childrenRunning = false): MarkStatus {
  return childrenRunning ? "running" : TASK_MARKS[state];
}

const SUBSESSION_MARKS = {
  working: "running", background: "running", memory: "waiting", active: "active", queued: "queued", waitingOwner: "needsYou", needsYou: "needsYou",
  waiting: "waiting", finished: "done", cancelled: "stopped", failed: "failed",
} as const satisfies Record<ReturnType<typeof subsessionState>, MarkStatus>;
/** A state this page does not know has the mark of one that waits. */
export function subsessionMark(state: ReturnType<typeof subsessionState>): MarkStatus { return Object.hasOwn(SUBSESSION_MARKS, state) ? SUBSESSION_MARKS[state] : "waiting"; }

const INSIDE = { waiting: "M6.4 5.7v4.6M9.6 5.7v4.6", done: "M5.3 8.3l1.9 1.9 3.6-4", failed: "M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2", stopped: "M5.5 8h5" } as const;
const TONE: Record<MarkStatus, string> = { running: "text-primary", active: "text-primary", queued: "text-muted-foreground", waiting: "text-muted-foreground", needsYou: "text-warn", done: "text-muted-foreground", failed: "text-destructive", stopped: "text-muted-foreground" };

function Mark({ status, progress }: { status: MarkStatus; progress?: { done: number; total: number } | undefined }) {
  if (status === "needsYou") return <svg viewBox="0 0 14 14" className={`size-3.5 ${TONE.needsYou}`}><circle cx="7" cy="7" r="7" fill="currentColor" />
    <path d="M7 3.4v4.4" stroke="var(--background)" strokeWidth="1.7" strokeLinecap="round" /><circle cx="7" cy="10.3" r="1" fill="var(--background)" /></svg>;
  const atWork = status === "running" || status === "active";
  const plan = atWork && progress && progress.total > 0 ? progress : undefined;
  return <span className={`relative block size-3.5 ${TONE[status]}`} {...(plan ? { "data-progress": `${plan.done}/${plan.total}` } : {})}>
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="absolute inset-0 size-full">
      {status === "queued" ? <circle cx="8" cy="8" r="6.25" strokeDasharray="1.6 2.33" />
        : atWork ? <circle cx="8" cy="8" r="6.25" opacity={plan ? 0.28 : 0.45} />
        : <circle cx="8" cy="8" r="6.25" />}
      {plan && plan.done > 0 ? <circle cx="8" cy="8" r="6.25" pathLength="100" strokeDasharray={`${(plan.done / plan.total) * 100} 100`} transform="rotate(-90 8 8)" className="transition-[stroke-dasharray] duration-(--motion-grow)" /> : null}
      {status in INSIDE ? <path d={INSIDE[status as keyof typeof INSIDE]} /> : null}
    </svg>
    {atWork ? <span className={`absolute top-1/2 left-1/2 block size-1.5 -translate-1/2 rounded-full bg-primary ${status === "running" ? "status-breathe [--halo:-1.3px] [--halo-swell:0.84]" : ""}`} /> : null}
  </span>;
}

/** The mark, in a column as wide as the widest of them and as tall as the title's first line, so titles line up. */
export function StatusMark({ status, progress }: { status: MarkStatus; progress?: { done: number; total: number } }) {
  return <span aria-hidden="true" data-status-mark={status} className="flex h-5 w-3.5 shrink-0 items-center justify-center"><Mark status={status} progress={progress} /></span>;
}
