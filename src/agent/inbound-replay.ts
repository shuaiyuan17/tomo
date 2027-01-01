import { accessSync, constants } from "node:fs";
import type { Channel, IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import { isEnoent } from "../fs-utils.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import type { OwnerRouter, SessionResolution } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, isTaskSessionKey, sessionKind, rawSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import { OPENS } from "../sessions/leading-markers.js";
import { leftFromElsewhere } from "../sessions/main-conversation-line.js";
import type { SessionMessage } from "../sessions/types.js";
import { formatTomoEvent, markOwnerAudience, neutralizeTomoEventTags } from "../tomo-event.js";
import { DELIVERY_FAILED_MARKER, DELIVERY_UNKNOWN_MARKER, NOT_DELIVERED_MARKER } from "./block-transcript.js";
import type { GroupWaitNotices } from "./deferred-group-turns.js";
import { ATTACHMENT_NOT_RESTORED, INBOX_STALE_NOT_PROCESSED, restoreMessage, type DurableInbox, type InboxRecord, type PersistedMessage } from "./durable-inbox.js";
import { addressesTomo, type InboundItem } from "./inbound-batcher.js";
import type { InboundQueue } from "./inbound-queue.js";
import type { InboundTranscript } from "./inbound-transcript.js";
import type { PendingNotesQueue } from "./pending-notes-queue.js";
import { isSilentReply } from "./text-utils.js";
import { taskMessageId, type TaskOwnerRouting } from "./subsessions/owner-routing.js";

/** What settling the durable inbox at start needs from the agent. The inbox is read at call time (a test swaps it). */
export interface InboxReplayDeps {
  inbox(): DurableInbox | undefined;
  router: Pick<OwnerRouter, "ownerSessionKey">;
  taskRouting: Pick<TaskOwnerRouting, "taskHasOwnerMessage">;
  pendingNotesQueue: Pick<PendingNotesQueue, "queueNotesWith" | "queueNote" | "peekNotes">;
  getChannel(name: string): Channel | undefined;
  /** `dispatchInbound`: live ingress's path, `recorded` when its user entry is in the transcript already, `replayed` so its turn says it is answered late. `keepWaiting`: a group's message that was waiting for the owner's session goes back to its place in that line (agent/deferred-group-turns.ts), which also decides when it has waited too long. */
  queue: Pick<InboundQueue, "dispatchInbound" | "keepWaiting">;
  /** Writes messages to the transcript with a not-processed marker. */
  transcript: Pick<InboundTranscript, "recordInboundItems">;
  /** A group's messages to the owner's session that came back too old to run: the owner is told, privately. False when that could be neither told nor put on record. */
  waitNotices: Pick<GroupWaitNotices, "tellDeferredGivenUp">;
  notifyOwner(text: OwnerText): Promise<boolean>;
  /** The transcript's loaded tail: the interrupted note says what it shows was sent after each message. */
  sessions: Pick<SessionStore, "get">;
}

/** What a replay leaves for the wakes that follow it (agent/interrupted-wakes.ts). */
export interface ReplayOutcome {
  /** Sessions a replayed message of their own audience was dispatched to: its turn reads their notes first. */
  replayedOn: ReadonlySet<string>;
  /** The owner was told of messages given up on after their replays. */
  toldGivenUp: boolean;
}

/**
 * Starts that may dispatch one message again after a run that did not stop
 * cleanly. A message still waiting after that many has, most likely, taken the
 * daemon down each time it ran: it is recorded as not processed and the owner
 * told, rather than replayed at every start for the whole replay window. Two,
 * not one, so a message that only sat in its queue across one crash too many is
 * not given up. A start after a clean stop neither counts nor gives up: that stop
 * leaves queued, unstarted messages for replay on purpose, so a busy session's
 * queue can cross several restarts without the message having stopped anything.
 */
const INBOX_MAX_REPLAYS = 2;

/** Transcript marker for a message given up on after {@link INBOX_MAX_REPLAYS} replays. */
export const INBOX_GIVEN_UP_NOT_PROCESSED = "[not processed — Tomo stopped while handling it, again after restarting, so it was given up]";

/** A message recorded as not processed drops its attachments: its record says so. */
function droppedAttachments(message: PersistedMessage): { markerNote?: string } {
  return (message.images?.length ?? 0) + (message.documents?.length ?? 0) > 0 ? { markerNote: ATTACHMENT_NOT_RESTORED } : {};
}

function recordedPart(rec: InboxRecord): Pick<InboundItem, "userRecorded" | "recordedSeq"> | undefined {
  if (!rec.userRecorded) return undefined;
  return { userRecorded: true, ...(rec.recordedSeq !== undefined ? { recordedSeq: rec.recordedSeq } : {}) };
}

/** What the durable inbox still holds from the previous run, settled once at start. Holds no state of its own. */
export class InboxReplay {
  constructor(private readonly deps: InboxReplayDeps) {}

  // Shorthands for the deps the method below uses.
  private get inbox(): DurableInbox | undefined { return this.deps.inbox(); }
  private get router(): Pick<OwnerRouter, "ownerSessionKey"> { return this.deps.router; }
  private get taskRouting(): Pick<TaskOwnerRouting, "taskHasOwnerMessage"> { return this.deps.taskRouting; }
  private get pendingNotesQueue(): Pick<PendingNotesQueue, "queueNotesWith" | "peekNotes"> { return this.deps.pendingNotesQueue; }
  private getChannel(name: string): Channel | undefined { return this.deps.getChannel(name); }
  private queuePendingNote(sessionKey: string, note: string): boolean { return this.deps.pendingNotesQueue.queueNote(sessionKey, note); }
  private dispatchInbound(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string | undefined, recorded?: Pick<InboundItem, "userRecorded" | "recordedSeq" | "replayed">): boolean {
    return this.deps.queue.dispatchInbound(channel, message, resolution, inboxId, recorded);
  }
  private recordInboundItems(pending: Parameters<InboundTranscript["recordInboundItems"]>[0], marker: string): void {
    this.deps.transcript.recordInboundItems(pending, marker);
  }
  /** A group's messages to the owner's session that came back too old to run, from one channel. */
  private groupMessagesGivenUp(sessionKey: string, messages: readonly IncomingMessage[], channelName: string): Promise<boolean> {
    return this.deps.waitNotices.tellDeferredGivenUp(sessionKey, [...new Set(messages.map((m) => rawSessionKey(channelName, m.chatId)))], messages.length, []);
  }

  /**
   * Settle the previous run's inbox, once, after the channels are up.
   * `received`: dispatched again through normal ingress, its turn told it is
   * answered late (`InboundItem.replayed`; or put back in line for the owner's
   * session). `started`: not rerun (tools may have
   * run), with a note to check. Too old, channel gone, or past
   * {@link INBOX_MAX_REPLAYS} (owner told): recorded as not processed.
   * `countReplays: false` after a clean stop (`DurableInbox.takeCleanStop`; see {@link INBOX_MAX_REPLAYS}).
   */
  replayInbox(records: InboxRecord[], opts: { countReplays: boolean }): ReplayOutcome {
    const outcome = { replayedOn: new Set<string>(), toldGivenUp: false };
    if (!this.inbox || records.length === 0) return outcome;

    const maxAgeMs = config.inboxReplayMaxAgeMinutes * 60_000;
    const now = Date.now();
    // Per session, and apart: a turn cut short by the `tomo restart` it ran
    // itself gets its own wording (see selfRestartLead).
    const interrupted = new Map<string, { session: string; selfRestart: boolean; recs: InboxRecord[] }>();
    // `replayed`: their entry may be in the transcript from a run that died before marking it.
    const stale = new Map<string, Array<{ channel: Pick<Channel, "name">; message: IncomingMessage; inboxId: string; userRecorded?: boolean; replayed: true; markerNote?: string }>>();
    const givenUp = new Map<string, Array<{ channel: Pick<Channel, "name">; message: IncomingMessage; inboxId: string; userRecorded?: boolean; replayed: true; markerNote?: string }>>();
    const replay: Array<{ rec: InboxRecord; channel: Channel }> = [];
    // The owner's own messages on their session found too old to answer: told
    // in one notice per pass (a channel that came up late has a pass of its own). A summoned group's are told by `tellDeferredGivenUp`, and
    // one sent to a sub-session by its own note, so neither is counted here.
    let ownTooOld = 0;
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
        this.deps.queue.keepWaiting(channel, restoreMessage(rec.message), rec.resolution, rec.id, rec.waitingSince);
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
          message = { ...message, text: `${OPENS.toTask} ${id}; it was too old to deliver after the restart.]\n${message.text}` };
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
        stale.set(recordAt, [...(stale.get(recordAt) ?? []), { channel: channel ?? { name: rec.channel }, message, inboxId: rec.id, replayed: true, ...(rec.waitingSince !== undefined || rec.userRecorded ? { userRecorded: true } : {}), ...droppedAttachments(rec.message) }]);
        if (isDmSessionKey(key) && !fromGroupChat(rec) && (maxAgeMs <= 0 || now - rec.receivedAt > maxAgeMs)) ownTooOld++;
        continue;
      }
      // A sub-session's message may wait in the task's queue across restarts: never given up on here.
      if (!forTask && opts.countReplays && (rec.replays ?? 0) >= INBOX_MAX_REPLAYS) {
        const message = restoreMessage({ ...rec.message, images: undefined, documents: undefined });
        givenUp.set(key, [...(givenUp.get(key) ?? []), { channel, message, inboxId: rec.id, replayed: true, ...(rec.userRecorded ? { userRecorded: true } : {}), ...droppedAttachments(rec.message) }]);
        continue;
      }
      replay.push({ rec, channel });
    }

    for (const { session: key, selfRestart, recs } of interrupted.values()) {
      const [first] = recs;
      if (first === undefined) continue;
      const oldest = new Date(first.receivedAt).toISOString();
      // The messages travel with the note (the prompt may never have reached
      // the transcript). From here the note is their only copy: it is written
      // to the pending-notes store in the same transaction that closes the
      // inbox record, so a crash leaves both or neither; a failed write leaves
      // the record started for the next start.
      const chunks = interruptedNoteChunks(recs, this.transcriptTail(key));
      const inbox = this.inbox;
      // A turn is owed to read it now (agent/interrupted-wakes.ts), on the
      // sessions that have a chat of their own to answer in. Not on the
      // owner's session for a summoned group's message: the wake there is the
      // owner's own turn, and would answer a group member with the owner's trust.
      const newest = recs[recs.length - 1]!;
      const fromGroup = isDmSessionKey(key) && recs.some(fromGroupChat);
      const joins = this.pendingNotesQueue.peekNotes(key).some(isInterruptedNote);
      const wake = hasChatToWake(key, this.router.ownerSessionKey()) && !fromGroup
        ? () => inbox.markWakeDueOrThrow(key, {
          replyTarget: { ...newest.resolution.replyTarget },
          inbound: { channel: newest.channel, chatId: newest.message.chatId, isGroup: newest.message.isGroup === true },
          receivedAt: newest.receivedAt,
          mentioned: addressesTomo(recs),
        }, joins)
        : () => {};
      const notes = chunks.map((chunk, i) => {
        const part = chunks.length > 1
          ? ` (part ${i + 1} of ${chunks.length}; the quoted text continues across parts exactly where each one ends)`
          : "";
        const lead = selfRestart
          ? selfRestartLead(recs, oldest, part)
          : `Tomo restarted while a turn was handling ${recs.length === 1 ? "a message" : `${recs.length} messages`} received from ${oldest}${part}. `
            + "Your reply may be missing or incomplete; check the conversation before assuming it was answered, "
            + "and answer now if it was not.\n";
        const note = formatTomoEvent("inbox", lead + (fromGroup ? SUMMONED_GROUP_IN_NOTE : "") + chunk, { name: "interrupted" });
        // It quotes what was said on this session: on the owner's, their private
        // DMs (and anything summoned in), which a summoned group's turn there
        // must not read. Other sessions' turns are always their own audience.
        return isDmSessionKey(key) ? markOwnerAudience(note) : note;
      });
      if (!this.pendingNotesQueue.queueNotesWith(key, notes, () => { inbox.markDoneOrThrow(recs.map((r) => r.id)); wake(); })) {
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
        void this.groupMessagesGivenUp(key, group.map((item) => item.message), channelName).then((settled) => {
          if (settled) this.recordInboundItems(new Map([[key, group]]), INBOX_STALE_NOT_PROCESSED);
          else log.warn({ sessionKey: key, count: group.length }, "Stale group messages could be neither recorded nor told; kept for the next start");
        }).catch((err) => log.error({ err, sessionKey: key }, "Could not give up stale group messages"));
      }
    }
    if (stale.size > 0) this.recordInboundItems(stale, INBOX_STALE_NOT_PROCESSED);
    if (ownTooOld > 0) {
      void this.deps.notifyOwner(ownerT("notices")("inbox.tooOld", { count: ownTooOld }))
        .catch((err) => log.warn({ err }, "Could not tell the owner about their messages too old to answer"));
    }

    if (givenUp.size > 0) {
      const count = [...givenUp.values()].reduce((n, items) => n + items.length, 0);
      log.error({ sessions: [...givenUp.keys()], count, replays: INBOX_MAX_REPLAYS }, "Durable inbox: messages still unanswered after their last replay; recorded as not processed");
      this.recordInboundItems(givenUp, INBOX_GIVEN_UP_NOT_PROCESSED);
      outcome.toldGivenUp = true;
      void this.deps.notifyOwner(ownerT("notices")("inbox.givenUp", { count }))
        .catch((err) => log.warn({ err }, "Could not tell the owner about messages given up on"));
    }

    const perSession = new Map<string, number>();
    for (const { rec } of replay) perSession.set(rec.resolution.sessionKey, (perSession.get(rec.resolution.sessionKey) ?? 0) + 1);
    for (const [key, count] of perSession) log.info({ sessionKey: key, count }, "Durable inbox: replaying messages received before the restart");
    if (opts.countReplays) this.inbox.countReplays(replay.map(({ rec }) => rec.id));
    for (const { rec, channel } of replay) {
      this.dispatchInbound(channel, restoreMessage(rec.message), rec.resolution, rec.id, { ...recordedPart(rec), replayed: true });
      // On the owner's session a summoned group's turn holds the owner's notes back.
      if (!isDmSessionKey(rec.resolution.sessionKey) || rec.message.isGroup !== true) outcome.replayedOn.add(rec.resolution.sessionKey);
    }
    return outcome;
  }

  /** Undefined when it cannot be read: the note then says the record does not show it. */
  private transcriptTail(key: string): readonly SessionMessage[] | undefined {
    try {
      return this.deps.sessions.get(key).messages;
    } catch (err) {
      log.warn({ err, sessionKey: key }, "Could not read the transcript's tail for the interrupted note");
      return undefined;
    }
  }
}

