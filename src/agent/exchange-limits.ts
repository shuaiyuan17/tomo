/**
 * What keeps two of the owner's conversations from writing to each other
 * without end: a wake for each direction once in a while, and after
 * EXCHANGE_RUN messages with no word of the owner's in either one the next is
 * refused and the owner is told once. Kept per pair, in Tomo's database, in
 * the write that leaves the message: a restart resets nothing.
 */
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { sharedTomoDb } from "../db/index.js";
import { metaValue, setMeta } from "../db/legacy.js";
import { isRecord } from "../is-record.js";

/** Messages two conversations may exchange, both directions together, with no word of the owner's in either. */
export const EXCHANGE_RUN = 10;
/** One wake for each direction of a pair in this long; a message that asks for one sooner rides the next turn. */
export const EXCHANGE_WAKE_WINDOW_MS = 15 * 60_000;

/** What is kept per pair, whichever of them wrote. */
export interface ExchangeState {
  /** When each message since the owner last spoke was left (ms epoch). */
  run: number[];
  /** When a message of each party, by its id, last woke the other. */
  wokeAt: Record<string, number>;
  /** When the owner was told that the two have stopped. */
  toldAt?: number;
}

export interface ExchangeStore {
  /** The pair's state; undefined when it has none. Throws when it cannot be read. */
  load(a: string, b: string): ExchangeState | undefined;
  /** Write it, inside the database write the caller has open: throws when it cannot. */
  write(a: string, b: string, state: ExchangeState): void;
  /** Run `fn` as one database write. Throws when it did not commit. */
  commit(fn: () => void): void;
}

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseState(raw: string): ExchangeState {
  const state: unknown = JSON.parse(raw);
  if (!isRecord(state) || !Array.isArray(state.run) || !state.run.every(isTime) || !isRecord(state.wokeAt) || !Object.values(state.wokeAt).every(isTime)
    || (state.toldAt !== undefined && !isTime(state.toldAt))) throw new Error("The state of an exchange does not parse");
  return state as unknown as ExchangeState;
}

/** In Tomo's database (`meta`), one row per pair. */
export function exchangeStore(dbPath: string): ExchangeStore {
  const keyOf = (a: string, b: string): string => `project_exchange:${[a, b].sort().join(":")}`;
  return {
    load(a, b) {
      const raw = metaValue(sharedTomoDb(dbPath), keyOf(a, b));
      return raw === undefined ? undefined : parseState(raw);
    },
    write(a, b, state) { setMeta(sharedTomoDb(dbPath), keyOf(a, b), JSON.stringify(state)); },
    commit(fn) { sharedTomoDb(dbPath).transaction(fn); },
  };
}

/** One side of an exchange: its id among the pairs, its conversation, and its name as the owner knows it. */
export interface ExchangeParty { id: string; key: string; title: string }

export interface ExchangeLimitsDeps {
  store: ExchangeStore;
  /** When the owner themselves last wrote in the conversation `key` (sessions/owner-said.ts). Throws when it cannot be read. */
  ownerSpokeAt(key: string): number | undefined;
  /** Can a conversation be woken for its notes now? Not while background tasks are off. */
  canWake(): boolean;
  /** Put a line of the harness's for the owner in the conversation `key`, with no push. Throws when it could not be recorded. */
  tellOwner(key: string, text: OwnerText): void;
  now(): number;
}

export class ExchangeLimits {
  constructor(private readonly deps: ExchangeLimitsDeps) {}

  /** Where the two stand, for one message from `from` to `to`. Throws when it cannot be read: then nothing may go out. */
  between(from: ExchangeParty, to: ExchangeParty): Exchange {
    const state = this.deps.store.load(from.id, to.id) ?? { run: [], wokeAt: {} };
    const spokeAt = Math.max(this.deps.ownerSpokeAt(from.key) ?? 0, this.deps.ownerSpokeAt(to.key) ?? 0);
    return new Exchange(this.deps, from, to, { ...state, run: state.run.filter((at) => at > spokeAt) }, spokeAt);
  }
}

export class Exchange {
  constructor(private readonly deps: ExchangeLimitsDeps, private readonly from: ExchangeParty, private readonly to: ExchangeParty,
    private readonly state: ExchangeState, private readonly spokeAt: number) {}

  /** They have written each other as often as they may with no word of the owner's. */
  get full(): boolean { return this.state.run.length >= EXCHANGE_RUN; }

  /** Whether a message of `from` may wake `to` now, or why not. */
  wake(): "now" | "soon" | "off" {
    const last = this.state.wokeAt[this.from.id];
    if (last !== undefined && this.deps.now() - last < EXCHANGE_WAKE_WINDOW_MS) return "soon";
    return this.deps.canWake() ? "now" : "off";
  }

  /** Count one message, inside the database write that leaves it. */
  count(woke: boolean): void {
    const now = this.deps.now();
    this.deps.store.write(this.from.id, this.to.id, { run: [...this.state.run, now], wokeAt: woke ? { ...this.state.wokeAt, [this.from.id]: now } : this.state.wokeAt });
  }

  /** Tell the owner where `from` writes that the two have stopped, once until they speak again. False: they could not be told. */
  tellStopped(): boolean {
    if (this.state.toldAt !== undefined && this.state.toldAt > this.spokeAt) return true;
    try {
      // The line last, in the same write: one that could not be recorded leaves no mark, so it is tried again.
      this.deps.store.commit(() => {
        this.deps.store.write(this.from.id, this.to.id, { ...this.state, toldAt: this.deps.now() });
        this.deps.tellOwner(this.from.key, ownerT("notices")("exchangeStopped", { title: this.to.title, count: EXCHANGE_RUN }));
      });
      return true;
    } catch (err) {
      log.warn({ err, from: this.from.id, to: this.to.id }, "Could not tell the owner that two conversations stopped writing to each other");
      return false;
    }
  }
}
