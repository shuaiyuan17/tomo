export const DEFAULT_CONTINUITY_INTERVAL_MINUTES = 55;
export const MIN_CONTINUITY_INTERVAL_MINUTES = 1;
export const DEFAULT_CONTINUITY_INTERVAL_MS = DEFAULT_CONTINUITY_INTERVAL_MINUTES * 60 * 1000;

/** On every `suppressDelivery` prompt, in the event itself: a model that thinks its reply is read will not call the tool. */
export const CONTINUITY_DELIVERY_NOTE =
  "Your reply text is not delivered to the user; to send a message, use send_message.";

/**
 * On a message steered into a silent turn, whose reply text is dropped. The
 * reminder travels with the message (the prompt's note is far above).
 * `audiences`: one per message, in the prompt's order, resolved by the caller
 * (a summoned group's message belongs to the group). Mixed audiences pair
 * each target with the message's ordinal. Nothing sender-controlled is
 * quoted: an ordinal cannot be forged, a quoted excerpt could.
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
