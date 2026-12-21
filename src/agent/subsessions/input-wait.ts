/**
 * What a task has been sent and not read, and what that waits for: for
 * task_message's answer, task_status and the log. It only reads and tells.
 * Whether a turn runs is decided in service.ts (`waitsForSlot`, `drive`).
 */
import { log } from "../../logger.js";
import { parseTomoEvent } from "../../tomo-event.js";
import { joinedLine, type SubsessionInput, type SubsessionRecord } from "./types.js";

/**
 * The tasks using the slots. Only those of the asking task's own
 * conversation are named: the others are a count (a group is never told the
 * ids of the owner's tasks).
 */
export interface SlotHolders { ids: string[]; others: number }

export type InputWait =
  /** Every slot is taken. */
  | { on: "slot"; holders: SlotHolders }
  /** A `/compact` runs first. `holders`: every slot is taken as well, so it may wait for one after that. */
  | { on: "compact"; holders?: SlotHolders }
  /** The owner's answer to the task's question. */
  | { on: "answer" }
  /** Only the owner's own words bring it. */
  | { on: "owner" }
  /** Paused at a limit the owning session's own note lifts too. */
  | { on: "release" }
  /** Its turns with them failed or were stopped: any newer message brings them back. */
  | { on: "message" }
  /** The session registry could not be read, or a result not written: tried again by a timer. `holders`: as for a compact. */
  | { on: "retry"; holders?: SlotHolders }
  /**
   * The task's next turn: after the one running, or about to start. `holders`:
   * that one needs a slot, and every one is taken. `running`: a turn runs now,
   * and they join it at its next tool call (`joins`) or wait for the next one
   * (`next`: its backend takes no input mid-turn, or the task is not active).
   */
  | { on: "turn"; holders?: SlotHolders; running?: "joins" | "next" };

export interface UnreadMessage {
  from: "owner" | "main";
  /** When it reached the task (Unix ms), when its event says. */
  at?: number;
  /** Its start, on one line. */
  excerpt: string;
  /** A turn that carried it did not complete: the task may have seen it. */
  maybeSeen: boolean;
}

export interface UnreadMessages { messages: UnreadMessage[]; wait: InputWait }

const EXCERPT_MAX = 160;
/** How many of them task_status shows, oldest first. */
const LISTED_MAX = 10;

/** The messages (the owner's and the owning session's, not the harness's own input) past `through`. `unsavedSeen`: seen by a turn whose result could not be written. */
export function unreadMessages(record: SubsessionRecord, through: number, unsavedSeen = 0): UnreadMessage[] {
  const seenThrough = Math.max(record.seenThrough, unsavedSeen, record.remote?.deliveredThrough ?? 0);
  return record.pendingInput
    .filter((i): i is SubsessionInput & { from: "owner" | "main" } => i.seq > through && i.from !== "harness")
    .map((i) => {
      const event = parseTomoEvent(i.text);
      const at = event?.ts ? Date.parse(event.ts) : NaN;
      const words = i.words ?? event?.body ?? i.text;
      const excerpt = joinedLine(words, EXCERPT_MAX);
      return {
        from: i.from,
        ...(Number.isNaN(at) ? {} : { at }),
        excerpt: excerpt.length < joinedLine(words, Infinity).length ? `${excerpt}…` : excerpt,
        maybeSeen: i.seq <= seenThrough,
      };
    });
}

/** "s12, s15 and 1 from another conversation". */
function holdersText({ ids, others }: SlotHolders): string {
  const rest = others > 0 ? `${others} from ${others === 1 ? "another conversation" : "other conversations"}` : "";
  return [ids.join(", "), rest].filter(Boolean).join(" and ");
}

/** "every slot is taken (s12, s15)"; no holders: a limit of 0. */
function slotsTaken(holders: SlotHolders): string {
  const by = holdersText(holders);
  return by ? `every slot is taken (${by})` : "there is no slot (subsessions.maxRunning)";
}

