import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { isGroupSessionKey, rawSessionKey } from "../sessions/keys.js";
import type { ReplyTarget } from "../sessions/types.js";
import { sharedTomoDb } from "../db/index.js";
import { formatTomoEvent, markOwnerAudience, neutralizeTomoEventTags } from "../tomo-event.js";
import type { UsageSource } from "../usage/ledger.js";
import type { DurableInbox } from "./durable-inbox.js";
import type { InboundItem } from "./inbound-batcher.js";
import { inboxIdsOf, type InboundTranscript } from "./inbound-transcript.js";

/**
 * Group turns waiting for the owner's session to reload on the shared prompt
 * (`src/agent/AGENTS.md`). Nothing here decides a turn may run: one taken off
 * goes through the same dispatch and comes back if refused again. One list per
 * key, ordered by `since`: a later group turn joins rather than overtakes
 * (`mustWait`), and no group message steers past it (`holdsSteers`). The
 * owner's turns never wait here.
 *
 * Across a restart: a message keeps its inbox row `received`, marked with its
 * place; a background turn is a `deferred_turns` row from `reserve` until the
 * model has it; a scheduled job gives its claim back and is simply due again.
 * The owner is told once after WAITING_NOTICE_MS and on give-up past
 * `maxWaitMs`; the group never.
 */

/** A group's background turn handed to the owner's session, as it is written to disk. */
export interface BackgroundTurn {
  via: "cron" | "restart";
  prompt: string;
  audiences: string[];
  /** The work, for the owner's session (a pending note). Never posted to a chat. */
  what: string;
  usageSource?: UsageSource;
  showTyping?: boolean;
  suppressDelivery?: boolean;
  deliveryTarget?: ReplyTarget;
}

interface DeferredInbound {
  kind: "inbound";
  since: number;
  /** One message each: only once they can run are passive groups' messages read together (`passive`). */
  items: InboundItem[];
  passive: boolean;
}

export interface DeferredBackground {
  kind: "background";
  since: number;
  turn: BackgroundTurn;
  /** Its `deferred_turns` row; absent for a scheduled job, and when the row could not be written. */
  rowId?: number;
  /** Runs it again (with the caller's own callbacks). Absent for one read back from disk. */
  run?: (waiting: WaitingTurn) => Promise<TurnEnd>;
  /** A scheduled job: the scheduler keeps it, so it is not written here. Told each time it starts to wait, and when it is given up. */
  scheduled?: { waiting(): void; givenUp(): void };
  /** Shutdown found it still waiting: it never started. */
  onShutdown?: () => void;
  /** The caller's answer, once the turn ran or was given up. */
  settle: (ok: boolean) => void;
}

export type DeferredTurn = DeferredInbound | DeferredBackground;

/** What a background turn that waited carries into its next attempt. */
export interface WaitingTurn {
  /** Its place in line; absent before the first attempt. */
  since?: number;
  rowId?: number;
}

/** What a background turn's attempt came to: its outcome, or the answer of the turn now waiting here. */
export type TurnEnd = boolean | { deferred: Promise<boolean> };

/** Can a group's turn run on the key now? `never`: not while the session is on the model it has. */
type SharedTurnReadiness = "ready" | "busy" | "never";

export interface DeferredGroupTurnsDeps {
  readiness(sessionKey: string): SharedTurnReadiness;
  /** Put waiting turns back on the session's queue, in order; `done` when the queue is past them. */
  requeue(sessionKey: string, turns: readonly DeferredTurn[], done: () => void): void;
  /** Tell the owner, privately, that these are still waiting. False when they could not be told. */
  tellWaiting(sessionKey: string, turns: readonly DeferredTurn[], never: boolean): Promise<boolean>;
  /** These are given up: put it on record and tell the owner. False when neither was possible. */
  giveUp(sessionKey: string, turns: readonly DeferredTurn[]): Promise<boolean>;
  maxWaitMs(): number;
  store: DeferredTurnStore | undefined;
  now?: () => number;
  pollMs?: number;
}

const DEFERRED_POLL_MS = 5_000;
/** The owner hears that a group's turn is waiting after this long. */
export const WAITING_NOTICE_MS = 30 * 60_000;
/** A list that was refused again waits this long per refusal in a row (the attempt itself held the queue), up to the cap. */
const RETRY_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/** Turns given up are told together, at most this often. */
const GIVE_UP_EVERY_MS = 30 * 60_000;

interface Waiting {
  turns: DeferredTurn[];
  /** Refusals since a turn last ran. */
  refusals: number;
  notBefore: number;
  told: boolean;
  /** A notice that did not reach the owner is not tried again before this: it may have arrived after all. */
  tellAfter: number;
  gaveUpAt: number;
  /** An owner notice is on its way. */
  telling: boolean;
  /** Lists put back on the session's queue that it has not worked off yet. */
  requeued: number;
}

