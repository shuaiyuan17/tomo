/**
 * One reader of the host's event stream, for every session on it.
 *
 * The stream has no session filter and no replay, and the host ends it for a
 * reader that falls 4,096 events behind. So exactly one loop reads it, and it
 * never waits for anybody: each event goes straight into the queue of the
 * session it names, which grows as far as that session's consumer lags. A
 * session that is slow to deliver a reply holds up nobody else, and cannot
 * make the host drop the stream. A queue has a limit all the same, far above
 * what a turn produces: past it the backlog is dropped and the session is
 * told `lost`, never left with a silent gap.
 *
 * When the stream ends or fails, events were lost and cannot be asked for
 * again. Every open queue is told (`lost`; not a second time while one is
 * still unread at its tail), in order with its events, and the pump
 * subscribes again after a pause that grows while the stream keeps failing or
 * ending early. What a
 * session does about it is the session's: one with a turn in flight fails
 * that turn, one without has nothing to fail. A queue can only be opened
 * while the pump is attached, so a prompt is never sent into a stream nobody
 * reads.
 *
 * It also answers the one question nobody else will. A session's tools are
 * permitted by Tomo's plugin, call by call (plugin.ts, "No gate, no tool");
 * where the plugin is not in place OpenCode asks instead, and waits. The pump
 * rejects every such question, which fails the tool call and ends the turn,
 * and tells the session `unguarded`.
 */
import { log } from "../../logger.js";
import type { OpencodeHost, RawEvent } from "./host.js";

export type PumpItem =
  | { kind: "event"; event: RawEvent }
  /** The stream was lost before this point, or the queue overflowed: events of this session may be missing. */
  | { kind: "lost"; error: Error }
  /**
   * OpenCode asked for a permission in this session, so Tomo's plugin is not
   * in place where it runs. The question was rejected (the tool did not run
   * and the turn ends). The session must not prompt again as it is.
   */
  | { kind: "unguarded"; action: string };

/** One session's events, in order. Iterate it from one place; `close()` ends the iteration and drops what was not read yet. */
export interface SessionEvents extends AsyncIterable<PumpItem> {
  close(): void;
}

export interface EventPumpOptions {
  /** Pauses between attempts to subscribe again, the last one repeated. An empty list is the default one. */
  backoffMs?: readonly number[];
  /** How long a stream must have stayed attached for the pauses to start over. A stream that connects and ends sooner counts as one more failure. */
  stableMs?: number;
  /** The most items a queue holds unread. */
  maxQueued?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** An event that names no open session: nobody asked for what it reports. */
  onUnrouted?: (event: RawEvent) => void;
  onStreamLost?: (error: Error) => void;
}

const STOPPED = Symbol("stopped");
const PUMP_STOPPED = "The OpenCode event pump was stopped";
const DEFAULT_BACKOFF_MS = [250, 1_000, 5_000, 15_000] as const;
const DEFAULT_STABLE_MS = 30_000;
const DEFAULT_MAX_QUEUED = 20_000;
const MAX_ANSWERED = 1_000;
const REJECT_RETRIES = 3;
const REJECT_RETRY_MS = 1_000;

class Queue implements SessionEvents {
  private readonly items: PumpItem[] = [];
  private waiter: ((result: IteratorResult<PumpItem>) => void) | undefined;
  private closed = false;

  constructor(private readonly maxQueued: number, private readonly onClose: () => void) {}

