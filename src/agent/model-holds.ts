import { log } from "../logger.js";

/** Told `true` when the model has a message, `false` when the model run that holds it is over. Pairs may repeat (a retry). */
export type OnModelHolds = (holds: boolean) => void;

/** The parts of an SDK event read here. */
interface RunEvent {
  type: string;
  uuid?: string;
  isReplay?: boolean;
  parent_tool_use_id?: string | null;
}

/**
 * Which of a Claude session's messages the model run in flight holds. Not the
 * same as whose turn it is: a turn lasts until its reply is delivered, and by
 * then the CLI may be running the next message.
 *
 * So `observe` must see each event as it arrives (`readAhead`), not when the
 * session gets to it: the event loop waits for each block's delivery.
 *
 * Messages are told apart by the client uuid Tomo sent them with, never by
 * text, which two people can both write. Any result ends every hold, with no
 * guess at whose it is: one that was another run's costs an unread message its
 * hold only until its own echo.
 *
 * When the CLI echoes, and where its results fall, is pinned against the real
 * one by tests/claude-cli-echo-contract.test.ts.
 */
export class ModelHolds {
  /** Messages the CLI has not echoed. */
  private readonly unread = new Map<string, OnModelHolds>();
  private readonly held = new Map<string, OnModelHolds>();

  /**
   * A message steered into a running turn: held once the CLI echoes it, which
   * it does as it puts it in the next model call. Not on the hand-off: calls
   * the model made before reading it may still run. Steers that missed the
   * turn and run as one batch are each echoed too. No echo: never held.
   */
  steered(uuid: string, tell: OnModelHolds): void {
    this.unread.set(uuid, tell);
  }

  /**
   * A message that is a turn of its own was handed to the CLI. Held at once:
   * its echo comes as late as the first answer, and only with steering on
   * (`--replay-user-messages`).
   */
  handedOff(uuid: string, tell: OnModelHolds): void {
    this.unread.set(uuid, tell);
    this.hold(uuid, tell);
  }

  /** The message settled, or is sent again under another uuid: nothing said of this one counts any more. */
  forget(uuid: string): void {
    this.unread.delete(uuid);
    this.release(uuid);
  }

  /** If it throws, it has said that nothing is held: the event may have been a result. */
  observe(event: RunEvent): void {
    try {
      this.read(event);
    } catch (err) {
      this.endAll();
      throw err;
    }
  }

  private read(event: RunEvent): void {
    if (event.parent_tool_use_id) return;
    if (event.type === "result") this.releaseAll();
    else if (event.type === "user" && event.isReplay === true && event.uuid !== undefined) this.echoed(event.uuid);
  }

  /** The session failed or closed: no run of it holds anything, or will. */
  endAll(): void {
    this.unread.clear();
    this.releaseAll();
  }

  private echoed(uuid: string): void {
    const tell = this.unread.get(uuid);
    if (!tell) return;
    this.unread.delete(uuid);
    this.hold(uuid, tell);
  }

  private hold(uuid: string, tell: OnModelHolds): void {
    if (this.held.has(uuid)) return;
    this.held.set(uuid, tell);
    this.say(tell, true);
  }

  private release(uuid: string): void {
    const tell = this.held.get(uuid);
    if (!tell) return;
    this.held.delete(uuid);
    this.say(tell, false);
  }

  private releaseAll(): void {
    for (const uuid of [...this.held.keys()]) this.release(uuid);
  }

  private say(tell: OnModelHolds, holds: boolean): void {
    try { tell(holds); } catch (err) { log.warn({ err, holds }, "onModelHolds threw"); }
  }
}

/** Synchronous, all three: a promise one returns is neither waited for nor caught. */
export interface ReadAheadHooks<T> {
  /** Shown each event at once, however long the consumer takes over the ones before it. */
  arrived: (event: T) => void;
  /** Nothing more will arrive. */
  ended: () => void;
  /** Shut the source down: the consumer left before its end. */
  close: () => void;
}

/**
 * The events of `source`, in order. Reading ahead adds no unbounded queue that
 * was not there: the SDK's Query (0.3.354) starts `readMessages()` in its
 * constructor, which moves every message from the CLI into an unbounded array
 * whether or not anyone iterates.
 *
 * A consumer that leaves early (a throw, a `return`) stops the reading and
 * closes the source, as `for await` over the source itself would. `close` does
 * it: the source's own `return()` waits behind the `next()` already asked for,
 * so it is called too and not waited for.
 *
 * A hook that throws is logged and costs the consumer nothing: no event, and
 * not the end.
 */
export async function* readAhead<T>(source: AsyncIterable<T>, { arrived, ended, close }: ReadAheadHooks<T>): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  const buffer: T[] = [];
  let over: { err?: unknown; failed: boolean } | undefined;
  let left = false;
  let wake: (() => void) | undefined;
  const safely = (hook: () => void) => {
    try { hook(); } catch (err) { log.warn({ err }, "A hook on an event stream threw"); }
  };
  void (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (left || next.done) break;
        buffer.push(next.value);
        safely(() => arrived(next.value));
        wake?.();
      }
      over = { failed: false };
    } catch (err) {
      over = { err, failed: true };
    }
    safely(ended);
    wake?.();
  })();
  try {
    for (;;) {
      while (buffer.length > 0) yield buffer.shift()!;
      if (over?.failed) throw over.err;
      if (over) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    left = true;
    if (!over) {
      const quietly = (err: unknown) => log.warn({ err }, "Closing an event stream its reader left failed");
      try { close(); } catch (err) { quietly(err); }
      try { Promise.resolve(iterator.return?.()).catch(quietly); } catch (err) { quietly(err); }
    }
  }
}
