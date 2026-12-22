import { config } from "../config.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { formatTomoEvent } from "../tomo-event.js";
import type { CronTurnOptions } from "./agent-turn-types.js";
import { OWNER_NOTICE_WINDOW_MS } from "./owner-error-notice.js";

/**
 * Strict delivery (`groupPolicies[key].strictDelivery`, read with
 * `groupStrictDelivery`): a group's own session speaks in its chat only
 * through `send_message`. The text of its turns is never posted, so working
 * notes between tool calls cannot reach the group. This file holds what the
 * model is told on each turn and what happens when a reply is written and
 * never sent. Harness notices (errors, permission prompts, the budget line)
 * are not the turn's text and go out as in any group.
 */

/** Per-turn reminder on a strict-delivery group's messages: the session's recorded prompt may be older than the setting. */
export function strictDeliveryReminder(groupKey: string): string {
  return formatTomoEvent(
    "strict-delivery",
    `Strict delivery is on in this group: your reply text is not delivered to anyone here, including text between tool calls. To say something in the group, call send_message with mode "direct" and target "${groupKey}" (reply_to threads it onto a message; a MEDIA: line in the message attaches a file). If nothing needs saying, reply NO_REPLY.`,
    { name: "reminder" },
  );
}

/** The one follow-up for a reply written and never sent. Its own text is not delivered either. */
function unsentReplyEvent(groupKey: string): string {
  return formatTomoEvent(
    "strict-delivery",
    `Your last turn in this group ended with reply text, but strict delivery is on here: that text was NOT delivered, and no send_message of yours reached the group during the turn, so the people who wrote to you have heard nothing. If it was meant for them, send it now with send_message (mode "direct", target "${groupKey}"). If nothing should be said, reply NO_REPLY. You are asked once: text you write in this turn is not delivered either.`,
    { name: "unsent" },
  );
}

export interface StrictDeliveryNudgeDeps {
  /** Queue a background turn on the group's session (BackgroundTurns.handleCronMessage). Never rejects. */
  runTurn(message: string, sessionKey: string, options: CronTurnOptions): Promise<boolean>;
  /** A private notice to the owner (OwnerNotices.notifyOwner); false: no owner to tell. */
  notifyOwner(text: OwnerText): Promise<boolean>;
  /** The group as the owner knows it (its title, else its key). */
  groupLabel(groupKey: string): string;
  now?: () => number;
}

/**
 * The forgotten-send net: a strict-delivery turn someone addressed ended on
 * reply text and sent nothing. The session is asked once, in a turn of its
 * own, to send it or say NO_REPLY; if that turn too ends on text with nothing
 * sent, the owner is told in private. The text itself is never posted: a
 * reply the model did not send is exactly what the setting keeps out.
 */
export class StrictDeliveryNudge {
  /** When the owner was last told about each group: at most one notice per window. */
  private readonly lastNotice = new Map<string, number>();

  constructor(private readonly deps: StrictDeliveryNudgeDeps) {}

  /**
   * A user turn on `groupKey` ended on `text` with no direct send of its own
   * into the group. `addressed`: one of its messages spoke to Tomo (a mention
   * or reply on Telegram, any message on iMessage). Chatter it only overheard
   * gets no second turn: silence is the likely intent there.
   */
  unsent(groupKey: string, text: string, addressed: boolean): void {
    if (!addressed) {
      log.info({ sessionKey: groupKey, chars: text.length }, "Strict-delivery turn ended on reply text and sent nothing (nobody addressed Tomo: not asked again)");
      return;
    }
    log.warn({ sessionKey: groupKey, chars: text.length }, "Strict-delivery turn ended on reply text and sent nothing: asking once for send_message or NO_REPLY");
    // A background turn: it never comes back through here, so it is asked once.
    void this.deps.runTurn(unsentReplyEvent(groupKey), groupKey, {
      suppressDelivery: true,
      unsentText: { chat: groupKey, report: (again) => this.gaveUp(groupKey, again) },
    }).catch((err: unknown) => {
      log.error({ err, sessionKey: groupKey }, "Strict-delivery follow-up turn failed to queue");
    });
  }

  private gaveUp(groupKey: string, text: string): void {
    log.warn({ sessionKey: groupKey, chars: text.length }, "Strict-delivery follow-up ended on reply text and sent nothing: that text reached no one");
    if (config.notifyOwnerOnSuppressedErrors === false) return;
    const now = (this.deps.now ?? Date.now)();
    const last = this.lastNotice.get(groupKey);
    if (last !== undefined && now - last < OWNER_NOTICE_WINDOW_MS) return;
    this.lastNotice.set(groupKey, now);
    void this.deps.notifyOwner(ownerT("notices")("group.strictUnsent", { group: this.deps.groupLabel(groupKey) }))
      .catch((err: unknown) => log.warn({ err, sessionKey: groupKey }, "Could not tell the owner a strict-delivery reply was never sent"));
  }
}
