/**
 * The marker in front of a message Tomo sent on its own, as the target
 * conversation's record has it (src/agent/proactive-send.ts, `send_message`
 * direct mode):
 *   [proactive] text                 — a direct send
 *   [via dm:<name> (summoned)] text  — sent by <name>'s main session while summoned into the group
 * It was never part of what went out: a reader of the record that judges the
 * text as the sender did (which lines are attachment tags) judges what follows.
 */
export const SEND_MARKER = /^\[(?:(proactive)|via (dm:[^\]\s]+) \(summoned\))\] ?/;