function waitText(wait: InputWait): string {
  const thenSlot = "holders" in wait && wait.holders ? `, then for a free slot: ${slotsTaken(wait.holders)}` : "";
  switch (wait.on) {
    case "slot": return `waiting for a free slot: ${slotsTaken(wait.holders)}`;
    case "compact": return `waiting for the compact that is running${thenSlot}`;
    case "answer": return "kept for the owner's answer to its question";
    case "owner": return "kept until the owner's own word wakes it";
    case "release": return "kept while it is paused; a task_message of your own lets it go on, as the owner's word does";
    case "message": return "kept after its turn with them failed or was stopped; it gets them again with the next message sent to it";
    case "retry": return `its turn could not start or be recorded, and is tried again within a minute${thenSlot}`;
    case "turn":
      if (wait.running === "joins") return "they join its current turn at its next tool call";
      return thenSlot ? `waiting for its current turn to end${thenSlot}` : wait.running === "next" ? "its current turn takes no message mid-turn: it reads them with its next turn" : "it reads them with its next turn";
  }
}

/** task_status's lines: how many, what they wait for, and each one's start. */
export function unreadLines({ messages, wait }: UnreadMessages): string[] {
  const why = waitText(wait);
  const more = messages.length - LISTED_MAX;
  return [
    `Messages it has not read (${messages.length}, oldest first; ${why}):`,
    ...messages.slice(0, LISTED_MAX).map((m) => `- ${m.at === undefined ? "" : `${new Date(m.at).toISOString()} `}from ${m.from === "owner" ? "the owner" : "the main session"}${m.maybeSeen ? " (it may have seen it: a turn with it was cut short or failed)" : ""}: ${m.excerpt}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ];
}

/** The same for one line of the list. */
export function unreadMark({ messages, wait }: UnreadMessages): string {
  return `${messages.length} unread${wait.on === "compact" ? ", compacting" : "holders" in wait && wait.holders ? ", waiting for a slot" : ""}`;
}

/** What task_message adds when the message is not read with a turn now running or about to; undefined when it is. */
export function waitNote(wait: InputWait | undefined, fromOwner: boolean): string | undefined {
  // The owner's words never wait for a slot: no need to say how to skip one.
  const skip = fromOwner ? "" : " If this is the owner's own word, send it with attach_owner_message: that does not wait for a slot.";
  if (wait?.on === "slot") return `It has not read it yet: ${slotsTaken(wait.holders)}, and your own note waits for a free one. It is delivered by itself then; don't send it again.${skip}`;
  if (wait?.on !== "compact" && wait?.on !== "retry" && wait?.on !== "turn") return undefined;
  if (wait.on === "turn" && wait.running === "joins") return "Its turn is running: the message joins it at its next tool call.";
  if (wait.on === "turn" && !wait.holders && wait.running === "next") return "It has not read it yet: its current turn is still running and takes no message mid-turn. It reads it with its next turn; don't send it again.";
  if (wait.on === "turn" && !wait.holders) return undefined;
  const [now, then] = wait.on === "compact" ? ["it is being compacted", "the compact is done"]
    : wait.on === "retry" ? ["its turn can't start right now (tried again within a minute)", "it can run"]
    : ["its current turn is still running", "that turn has ended"];
  return wait.holders
    ? `It has not read it yet: ${now}, and ${slotsTaken(wait.holders)}. It is delivered by itself once ${then} and a slot is free; don't send it again.${skip}`
    : `It has not read it yet: ${now}. It is delivered by itself once ${then}; don't send it again.`;
}

/**
 * One log line when a finished task's messages start to wait for a slot, and
 * one when the turn that carries them starts, however often the scheduler
 * asks in between.
 */
export class SlotWaitLog {
  private readonly since = new Map<string, number>();

  constructor(private readonly now: () => number) {}

  waiting(id: string, holders: readonly string[], inputs: number): void {
    if (this.since.has(id)) return;
    this.since.set(id, this.now());
    log.info({ id, holders, inputs }, "A finished sub-session's messages wait for a free slot");
  }

  started(id: string, inputs: number): void {
    const since = this.since.get(id);
    if (since === undefined) return;
    this.since.delete(id);
    log.info({ id, inputs, waitedMs: this.now() - since }, "A finished sub-session's messages got a slot; starting the turn that carries them");
  }

  /** The task ended: so did its wait. */
  forget(id: string): void {
    this.since.delete(id);
  }
}
