import type { Channel } from "../channels/types.js";
import { sharedTomoDb } from "../db/index.js";
import { deleteMeta, setMeta } from "../db/legacy.js";
import { log } from "../logger.js";
import type { OwnerRouter } from "../router.js";
import { isGroupSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import type { PauseStore } from "../sessions/pause-store.js";
import { formatTomoEvent } from "../tomo-event.js";
import { classifyTurnError } from "./api-errors.js";
import { SdkResultError, typedApiErrorOf } from "./sdk-result.js";
import { turnRan, type TurnOutcome } from "./turn-outcome.js";
import { GUESS_DELAYS_MS, RESET_MARGIN_MS, SAME_RESET_MS, TRANSIENT_WAKE_DELAY_MS, isAccountWideLimit, usageLimitResetOf, type ArmedWake, type UsageLimitHit, type UsageLimitHook } from "./usage-limit-reset.js";

/**
 * A group where Tomo was addressed and whose turn failed on a usage limit
 * gets one turn once the limit has reset. A group's own session has no
 * heartbeat: the messages it could not answer sit in its conversation (the
 * CLI keeps each prompt, with the limit error after it), and nothing starts
 * the turn that would read them until someone writes again.
 *
 * One wake per session per reset time, never more: a wake that hits the limit
 * again is armed again only for a later reset than the one it was run for.
 * The one exception: a wake a stop cut short is run once more after the start.
 * The owner's session is left alone (its heartbeat already reads what it
 * missed), and so is a group nobody addressed Tomo in, as after a restart.
 */

/**
 * A turn's failure, told to its usage-limit hook when it was a usage limit
 * (by the typed API error, else the text), with the reset time the SDK gave
 * when it gave one, or transient trouble (`transient`). Returns what the hook
 * says it armed for it, if anything. Never throws: it runs in a turn's error handling.
 */
export function tellUsageLimit(hook: UsageLimitHook | undefined, detail: string, err?: unknown): ArmedWake | undefined {
  if (!hook) return undefined;
  const cls = classifyTurnError(detail, typedApiErrorOf(err));
  if (cls !== "usage-limit" && cls !== "transient") return undefined;
  const resetsAt = err instanceof SdkResultError ? err.limitResetsAt : undefined;
  const window = err instanceof SdkResultError ? err.limitWindow : undefined;
  try {
    return hook(cls === "transient" ? { detail, transient: true }
      : { detail, ...(resetsAt !== undefined ? { resetsAt } : {}), ...(resetsAt !== undefined && window !== undefined ? { window } : {}) }) ?? undefined;
  } catch (hookErr) {
    log.warn({ err: hookErr }, "Usage-limit hook failed");
    return undefined;
  }
}

/** A session's wake, as stored: `meta` row `limit_wake:<session key>`. */
export interface UsageLimitWakeMark {
  /** Where a reply to the last message that failed would go. */
  target: { channelName: string; chatId: string };
  /** A message that failed addressed Tomo. */
  addressed: boolean;
  /** When the first and the last turn of this episode failed. */
  firstMissedAt: number;
  lastMissedAt: number;
  /** When the wake is due; absent: none is armed. */
  dueAt?: number;
  /** The reset the armed wake waits for; absent on an armed wake: a retry at a guess. */
  resetsAt?: number;
  /** The window that reset is of, when the SDK named it (see `isAccountWideLimit`). */
  window?: string;
  /** The latest reset time a wake was run for. */
  triedResetsAt?: number;
  /** Wakes run at a guess, with no reset time known. */
  guesses: number;
  /** A stop cut a wake short after the model had it: it is run once more, never again (it may have answered, or have asked for the restart). */
  cutOnce?: boolean;
  /** The armed wake is for transient trouble, not a limit (`UsageLimitHit.transient`): its prompt says so, and it spends no guess. */
  transient?: boolean;
}

const WAKE_PREFIX = "limit_wake:";
/** `;` follows `:`, so the two bound every such key. */
const WAKE_PREFIX_END = "limit_wake;";

/** The marks, in Tomo's database. Never throws: a mark that could not be written is reported by `false`. */
export class UsageLimitWakeStore {
  constructor(private readonly dbPath: string) {}

  /** Marks that do not parse are left as they are and read as none; unreadable, none this start. */
  load(): Map<string, UsageLimitWakeMark> {
    const out = new Map<string, UsageLimitWakeMark>();
    try {
      const db = sharedTomoDb(this.dbPath);
      for (const { key, value } of db.all<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key >= ? AND key < ? ORDER BY key", WAKE_PREFIX, WAKE_PREFIX_END)) {
        const mark = parseMark(value);
        if (mark) out.set(key.slice(WAKE_PREFIX.length), mark);
        else log.warn({ sessionKey: key.slice(WAKE_PREFIX.length) }, "A usage-limit wake mark does not parse; left as it is");
      }
    } catch (err) {
      log.warn({ err, path: this.dbPath }, "Could not read the usage-limit wakes owed; none this start");
    }
    return out;
  }

  save(key: string, mark: UsageLimitWakeMark): boolean {
    return this.write(key, (db) => setMeta(db, WAKE_PREFIX + key, JSON.stringify(mark)));
  }

  delete(key: string): boolean {
    return this.write(key, (db) => { deleteMeta(db, WAKE_PREFIX + key); });
  }

  private write(key: string, fn: (db: ReturnType<typeof sharedTomoDb>) => void): boolean {
    try {
      const db = sharedTomoDb(this.dbPath);
      db.transaction(() => fn(db));
      return true;
    } catch (err) {
      log.warn({ err, path: this.dbPath, sessionKey: key }, "Could not store a usage-limit wake mark");
      return false;
    }
  }
}

function parseMark(raw: string): UsageLimitWakeMark | undefined {
  try {
    const mark = JSON.parse(raw) as UsageLimitWakeMark;
    return typeof mark.firstMissedAt === "number" && typeof mark.lastMissedAt === "number" && typeof mark.guesses === "number"
      && typeof mark.target?.channelName === "string" && typeof mark.target.chatId === "string" ? mark : undefined;
  } catch {
    return undefined;
  }
}

/** What waking a group after a usage limit needs. All read at call time. */
export interface UsageLimitWakesDeps {
  store: Pick<UsageLimitWakeStore, "load" | "save" | "delete">;
  router: Pick<OwnerRouter, "isAllowed">;
  pauses: Pick<PauseStore, "state">;
  getChannel(name: string): Channel | undefined;
  /** The owner's session a group is summoned into now, if any (its own session's turns go there). */
  summonedDmKeyForGroupSession(key: string): string | undefined;
  enqueueForSession(key: string, task: () => Promise<void>): Promise<void>;
  /** The wake turn itself (BackgroundTurns.runUsageLimitWake); `onUsageLimit` when it fails on the limit too. Undefined when none was run. */
  runWakeTurn(key: string, prompt: string, target: { channel: Channel; chatId: string }, onUsageLimit: UsageLimitHook): Promise<TurnOutcome | undefined>;
  /**
   * The session's automated turns are held for a full context
   * (agent/context-block.ts), and a turn sent now would wait (ContextBlock.wouldHold):
   * its wake would be refused for size. The wake stays owed, unspent and without
   * a timer, until `reopened`.
   */
  contextBlocked?(key: string): boolean;
  isStopping(): boolean;
  now?: () => number;
}

/** An episode whose last failure is older than this is over: a failure after it starts a new one. */
const EPISODE_MAX_AGE_MS = 24 * 60 * 60_000;
/** A group silent this long since its last failed turn is not woken: nobody is waiting. */
const WAKE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** A mark with no wake armed is kept this long past its last failure (usage windows are at most a week). */
const SPENT_MARK_MAX_AGE_MS = 8 * 24 * 60 * 60_000;
/** Before another look at a wake that could not run now (its channel not up, its mark not written). Timer-driven, never at once. */
const HELD_RETRY_MS = 5 * 60_000;
/** `setTimeout` fires at once past this. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** At a start: after the channels have had time to connect. */
const START_DELAY_MS = 30_000;

function ago(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

/** The wake turn's prompt. It carries no message: each is in the conversation already, and a second copy would read as said twice. */
export function usageLimitWakePrompt(mark: Pick<UsageLimitWakeMark, "firstMissedAt" | "lastMissedAt" | "cutOnce" | "transient">, now: number): string {
  const first = ago(now - mark.firstMissedAt);
  const last = ago(now - mark.lastMissedAt);
  const when = first === last ? `about ${first} ago` : `between about ${first} and ${last} ago`;
  return formatTomoEvent("inbox",
    (mark.transient
      ? "The API was busy or limiting requests when your turn in this chat ran, and it failed after Claude Code's retries; this is one more try. "
      : "The usage limit that stopped your turns in this chat has reset. ")
    + `Messages arrived here ${when} that you could not answer: `
    + `each is already in your conversation above, followed by the ${mark.transient ? "API" : "limit"} error where a reply would be, so read them there (they are not repeated here). `
    + "Nobody in the chat was told why you were silent. If a reply is still useful, give one now, for all of them together, "
    + "and say in a few words that it is late. "
    + (mark.cutOnce ? "You were already woken for this once, and a restart cut that turn short: do not repeat anything it did or said. " : "")
    + "If the conversation has moved on, you have answered since, or nothing is owed, reply NO_REPLY.", { name: "limit-wake" });
}

export class UsageLimitWakes {
  private marks = new Map<string, UsageLimitWakeMark>();
  /** Due, and held while the session's context is full: no timer looks at them until `reopened`. */
  private heldForContext = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private loaded = false;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly deps: UsageLimitWakesDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** At start, once channels are added: the marks a previous run left, each wake at its time (one already past, shortly). */
  start(): void {
    this.stopped = false;
    this.marks = this.deps.store.load();
    this.loaded = true;
    const now = this.now();
    for (const [key, mark] of this.marks) {
      // A spent mark only says which reset was tried: of no use once its episode is long over.
      if (mark.dueAt === undefined && now - mark.lastMissedAt > SPENT_MARK_MAX_AGE_MS) this.forget(key);
      else if (mark.dueAt !== undefined && mark.dueAt < now + START_DELAY_MS) mark.dueAt = now + START_DELAY_MS;
    }
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The session may take an automated turn again (ContextBlock.onMayRun): a wake held for its full context runs now. */
  reopened(key: string): void {
    if (this.heldForContext.delete(key)) this.schedule();
  }

  /** Nothing is owed on `key` any more: a message's turn there read what was missed, or /new began another conversation. */
  settled(key: string): void {
    // Before start() the marks are on disk only (a replayed message's turn can end that early).
    if (isGroupSessionKey(key) && (this.marks.has(key) || !this.loaded)) this.forget(key);
  }

  /**
   * A turn on the group `key`'s own session failed on a usage limit: a
   * message's, or the wake's own (`wake`). Arms the session's wake at the
   * reset, or leaves the one armed. Never throws: it runs in a turn's error
   * handling.
   */
  missed(key: string, hit: UsageLimitHit, from: { target: { channelName: string; chatId: string }; addressed: boolean; wake?: boolean }): boolean {
    try {
      if (!isGroupSessionKey(key) || this.stopped) return false;
      // One try after transient trouble, never a loop: the wake's own failure arms nothing.
      if (hit.transient && from.wake) {
        log.info({ sessionKey: key }, "The wake after transient API trouble failed on it too; none armed again");
        return false;
      }
      const now = this.now();
      const old = this.marks.get(key);
      const mark = this.episodeMark(key, old, from, now);
      // Chatter nobody addressed to Tomo: its turn was most likely to stay silent, so nothing is owed.
      if (!mark.addressed) return false;
      const resetsAt = hit.transient ? undefined : usageLimitResetOf(hit, now);
      if (hit.transient) {
        // A wake already armed (a limit's, or this trouble's) is kept.
        if (mark.dueAt === undefined) {
          mark.dueAt = now + TRANSIENT_WAKE_DELAY_MS;
          mark.transient = true;
        }
      } else if (resetsAt !== undefined) {
        if (mark.triedResetsAt !== undefined && resetsAt <= mark.triedResetsAt + SAME_RESET_MS) {
          log.info({ sessionKey: key, resetsAt: new Date(resetsAt).toISOString() }, "Usage limit hit again before a later reset was named; the wake for this reset already ran, none armed");
        } else {
          mark.resetsAt = resetsAt;
          mark.dueAt = Math.max(resetsAt, now) + RESET_MARGIN_MS;
          delete mark.transient;
          if (hit.window !== undefined && hit.resetsAt === resetsAt) mark.window = hit.window;
          else delete mark.window;
        }
      } else if (mark.dueAt === undefined) {
        const delay = GUESS_DELAYS_MS[mark.guesses];
        if (delay === undefined) {
          log.info({ sessionKey: key, guesses: mark.guesses }, "Usage limit with no reset time, and every wake at a guess used; left for the session's next turn");
        } else {
          mark.dueAt = now + delay;
          delete mark.transient;
        }
      }
      this.marks.set(key, mark);
      if (!this.deps.store.save(key, mark)) log.warn({ sessionKey: key }, "A usage-limit wake is armed in memory only; a restart before it runs loses it");
      if (mark.dueAt !== undefined && (old?.dueAt !== mark.dueAt)) {
        log.info({ sessionKey: key, dueAt: new Date(mark.dueAt).toISOString(), reset: mark.transient ? "transient" : mark.resetsAt !== undefined ? "known" : "guessed" }, "Usage limit or API trouble: the group is woken later");
      }
      this.schedule();
      return mark.dueAt !== undefined;
    } catch (err) {
      log.warn({ err, sessionKey: key }, "Could not arm a usage-limit wake");
      return false;
    }
  }

  /** The session's mark with this failure counted: the episode's own, or a new episode's. */
  private episodeMark(key: string, old: UsageLimitWakeMark | undefined, from: { target: { channelName: string; chatId: string }; addressed: boolean; wake?: boolean }, now: number): UsageLimitWakeMark {
    // A long quiet ended the episode the old mark was about.
    // The wake's own failure is the same episode whatever its age, and is not a message missed.
    const carries = old !== undefined
      && (from.wake === true || now - old.lastMissedAt <= EPISODE_MAX_AGE_MS);
    return carries
      ? { ...old, target: from.target, addressed: old.addressed || from.addressed, ...(from.wake ? {} : { lastMissedAt: now, cutOnce: undefined }) }
      // Which reset a wake was run for outlives the episode: that reset is never tried twice.
      : { target: from.target, addressed: from.addressed, firstMissedAt: now, lastMissedAt: now, guesses: 0, ...(old?.triedResetsAt !== undefined ? { triedResetsAt: old.triedResetsAt } : {}) };
  }

  /** One timer, for the earliest wake due. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // Nothing is armed during a stop: a wake it cut short is due at once, and would be looked at in a loop.
    if (this.stopped || this.running || this.deps.isStopping()) return;
    let earliest: number | undefined;
    for (const [key, mark] of this.marks) {
      if (this.heldForContext.has(key)) continue;
      if (mark.dueAt !== undefined && (earliest === undefined || mark.dueAt < earliest)) earliest = mark.dueAt;
    }
    if (earliest === undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runDue();
    }, Math.min(Math.max(0, earliest - this.now()), MAX_TIMER_MS));
    this.timer.unref?.();
  }

  /**
   * The wakes due now, one after another, the longest silent first. Not side
   * by side: one that hits an account-wide limit again says so for all, and
   * the rest wait for that reset unspent. A per-model limit, or one whose
   * window the SDK did not name, moves only the group that hit it.
   */
  private async runDue(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const now = this.now();
      const due = [...this.marks.entries()]
        .filter(([, mark]) => mark.dueAt !== undefined && mark.dueAt <= now)
        .sort(([, a], [, b]) => a.firstMissedAt - b.firstMissedAt)
        .map(([key]) => key);
      for (let i = 0; i < due.length; i++) {
        if (this.stopped || this.deps.isStopping()) break;
        const key = due[i]!;
        await this.wake(key);
        const after = this.marks.get(key);
        if (after?.dueAt === undefined || after.resetsAt === undefined || after.dueAt <= this.now()) continue;
        if (!isAccountWideLimit(after.window)) continue;
        // It hit the account's limit again: the others would too.
        for (const other of due.slice(i + 1)) this.postpone(other, after.resetsAt, after.dueAt, after.window!);
        break;
      }
    } catch (err) {
      log.error({ err }, "Usage-limit wakes failed");
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  private postpone(key: string, resetsAt: number, dueAt: number, window: string): void {
    const mark = this.marks.get(key);
    if (!mark || mark.dueAt === undefined) return;
    const moved = { ...mark, resetsAt, dueAt, window };
    this.marks.set(key, moved);
    this.deps.store.save(key, moved);
    log.info({ sessionKey: key, dueAt: new Date(dueAt).toISOString() }, "Usage-limit wake moved to the later reset another group's wake was told of");
  }

  private forget(key: string): void {
    this.marks.delete(key);
    this.heldForContext.delete(key);
    this.deps.store.delete(key);
  }

  /** Why `key` cannot have its wake at all, the way it could not have a turn for a message now. */
  private notNow(key: string, mark: UsageLimitWakeMark): string | undefined {
    const raw = parseRawSessionKey(key);
    if (!isGroupSessionKey(key) || !raw) return "not a group's own session";
    if (!this.deps.router.isAllowed(raw.channelName, raw.chatId)) return "group not allowlisted";
    if (this.deps.pauses.state(key) === "paused") return "group paused";
    if (this.deps.summonedDmKeyForGroupSession(key)) return "group summoned into the owner's session";
    if (!mark.addressed) return "Tomo was not addressed";
    if (this.now() - mark.lastMissedAt > WAKE_MAX_AGE_MS) return "too old to answer";
    return undefined;
  }

  private async wake(key: string): Promise<void> {
    const mark = this.marks.get(key);
    if (!mark || mark.dueAt === undefined) return;
    if (this.unknownPause(key)) return;
    const why = this.notNow(key, mark);
    const channel = why === undefined ? this.deps.getChannel(mark.target.channelName) : undefined;
    if (!channel) {
      log.info({ sessionKey: key, why: why ?? "no channel to answer on" }, "Usage-limit wake dropped; the session's next turn reads what it missed");
      this.forget(key);
      return;
    }
    if (channel.reachable?.() === false) {
      // An answer sent now would fail and use the wake up.
      log.info({ sessionKey: key, channel: channel.name }, "Usage-limit wake held: its channel is not reachable yet");
      this.hold(key, mark);
      return;
    }
    // Before it is spent: a turn there now would be refused for size, and the wake is still owed.
    if (this.holdForContext(key)) return;
    // Spent before it runs, and on disk: a wake that takes Tomo down, or
    // fails on the limit with the same reset named, is not run a second time.
    const spent: UsageLimitWakeMark = { ...mark, ...(mark.resetsAt !== undefined ? { triedResetsAt: mark.resetsAt } : mark.transient ? {} : { guesses: mark.guesses + 1 }) };
    delete spent.dueAt;
    delete spent.resetsAt;
    delete spent.window;
    delete spent.transient;
    if (!this.deps.store.save(key, spent)) {
      this.hold(key, mark);
      return;
    }
    this.marks.set(key, spent);
    let cut = false;
    let cutOnce = false;
    try {
      await this.deps.enqueueForSession(key, async () => {
        if (this.deps.isStopping()) {
          cut = true;
          return;
        }
        // While this waited in the queue: settled, or a turn ahead of it hit the limit again and armed the next wake.
        const current = this.marks.get(key);
        if (!current || current.dueAt !== undefined) {
          log.info({ sessionKey: key }, "Usage-limit wake no longer needed, or due again later; none run");
          return;
        }
        const whyNow = this.notNow(key, current);
        if (whyNow !== undefined) {
          log.info({ sessionKey: key, why: whyNow }, "Usage-limit wake dropped; the session's next turn reads what it missed");
          this.forget(key);
          return;
        }
        // The context filled while it waited: given back unspent, as it was before it was taken.
        if (this.holdForContext(key)) {
          this.marks.set(key, mark);
          this.deps.store.save(key, mark);
          return;
        }
        log.info({ sessionKey: key, channel: channel.name, addressed: mark.addressed }, "Waking the group now its usage limit has reset");
        const outcome = await this.deps.runWakeTurn(key, usageLimitWakePrompt(mark, this.now()), { channel, chatId: mark.target.chatId },
          (hit) => (this.missed(key, hit, { target: mark.target, addressed: mark.addressed, wake: true }) ? "group" : undefined));
        const ran = outcome !== undefined && turnRan(outcome);
        // A turn a stop cut short ends as a silent one. It can be told so before `isStopping` is true.
        cutOnce = outcome?.cutShort === true;
        cut = cutOnce || outcome?.end === "refused-shutdown" || (!ran && this.deps.isStopping());
        if (ran && !cut) this.forget(key);
      });
    } catch (err) {
      log.error({ err, sessionKey: key }, "Usage-limit wake failed in queue");
    }
    if (!cut) return;
    // Shutdown has begun, and the mark put back is due already: no timer may run it in this process.
    this.stop();
    const after = this.marks.get(key);
    if (!after || after.dueAt !== undefined || (cutOnce && mark.cutOnce)) return;
    const kept = cutOnce ? { ...mark, cutOnce } : mark;
    this.marks.set(key, kept);
    this.deps.store.save(key, kept);
  }

  /** True when the session's context is full: the wake is held, due, until the session takes turns again. */
  private holdForContext(key: string): boolean {
    if (!this.deps.contextBlocked?.(key)) return false;
    this.heldForContext.add(key);
    log.info({ sessionKey: key, turn: "usage-limit wake" }, "Automated turn held without a model call (the session's context is full; the wake runs once it takes turns again)");
    return true;
  }

  /**
   * pauses.json could not be read, so whether the group is paused is unknown:
   * the mark stays on disk for a start that can read it, and leaves this run's
   * schedule (no retry this run).
   */
  private unknownPause(key: string): boolean {
    if (this.deps.pauses.state(key) !== "unknown") return false;
    log.info({ sessionKey: key }, "Usage-limit wake held for the next start: whether the group is paused is unknown (pauses.json could not be read)");
    this.marks.delete(key);
    return true;
  }

  private hold(key: string, mark: UsageLimitWakeMark): void {
    const held = { ...mark, dueAt: this.now() + HELD_RETRY_MS };
    this.marks.set(key, held);
    this.deps.store.save(key, held);
  }
}
