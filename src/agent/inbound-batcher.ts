import type { Channel, IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { SessionResolution } from "../router.js";
import { sleep } from "../sleep.js";

export interface InboundItem {
  channel: Channel;
  message: IncomingMessage;
  /** Resolution captured at receipt time so delayed batches cannot re-route. */
  resolution: SessionResolution;
  /** The user transcript entry is already written (a declined web steer
   *  handed back to the queue): processing must not record it again. */
  userRecorded?: boolean;
  /** The seq of that transcript entry, once written: the turn's own input (a runtime hand-off does not repeat it). */
  recordedSeq?: number;
  /** Durable-inbox record backing this item (see DurableInbox); absent when the
   *  inbox is off or the write failed and the item lives in memory only. */
  inboxId?: string;
  /** A group's message that could not run on the owner's session yet: its place in line (deferred-group-turns.ts). */
  deferredSince?: number;
  /** Dispatched again by the inbox replay at start: its turn's prompt says it is answered late, and its user entry is looked for in the transcript before it is written (a run that died before marking it may have written it). Memory only, so a replay that does not reach its turn leaves nothing behind. */
  replayed?: true;
}

/**
 * Someone in these messages spoke to Tomo: a mention of the bot or a reply to
 * it on Telegram; on iMessage, which has no mentions, any group message but a
 * tapback. Chatter nobody addressed is the one rule for what a group is not
 * owed: no wake after a restart or a usage limit, no second ask for an unsent
 * reply, no turn while its context is too full to take one.
 */
export function addressesTomo(items: Iterable<{ message: { isMentioned?: boolean } }>): boolean {
  for (const item of items) if (item.message.isMentioned === true) return true;
  return false;
}

/**
 * The narrow surface the batcher needs from the Agent. Kept minimal so the
 * settle/coalesce state machine can be unit-tested without a full Agent.
 */
export interface InboundBatcherHost {
  /** Serialize a task on the session's FIFO queue (all ingress paths share it). */
  enqueueForSession(sessionKey: string, task: () => Promise<void>): Promise<unknown>;
  /** Hand a drained batch (1+ messages) to the turn pipeline. */
  processInboundItems(items: InboundItem[], steer?: boolean): Promise<void>;
  /** Is a live turn currently in flight on this session? (steering target check) */
  hasBusyLiveSession(sessionKey: string): boolean;
  /** May this drained batch join the session's running turn? False sends it to the queue as its own turn. */
  canSteerIntoSession(sessionKey: string, items: readonly InboundItem[]): boolean;
  /** Queue a drained batch as its own turn where shutdown can still find it (it may wait long). */
  enqueueInbound(sessionKey: string, items: InboundItem[]): void;
}

/**
 * Per-session inbound batching: messages piling up behind a turn become one
 * follow-up turn; iMessage also gets a settle window for fragments.
 */
export class InboundBatcher {
  // Messages waiting to be coalesced into one user turn, keyed by sessionKey.
  // Drained by the next queued task; later tasks find nothing and no-op.
  private pendingBatches = new Map<string, InboundItem[]>();
  private pendingBatchSettleUntil = new Map<string, number>();
  private pendingBatchSettleStartedAt = new Map<string, number>();
  private pendingBatchDrainScheduled = new Set<string>();
  private lastImessageReceiptAt = new Map<string, number>();
  private stopping = false;

  constructor(private readonly host: InboundBatcherHost) {}

  /**
   * Shutdown: close admission and hand back everything parked here. The
   * batcher is memory only and channels have already acknowledged, so an item
   * left here would be lost; returned, it reaches the transcript. Synchronous
   * and sets `stopping` first, so a late `enqueue` is refused; clearing settle
   * state releases parked drains.
   */
  drainForShutdown(): Map<string, InboundItem[]> {
    this.stopping = true;
    const pending = new Map<string, InboundItem[]>();
    for (const [key, items] of this.pendingBatches) {
      if (items.length > 0) pending.set(key, items);
    }
    this.pendingBatches.clear();
    this.pendingBatchSettleUntil.clear();
    this.pendingBatchSettleStartedAt.clear();
    this.pendingBatchDrainScheduled.clear();
    return pending;
  }

  /**
   * Queue a message for its session, coalescing quick successions into one
   * turn; only DMs and passive groups (mention groups are queued directly).
   * Returns once queued, so channels do not block on turns. False only past
   * `drainForShutdown`, and the channel must hear it: it would otherwise commit
   * its cursor for a message that exists nowhere.
   */
  enqueue(
    sessionKey: string,
    channel: Channel,
    message: IncomingMessage,
    resolution: SessionResolution,
    inboxId?: string,
    recorded?: Pick<InboundItem, "userRecorded" | "recordedSeq" | "replayed">,
  ): boolean {
    // Past drainForShutdown nothing here will ever run again, so accepting an
    // item would drop it silently. Ingestion is closed and the channels are
    // quiesced before the drain, so reaching this is already the exception:
    // log it, and tell the caller.
    if (this.stopping) {
      log.warn(
        { sessionKey, messageId: message.id, channel: channel.name },
        "Inbound message refused: shutting down",
      );
      return false;
    }

    const receivedAt = Date.now();
    const item: InboundItem = { channel, message, resolution, ...(inboxId ? { inboxId } : {}), ...recorded };

    const batch = this.pendingBatches.get(sessionKey) ?? [];
    batch.push(item);
    this.pendingBatches.set(sessionKey, batch);

    // With steering the drain runs outside the per-session queue to inject into
    // a turn in flight; without, queueing behind it coalesces messages. The
    // settle window applies either way.
    const steerable = config.steering;
    const dispatchDrain = (task: () => Promise<void>): void => {
      if (steerable) {
        task().catch((err) => log.error({ err, sessionKey }, "Unhandled error in message queue"));
      } else {
        this.host.enqueueForSession(sessionKey, task)
          .catch((err) => log.error({ err, sessionKey }, "Unhandled error in message queue"));
      }
    };

    const settleMs = this.settleMs(channel.name);
    const maxSettleMs = this.maxSettleMs(channel.name);
    if (channel.name === "imessage") {
      this.logImessageReceipt(sessionKey, message, receivedAt, batch.length, settleMs, maxSettleMs);
    }
    if (settleMs <= 0) {
      dispatchDrain(() => this.drainPendingBatch(sessionKey, steerable));
      return true;
    }

    const settleStartedAt = this.pendingBatchSettleStartedAt.get(sessionKey) ?? receivedAt;
    this.pendingBatchSettleStartedAt.set(sessionKey, settleStartedAt);
    const uncappedSettleUntil = receivedAt + settleMs;
    const cappedSettleUntil = maxSettleMs > 0
      ? Math.min(uncappedSettleUntil, settleStartedAt + maxSettleMs)
      : uncappedSettleUntil;
    this.pendingBatchSettleUntil.set(sessionKey, cappedSettleUntil);
    if (this.pendingBatchDrainScheduled.has(sessionKey)) return true;

    this.pendingBatchDrainScheduled.add(sessionKey);
    dispatchDrain(async () => {
      await this.waitForBatchSettle(sessionKey);
      this.pendingBatchSettleUntil.delete(sessionKey);
      this.pendingBatchSettleStartedAt.delete(sessionKey);
      this.pendingBatchDrainScheduled.delete(sessionKey);
      await this.drainPendingBatch(sessionKey, steerable);
    });
    return true;
  }

  private settleMs(channelName: string): number {
    if (channelName !== "imessage") return 0;
    const ms = config.imessageInboundSettleMs;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  private maxSettleMs(channelName: string): number {
    if (channelName !== "imessage") return 0;
    const ms = config.imessageInboundMaxSettleMs;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  private logImessageReceipt(
    sessionKey: string,
    message: IncomingMessage,
    receivedAt: number,
    batchSize: number,
    settleMs: number,
    maxSettleMs: number,
  ): void {
    const previousReceivedAt = this.lastImessageReceiptAt.get(sessionKey);
    this.lastImessageReceiptAt.set(sessionKey, receivedAt);

    const providerLagMs = Number.isFinite(message.timestamp) ? receivedAt - message.timestamp : undefined;
    log.debug({
      sessionKey,
      messageId: message.id,
      receivedAt,
      receivedAtIso: new Date(receivedAt).toISOString(),
      providerTimestamp: message.timestamp,
      providerLagMs,
      interReceiptMs: previousReceivedAt === undefined ? undefined : receivedAt - previousReceivedAt,
      batchSize,
      settleMs,
      maxSettleMs: maxSettleMs > 0 ? maxSettleMs : undefined,
    }, "iMessage inbound fragment received");
  }

  private async waitForBatchSettle(sessionKey: string): Promise<void> {
    while (true) {
      const settleUntil = this.pendingBatchSettleUntil.get(sessionKey);
      if (!settleUntil) return;

      const delay = settleUntil - Date.now();
      if (delay <= 0) return;

      await sleep(delay);
    }
  }

  private async drainPendingBatch(sessionKey: string, steerable = false): Promise<void> {
    const items = this.pendingBatches.get(sessionKey);
    if (!items || items.length === 0) return;
    this.pendingBatches.delete(sessionKey);

    if (items.length > 1) {
      log.info(
        { sessionKey, count: items.length },
        `Coalescing ${items.length} queued messages into one turn`,
      );
    }

    if (steerable) {
      if (this.host.hasBusyLiveSession(sessionKey) && this.host.canSteerIntoSession(sessionKey, items)) {
        await this.host.processInboundItems(items, true);
        return;
      }
      // No turn in flight, or one this batch may not join: process through
      // the ordinary per-session queue.
      this.host.enqueueInbound(sessionKey, items);
      return;
    }

    await this.host.processInboundItems(items);
  }
}
