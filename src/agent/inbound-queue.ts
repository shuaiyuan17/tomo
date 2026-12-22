import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import type { DurableInbox } from "./durable-inbox.js";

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
