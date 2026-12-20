import type { Channel, IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import type { OwnerRouter, SessionResolution } from "../router.js";
import { isDmSessionKey, isTaskSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import { formatTomoEvent, markOwnerAudience, neutralizeTomoEventTags } from "../tomo-event.js";
import { INBOX_STALE_NOT_PROCESSED, restoreMessage, type DurableInbox, type InboxRecord } from "./durable-inbox.js";
import type { InboundItem } from "./inbound-batcher.js";
import type { PendingNotesQueue } from "./pending-notes-queue.js";
import { taskMessageId, type TaskOwnerRouting } from "./subsessions/owner-routing.js";

/** What settling the durable inbox at start needs from the agent. All read at call time. */
export interface InboxReplayDeps {
  inbox(): DurableInbox | undefined;
  router(): Pick<OwnerRouter, "ownerSessionKey">;
  taskRouting(): TaskOwnerRouting;
  pendingNotesQueue(): Pick<PendingNotesQueue, "queueNotesWith">;
  getChannel(name: string): Channel | undefined;
  /** Queue a note for a session's next turn; false when it could not be kept. */
  queuePendingNote(sessionKey: string, note: string): boolean;
  /** Hand a message on to the session it resolves to (InboundDispatcher.dispatchInbound); `recorded` when its user entry is in the transcript already. */
  dispatchInbound(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string | undefined, recorded?: Pick<InboundItem, "userRecorded" | "recordedSeq">): boolean;
  /** A group's message that was waiting for the owner's session goes back to its place in that line (agent/deferred-group-turns.ts), which also decides when it has waited too long. */
  keepWaiting(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string, since: number): void;
  /** A group's messages to the owner's session that came back too old to run: tell the owner, privately. False when that could be neither told nor put on record. */
  groupMessagesGivenUp(sessionKey: string, messages: readonly IncomingMessage[], channelName: string): Promise<boolean>;
  /** Write messages to the transcript with a not-processed marker (InboundDispatcher.recordInboundItems). */
  recordInboundItems(pending: Map<string, Array<Pick<InboundItem, "message" | "inboxId" | "userRecorded"> & { channel: Pick<Channel, "name"> }>>, marker: string): void;
  notifyOwner(text: OwnerText): Promise<boolean>;
}

/**
 * Starts that may dispatch one message again. A message still waiting after
 * that many has, most likely, taken the daemon down each time it ran: it is
 * recorded as not processed and the owner told, rather than replayed at every
 * start for the whole replay window. Two, not one, so a message that only sat
 * in its queue across one restart too many is not given up.
 */
const INBOX_MAX_REPLAYS = 2;

/** Transcript marker for a message given up on after {@link INBOX_MAX_REPLAYS} replays. */
export const INBOX_GIVEN_UP_NOT_PROCESSED = "[not processed — Tomo stopped while handling it, again after restarting, so it was given up]";

function recordedPart(rec: InboxRecord): Pick<InboundItem, "userRecorded" | "recordedSeq"> | undefined {
  if (!rec.userRecorded) return undefined;
  return { userRecorded: true, ...(rec.recordedSeq !== undefined ? { recordedSeq: rec.recordedSeq } : {}) };
}

/** What the durable inbox still holds from the previous run, settled once at start. Holds no state of its own. */
export class InboxReplay {
  constructor(private readonly deps: InboxReplayDeps) {}

  // Shorthands for the deps the method below uses.
  private get inbox(): DurableInbox | undefined { return this.deps.inbox(); }
  private get router(): Pick<OwnerRouter, "ownerSessionKey"> { return this.deps.router(); }
  private get taskRouting(): TaskOwnerRouting { return this.deps.taskRouting(); }
  private get pendingNotesQueue(): Pick<PendingNotesQueue, "queueNotesWith"> { return this.deps.pendingNotesQueue(); }
  private getChannel(name: string): Channel | undefined { return this.deps.getChannel(name); }
  private queuePendingNote(sessionKey: string, note: string): boolean { return this.deps.queuePendingNote(sessionKey, note); }
  private dispatchInbound(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string | undefined, recorded?: Pick<InboundItem, "userRecorded" | "recordedSeq">): boolean {
    return this.deps.dispatchInbound(channel, message, resolution, inboxId, recorded);
  }
  private recordInboundItems(pending: Parameters<InboxReplayDeps["recordInboundItems"]>[0], marker: string): void {
    this.deps.recordInboundItems(pending, marker);
  }

  /**
   * Settle what the durable inbox still holds from the previous run. Called
   * once, from start(), after the channels are up (a replayed turn has to be
   * able to reply).
   *
   * - `received` → dispatched again through the normal ingress path, so they
   *   coalesce, steer and settle exactly as they would have. The session is
   *   told the messages are being answered late.
   * - `started` → not re-run: the turn that was consuming them may already
   *   have called tools or sent part of a reply. The session gets a note to
   *   check before assuming they were answered.
   * - `received` and waiting for the owner's session → back in that line.
   * - too old (`inboxReplayMaxAgeMinutes`), or their channel is gone → the
   *   transcript records them with a not-processed marker, as a graceful
   *   shutdown would have.
   * - replayed {@link INBOX_MAX_REPLAYS} times already → the same, with the
   *   owner told.
   */
  replayInbox(records: InboxRecord[]): void {
    if (!this.inbox || records.length === 0) return;

    const maxAgeMs = config.inboxReplayMaxAgeMinutes * 60_000;
    const now = Date.now();
    // Per session, and apart: a turn cut short by the `tomo restart` it ran
    // itself gets its own wording (see selfRestartLead).
    const interrupted = new Map<string, { session: string; selfRestart: boolean; recs: InboxRecord[] }>();
    const stale = new Map<string, Array<{ channel: Pick<Channel, "name">; message: IncomingMessage; inboxId: string; userRecorded?: boolean }>>();
    const givenUp = new Map<string, Array<{ channel: Pick<Channel, "name">; message: IncomingMessage; inboxId: string; userRecorded?: boolean }>>();
    const replay: Array<{ rec: InboxRecord; channel: Channel }> = [];
    for (const rec of records) {
      const key = rec.resolution.sessionKey;
      if (rec.status === "started") {
        const selfRestart = rec.selfRestart !== undefined;
        const groupKey = `${selfRestart ? "self" : "cut"}:${key}`;
        const group = interrupted.get(groupKey) ?? { session: key, selfRestart, recs: [] };
        group.recs.push(rec);
        interrupted.set(groupKey, group);
        continue;
      }
      const channel = this.getChannel(rec.channel);
      if (channel && rec.waitingSince !== undefined) {
        this.deps.keepWaiting(channel, restoreMessage(rec.message), rec.resolution, rec.id, rec.waitingSince);
        continue;
      }
      // A message to a sub-session is not answered late in a chat: it waits
      // in the task's own queue like any other input, so the replay window
      // does not apply (ownerMessageIds dedups one handed over before).
      const forTask = channel !== undefined && isTaskSessionKey(key);
      if (!forTask && (!channel || maxAgeMs <= 0 || now - rec.receivedAt > maxAgeMs)) {
        let message = restoreMessage({ ...rec.message, images: undefined, documents: undefined });
        let recordAt = key;
        // A message the owner sent a sub-session whose channel is gone now is
        // recorded in the owner's own conversation, where they can see it was
        // not processed: a task key's transcript is one nobody reads.
        const owner = isTaskSessionKey(key) ? this.router.ownerSessionKey() : undefined;
        if (owner) {
          const id = taskIdFromSessionKey(key) ?? key;
          // Handed over before the crash (only the inbox's done-write was
          // lost): the task has it, nothing to tell.
          const delivered = this.taskRouting.taskHasOwnerMessage(id, taskMessageId(rec.channel, message));
          if (delivered === true) {
            this.inbox.markDone([rec.id]);
            continue;
          }
          recordAt = owner;
          const typed = message.text;
          message = { ...message, text: `[The owner sent this to sub-session ${id}; it was too old to deliver after the restart.]\n${message.text}` };
          // And the owner's session is told, so the owner hears it may never
          // have arrived. Only once that note is on disk is the record closed;
          // otherwise the next start tries again.
          const told = this.queuePendingNote(owner, markOwnerAudience(formatTomoEvent("inbox",
            `Before Tomo restarted the owner sent this to sub-session ${id}, and it was too old to deliver after the restart, so the task ${delivered === false ? "never got it" : "may never have got it (its task list could not be read to check)"}. Tell the owner, and ask whether to send it again (/s ${id} <message>):\n\n${neutralizeTomoEventTags(typed)}`,
            { name: "stale-task-message" })));
          if (!told) {
            log.error({ task: id, inboxId: rec.id }, "Could not persist the note for a stale message to a sub-session; the inbox record is kept for the next start");
            continue;
          }
        }
        stale.set(recordAt, [...(stale.get(recordAt) ?? []), { channel: channel ?? { name: rec.channel }, message, inboxId: rec.id, ...(rec.waitingSince !== undefined || rec.userRecorded ? { userRecorded: true } : {}) }]);
        continue;
      }
      // A sub-session's message may wait in the task's queue across restarts: never given up on here.
      if (!forTask && (rec.replays ?? 0) >= INBOX_MAX_REPLAYS) {
        const message = restoreMessage({ ...rec.message, images: undefined, documents: undefined });
        givenUp.set(key, [...(givenUp.get(key) ?? []), { channel, message, inboxId: rec.id, ...(rec.userRecorded ? { userRecorded: true } : {}) }]);
        continue;
      }
      replay.push({ rec, channel });
    }

    for (const { session: key, selfRestart, recs } of interrupted.values()) {
      const [first] = recs;
      if (first === undefined) continue;
      const oldest = new Date(first.receivedAt).toISOString();
      // The messages themselves travel with the note: the turn may have died
      // before the prompt ever reached the transcript, and a note that only
      // says "something was interrupted" leaves nothing to answer.
      //
      // Custody hand-off, one transaction. From here the note is the
      // message's only copy: every part of it goes into the durable
      // pending-notes store (which keeps a note until the turn that carries
      // it ends; see PendingNotesQueue) in the same transaction that closes
      // the inbox record, so a crash leaves either both (told once) or
      // neither (the next start tells it, once). A write that fails leaves
      // the record started and no note: the next start tries again.
      const chunks = interruptedNoteChunks(recs);
      const inbox = this.inbox;
      const notes = chunks.map((chunk, i) => {
        const part = chunks.length > 1
          ? ` (part ${i + 1} of ${chunks.length}; the quoted text continues across parts exactly where each one ends)`
          : "";
        const lead = selfRestart
          ? selfRestartLead(recs, oldest, part)
          : `Tomo restarted while a turn was handling ${recs.length === 1 ? "a message" : `${recs.length} messages`} received from ${oldest}${part}. `
            + "Your reply may be missing or incomplete; check the conversation before assuming it was answered, "
            + "and answer now if it was not.\n";
        return formatTomoEvent("inbox", lead + chunk, { name: "interrupted" });
      });
      if (!this.pendingNotesQueue.queueNotesWith(key, notes, () => inbox.markDoneOrThrow(recs.map((r) => r.id)))) {
        log.error({ sessionKey: key, count: recs.length }, "Durable inbox: could not persist the interrupted-turn note; the inbox record is kept so the next start tells the session again");
      } else {
        log.warn({ sessionKey: key, count: recs.length, selfRestart }, "Durable inbox: turn was interrupted by a restart; session notified, not re-run");
      }
    }

    // A group's message that was to run on the owner's session: nobody answers
    // it now, so the owner hears of it, and only then is its record closed.
    for (const [key, items] of stale) {
      if (!isDmSessionKey(key)) continue;
      const byChannel = new Map<string, typeof items>();
      for (const item of items) {
        if (item.message.isGroup) byChannel.set(item.channel.name, [...(byChannel.get(item.channel.name) ?? []), item]);
      }
      stale.set(key, items.filter((item) => !item.message.isGroup));
      for (const [channelName, group] of byChannel) {
        void this.deps.groupMessagesGivenUp(key, group.map((item) => item.message), channelName).then((settled) => {
          if (settled) this.recordInboundItems(new Map([[key, group]]), INBOX_STALE_NOT_PROCESSED);
          else log.warn({ sessionKey: key, count: group.length }, "Stale group messages could be neither recorded nor told; kept for the next start");
        }).catch((err) => log.error({ err, sessionKey: key }, "Could not give up stale group messages"));
      }
    }
    if (stale.size > 0) this.recordInboundItems(stale, INBOX_STALE_NOT_PROCESSED);

    if (givenUp.size > 0) {
      const count = [...givenUp.values()].reduce((n, items) => n + items.length, 0);
      log.error({ sessions: [...givenUp.keys()], count, replays: INBOX_MAX_REPLAYS }, "Durable inbox: messages still unanswered after their last replay; recorded as not processed");
      this.recordInboundItems(givenUp, INBOX_GIVEN_UP_NOT_PROCESSED);
      void this.deps.notifyOwner(ownerT("notices")("inbox.givenUp", { count }))
        .catch((err) => log.warn({ err }, "Could not tell the owner about messages given up on"));
    }

    const perSession = new Map<string, number>();
    for (const { rec } of replay) perSession.set(rec.resolution.sessionKey, (perSession.get(rec.resolution.sessionKey) ?? 0) + 1);
    for (const [key, count] of perSession) {
      this.queuePendingNote(key, formatTomoEvent(
        "inbox",
        `${count === 1 ? "The next message" : `The next ${count} messages`} arrived before Tomo restarted and ${count === 1 ? "is" : "are"} being answered late.`,
        { name: "replay" },
      ));
      log.info({ sessionKey: key, count }, "Durable inbox: replaying messages received before the restart");
    }
    this.inbox.countReplays(replay.map(({ rec }) => rec.id));
    for (const { rec, channel } of replay) {
      this.dispatchInbound(channel, restoreMessage(rec.message), rec.resolution, rec.id, recordedPart(rec));
    }
  }
}

/**
 * Size of one `interrupted` note part. Larger quoted text is split across
 * parts, never truncated: the note is the message's only remaining copy.
 */
const INTERRUPTED_NOTE_CHUNK = 16_000;

/**
 * Lead of the `interrupted` note for a turn that ran `tomo restart` itself.
 * The restart was its own doing, so this is not reported as an accident; but
 * whatever the turn meant to do after the restart call never ran.
 */
function selfRestartLead(recs: InboxRecord[], oldest: string, part: string): string {
  const reason = recs.find((r) => r.selfRestart?.reason)?.selfRestart?.reason;
  return `This turn restarted Tomo itself${reason ? ` (reason: ${reason})` : ""}, while handling `
    + `${recs.length === 1 ? "a message" : `${recs.length} messages`} received from ${oldest}${part}. `
    + "Check the conversation: if the sender has not yet received the answer, or anything after the restart call "
    + "was unfinished, deliver or continue it now; reply NO_REPLY only when nothing is owed.\n";
}

/** One interrupted message as quoted in the note, in full: sender, text, saved attachments. */
function formatInterruptedMessage(rec: InboxRecord, i: number, total: number): string {
  const text = rec.message.text ?? "";
  const sender = rec.message.senderName ? `${rec.message.senderName}: ` : "";
  const attachments = [...(rec.message.images ?? []), ...(rec.message.documents ?? [])]
    .map((a) => `\n  [attachment ${a.mediaType}: ${a.savedPath ?? "not saved"}]`).join("");
  return `Message ${i + 1}${total > 1 ? ` of ${total}` : ""} (${new Date(rec.receivedAt).toISOString()}) — ${neutralizeTomoEventTags(`${sender}${text}`)}${attachments}`;
}

/**
 * Every interrupted message, quoted in full, cut into note-sized parts in
 * order. A message longer than one part continues in the next. Nothing is
 * left out or shortened: a character not quoted here is a character lost.
 */
function interruptedNoteChunks(recs: readonly InboxRecord[], chunkSize = INTERRUPTED_NOTE_CHUNK): string[] {
  // By code point, so a cut never splits a surrogate pair.
  const all = Array.from(recs.map((rec, i) => formatInterruptedMessage(rec, i, recs.length)).join("\n"));
  const chunks: string[] = [];
  for (let at = 0; at < all.length; at += chunkSize) chunks.push(all.slice(at, at + chunkSize).join(""));
  return chunks.length > 0 ? chunks : [""];
}
