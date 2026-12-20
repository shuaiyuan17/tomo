/**
 * Ordered transcript bookkeeping for per-block delivery.
 *
 * A block's transcript entry is written only once its send has settled
 * (writing on intent would claim deliveries that never happened). But blocks
 * do not settle in send order: a send that blows the delivery budget is
 * abandoned and the turn moves on while its promise keeps running. Appending at
 * settle time would record `B, A`, or nothing for an A that never settles.
 *
 * So a block reserves its slot when its send is attempted, the one instant
 * guaranteed to be in model order (LiveSession does not pull the next SDK
 * event until the current block's `onBlock` has returned or been abandoned),
 * and fills it at settle. Entries are appended only as a contiguous prefix of
 * filled slots, so an open slot holds back the ones behind it.
 *
 * A slot is filled exactly once, by whichever of `settle` / `abandonOldest` /
 * `flushAll` reaches it first, so a late-settling abandoned send is a no-op for
 * the transcript: its slot was already closed out, in order, when it was given
 * up on. The send itself may still complete (a channel cannot be cancelled).
 */

/**
 * Prefix for a transcript entry whose send threw or was abandoned. The block
 * was composed and attempted but is not known to have reached the owner, so
 * recall must not read it back as something he was told.
 */
export const DELIVERY_FAILED_MARKER = "[delivery failed] ";

/**
 * Prefix for a block whose send was still in flight when it was given up on
 * (abandoned for blowing its delivery budget, or still open when the turn died
 * or shut down). It may well have reached the owner; "failed" would assert a
 * non-delivery nobody observed.
 */
export const DELIVERY_UNKNOWN_MARKER = "[delivery status unknown] ";

/**
 * Transcript entry, and `runWithRetry` resolution, for a turn shutdown
 * refused: the prompt never reached the model.
 *
 * Resolved, not rejected: rejecting routes the turn through TurnRunner's
 * thrown-error path, which queues an error note and sends `[error] …` to the
 * chat, over channels `Agent.stop()` is about to shut down, once per message
 * that lands during the exit.
 *
 * Not a bare `NO_REPLY` either: that is the manager's conversion for a turn
 * that did run and died mid-flight, and reads back as "Tomo chose to stay
 * silent". The transcript has to say the message was dropped.
 *
 * Here rather than in live-session-manager so turn-runner and the manager can
 * both import it without a cycle: this module imports nothing.
 */
export const SHUTDOWN_NOT_PROCESSED = "[not processed — shutting down]";

/** One block's reserved place in the transcript. */
export interface BlockTranscriptSlot {
  /**
   * Record this block's outcome. Ignored if the slot was already closed out
   * (abandoned, or force-flushed when the turn died): first writer wins.
   */
  settle(entry: string): void;
  /**
   * Still waiting for its outcome? False once settled, abandoned or
   * force-flushed, after which nothing may be sent for this block.
   */
  isOpen(): boolean;
  /**
   * Leave this block out of the transcript: a later message superseded it.
   * Only an entry not yet appended can be left out (a deferred one, or one
   * held behind an open slot); one already written stays.
   */
  drop(): void;
}

export interface OrderedBlockTranscript {
  /**
   * Take this block's place in the transcript. Called before the send, so
   * entries are in dispatch order.
   */
  reserve(block: string): BlockTranscriptSlot;
  /**
   * Give up on the oldest still-open slot, recording it with
   * {@link DELIVERY_UNKNOWN_MARKER}. Called when LiveSession abandons a block
   * whose delivery blew its budget; delivery is serialized, so that slot is
   * this block's.
   */
  abandonOldest(): void;
  /**
   * Close out every still-open slot as abandoned and append everything held,
   * for the paths on which the turn's own recording never runs (the turn died,
   * or shutdown turned its rejection into a bare NO_REPLY): the blocks may have
   * reached the owner, and an unrecorded delivery is invisible to recall.
   */
  flushAll(): void;
}

export interface OrderedBlockTranscriptOptions {
  /**
   * Hold every entry back until `flushAll()`. For `transcript: "always"` turns,
   * which record the joined response once on success; the per-block entries
   * are wanted only when the turn threw.
   */
  defer?: boolean;
}

export function createOrderedBlockTranscript(
  append: (entry: string) => void,
  options: OrderedBlockTranscriptOptions = {},
): OrderedBlockTranscript {
  interface Slot {
    /** The block's text, kept so an abandoned slot can still be marked. */
    block: string;
    /** null while open. */
    entry: string | null;
    /** Superseded: skipped when the prefix is appended. */
    dropped: boolean;
  }

  const slots: Slot[] = [];
  /** Slots whose delivery has not settled, oldest first. */
  const open: Slot[] = [];
  /** How many slots have been appended. Only ever advances over a filled prefix. */
  let appended = 0;
  const defer = options.defer === true;

  const drain = (): void => {
    while (appended < slots.length) {
      const slot = slots[appended]!;
      if (slot.dropped) { appended++; continue; }
      if (slot.entry === null) return;
      append(slot.entry);
      appended++;
    }
  };

  const close = (slot: Slot, entry: string): void => {
    if (slot.entry !== null) return;
    slot.entry = entry;
    const i = open.indexOf(slot);
    if (i !== -1) open.splice(i, 1);
  };

  return {
    reserve(block) {
      const slot: Slot = { block, entry: null, dropped: false };
      slots.push(slot);
      open.push(slot);
      return {
        settle(entry) {
          close(slot, entry);
          if (!defer) drain();
        },
        isOpen: () => slot.entry === null,
        drop() {
          slot.dropped = true;
          if (!defer) drain();
        },
      };
    },
    abandonOldest() {
      const slot = open[0];
      if (!slot) return;
      close(slot, `${DELIVERY_UNKNOWN_MARKER}${slot.block}`);
      if (!defer) drain();
    },
    flushAll() {
      for (const slot of [...open]) close(slot, `${DELIVERY_UNKNOWN_MARKER}${slot.block}`);
      drain();
    },
  };
}
