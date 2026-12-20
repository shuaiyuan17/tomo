export const DEFAULT_CONTINUITY_INTERVAL_MINUTES = 55;
export const MIN_CONTINUITY_INTERVAL_MINUTES = 1;
export const DEFAULT_CONTINUITY_INTERVAL_MS = DEFAULT_CONTINUITY_INTERVAL_MINUTES * 60 * 1000;

/**
 * Appended to every prompt whose turn runs with `suppressDelivery`: the
 * continuity turns (heartbeat and post-restart notice) and the silent cron
 * turns (LCM rollup nudges, context nudges; BackgroundTurns.processCronMessage).
 *
 * Those turns' own text blocks never reach a chat. The model is told so in the
 * event text itself, not only in CONTINUITY.md, because a model that believes
 * its reply will be read writes a reply instead of calling the tool that
 * would deliver one.
 */
export const CONTINUITY_DELIVERY_NOTE =
  "Your reply text is not delivered to the user; to send a message, use send_message.";

/**
 * Appended to a user message that the CLI steers into a turn whose own output
 * is suppressed (`suppressDelivery`).
 *
 * A steered message joins the in-flight turn, so the model answers it in that
 * turn's reply text, which a silent turn drops: the owner would ask a question
 * mid-heartbeat and never hear back. The turn's prompt carries
 * CONTINUITY_DELIVERY_NOTE, but far above a message that arrived minutes
 * later; the reminder travels with the message it applies to.
 *
 * `audiences` is where each message must be answered, not necessarily the
 * session running the turn: a summoned-group message runs on the owner's `dm:`
 * session but belongs to the group, and this note is appended last, after the
 * summon reminder that says so, so naming the session key here would answer
 * the group's question privately to the owner. The caller resolves it
 * (InboundTurns.handleMessage / handleBatchedMessages, with the same
 * derivation as buildSummonReminder).
 *
 * One entry per message, in the prompt's own numbering order. A coalesced
 * batch can mix the owner's DM with a summoned group's, so a single target
 * would post the owner's private question to the group. When the audiences
 * differ, the note pairs each target with the message's ordinal in the batch
 * (`handleBatchedMessages` numbers them `1.`, `2.`, … in the same order).
 *
 * Nothing sender-controlled is quoted here. Sanitising is the wrong defence
 * for a trusted marker that drives routing: a curly or fullwidth quote, a
 * `;`, an `→` or a literal `target:` survives any delimiter swap, and
 * truncation can make two messages render the same excerpt with different
 * targets. A sender cannot forge an ordinal it does not choose.
 */
export function silentTurnSteerNote(audiences: string[]): string {
  const targets = [...new Set(audiences)];
  // "Whatever the notes above say": the message itself may carry a summon
  // reminder or an audience note saying plain text reaches the owner's DM,
  // which holds for an ordinary turn but not for this one.
  const preamble = "your reply text will NOT be delivered, whatever the notes above say about plain text.";
  if (targets.length <= 1) {
    return `[harness: this message arrived during a silent turn — ${preamble} `
      + `Answer it with send_message (target: ${targets[0] ?? ""}, mode: direct).]`;
  }
  const pairs = audiences.map((target, i) => `message ${i + 1} → target: ${target}`).join("; ");
  return `[harness: these messages arrived during a silent turn — ${preamble} `
    + "They came from DIFFERENT audiences; answer each with its own send_message (mode: direct), "
    + `to the audience it came from, by the number it has in this batch — ${pairs}. `
    + "Never answer one audience's message to another.]";
}