const INBOX_NOT_PROCESSED_PREFIX = "[not processed";

/** A row that came from a group's chat: on the owner's session, a summoned group's message. */
/**
 * May `key` be woken to answer a message a restart cut short: a session with a
 * chat of its own. A legacy DM key is the owner's, live while its adoption is
 * deferred, so only with an owner configured: with none, no DM is admitted.
 */
export function hasChatToWake(key: string, ownerKey: string | undefined): boolean {
  switch (sessionKind(key)) {
    case "owner-dm": case "group": return true;
    case "raw": return ownerKey !== undefined;
    case "task": case "space": return false;
  }
}

const fromGroupChat = (rec: InboxRecord): boolean => rec.message.isGroup === true || isGroupSessionKey(rawSessionKey(rec.channel, rec.message.chatId));

/** The note `replayInbox` writes for messages a restart cut short, as read back from pending notes (a marker may lead it). */
export const isInterruptedNote = (note: string): boolean => note.includes('<tomo-event type="inbox" name="interrupted"');

/**
 * Notes that bring the owner's own words into the turn that takes them: the
 * interrupted note and the one for a message to a sub-session too old to
 * deliver quote a message; the make-up memory pass (forced compaction, a
 * day rolled up before its pass) has the turn save what the owner said then.
 */