export class DeferredGroupTurns {
  private readonly keys = new Map<string, Waiting>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly now: () => number;
  private lastPlace = 0;

  constructor(private readonly deps: DeferredGroupTurnsDeps) {
    this.now = deps.now ?? Date.now;
  }

  has(sessionKey: string): boolean {
    return (this.keys.get(sessionKey)?.turns.length ?? 0) > 0;
  }

  /**
   * Must a group's turn wait because others are ahead of it? `since`: its own
   * place when it waited already; a new one is behind everything.
   */
  mustWait(sessionKey: string, since?: number): boolean {
    if (since === undefined) return this.holdsSteers(sessionKey);
    return this.keys.get(sessionKey)?.turns.some((t) => t.since < since) ?? false;
  }

  /** Put a background turn on disk before it is queued, so a restart from here on does not lose it. */
  reserve(sessionKey: string, turn: BackgroundTurn): number | undefined {
    return this.deps.store?.add(sessionKey, this.now(), turn);
  }

  /** Must a group's message go through the queue rather than steer into a running turn? */
  holdsSteers(sessionKey: string): boolean {
    return this.has(sessionKey) || (this.keys.get(sessionKey)?.requeued ?? 0) > 0;
  }

  /** When a turn starts to wait: its place in line too, so no two are alike. */
  place(): number {
    this.lastPlace = Math.max(this.now(), this.lastPlace + 1);
    return this.lastPlace;
  }

  /**
   * Keep a turn until it can run. `refused`: it was tried and refused (the
   * next try waits a little longer each time), not merely behind others.
   */
  add(sessionKey: string, turn: DeferredTurn, refused: boolean): void {
    if (turn.kind === "background" && !turn.scheduled) {
      if (turn.rowId === undefined) turn.rowId = this.deps.store?.add(sessionKey, turn.since, turn.turn);
      else this.deps.store?.setSince(turn.rowId, turn.since);
    }
    if (turn.kind === "background") turn.scheduled?.waiting();
    this.lastPlace = Math.max(this.lastPlace, turn.since);
    if (this.stopped) {
      if (turn.kind === "background") this.refuseForShutdown(turn);
      return;
    }
    const waiting = this.keys.get(sessionKey)
      ?? { turns: [], refusals: 0, notBefore: 0, told: false, tellAfter: 0, gaveUpAt: 0, telling: false, requeued: 0 };
    this.keys.set(sessionKey, waiting);
    // By place, not at the end: what a restart left comes back from two tables.
    const behind = waiting.turns.findIndex((t) => t.since > turn.since);
    waiting.turns.splice(behind < 0 ? waiting.turns.length : behind, 0, turn);
    if (refused) {
      waiting.refusals++;
      waiting.notBefore = this.now() + (waiting.refusals < 2 ? 0 : Math.min(MAX_BACKOFF_MS, RETRY_BACKOFF_MS * (waiting.refusals - 1)));
    }
    log.info({ sessionKey, waiting: waiting.turns.length, refused }, "Group turn waiting for the owner's session; nothing is said in the group");
    this.schedule();
  }

  /** Rows a previous run left, oldest first. Called once, before the inbox is replayed. */
  load(): void {
    for (const { id, sessionKey, since, turn } of this.deps.store?.list() ?? []) {
      this.add(sessionKey, { kind: "background", since, turn, rowId: id, settle: () => {} }, false);
    }
  }

  /** The model has a waiting turn's prompt: it is not run again, and the owner may be told of the next wait. */
  ran(sessionKey: string, rowId?: number): void {
    this.drop(rowId);
    const waiting = this.keys.get(sessionKey);
    if (!waiting) return;
    waiting.refusals = 0;
    waiting.told = false;
    waiting.tellAfter = 0;
  }

  /** A background turn ended for good without the model having it (an error its policy reported). */
  drop(rowId: number | undefined): void {
    if (rowId === undefined) return;
    this.deps.store?.remove(rowId);
    if (this.deps.store?.hasRemovals) this.schedule();
  }

  /** Shutdown: hand back every waiting inbound message, and answer the scheduler for its jobs. Rows stay for the next start. */
  drainForShutdown(): Map<string, InboundItem[]> {
    this.stopped = true;
    this.deps.store?.retryRemovals();
    clearTimeout(this.timer);
    this.timer = undefined;
    const inbound = new Map<string, InboundItem[]>();
    for (const [key, { turns }] of this.keys) {
      for (const turn of turns) {
        if (turn.kind === "inbound") inbound.set(key, [...(inbound.get(key) ?? []), ...turn.items]);
        else this.refuseForShutdown(turn);
      }
    }
    this.keys.clear();
    return inbound;
  }

