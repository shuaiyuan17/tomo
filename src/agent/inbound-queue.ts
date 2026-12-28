import type { Channel, IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import type { OwnerRouter, SessionResolution } from "../router.js";
import { isDmSessionKey, isTaskSessionKey, rawSessionKey } from "../sessions/keys.js";
import type { PauseStore } from "../sessions/pause-store.js";
import type { InboxTurnHooks, QueuedInboundWork } from "./agent-turn-types.js";
import { turnOutcome, type BackgroundTurns } from "./background-turns.js";
import type { DeferredGroupTurns, DeferredTurn, WaitingTurn } from "./deferred-group-turns.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import type { DurableInbox } from "./durable-inbox.js";
import { InboundBatcher, type InboundItem } from "./inbound-batcher.js";
import { inboxIdsOf, type InboundTranscript } from "./inbound-transcript.js";
import type { InboundTurns } from "./inbound-turns.js";
import type { LiveSessionManager } from "./live-session-manager.js";
import { SteerDeclinedError } from "./sdk-result.js";
import type { SessionQueue } from "./session-queue.js";
import type { TaskOwnerRouting } from "./subsessions/owner-routing.js";
import type { TurnScope } from "./turn-scope.js";

/** Owner DMs about inbox faults: at most one per this window. */
const INBOX_FAULT_NOTICE_MS = 10 * 60_000;

export interface InboxCustodyDeps {
  inbox: DurableInbox | undefined;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
}

/**
 * The one holder of the durable inbox handle, and of the throttle on owner
 * notices about its faults: a failed accept at the front door and a failed
 * `markStarted` in the queue share one window.
 */
export class InboxCustody {
  /**
   * Durable record of every accepted inbound message until a turn consumes
   * it (see DurableInbox). Undefined when `config.inbox` is off or the log
   * could not be opened: messages are then held in memory only. Every reader
   * reads it when called: a test swaps it after construction.
   */
  readonly inbox: DurableInbox | undefined;
  private lastFaultNoticeAt = 0;

  constructor(private readonly deps: InboxCustodyDeps) {
    this.inbox = deps.inbox;
  }

  markStarted(sessionKey: string, ids: string[]): void {
    const unwritten = this.inbox?.markStarted(ids) ?? [];
    if (unwritten.length === 0) return;
    this.reportFault(
      ownerT("notices")("inbox.unmarked", { count: unwritten.length, session: sessionKey }),
      { sessionKey, ids: unwritten },
    );
  }

  reportFault(text: OwnerText, context: Record<string, unknown>): void {
    log.error(context, `Durable inbox fault: ${text}`);
    const now = Date.now();
    if (now - this.lastFaultNoticeAt < INBOX_FAULT_NOTICE_MS) return;
    this.lastFaultNoticeAt = now;
    void this.deps.notifyOwner(text).catch((err) => log.warn({ err }, "Could not send durable inbox fault notice"));
  }
}

export interface SteeringGateDeps {
  liveSessions: Pick<LiveSessionManager, "isBusy" | "isInteractiveTurn" | "hasSharedPrompt">;
  turnScope: Pick<TurnScope, "hasWebRequests" | "isOwnAudienceTurn">;
  routing: Pick<DeliveryRouting, "hasRoutedTurn">;
  deferredTurns: Pick<DeferredGroupTurns, "holdsSteers">;
}

/**
 * Every rule on whether inbound may steer into a running turn rather than
 * wait for its own (`src/agent/AGENTS.md`, Steering). Holds no state; each
 * condition keeps its evaluation order.
 */
export class SteeringGate {
  constructor(private readonly deps: SteeringGateDeps) {}

  /** Is a live turn in flight on this session? */
  isBusy(key: string): boolean {
    return this.deps.liveSessions.isBusy(key);
  }

  /** Does a web message steer into the owner's running interactive turn instead of going through the queue? */
  webSteers(channelName: string, key: string): boolean {
    return channelName === "web" && config.steering && this.deps.liveSessions.isBusy(key)
      && this.deps.turnScope.isOwnAudienceTurn(key) && this.deps.liveSessions.isInteractiveTurn(key);
  }

  /** May this drained batch join the session's running turn? */
  maySteer(key: string, items: readonly InboundItem[]): boolean {
    return !this.deps.turnScope.hasWebRequests(key) && !this.steerNeedsSharedPrompt(key, items)
      && !this.deps.routing.hasRoutedTurn(key)
      && !(this.deps.deferredTurns.holdsSteers(key) && items.some((it) => it.message.isGroup ?? false));
  }

  /** A group message never steers into a turn on the owner's full prompt. Called through `this`: a test patches it. */
  steerNeedsSharedPrompt(key: string, items: readonly InboundItem[]): boolean {
    return isDmSessionKey(key) && items.some((it) => it.message.isGroup ?? false)
      && this.deps.liveSessions.hasSharedPrompt(key) === false;
  }
}

export interface InboundQueueDeps {
  sessionQueue: Pick<SessionQueue, "enqueue">;
  router: Pick<OwnerRouter, "isAllowed" | "resolve">;
  pauses: Pick<PauseStore, "state">;
  custody: InboxCustody;
  transcript: Pick<InboundTranscript, "recordInboundItems">;
  deferredTurns: Pick<DeferredGroupTurns, "place" | "add" | "drainForShutdown">;
  turns: Pick<InboundTurns, "handleMessage" | "handleBatchedMessages">;
  backgroundTurns: Pick<BackgroundTurns, "runStoredBackgroundTurn">;
  taskRouting: Pick<TaskOwnerRouting, "deliverToTask">;
  steering: SteeringGate;
  routing: Pick<DeliveryRouting, "isPassiveListenGroup">;
  /** `Agent.stop` has begun: a turn started now would be closed before its reply is read. */
  isStopping: () => boolean;
}

/**
 * Custody of accepted inbound work that has not started yet: the batcher,
 * the per-session queue, deferral, the worker that runs a queued item, and
 * the shutdown sweep. Every holder of such work is reached from here, so
 * `recordUnprocessedInbound` finds all of it and the drained flag has one
 * owner.
 */
export class InboundQueue {
  /** Inbound work accepted by a channel whose per-session task has not started yet. */
  readonly queuedInbound = new Map<symbol, QueuedInboundWork>();
  /** Set once `recordUnprocessedInbound` has swept `queuedInbound`. */
  private inboundDrained = false;
  /**
   * Per group session, batches a full context's rate limit kept from starting
   * a turn (`holdBackInbound`), oldest first: about one window of traffic.
   */
  private readonly heldBack = new Map<string, InboundItem[]>();
  /** Per group session, the queued work `releaseHeldBack` made of them, which takes later held-back batches until it starts. */
  private readonly releases = new Map<string, { token: symbol; work: QueuedInboundWork }>();
  readonly batcher: InboundBatcher;

  constructor(private readonly deps: InboundQueueDeps) {
    this.batcher = new InboundBatcher({
      enqueueForSession: (key, task) => this.deps.sessionQueue.enqueue(key, task),
      processInboundItems: (items, steer) => this.processInboundItems(items, steer),
      hasBusyLiveSession: (key) => this.deps.steering.isBusy(key),
      canSteerIntoSession: (key, items) => this.deps.steering.maySteer(key, items),
      enqueueInbound: (key, items) => this.enqueueInboundForSession(key, items),
    });
  }

  /** Hand an accepted message to the batcher or the per-session queue (shared by live ingress and inbox replay). */
  dispatchInbound(
    channel: Channel,
    message: IncomingMessage,
    resolution: SessionResolution,
    inboxId: string | undefined,
    recorded?: Pick<InboundItem, "userRecorded" | "recordedSeq" | "replayed">,
  ): boolean {
    if (isTaskSessionKey(resolution.sessionKey)) {
      const delivered = this.deps.taskRouting.deliverToTask(channel, message, resolution, inboxId);
      return delivered === true || this.dispatchInbound(channel, delivered.redirect.message, delivered.redirect.resolution, inboxId);
    }
    const isGroup = message.isGroup ?? false;
    const sessionKey = resolution.sessionKey;
    const isPassiveGroup = isGroup && this.deps.routing.isPassiveListenGroup(channel.name, message.chatId);
    const groupKey = isGroup ? rawSessionKey(channel.name, message.chatId) : undefined;
    if (groupKey !== undefined && groupKey !== sessionKey && this.holdsBack(groupKey)) {
      // Summoned since: what the group held back goes first, and this joins it while that turn has not started.
      this.releaseAheadOfSummoned(groupKey, sessionKey);
      const release = this.pendingRelease(groupKey);
      if (release?.work.sessionKey === sessionKey) {
        release.work.items.push({ channel, message, resolution, ...(inboxId ? { inboxId } : {}), ...recorded });
        return true;
      }
    }
    if (this.deps.steering.webSteers(channel.name, sessionKey)) {
      void this.processInboundItems([{ channel, message, resolution }], true).catch((err) => {
        channel.settleMessage?.(message.id, "unknown");
        log.error({ err }, "Web steering failed");
      });
      return true;
    }
    const canCoalesce = (!isGroup || isPassiveGroup) && channel.name !== "web";

    if (!canCoalesce) {
      this.enqueueInboundForSession(resolution.sessionKey, [{ channel, message, resolution, ...(inboxId ? { inboxId } : {}), ...recorded }]);
      return true;
    }

    return this.batcher.enqueue(resolution.sessionKey, channel, message, resolution, inboxId, recorded);
  }

  async processInboundItems(items: InboundItem[], steer = false): Promise<void> {
    // Every way a turn starts from here (a queued successor, a batch drain, a
    // steer, a hand-off finishing during quiesce) passes this point. Once the
    // stop has begun, the turn would be cut short and its rows read as
    // interrupted; started not at all, they stay `received` and the next start
    // replays them whole. What has no pending row is recorded as not processed,
    // as the shutdown sweep records it.
    if (!this.deps.isStopping()) return this.runInboundItems(items, steer);
    const key = items[0]?.resolution.sessionKey;
    if (key === undefined) return;
    log.info({ sessionKey: key, count: items.length }, "Inbound turn not started: shutting down");
    this.deps.transcript.recordInboundItems(new Map([[key, items]]));
  }

  private async runInboundItems(items: InboundItem[], steer: boolean): Promise<void> {
    const pause = (it: InboundItem) => (it.message.isGroup ?? false) ? this.deps.pauses.state(rawSessionKey(it.channel.name, it.message.chatId)) : "clear";
    // A group whose pause is unknown (pauses.json unreadable): neither run nor
    // dropped. Its inbox rows stay as they are for a start that can read the
    // file; nothing retries them this run.
    const held = items.filter((it) => pause(it) === "unknown");
    if (held.length > 0) log.warn({ held: held.length }, "Group messages held, not answered: pauses.json could not be read, so whether the group is paused is unknown; they wait for a start that can read it");
    const allowed = items.filter((it) => !held.includes(it)
      && this.deps.router.isAllowed(it.channel.name, it.message.chatId)
      && pause(it) !== "paused");
    const dropped = items.filter((it) => !held.includes(it) && !allowed.includes(it));
    if (dropped.length > 0) {
      log.debug({ dropped: dropped.length }, "Batched items dropped (no longer in allowlist, or group paused)");
    }
    for (const item of dropped) item.channel.settleMessage?.(item.message.id, "refused");
    this.deps.custody.inbox?.markDone(inboxIdsOf(dropped));
    const routed = allowed.map((item) => this.rerouteQueuedItemToActiveSummon(item));
    const [received] = allowed;
    const [first] = routed;
    if (received === undefined || first === undefined) return;
    const receiptKey = received.resolution.sessionKey;
    const routedKey = first.resolution.sessionKey;
    if (routedKey !== receiptKey) {
      // Through enqueueInboundForSession, not a plain queue task: of the queued
      // tasks the shutdown drain sweeps only queuedInbound, so one still waiting
      // on a busy key would be neither answered nor recorded this run.
      this.enqueueInboundForSession(routedKey, routed, steer, "rerouting queued group message to summoned session");
      return;
    }

    const inboxIds = inboxIdsOf(routed);
    const progress = { unconsumed: false, handedOff: false, cutShort: false, requeued: false };
    const hooks: InboxTurnHooks | undefined = inboxIds.length > 0
      ? {
        notConsumed: () => { progress.unconsumed = true; },
        requeued: () => { progress.requeued = true; },
        cutShort: (selfRestart) => {
          progress.cutShort = true;
          if (selfRestart) this.deps.custody.inbox?.markSelfRestart(inboxIds, selfRestart.reason);
        },
        onPromptHandedOff: () => { progress.handedOff = true; this.deps.custody.markStarted(routedKey, inboxIds); },
        rewound: () => { progress.unconsumed = false; },
        stopped: () => { progress.unconsumed = false; },
      }
      : undefined;
    let requeued = false;
    try {
      if (routed.length === 1) {
        await this.deps.turns.handleMessage(first.channel, first.message, steer, first.resolution, first.userRecorded, hooks, first);
        return;
      }
      await this.deps.turns.handleBatchedMessages(routed, steer, hooks);
    } catch (err) {
      if (!(err instanceof SteerDeclinedError)) {
        // Thrown before the model had the prompt (a transcript append that
        // failed, say): nothing consumed it, so it stays for replay.
        if (!progress.handedOff) progress.unconsumed = true;
        throw err;
      }
      requeued = true;
      log.info({ sessionKey: routedKey, count: routed.length }, "Steer declined at injection; queued as its own turn");
      this.enqueueInboundForSession(routedKey, routed.map((item) => ({ ...item, userRecorded: true })));
    } finally {
      if (inboxIds.length > 0 && !requeued && !progress.requeued) {
        if (progress.unconsumed && !progress.handedOff) {
          log.warn({ sessionKey: routedKey, count: inboxIds.length }, "Durable inbox: turn ended before its prompt reached the model; left for replay on next start");
        } else if (progress.cutShort) {
          log.info({ sessionKey: routedKey, count: inboxIds.length }, "Durable inbox: turn cut short by shutdown; the next start tells the session");
        } else if (steer) {
          // A steered message may have merged into another turn (perhaps a web
          // or cron turn with no inbox row), whose reply lands when that turn's
          // queue task ends. Done now would let a crash in between drop it.
          this.deps.sessionQueue.enqueue(routedKey, async () => { this.deps.custody.inbox?.markDone(inboxIds); })
            .catch((err) => log.warn({ err, sessionKey: routedKey }, "Durable inbox: deferred done failed"));
        } else {
          this.deps.custody.inbox?.markDone(inboxIds);
        }
      }
    }
  }

  enqueueInboundForSession(
    sessionKey: string,
    items: InboundItem[],
    steer = false,
    action = "in message queue",
  ): symbol | undefined {
    // After the shutdown drain nothing sweeps queuedInbound again: parked
    // here, an accepted message would be neither answered nor recorded.
    if (this.inboundDrained) {
      log.warn(
        { sessionKey, count: items.length },
        "Inbound arrived after the shutdown drain; recording without processing",
      );
      this.deps.transcript.recordInboundItems(new Map([[sessionKey, items]]));
      return undefined;
    }
    const token = Symbol(sessionKey);
    this.queuedInbound.set(token, { sessionKey, items, steer });
    this.deps.sessionQueue.enqueue(sessionKey, async () => {
      const work = this.queuedInbound.get(token);
      if (!work) return; // shutdown already recorded it
      this.queuedInbound.delete(token);
      try { await this.processInboundItems(work.items, work.steer); }
      catch (err) {
        for (const item of work.items) item.channel.settleMessage?.(item.message.id, "unknown");
        throw err;
      }
    }).catch((err) => log.error({ err, sessionKey }, `Unhandled error ${action}`));
    return token;
  }

  deferInbound(key: string, items: readonly InboundItem[], refused: boolean): void {
    const recorded = items.map((item) => ({ ...item, userRecorded: true }));
    const own = recorded.filter((item) => !(item.message.isGroup ?? false));
    if (own.length > 0) {
      log.info({ sessionKey: key, count: own.length }, "Group turn waits: the owner's own messages in its batch are queued as their own turn");
      this.enqueueInboundForSession(key, own);
    }
    const group = recorded.filter((item) => item.message.isGroup ?? false);
    const waiting = group.map((item) => ({ ...item, deferredSince: item.deferredSince ?? this.deps.deferredTurns.place() }));
    this.deps.custody.inbox?.markWaiting(waiting.flatMap((item) => (item.inboxId ? [{ id: item.inboxId, since: item.deferredSince }] : [])));
    if (this.inboundDrained) {
      this.deps.transcript.recordInboundItems(new Map([[key, waiting]]));
      return;
    }
    waiting.forEach((item, i) => {
      this.deps.deferredTurns.add(key, {
        kind: "inbound",
        since: item.deferredSince,
        items: [item],
        passive: this.deps.routing.isPassiveListenGroup(item.channel.name, item.message.chatId),
      }, refused && i === group.length - 1);
    });
  }

  /**
   * A group batch that may not start a turn yet (InboundTurns, while the
   * session's context is too full), or that came while older ones wait. It
   * goes behind them: into their release while that has not started, else
   * kept. Its inbox rows stay owed: a restart before its turn replays them.
   */
  holdBackInbound(key: string, items: readonly InboundItem[]): void {
    const recorded = items.map((item) => ({ ...item, userRecorded: true }));
    if (this.inboundDrained) {
      this.deps.transcript.recordInboundItems(new Map([[key, recorded]]));
      return;
    }
    const release = this.pendingRelease(key);
    if (release) release.work.items.push(...recorded);
    else this.heldBack.set(key, [...(this.heldBack.get(key) ?? []), ...recorded]);
  }

  /** Something held back on the group's key has not started its turn yet: what comes now goes behind it. */
  holdsBack(key: string): boolean {
    return this.heldBack.has(key) || this.pendingRelease(key) !== undefined;
  }

  /**
   * What is held back on the key goes back through the queue as one turn, on
   * the session the group's messages go to now (the owner's, once summoned).
   */
  releaseHeldBack(key: string): void {
    const items = this.heldBack.get(key);
    if (!items || this.pendingRelease(key)) return;
    this.heldBack.delete(key);
    const routed = items.map((item) => this.rerouteQueuedItemToActiveSummon(item));
    const target = routed[0]?.resolution.sessionKey ?? key;
    const token = this.enqueueInboundForSession(target, routed, false, "running group messages held back while the session's context was full");
    const work = token && this.queuedInbound.get(token);
    if (token && work) this.releases.set(key, { token, work });
  }

  private pendingRelease(key: string): { token: symbol; work: QueuedInboundWork } | undefined {
    const release = this.releases.get(key);
    if (release && this.queuedInbound.has(release.token)) return release;
    if (release) this.releases.delete(key);
    return undefined;
  }

  /**
   * A message from a group whose messages now go to the owner's session: what
   * the group held back is released there. A release still queued on the
   * group's own key is taken back and queued there instead.
   */
  private releaseAheadOfSummoned(groupKey: string, routedKey: string): void {
    const release = this.pendingRelease(groupKey);
    if (release && release.work.sessionKey !== routedKey) {
      this.queuedInbound.delete(release.token);
      this.releases.delete(groupKey);
      this.heldBack.set(groupKey, [...release.work.items, ...(this.heldBack.get(groupKey) ?? [])]);
    }
    this.releaseHeldBack(groupKey);
  }

  /** A group's message replayed at start that was waiting for the owner's session goes back to its place in that line. No drained check: replay runs at start. */
  keepWaiting(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string, since: number): void {
    this.deps.deferredTurns.add(resolution.sessionKey, {
      kind: "inbound", since, items: [{ channel, message, resolution, inboxId, userRecorded: true, deferredSince: since }],
      passive: this.deps.routing.isPassiveListenGroup(channel.name, message.chatId),
    }, false);
  }

  requeueDeferredTurns(key: string, turns: readonly DeferredTurn[], done: () => void): void {
    for (const turn of turns) {
      if (turn.kind === "inbound") {
        this.enqueueInboundForSession(key, turn.items, false, "running a group turn that waited");
        continue;
      }
      const waiting: WaitingTurn = { since: turn.since, ...(turn.rowId !== undefined ? { rowId: turn.rowId } : {}) };
      this.deps.sessionQueue.enqueue(key, () => (turn.run ? turn.run(waiting) : this.deps.backgroundTurns.runStoredBackgroundTurn(key, turn.turn, waiting)))
        .then(turnOutcome)
        .then(turn.settle, (err) => {
          log.error({ err, sessionKey: key }, "A group's background turn that waited failed in queue");
          turn.settle(false);
        });
    }
    void this.deps.sessionQueue.enqueue(key, async () => done());
  }

  /** The group secret from a chat not yet allowed: activation runs on the group's own queue, never through the inbox. */
  queueGroupSecret(channel: Channel, message: IncomingMessage): void {
    this.deps.sessionQueue.enqueue(rawSessionKey(channel.name, message.chatId), () => this.deps.turns.handleMessage(channel, message))
      .catch((err) => log.error({ err, chatId: message.chatId }, "Unhandled error in message queue"));
  }

  /** Write the transcript record for inbound that shutdown or crash will never process. */
  recordUnprocessedInbound(): void {
    const batched = this.batcher.drainForShutdown();
    this.inboundDrained = true;
    const pending = this.deps.deferredTurns.drainForShutdown();
    for (const [token, work] of this.queuedInbound) {
      pending.set(work.sessionKey, [...(pending.get(work.sessionKey) ?? []), ...work.items]);
      this.queuedInbound.delete(token);
    }
    for (const [key, items] of [...this.heldBack, ...batched]) {
      pending.set(key, [...(pending.get(key) ?? []), ...items]);
    }
    this.heldBack.clear();
    this.releases.clear();
    this.deps.transcript.recordInboundItems(pending);
  }

  private rerouteQueuedItemToActiveSummon(item: InboundItem): InboundItem {
    if (!(item.message.isGroup ?? false) || isDmSessionKey(item.resolution.sessionKey)) return item;
    const current = this.deps.router.resolve(item.channel.name, item.message.chatId, true);
    if (!isDmSessionKey(current.sessionKey)) return item;
    log.info(
      { from: item.resolution.sessionKey, to: current.sessionKey, messageId: item.message.id },
      "Queued group message handed to active summoned session",
    );
    return { ...item, resolution: current };
  }
}