export const quotesOwnerMessage = (notes: string): boolean => isInterruptedNote(notes)
  || notes.includes('<tomo-event type="inbox" name="stale-task-message"')
  || notes.includes('<tomo-event type="force-compacted" name="memory-pass"');

/** In an interrupted note on the owner's session that quotes a summoned group's message: no wake reads such a note (agent/interrupted-wakes.ts). */
export const SUMMONED_GROUP_IN_NOTE = "At least one came from a group summoned into this conversation: anything for that group goes to the group, with only what it may see.\n";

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

/** Where an interrupted message's attachment is, as the note names it: a file gone since is said to be gone, as a replay says it (`restoreMessage`). */
function attachmentWhere(path: string | undefined): string {
  if (!path) return "not saved";
  try {
    accessSync(path, constants.R_OK);
    return path;
  } catch (err) {
    return isEnoent(err) ? `${path} (the file no longer exists)` : `${path} (the file could not be read)`;
  }
}

/**
 * What the transcript showed had gone out after a message when the note was
 * written: the model checks this before answering again. Worded for that
 * moment, since the note may be read again later, after more was sent. A
 * reply sent as the process died may have arrived without a record, so
 * "nothing" is never "not sent"; a block recorded as failed or kept back, or
 * a recorded silence, is not something sent. A reply's entry is written only
 * when its turn ends, so a row marked going out (`DurableInbox.markReplyGoingOut`)
 * with nothing on record had part or all of a reply sent, or on its way, as
 * Tomo stopped.
 */