  private refuseForShutdown(turn: DeferredBackground): void {
    turn.onShutdown?.();
    turn.settle(false);
  }

  private schedule(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.poll();
      if ([...this.keys.values()].some((w) => w.turns.length > 0) || this.deps.store?.hasRemovals) this.schedule();
    }, this.deps.pollMs ?? DEFERRED_POLL_MS);
    this.timer.unref();
  }

  /** One look at every key: give up, run, or tell. */
  poll(): void {
    if (this.stopped) return;
    this.deps.store?.retryRemovals();
    const now = this.now();
    for (const [key, waiting] of this.keys) {
      if (waiting.turns.length === 0) continue;
      try {
        this.expire(key, waiting, now);
        const [oldest] = waiting.turns;
        if (oldest === undefined) continue;
        const readiness = this.deps.readiness(key);
        if (readiness === "ready" && now >= waiting.notBefore) {
          const turns = mergePassive(waiting.turns);
          waiting.turns = [];
          waiting.requeued++;
          log.info({ sessionKey: key, count: turns.length }, "The owner's session can serve a group again; running the waiting turns in order");
          this.deps.requeue(key, turns, () => { waiting.requeued--; });
          continue;
        }
        const never = readiness === "never";
        if (!waiting.told && !waiting.telling && now >= waiting.tellAfter && (never || now - oldest.since >= WAITING_NOTICE_MS)) {
          waiting.telling = true;
          waiting.tellAfter = now + WAITING_NOTICE_MS;
          void this.deps.tellWaiting(key, [...waiting.turns], never)
            .then((told) => { waiting.told = told; }, (err) => { log.warn({ err, sessionKey: key }, "Could not tell the owner about waiting group turns"); })
            .finally(() => { waiting.telling = false; });
        }
      } catch (err) {
        log.error({ err, sessionKey: key }, "Could not check the group turns waiting on a session");
      }
    }
  }

  private expire(key: string, waiting: Waiting, now: number): void {
    const max = this.deps.maxWaitMs();
    if (now - waiting.gaveUpAt < GIVE_UP_EVERY_MS) return;
    const old = waiting.turns.filter((t) => now - t.since >= max);
    if (old.length === 0) return;
    waiting.gaveUpAt = now;
    waiting.turns = waiting.turns.filter((t) => !old.includes(t));
    log.warn({ sessionKey: key, count: old.length }, "Group turns waited too long for the owner's session; giving them up");
    void this.deps.giveUp(key, old).then((settled) => {
      for (const turn of old) {
        if (turn.kind !== "background") continue;
        // Neither recorded nor told: the row stays, and the next start says so.
        if (settled) this.drop(turn.rowId);
        turn.scheduled?.givenUp();
        turn.settle(false);
      }
    }, (err) => log.error({ err, sessionKey: key }, "Could not give up group turns that waited too long"));
  }
}

export interface GroupWaitNoticesDeps {
  transcript: Pick<InboundTranscript, "groupLabels">;
  /** Read at call time: a test swaps the inbox after construction. */
  inbox: () => DurableInbox | undefined;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
  queuePendingNote: (sessionKey: string, note: string) => boolean;
}

/** What the owner is told about group turns waiting on a session, and closing their inbox rows when they are given up. Holds no state. */
export class GroupWaitNotices {
  constructor(private readonly deps: GroupWaitNoticesDeps) {}

  /** DeferredGroupTurnsDeps.tellWaiting. */
  tellWaiting(_sessionKey: string, turns: readonly DeferredTurn[], never: boolean): Promise<boolean> {
    return this.deps.notifyOwner(never
      ? ownerT("notices")("group.waitingOwnerModel", this.deferredTurnsLabel(turns))
      : ownerT("notices")("group.waitingOwner", this.deferredTurnsLabel(turns)));
  }

  /** DeferredGroupTurnsDeps.giveUp. Goes through `this.tellDeferredGivenUp`, which a test spies on. */
  async giveUpDeferredTurns(key: string, turns: readonly DeferredTurn[]): Promise<boolean> {
    const settled = await this.tellDeferredGivenUp(
      key,
      deferredTurnGroups(turns),
      turns.length,
      turns.flatMap((turn) => (turn.kind === "background" ? [turn.turn.what] : [])),
    );
    if (settled) this.deps.inbox()?.markDone(turns.flatMap((turn) => (turn.kind === "inbound" ? inboxIdsOf(turn.items) : [])));
    else log.warn({ sessionKey: key }, "Given-up group turns could be neither recorded nor told; their records stay open for the next start");
    return settled;
  }

