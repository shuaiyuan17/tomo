import { config } from "../config.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { formatTomoEvent } from "../tomo-event.js";
import type { CronTurnOptions } from "./agent-turn-types.js";
import { watchBus } from "../watch/bus.js";
import { OWNER_NOTICE_WINDOW_MS } from "./owner-error-notice.js";
import { watchSendAttempts } from "./send-attempts.js";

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

/**
 * The one follow-up for a reply left unsaid. Its own text is not delivered
 * either. `sentEarlier`: a send of the turn did reach the group before the
 * text, so the event must not read as if that one failed, or it is sent again.
 */
function unsentReplyEvent(groupKey: string, sentEarlier: boolean): string {
  const what = sentEarlier
    ? "Your last turn in this group ended with reply text, but strict delivery is on here: that closing text was NOT delivered. What you sent earlier in that turn with send_message did arrive; do not send it again. Only the text you wrote after it is missing from the group."
    : "Your last turn in this group ended with reply text, but strict delivery is on here: that text was NOT delivered, and no send_message of yours reached the group during the turn, so the people who wrote to you have heard nothing.";
  return formatTomoEvent(
    "strict-delivery",
    `${what} If ${sentEarlier ? "that closing text" : "it"} was meant for them, send it now with send_message (mode "direct", target "${groupKey}"). If nothing ${sentEarlier ? "more " : ""}should be said, reply NO_REPLY. You are asked once: text you write in this turn is not delivered either.`,
    { name: "unsent" },
  );
}

/**
 * Watches one turn on a strict-delivery group's session, from before it starts
 * until `stop()`, which says whether text the turn ended on was left unsaid:
 * no direct send of the session's own reached the group, or other tool work
 * ran after the last one that did. "On it, five minutes", then work, then the
 * answer as plain text is a lost answer; a send as the last act, with a word
 * after it ("done, told them"), is not. A send counts from where its own tool
 * call started, so a tool called beside it counts as after. A runtime that
 * reports no tool calls on the watch bus (OpenCode) shows no work after a
 * send, and only a turn that sent nothing is caught there. `sentEarlier`: a
 * send did reach the group at some point of the turn.
 */
export function watchStrictTurn(groupKey: string): { stop: () => { leftUnsaid: boolean; sentEarlier: boolean } } {
  /** Tool calls other than send_message seen so far. */
  let work = 0;
  /** `work` when the newest send_message call started; taken by the send that then lands. */
  let atSendStart: number | undefined;
  /** `work` at the last send that reached the group. */
  let atLastSend: number | undefined;
  const unsubscribe = watchBus.subscribe((event) => {
    if (event.type !== "tool.start" || event.sessionKey !== groupKey) return;
    if (/(^|_)send_message$/.test(event.tool)) atSendStart = work;
    else work += 1;
  });
  const sends = watchSendAttempts(groupKey, (target) => {
    if (target !== groupKey) return;
    atLastSend = atSendStart ?? work;
    atSendStart = undefined;
  });
  return {
    stop: () => {
      unsubscribe();
      sends.stop();
      return { leftUnsaid: atLastSend === undefined || work > atLastSend, sentEarlier: atLastSend !== undefined };
    },
  };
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
   * A user turn on `groupKey` ended on `text`, left unsaid (`watchStrictTurn`). `addressed`: one of its messages spoke to Tomo (a mention
   * or reply on Telegram, any message on iMessage). Chatter it only overheard
   * gets no second turn: silence is the likely intent there. `sentEarlier`: a
   * send of the turn reached the group before that text.
   */
  unsent(groupKey: string, text: string, addressed: boolean, sentEarlier: boolean): void {
    if (!addressed) {
      log.info({ sessionKey: groupKey, chars: text.length }, "Strict-delivery turn ended on reply text left unsaid (nobody addressed Tomo: not asked again)");
      return;
    }
    log.warn({ sessionKey: groupKey, chars: text.length, sentEarlier }, "Strict-delivery turn ended on reply text left unsaid: asking once for send_message or NO_REPLY");
    // A background turn: it never comes back through here, so it is asked once.
    void this.deps.runTurn(unsentReplyEvent(groupKey, sentEarlier), groupKey, {
      suppressDelivery: true,
      unsentText: { watch: () => watchStrictTurn(groupKey), report: (again) => this.gaveUp(groupKey, again) },
    }).catch((err: unknown) => {
      log.error({ err, sessionKey: groupKey }, "Strict-delivery follow-up turn failed to queue");
    });
  }

  private gaveUp(groupKey: string, text: string): void {
    log.warn({ sessionKey: groupKey, chars: text.length }, "Strict-delivery follow-up ended on reply text left unsaid: that text reached no one");
    if (config.notifyOwnerOnSuppressedErrors === false) return;
    const now = (this.deps.now ?? Date.now)();
    const last = this.lastNotice.get(groupKey);
    if (last !== undefined && now - last < OWNER_NOTICE_WINDOW_MS) return;
    this.lastNotice.set(groupKey, now);
    void this.deps.notifyOwner(ownerT("notices")("group.strictUnsent", { group: this.deps.groupLabel(groupKey) }))
      .catch((err: unknown) => log.warn({ err, sessionKey: groupKey }, "Could not tell the owner a strict-delivery reply was never sent"));
  }
}