  push(item: PumpItem): void {
    if (this.closed) return;
    // A `lost` right behind one still unread says nothing new. One the reader
    // has already taken does not count: a loss after it may cut a turn
    // started since, and the reader must hear of it.
    if (item.kind === "lost" && this.items.at(-1)?.kind === "lost") return;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ done: false, value: item });
      return;
    }
    if (this.items.length >= this.maxQueued) {
      // Nobody reads this fast enough. The backlog goes, and the reader finds out that it did.
      this.items.length = 0;
      this.items.push({ kind: "lost", error: new Error(`More than ${this.maxQueued} events of this session were waiting to be read; they were dropped`) });
      return;
    }
    this.items.push(item);
  }

  /** Ends the iteration. What was queued and not read is dropped: whoever closes has stopped listening. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.items.length = 0;
    this.onClose();
    this.waiter?.({ done: true, value: undefined });
    this.waiter = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<PumpItem> {
    return {
      next: () => {
        // One reader: a second read while one waits would leave the first waiting for ever.
        if (this.waiter) return Promise.reject(new Error("A session's events are read from one place, one item at a time"));
        const item = this.items.shift();
        if (item) return Promise.resolve({ done: false, value: item });
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => { this.waiter = resolve; });
      },
      return: () => {
        this.close();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}

export class EventPump {
  private readonly queues = new Map<string, Queue>();
  private readonly abort = new AbortController();
  private running: Promise<void> | undefined;
  private attached = false;
  private attachWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  /** The questions already answered: one is seen twice when the stream and the scan after a reattach both report it. */
  private readonly answered = new Set<string>();
  /** The questions a session was told about. */
  private readonly told = new Set<string>();
  /** How often the rejection of a question failed. */
  private readonly retried = new Map<string, number>();

  constructor(private readonly host: Pick<OpencodeHost, "events" | "permission">, private readonly options: EventPumpOptions = {}) {}

  /** Start reading. Idempotent. */
  start(): void {
    this.running ??= this.run();
  }

  /**
   * Resolves once the pump is attached to the stream (the host's
   * `server.connected` was read). Rejects once the pump is stopped, so nobody
   * waits for a stream that will not come back.
   */
  whenAttached(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.reject(new Error(PUMP_STOPPED));
    if (this.attached) return Promise.resolve();
    return new Promise((resolve, reject) => { this.attachWaiters.push({ resolve, reject }); });
  }

  /**
   * Open the queue of one session. One queue per session: opening again
   * closes the earlier one. Throws while the pump is not attached (not
   * started, between two subscriptions, stopped): the stream does not replay,
   * so a turn prompted then would lose its events, its end among them. Wait
   * for `whenAttached()` first.
   */
  open(sessionID: string): SessionEvents {
    if (this.abort.signal.aborted) throw new Error(PUMP_STOPPED);
    if (!this.attached) throw new Error("The OpenCode event stream is not attached: a session cannot listen to it now");
    this.queues.get(sessionID)?.close();
    const queue: Queue = new Queue(this.options.maxQueued ?? DEFAULT_MAX_QUEUED, () => {
      if (this.queues.get(sessionID) === queue) this.queues.delete(sessionID);
    });
    this.queues.set(sessionID, queue);
    return queue;
  }

  /** Stop reading and close every queue. Resolves when the loop has ended. */
  async stop(): Promise<void> {
    this.abort.abort();
    this.attached = false;
    for (const waiter of this.attachWaiters.splice(0)) waiter.reject(new Error(PUMP_STOPPED));
    for (const queue of [...this.queues.values()]) queue.close();
    await this.running;
  }

  private async run(): Promise<void> {
    const backoff = this.options.backoffMs?.length ? this.options.backoffMs : DEFAULT_BACKOFF_MS;
    const stableMs = this.options.stableMs ?? DEFAULT_STABLE_MS;
    const sleep = this.options.sleep ?? defaultSleep;
    const now = this.options.now ?? Date.now;
    let failures = 0;
    while (!this.abort.signal.aborted) {
      let error: Error;
      let attachedAt: number | undefined;
      // The iterator is driven by hand and each read ends at the stop: in
      // 2.5.1 a read that is waiting does not end when the signal aborts.
      let stream: AsyncIterator<RawEvent> | undefined;
      try {
        stream = this.host.events.subscribe(undefined, { signal: this.abort.signal })[Symbol.asyncIterator]();
        for (;;) {
          const next = await untilAborted(stream.next(), this.abort.signal);
          if (next === STOPPED || next.done) break;
          const event = next.value;
          if (event?.type === "server.connected") {
            attachedAt = now();
            this.attached = true;
            for (const waiter of this.attachWaiters.splice(0)) waiter.resolve();
            // A question asked while nobody was reading is still waiting, whether or not its session still listens.
            void this.rejectWaiting(true);
            continue;
          }
          this.route(event);
        }
        error = new Error("The OpenCode event stream ended");
      } catch (err) {
        error = err instanceof Error ? err : new Error(String(err));
      }
      // Not awaited: it may settle only when the host closes.
      void Promise.resolve().then(() => stream?.return?.()).catch(() => {});
      if (this.abort.signal.aborted) return;
      this.attached = false;
      for (const queue of [...this.queues.values()]) queue.push({ kind: "lost", error });
      try { this.options.onStreamLost?.(error); } catch { /* a listener never stops the pump */ }
      // Only a stream that held for a while starts the pauses over: one that connects and ends at once is failing too.
      if (attachedAt !== undefined && now() - attachedAt >= stableMs) failures = 0;
      await sleep(backoff[Math.min(failures, backoff.length - 1)]!, this.abort.signal);
      failures += 1;
    }
  }

  private route(event: RawEvent): void {
    const sessionID = event?.data?.sessionID;
    if (event?.type === "permission.asked") {
      this.unguarded(sessionID, event.data?.id, event.data?.action);
      return;
    }
    const queue = typeof sessionID === "string" ? this.queues.get(sessionID) : undefined;
    if (queue) {
      queue.push({ kind: "event", event });
      return;
    }
    try { this.options.onUnrouted?.(event); } catch { /* a listener never stops the pump */ }
  }

  /*
   * Who may try to reject a waiting question, and how often:
   * - the stream, once each time the host announces the question;
   * - the look after a reattach, once for every question that is waiting;
   * - a look after a failed try (timed), only for a question that has a count
   *   in `retried` and whose count is not above REJECT_RETRIES.
   * A failed try of a question with a count always raises it, so between two
   * reattaches a question gets at most REJECT_RETRIES timed tries, whoever's
   * pause set the look off. A question gets a count on its first failure,
   * unless the table is full: then it has none, sets no pause, and waits for
   * the next reattach. A count goes away only when the question is answered,
   * or when a list asked for after its failure no longer has it. A question
   * that waits is never run: a try less only leaves it waiting longer.
   */

  /** A permission question: reject it, whoever's session it is, and tell the session if it is listening. */
  private unguarded(sessionID: unknown, requestID: unknown, action: unknown): void {
    if (typeof requestID === "string") {
      if (this.answered.has(requestID)) return;
      if (this.answered.size >= MAX_ANSWERED) this.answered.delete(this.answered.values().next().value!);
      this.answered.add(requestID);
    }
    if (typeof sessionID !== "string") return;
    // The session hears of a question once, however often its rejection is tried.
    if (typeof requestID !== "string" || !this.told.has(requestID)) {
      log.error({ sessionID, action }, "OpenCode asked for a permission: Tomo's plugin is not in place there. Rejecting");
      this.queues.get(sessionID)?.push({ kind: "unguarded", action: String(action) });
    }
    if (typeof requestID !== "string") return;
    if (this.told.size >= MAX_ANSWERED) this.told.delete(this.told.values().next().value!);
    this.told.add(requestID);
    void Promise.resolve()
      .then(() => this.host.permission.reply({ sessionID, requestID, decision: "reject" }))
      // Answered: its count of failed tries is of no more use.
      .then(() => { this.retried.delete(requestID); })
      .catch((err: unknown) => {
        // Still waiting, and not running. Look for it again a few times, and after every reattach.
        this.answered.delete(requestID);
        log.error({ err, sessionID }, "OpenCode: a permission question could not be rejected; the call stays waiting and does not run");
        const tries = (this.retried.get(requestID) ?? 0) + 1;
        // The table holds only questions still waiting after a failure. Full means something is very wrong: no more tries then, rather than counts that start over.
        if (this.retried.size >= MAX_ANSWERED && !this.retried.has(requestID)) return;
        this.retried.set(requestID, tries);
        // Its tries are used up: the count stays, so that only a reattach looks at it again.
        if (tries > REJECT_RETRIES) return;
        void (this.options.sleep ?? defaultSleep)(REJECT_RETRY_MS * tries, this.abort.signal).then(() => {
          if (!this.abort.signal.aborted) return this.rejectWaiting(false);
        });
      });
  }

  /** Reject what is waiting. A look after a failed try takes only the questions that have tries left; one after a reattach takes them all. */
  private async rejectWaiting(reattached: boolean): Promise<void> {
    try {
      // Only these: a question that fails while the list is on its way may be newer than the list.
      const failedBefore = [...this.retried.keys()];
      const waiting = (await this.host.permission.request.list()).data;
      // A question that is no longer waiting was answered some other way (its turn was interrupted, the host rejected it).
      const ids = new Set(waiting.map((request) => request.id));
      for (const id of failedBefore) if (!ids.has(id)) this.retried.delete(id);
      for (const request of waiting) {
        // No count (the table was full when it failed, or it is new and the stream has it) or tries used up: not for a timed look.
        const tries = this.retried.get(request.id);
        if (!reattached && (tries === undefined || tries > REJECT_RETRIES)) continue;
        this.unguarded(request.sessionID, request.id, request.action);
      }
    } catch (err) {
      log.error({ err }, "OpenCode: the waiting permission questions could not be listed");
    }
  }
}

/**
 * `read`, or STOPPED when the signal aborts first. The listener is taken off
 * when the read settles: racing every read against one long-lived promise
 * would keep a reaction per event for as long as the pump runs.
 */
function untilAborted<T>(read: Promise<T>, signal: AbortSignal): Promise<T | typeof STOPPED> {
  if (signal.aborted) {
    read.catch(() => {});
    return Promise.resolve(STOPPED);
  }
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(STOPPED);
    signal.addEventListener("abort", stop, { once: true });
    read.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}