function sentAfter(tail: readonly SessionMessage[] | undefined, rec: InboxRecord): string {
  const inboxId = rec.id;
  const at = tail?.findIndex((m) => m.role === "user" && m.inboxId === inboxId) ?? -1;
  // A recorded silence sent nothing: a turn shutdown cut short records the manager's NO_REPLY.
  const recorded = tail && at >= 0
    ? tail.slice(at + 1).filter((m) => m.role === "assistant" && !leftFromElsewhere(m) && !m.content.startsWith(INBOX_NOT_PROCESSED_PREFIX) && !isSilentReply(m.content))
    : [];
  if (rec.replyGoingOut && recorded.length === 0) return REPLY_WAS_GOING_OUT;
  if (!tail || at < 0) return "When Tomo restarted, its record did not show whether anything was sent after it.";
  const after = recorded.filter((m) => ![DELIVERY_FAILED_MARKER, NOT_DELIVERED_MARKER].some((p) => m.content.startsWith(p)));
  if (after.some((m) => m.content.startsWith(DELIVERY_UNKNOWN_MARKER))) return "When Tomo restarted, a reply to it had been going out, and whether it reached them was not known.";
  if (after.length > 0) return "When Tomo restarted, its record showed something sent in this conversation after it: check it before answering again.";
  if (recorded.length > 0) return "When Tomo restarted, its record showed a reply to it that was not delivered.";
  return "When Tomo restarted, its record showed nothing sent after it (a reply going out the moment Tomo stopped may still have arrived).";
}

