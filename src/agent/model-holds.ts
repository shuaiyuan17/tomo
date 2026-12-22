import { log } from "../logger.js";

/** Told `true` when the model has a message, `false` when the model run that holds it is over. Pairs may repeat (a retry). */
export type OnModelHolds = (holds: boolean) => void;

/** The parts of an SDK event read here. */
interface RunEvent {
  type: string;
  uuid?: string;
  isReplay?: boolean;
  parent_tool_use_id?: string | null;
  subtype?: string;
  num_turns?: number;
  result?: unknown;
  is_error?: boolean;
  origin?: { kind?: string };
  user_message_uuids?: unknown;
  user_message_uuid?: unknown;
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
 * text, which two people can both write.
 */
export class ModelHolds {
  /** Steered messages the CLI has not echoed. */
  private readonly unread = new Map<string, OnModelHolds>();
  /** `echoed`: seen inside a run, so the next result ends it whatever that result says of itself. */
  private readonly held = new Map<string, { tell: OnModelHolds; echoed: boolean }>();
  private sawAssistant = false;

  /**
   * A message steered into a running turn: held once the CLI echoes it, which
   * it does as it puts it in the next model call. Not on the hand-off: calls
   * the model made before reading it may still run. Steers that missed the
   * turn and run as one batch are each echoed too. No echo: never held.
   */
  steered(uuid: string, tell: OnModelHolds): void {
    this.unread.set(uuid, tell);
  }

  /** A steered message settled: an echo of it now would say nothing. */
  forget(uuid: string): void {
    this.unread.delete(uuid);
  }

  /** A message that is a turn of its own was handed to the CLI. */
  handedOff(uuid: string, tell: OnModelHolds): void {
    this.hold(uuid, tell, false);
  }

  observe(event: RunEvent): void {
    if (event.parent_tool_use_id) return;
    if (event.type === "assistant") this.sawAssistant = true;
    else if (event.type === "user" && event.isReplay === true && event.uuid !== undefined) this.echoed(event.uuid);
    else if (event.type === "result") this.runEnded(event);
  }

  /** The session failed or closed: no run of it holds anything. */
  endAll(): void {
    this.end(() => true);
  }

  private echoed(uuid: string): void {
    const held = this.held.get(uuid);
    if (held) { held.echoed = true; return; }
    const tell = this.unread.get(uuid);
    if (!tell) return;
    this.unread.delete(uuid);
    this.hold(uuid, tell, true);
  }

  /**
   * Another run's result can come between a message's hand-off and its own run
   * (LiveSession.attributeResult): it does not end that message's.
   */
  private runEnded(result: RunEvent): void {
    const named = Array.isArray(result.user_message_uuids) ? result.user_message_uuids : [result.user_message_uuid];
    const empty = result.subtype === "success" && !result.is_error && result.num_turns === 0 && !result.result && !this.sawAssistant;
    this.sawAssistant = false;
    const anothers = result.origin?.kind === "task-notification" || empty;
    this.end((uuid, echoed) => echoed || !anothers || named.includes(uuid));
  }

  private hold(uuid: string, tell: OnModelHolds, echoed: boolean): void {
    this.held.set(uuid, { tell, echoed });
    this.say(tell, true);
  }

  private end(over: (uuid: string, echoed: boolean) => boolean): void {
    for (const [uuid, { tell, echoed }] of this.held) {
      if (!over(uuid, echoed)) continue;
      this.held.delete(uuid);
      this.say(tell, false);
    }
  }

  private say(tell: OnModelHolds, holds: boolean): void {
    try { tell(holds); } catch (err) { log.warn({ err, holds }, "onModelHolds threw"); }
  }
}

/** The events of `source` in order, each shown to `arrived` at once, however long the consumer takes over the ones before it. */
export async function* readAhead<T>(source: AsyncIterable<T>, arrived: (event: T) => void, ended: () => void): AsyncGenerator<T> {
  const buffer: T[] = [];
  let over: { err?: unknown; failed: boolean } | undefined;
  let wake: (() => void) | undefined;
  void (async () => {
    try {
      for await (const event of source) {
        arrived(event);
        buffer.push(event);
        wake?.();
      }
      over = { failed: false };
    } catch (err) {
      over = { err, failed: true };
    }
    ended();
    wake?.();
  })();
  for (;;) {
    while (buffer.length > 0) yield buffer.shift()!;
    if (over?.failed) throw over.err;
    if (over) return;
    await new Promise<void>((resolve) => { wake = resolve; });
  }
}