  async tellDeferredGivenUp(sessionKey: string, groups: readonly string[], count: number, background: readonly string[]): Promise<boolean> {
    const label = this.deps.transcript.groupLabels(groups);
    let ownerTold = false;
    try {
      ownerTold = await this.deps.notifyOwner(ownerT("notices")("group.gaveUpOwner", { group: label, count }));
    } catch (err) {
      log.warn({ err }, "Could not tell the owner about group turns that were given up");
    }
    const noted = this.deps.queuePendingNote(sessionKey, markOwnerAudience(formatTomoEvent(
      "summon-busy",
      `${count} turn(s) from the group ${neutralizeTomoEventTags(label)} waited too long for this session and were not run${background.length > 0 ? ` (${background.join("; ")})` : ""}. Nothing reached you for them; a message from the group is in the conversation history. The group was told nothing. ${ownerTold
        ? "The owner has been sent a notice about it."
        : "The owner could NOT be told (their chat was unreachable): tell them, with send_message if this turn's own reply is not delivered to them."}`,
    )));
    return noted || ownerTold;
  }

  private deferredTurnsLabel(turns: readonly DeferredTurn[]): { group: string; count: number } {
    return { group: this.deps.transcript.groupLabels(deferredTurnGroups(turns)), count: turns.length };
  }
}

function deferredTurnGroups(turns: readonly DeferredTurn[]): string[] {
  return [...new Set(turns.flatMap((turn) => (turn.kind === "inbound"
    ? turn.items.map((it) => rawSessionKey(it.channel.name, it.message.chatId))
    : turn.turn.audiences.filter((a) => isGroupSessionKey(a)))))];
}

/** Messages of passive groups that waited next to each other become one turn, as a batch that piled up behind a turn does. */
function mergePassive(turns: readonly DeferredTurn[]): DeferredTurn[] {
  const out: DeferredTurn[] = [];
  for (const turn of turns) {
    const last = out.at(-1);
    if (turn.kind === "inbound" && turn.passive && last?.kind === "inbound" && last.passive) {
      out[out.length - 1] = { ...last, items: [...last.items, ...turn.items] };
    } else {
      out.push(turn);
    }
  }
  return out;
}

/** The `deferred_turns` table: a group's background turns that outlive the process. Never throws. */
export class DeferredTurnStore {
  /** Rows of turns that ran whose delete failed: tried again, since a restart would run them twice. */
  private readonly toRemove = new Set<number>();

  constructor(private readonly dbPath: string) {}

  add(sessionKey: string, since: number, turn: BackgroundTurn): number | undefined {
    try {
      const db = sharedTomoDb(this.dbPath);
      return db.transaction(() => {
        db.run("INSERT INTO deferred_turns (session_key, since, turn) VALUES (?, ?, ?)", sessionKey, since, JSON.stringify(turn));
        return db.get<{ id: number }>("SELECT last_insert_rowid() AS id")?.id;
      });
    } catch (err) {
      log.error({ err, sessionKey }, "Could not store a waiting group turn; a restart before it runs loses it");
      return undefined;
    }
  }

  /** Its place in line. Best effort: lost, a restart may run it out of order. */
  setSince(id: number, since: number): void {
    try {
      const db = sharedTomoDb(this.dbPath);
      db.transaction(() => { db.run("UPDATE deferred_turns SET since = ? WHERE id = ? AND since <> ?", since, id, since); });
    } catch (err) {
      log.warn({ err, id }, "Could not store a waiting group turn's place in line");
    }
  }

  remove(id: number): void {
    this.toRemove.add(id);
    this.retryRemovals();
  }

  get hasRemovals(): boolean {
    return this.toRemove.size > 0;
  }

  retryRemovals(): void {
    for (const id of this.toRemove) {
      try {
        const db = sharedTomoDb(this.dbPath);
        db.transaction(() => { db.run("DELETE FROM deferred_turns WHERE id = ?", id); });
        this.toRemove.delete(id);
      } catch (err) {
        log.error({ err, id }, "Could not remove a group turn that ran from the waiting ones; trying again (a restart before that could run it twice)");
      }
    }
  }

  list(): Array<{ id: number; sessionKey: string; since: number; turn: BackgroundTurn }> {
    try {
      return sharedTomoDb(this.dbPath)
        .all<{ id: number; session_key: string; since: number; turn: string }>("SELECT id, session_key, since, turn FROM deferred_turns ORDER BY since, id")
        .map((row) => ({ id: row.id, sessionKey: row.session_key, since: row.since, turn: JSON.parse(row.turn) as BackgroundTurn }));
    } catch (err) {
      log.error({ err }, "Could not read the group turns left waiting; they stay stored for the next start");
      return [];
    }
  }
}