/** A reply had gone out, or was on its way, with nothing yet on record: see `sentAfter`. */
const REPLY_WAS_GOING_OUT = "When Tomo restarted, a reply to it had been going out, before its record was written: they may have received it, "
  + "in whole or in part. Do not answer it again from the start: check what your own conversation shows you said, and continue from there if it "
  + "was cut short; if you cannot tell, say briefly that a restart interrupted you and ask whether your reply arrived. Your conversation may hold "
  + "words that never reached them, or lack the last of what did.";

/** One interrupted message as quoted in the note, in full: sender, text, saved attachments, what was sent after it. */
function formatInterruptedMessage(rec: InboxRecord, i: number, total: number, tail: readonly SessionMessage[] | undefined): string {
  const text = rec.message.text ?? "";
  const sender = rec.message.senderName ? `${rec.message.senderName}: ` : "";
  const attachments = [...(rec.message.images ?? []), ...(rec.message.documents ?? [])]
    .map((a) => `\n  [attachment ${a.mediaType}: ${attachmentWhere(a.savedPath)}]`).join("");
  return `Message ${i + 1}${total > 1 ? ` of ${total}` : ""} (${new Date(rec.receivedAt).toISOString()}) — ${neutralizeTomoEventTags(`${sender}${text}`)}${attachments}`
    + `\n  [${sentAfter(tail, rec)}]`;
}

/**
 * Every interrupted message, quoted in full, cut into note-sized parts in
 * order. A message longer than one part continues in the next. Nothing is
 * left out or shortened: a character not quoted here is a character lost.
 */
function interruptedNoteChunks(recs: readonly InboxRecord[], tail: readonly SessionMessage[] | undefined, chunkSize = INTERRUPTED_NOTE_CHUNK): string[] {
  // By code point, so a cut never splits a surrogate pair.
  const all = Array.from(recs.map((rec, i) => formatInterruptedMessage(rec, i, recs.length, tail)).join("\n"));
  const chunks: string[] = [];
  for (let at = 0; at < all.length; at += chunkSize) chunks.push(all.slice(at, at + chunkSize).join(""));
  return chunks.length > 0 ? chunks : [""];
}
