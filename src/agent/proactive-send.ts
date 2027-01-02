import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { existsSync } from "node:fs";
import type { Channel, IncomingMessage, MessageReaction, RecentChatMessage } from "../channels/types.js";
import { IMESSAGE_SEND_EFFECTS } from "../channels/types.js";
import { ReplyFiles, inReply, realPathOf } from "../channels/shelf-links.js";
import { config } from "../config.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { log } from "../logger.js";
import { shortErrorMessage } from "../error-text.js";
import type { ReplyTarget, SessionEntry } from "../sessions/types.js";
import { Doorbell } from "./doorbell.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import {
  dmIdentityFromSessionKey,
  dmSessionKeyForIdentity,
  isDmSessionKey,
  isGroupSessionKey,
  parseRawSessionKey,
  rawSessionKey,
} from "../sessions/keys.js";
import { extractAttachments, isExistingFile, quoteBareTags, quotedTag } from "./text-utils.js";
import { HARNESS_FRAMING, prepareToolText } from "./block-render.js";
import { attachmentRefusalReason, isPrivateAttachmentPath } from "./private-memory-guard.js";
import { DELIVERY_FAILED_MARKER } from "./block-transcript.js";
import { attachableIn, groupParts, provablyNoPartSent, type DeliverySegment } from "./delivery-pipeline.js";
import { markFabricatedText, recordFabricatedMarkers } from "./inbound-markers.js";
import { normalizeSendTarget } from "./send-target.js";
import { noteDirectSend } from "./send-attempts.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { isOwnerHandle, ownerSessionKey } from "../owner.js";

function postIds(options: { returnId?: boolean } | undefined, seq: number | void) {
  return options?.returnId && seq ? { messageIds: [String(seq)] } : {};
}

export type SendResult = { ok: true; note?: string; reacted?: ReactedMessage; /** A direct send's text, where the provider named it. */ messageIds?: string[] } | { ok: false; error: string };

/**
 * The message a reaction went on, as its transcript recorded it: session,
 * channel, the provider timestamp (the record's `timestamp`) and its words
 * squeezed and cut at REACTED_TEXT_LIMIT, so a client can find the record
 * (same channel and time, content starting with that text).
 */
export interface ReactedMessage { session: string; channel: string; at: number; text: string; /** The chat it came in from. */ chatId: string }
/** Inbound messages remembered for ReactedMessage, the most recent first to go last. */
const MAX_INBOUND_RECORDS = 1_000;
/** What ReactedMessage carries of the text: enough to tell two messages of one second (Telegram's grain) apart. */
const REACTED_TEXT_LIMIT = 60;

/**
 * The chats a turn's chat action (react, edit, unsend, rename) may touch, the
 * ones whose messages its direct send may reply to, and the groups `list_sessions` names to it: any for the owner's own turn, the
 * turn's own chat for a group's, none for a turn spanning several chats.
 */
export type ChatReach = "any" | "none" | { channelName: string; chatId: string };

/** Why a turn of limited reach may not act in a chat. */
function reachRefusal(reach: Exclude<ChatReach, "any">): { ok: false; error: string } {
  return reach === "none"
    ? { ok: false, error: "This turn's messages come from more than one chat, so it can act in none of them. Answer in text instead." }
    : { ok: false, error: "This turn belongs to a group chat: it can act only on that chat's own messages, not in another conversation." };
}

/** The refusal for an action in a chat out of `reach`; undefined when it is in reach. Checked before the chat is read. */
function outOfReach(reach: ChatReach, channelName: string, chatId: string): { ok: false; error: string } | undefined {
  if (reach === "any") return undefined;
  if (reach !== "none" && reach.channelName === channelName && reach.chatId === chatId) return undefined;
  return reachRefusal(reach);
}

/**
 * Where a turn a group has a part in may send, in either mode: the owner, or
 * one of the owner's allowlisted groups, and `reply_to` only in its own chat.
 * The same words whatever was named and whichever part failed, so the refusal
 * does not tell the group which chats exist or are allowlisted.
 */
const GROUP_SEND_REFUSAL = {
  ok: false,
  error: "A group has a part in this turn, and a group's turn may message only the owner or one of the owner's group chats, with reply_to only in its own chat. Nothing was sent. To reach anyone else, the owner can ask from their own chat.",
} as const;

/**
 * A target that names no session. To a turn of limited reach, the same answer
 * as one out of reach: anything else would tell it which session keys exist.
 */
function unknownTarget(reach: ChatReach, error: string): { ok: false; error: string } {
  return reach === "any" ? { ok: false, error } : reachRefusal(reach);
}

const CALLED_OFF: SendResult = { ok: false, error: "it was called off before it went out. Nothing was sent." };

export interface DirectSendOptions {
  replyTo?: string;
  effect?: string;
  reach?: ChatReach;
  /** Sent literally, without Markdown. */
  plainText?: true;
  /** Asked with the channel and chat just before the text goes out there, again if it goes to another after all. False: it is not sent. */
  onTarget?: (channelName: string, chatId: string) => boolean;
  /** The owner's question this text asks (owner-questions/store.ts): the record names it. */
  question?: number;
}

export interface SessionCatalog {
  /** The one person Tomo works for; pass `name` (or "owner") to send_message. */
  owner: { name: string; displayName?: string } | null;
  /** Deprecated alias of `owner` (one element, or none), kept because prompts
   *  and skills may still parse it. */
  identities: Array<{ name: string }>;
  groups: Array<{ key: string; title?: string; participants?: string[] }>;
}

/**
 * The narrow surface the proactive-send tools need from the Agent: channel
 * lookup, router target resolution, transcript/notes persistence, and the
 * cron-turn dispatcher for delegate mode.
 */
export interface ProactiveSendDeps {
  getChannel(name: string): Channel | undefined;
  isPermissionPrompt?(channel: string, chatId: string, id: string): boolean;
  /** Is `memory/private/` closed to the turn in flight on this caller session?
   *  (SessionAccess.isPrivateMemoryBarred, as the guard and reply pipeline use.) */
  isPrivateMemoryBarred(sessionKey: string): boolean;
  /** On a barred turn, must this attachment be dropped? (SessionAccess.isAttachmentBarred.) */
  isAttachmentBarred(sessionKey: string, path: string): boolean;
  getSummonedIdentity(channelName: string, chatId: string): string | undefined;
  /** Does admission let this chat in (OwnerRouter.isAllowed)? */
  isAllowedChat(channelName: string, chatId: string): boolean;
  /** Router.dmReplyTarget: persisted target, else the owner's configured handle. */
  dmReplyTarget(sessionKey: string): ReplyTarget | undefined;
  /** Router.sessionReplyTarget: dm keys as above; raw keys (groups included) persisted, else parsed. */
  sessionReplyTarget(sessionKey: string): ReplyTarget | undefined;
  appendAssistantTranscript(sessionKey: string, content: string, channelName: string, correlation?: { mediaRef?: string; asks?: number }): void;
  /** File a delivered attachment for the web view under `ref` (Channel.mirrorMedia, via the agent); true when it was filed. */
  mirrorMedia?(sessionKey: string, ref: string, path: string): boolean | void;
  setChatTitle(sessionKey: string, title: string): void;
  /** Take back the doorbell's waiting ping for this chat (Doorbell.cancel). */
  cancelPing?(channel: Channel, chatId: string, outlet: Channel): void;
  /** The text handed to `outlet` is in the app conversation now. */
  routedRecorded?(outlet: Channel): void;
  /** Is this text the doorbell's fixed ping line (Doorbell.isPing)? */
  isPing?(text: string): boolean;
  /**
   * Where a direct send to the owner goes (the doorbell,
   * agent/doorbell.ts): `target` itself, or an outlet for the app
   * conversation. `named`: the caller named the channel explicitly.
   */
  routeOwnerSend?(sessionKey: string, callerSessionKey: string | undefined, target: { channel: Channel; chatId: string }, named: boolean): { channel: Channel; chatId: string };
  /**
   * A space's feed, for `postToFeed`: where a turn on it says something
   * unasked (none when the space is gone), and the record of what that was
   * handed. The record is the delivery, the phone is told after it, and it
   * throws when nothing was written.
   */
  feed?: Pick<DeliveryRouting, "resolveDeliveryTargetForSession" | "appendAssistantRecord">;
  listActiveEntries(): SessionEntry[];
  queuePendingNote(sessionKey: string, note: string): void;
  /** The audience a turn the caller starts elsewhere carries (`TurnAudienceRegistry.originAudience`); undefined for a mixed caller. */
  originAudience(callerSessionKey: string): string[] | undefined;
  /** Queue a delegate request as a system turn on the target session
   *  (BackgroundTurns.handleCronMessage: per-session queue, never rejects).
   *  `deliveryTarget` pins its delivery; `audiences`, the caller's
   *  (`originAudienceFor`), judges its session-scoped tools by where the
   *  request came from. */
  runDelegateTurn(
    systemMsg: string,
    sessionKey: string,
    deliveryTarget?: ReplyTarget,
    audiences?: string[],
  ): Promise<boolean>;
}

/**
 * Proactive messaging into other sessions: direct sends, delegates, group
 * renames, reactions, edit and unsend of own messages, for the tomo-internal
 * tools of those names.
 */
/** Why a file a `post` named is not shown on the project's page. */
const NOT_ATTACHED = "a file that is missing or too large, or one from private memory, Tomo's own data or a credential, is never attached";

export class ProactiveSendService {
  private latestInboundMessages = new Map<string, { channelName: string; chatId: string; messageId: string }>();
  /** Where each inbound message was recorded, by channel, chat and provider id (ReactedMessage). */
  private inboundRecords = new Map<string, ReactedMessage>();

  constructor(private readonly deps: ProactiveSendDeps) {}

  /**
   * A project's `post`: `rawText` into that project's own feed, the only
   * place its coordinator writes. The record is the delivery (agent/space-feed.ts),
   * so a record that cannot be written is a failed post. Under the outlet
   * rules of a direct send; a MEDIA file is the page's copy of it. A question
   * with options asked there goes the same way.
   */
  async postToFeed(spaceKey: string, rawText: string, options?: Pick<DirectSendOptions, "onTarget" | "question"> & { returnId?: boolean }): Promise<SendResult> {
    const finalised = prepareToolText(rawText);
    if (finalised.kind === "scaffold-only") return { ok: false, error: `Nothing was posted: the text was all ${HARNESS_FRAMING}. Write the message itself.` };
    if (finalised.kind === "silent") return { ok: true, note: "Note: the message was NO_REPLY, so nothing was posted." };
    const feed = this.deps.feed;
    const target = feed?.resolveDeliveryTargetForSession(spaceKey, "post");
    if (!feed || !target) return { ok: false, error: "Nothing was posted: this project's conversation is not there to write to." };
    const fabricated = finalised.fabricatedMarkers;
    recordFabricatedMarkers(spaceKey, fabricated);
    const text = quoteBareTags(finalised.text, isExistingFile);
    const { cleanText, mediaPaths } = extractAttachments(text);
    const mediaRef = randomUUID();
    const filed: string[] = [];
    const refused: string[] = [];
    for (const path of mediaPaths) {
      let ok = false;
      try { ok = this.deps.mirrorMedia?.(spaceKey, mediaRef, path) === true; } catch (err) { log.warn({ err, spaceKey }, "Post: an attachment could not be filed for the page"); }
      (ok ? filed : refused).push(basename(path));
    }
    if (!cleanText && filed.length === 0) return { ok: false, error: `Nothing was posted: the message had no text and its file could not be attached (${NOT_ATTACHED}).` };
    if (options?.onTarget?.(target.channel.name, target.chatId) === false) return CALLED_OFF;
    // What the phone is told of: the words, or for files alone their names.
    await target.channel.send({ chatId: target.chatId, text: !cleanText ? filed.join(", ") : fabricated.length > 0 ? markFabricatedText(cleanText) : cleanText });
    let seq: number | void;
    try {
      seq = feed.appendAssistantRecord(spaceKey, `[proactive] ${text}`, target.channel.name, ...(mediaPaths.length > 0 ? [{ mediaRef }] : options?.question !== undefined ? [{ asks: options.question }] : []));
    } catch (err) {
      log.warn({ err, spaceKey }, "Post: the message could not be recorded");
      return { ok: false, error: `Nothing was posted: the message could not be recorded (${shortErrorMessage(err)}).` };
    }
    log.info({ spaceKey, chars: finalised.text.length, files: mediaPaths.length || undefined }, "Posted to a project's feed");
    const notes = [
      ...(finalised.scaffoldCut ? [`Note: the message was posted shorter than written: it held a line of ${HARNESS_FRAMING}, so that line and everything after it were cut.`] : []),
      ...(refused.length > 0 ? [`Note: ${refused.join(", ")} could not be attached, so the owner cannot open it (${NOT_ATTACHED}). The rest was posted.`] : []),
    ];
    return { ok: true, ...postIds(options, seq), ...(notes.length > 0 ? { note: notes.join(" ") } : {}) };
  }

  /**
   * Direct mode: post a verbatim message to a target session via Channel.send().
   * No Claude query is invoked for the recipient; the message arrives as-is.
   * A pending note is queued so the recipient's next Claude turn has context.
   * A turn a group has a part in, or one with no caller, may send only to the
   * owner or an allowlisted group (`groupMayMessage`), and `replyTo` only
   * within `reach` (its own chat), with one refusal for either.
   */
  async sendToSession(target: string, rawText: string, callerSessionKey?: string, options?: DirectSendOptions): Promise<SendResult> {
    // The outlet rules a reply block gets (block-render.ts): the scaffold cut,
    // then silence. What is cut never went out, so nothing below (the send,
    // the record, the note) sees it.
    const finalised = prepareToolText(rawText);
    if (finalised.kind === "scaffold-only") {
      log.warn({ target, callerSessionKey }, "Direct send refused: the text was harness framing only");
      return { ok: false, error: `Nothing was sent: the text was all ${HARNESS_FRAMING}. Write the message itself.` };
    }
    // A text that is NO_REPLY and nothing else is the model choosing silence:
    // nothing is sent, recorded, noted or rung. A mention of it is sent as written.
    if (finalised.kind === "silent") {
      log.info({ target, callerSessionKey }, "Direct send skipped: the text is NO_REPLY");
      return { ok: true, note: "Note: the message was NO_REPLY, so nothing was sent and nothing was recorded." };
    }
    const cutNote = finalised.scaffoldCut ? `Note: the message went out shorter than written: it held a line of ${HARNESS_FRAMING}, so that line and everything after it were cut.` : undefined;
    // Judged by the caller session's live turns, as the attachment bar below
    // (a sub-session by its owning scope); no caller is a group's. Before
    // anything else is said about the target, so unknown and refused read alike.
    const groupCaller = callerSessionKey === undefined || this.deps.isPrivateMemoryBarred(callerSessionKey);
    const resolved = this.resolveSendTarget(target);
    // A group's turn given no reach has none: reply_to in no chat.
    const reach = options?.reach ?? (groupCaller ? "none" : "any");
    const replyOutside = options?.replyTo !== undefined && resolved
      ? outOfReach(reach, resolved.replyTarget.channelName, resolved.replyTarget.chatId)
      : undefined;
    // One answer to a group's turn for a chat it may not message and for a
    // reply_to outside its own chat: two would let it test which chats are
    // allowlisted without sending anything.
    if (groupCaller && (!resolved || !this.groupMayMessage(resolved) || replyOutside)) {
      log.warn({ target, callerSessionKey, replyTo: options?.replyTo !== undefined || undefined }, "Direct send refused: a group's turn named a chat it may not message, or a reply_to outside its own chat");
      return GROUP_SEND_REFUSAL;
    }
    if (!resolved) {
      return { ok: false, error: `Unknown target "${target}". Call list_sessions to see the owner and valid groups.` };
    }
    const { sessionKey, replyTarget } = resolved;

    if (replyOutside) {
      return { ok: false, error: `${replyOutside.error} Nothing was sent: reply_to works in that chat only. To send there, leave reply_to out.` };
    }

    const chatChannel = this.deps.getChannel(replyTarget.channelName);
    if (!chatChannel) {
      return { ok: false, error: `Channel "${replyTarget.channelName}" is not connected` };
    }
    let channel: Channel = chatChannel;

    // The outlet guard, as for a reply block (inbound-markers.ts): a line in
    // the shape of an inbound marker gets the advisory on the wire copy only;
    // transcript and note keep the model's words. Counted against the target
    // session, the one it would have misled.
    const fabricated = finalised.fabricatedMarkers;
    recordFabricatedMarkers(sessionKey, fabricated);
    const guard = (wire: string): string => (fabricated.length > 0 ? markFabricatedText(wire) : wire);
    const fabricatedNote = fabricated.length > 0
      ? `Note: the text contained ${fabricated.length === 1 ? "a line" : `${fabricated.length} lines`} that look like a fabricated inbound marker (${[...new Set(fabricated.map((m) => m.shape))].join(", ")}); it was delivered whole, with a harness advisory prepended so the reader does not take the quoted "message" as real.`
      : undefined;

    // Expressive-send effect: the text always delivers, an unknown effect
    // silently vanishes (noted in the result), since once this returns any
    // retry is a duplicate. Dropped before the send on channels other than iMessage.
    let effect: string | undefined;
    let effectNote: string | undefined;
    /** Set when a photo/sticker failed after the text had already gone out. */
    let attachmentNote: string | undefined;
    if (options?.effect !== undefined) {
      const normalized = options.effect.trim().toLowerCase();
      if (!(IMESSAGE_SEND_EFFECTS as readonly string[]).includes(normalized)) {
        effectNote = `Note: unknown effect "${options.effect}" was dropped — the message was sent without it. Valid effects: ${IMESSAGE_SEND_EFFECTS.join(", ")}.`;
      } else if (channel.name === "imessage") {
        effect = normalized;
      } else {
        effectNote = `Note: effect "${normalized}" was ignored — channel "${channel.name}" does not support iMessage effects; the message was sent without it.`;
      }
    }

    // Resolve the reply-to substring to a provider message id before sending
    // anything: a failed match must not half-deliver. Own messages count here:
    // threading onto an earlier Tomo message is legitimate.
    let replyToId: string | undefined;
    if (options?.replyTo !== undefined) {
      const found = this.matchRecentMessage(channel, replyTarget.chatId, options.replyTo, { from: "anyone" });
      if (!found.ok) return found;
      replyToId = found.message.id;
    }

    // A proactive send to the owner may go to the app conversation instead
    // (config `proactiveDelivery`, agent/doorbell.ts): the text is recorded
    // there and the chat gets a short ping; pictures and files still go to
    // the chat. Threading and effects belong to the chat and are dropped.
    let routedNote: string | undefined;
    const routed = isDmSessionKey(sessionKey) && this.deps.routeOwnerSend
      ? this.deps.routeOwnerSend(sessionKey, callerSessionKey, { channel, chatId: replyTarget.chatId }, resolved.rawReplyTarget !== undefined)
      : undefined;
    if (routed && routed.channel !== channel) {
      channel = routed.channel;
      replyToId = undefined;
      effect = undefined;
      effectNote = undefined;
      const why = config.proactiveDelivery === "chat" ? "they last wrote from there" : `proactiveDelivery is "${config.proactiveDelivery}"`;
      const told = Doorbell.pushes(channel) ? " (a notification tells them, unless they are at the web UI)"
        : config.proactiveDelivery === "app" ? ", which got a short ping without the text" : "";
      routedNote = `Note: this went to the owner's conversation in the app and web UI (${why}), not to their ${replyTarget.channelName} chat${told}. Pictures and files still went to that chat.`;
    }

    let messageIds: string[] | undefined;
    /** Per-piece outcome in model order, set only when something failed. */
    let segments: DeliverySegment[] | undefined;
    // Private attachments follow the asking turn's audience (the outlet half of
    // the PreToolUse guard): the owner in their DM may share a private file
    // into a group, a group or summoned turn may not, and an unknown caller is
    // refused toward a group. Judged by the caller session's live turns: a
    // summoned group's subagent cannot reach here after its turn, and an
    // SDK-started report turn is the owner's by design. Checked before any send;
    // sticker values count (file paths on iMessage).
    const callerBarred = callerSessionKey === undefined
      ? isGroupSessionKey(sessionKey)
      : this.deps.isPrivateMemoryBarred(callerSessionKey);
    const barredPath = callerSessionKey !== undefined
      ? (p: string) => this.deps.isAttachmentBarred(callerSessionKey, p)
      : isPrivateAttachmentPath;
    const attachable = attachableIn({ blockPrivateMedia: () => callerBarred, attachmentBarred: barredPath });
    const text = quoteBareTags(finalised.text, attachable);
    const { cleanText, mediaPaths, stickerIds } = extractAttachments(text, attachable);
    // What a non-web send delivered is filed for the web view under this ref,
    // which the transcript record carries (see Channel.mirrorMedia).
    const mediaRef = randomUUID();
    let mirrored = false;
    const mirror = (path: string) => {
      if (replyTarget.channelName === "web" || !this.deps.mirrorMedia) return;
      try { this.deps.mirrorMedia(sessionKey, mediaRef, path); mirrored = true; } catch { /* best effort */ }
    };

    if (callerBarred) {
      const privatePaths = [...mediaPaths, ...stickerIds].filter((p) => barredPath(p));
      if (privatePaths.length > 0) {
        log.warn({ sessionKey, callerSessionKey, count: privatePaths.length }, "Direct send refused: an attachment is one the calling turn may not read");
        return {
          ok: false,
          error: `Not sent: ${privatePaths.length === 1 ? "an attachment names" : `${privatePaths.length} attachments name`} a file this turn's audience may not read (${attachmentRefusalReason(privatePaths)}). Nothing was delivered.`,
        };
      }
    }

    // The text goes first, so a Shelf link to a file this send also attaches
    // names it and leaves the sending to the attachment (channels/shelf-links.ts).
    const sentFiles = new ReplyFiles();
    sentFiles.plan(mediaPaths.flatMap((p) => realPathOf(p) ?? []));
    if (mediaPaths.length > 0 || stickerIds.length > 0) {
      // Send text first (matches assistant response ordering). The effect
      // rides the text send: it modifies delivery of text, not attachments.
      let textDelivered = false;
      // Text and pictures as one grouped message where the channel can, not
      // with a reply target, an effect or the outlet advisory. A refusal that
      // proves nothing went out sends the pieces separately; any other failure
      // may have delivered, so nothing is sent again.
      const group = cleanText && !replyToId && !effect && fabricated.length === 0
        && channel.sendGroup && channel.canSendGroup?.(replyTarget.chatId)
        ? groupParts(text, (p) => existsSync(p), attachable)
        : null;
      /** Indexes (MEDIA order) of the pictures the grouped send took care of. */
      const groupedFiles = new Set<number>();
      if (group) {
        try {
          await channel.sendGroup!(inReply({ chatId: replyTarget.chatId, parts: group.parts }, sentFiles));
          log.info({ sessionKey, parts: group.parts.length }, "Sent a grouped message (direct)");
          textDelivered = true;
          for (const i of group.files) groupedFiles.add(i);
        } catch (err) {
          if (provablyNoPartSent(err)) {
            log.warn({ err, sessionKey }, "Direct send: grouped send refused before anything went out; sending the pieces separately");
          } else {
            // Not proven unsent: fails the send as a failed text send does,
            // and nothing of the group is sent again here.
            logDirectSendFailure(err);
          }
        }
      }
      if (textDelivered) {
        // The grouped send carried the text.
      } else if (cleanText) {
        await channel.send(inReply({ chatId: replyTarget.chatId, text: guard(cleanText), ...(replyToId ? { replyTo: replyToId } : {}), ...(effect ? { effect } : {}) }, sentFiles))
          .catch(logDirectSendFailure);
        textDelivered = true;
      } else if (effect) {
        effectNote = `Note: effect "${effect}" was ignored — an effect needs message text to ride on, and this send had only attachments.`;
      }
      // An attachment that fails must not unsend the text: an error would read
      // as "send it again" and the reader would get the text twice. Each
      // attachment is tried on its own and kept per piece, in order, so the
      // transcript records exactly what is known to have arrived.
      const attachments: Array<{ label: string; segment: DeliverySegment }> = [];
      const missing = new Set(mediaPaths.filter((p) => !existsSync(p)));
      for (const [index, path] of mediaPaths.entries()) {
        // The transcript keeps the tag's path as the model wrote it.
        const segment: DeliverySegment = { text: quotedTag("media", path), delivered: false, value: path };
        attachments.push({ label: path, segment });
        if (groupedFiles.has(index)) {
          segment.delivered = true;
          mirror(path);
          continue;
        }
        if (missing.has(path)) continue;
        try {
          await channel.send(inReply({ chatId: replyTarget.chatId, photo: path, text: "" }, sentFiles));
          segment.delivered = true;
          mirror(path);
        } catch (err) {
          log.warn({ err, sessionKey, path }, "Direct send: attachment failed after the text was delivered");
        }
      }
      for (const stickerId of stickerIds) {
        const segment: DeliverySegment = { text: /[\s"]/.test(stickerId) ? quotedTag("sticker", stickerId) : `STICKER:${stickerId}`, delivered: false, value: stickerId };
        attachments.push({ label: stickerId, segment });
        try {
          await channel.send({ chatId: replyTarget.chatId, sticker: stickerId, text: "" });
          segment.delivered = true;
          if (/^[/~]/.test(stickerId)) mirror(stickerId);
        } catch (err) {
          log.warn({ err, sessionKey, sticker: stickerId }, "Direct send: sticker failed after the text was delivered");
        }
      }
      const failed = attachments.filter((a) => !a.segment.delivered).map((a) => a.label);
      if (failed.length > 0) {
        // Nothing got through: a failure the caller should retry, before any
        // of the persistence below would claim a message was said.
        if (!textDelivered && !attachments.some((a) => a.segment.delivered)) {
          log.warn({ sessionKey, channel: replyTarget.channelName, failed: failed.length }, "Direct send delivered nothing");
          return {
            ok: false,
            error: `Nothing was delivered: the message had no text to send and ${failed.length === 1 ? "its one attachment" : `all ${failed.length} attachments`} failed (${failed.join(", ")}). Nothing reached the conversation — fix the path(s) and send again.`,
          };
        }
        const deliveredCount = attachments.filter((a) => a.segment.delivered).length;
        attachmentNote = `Note: ${failed.length === 1 ? "one attachment" : `${failed.length} attachments`} could not be sent (${failed.join(", ")}). ${textDelivered
          ? "The message text WAS delivered — do not send it again"
          : `${deliveredCount === 1 ? "One attachment WAS" : `${deliveredCount} attachments WERE`} delivered — do not send ${deliveredCount === 1 ? "it" : "those"} again`}; fix the path or send the attachment separately.`;
        segments = [
          ...(textDelivered ? [{ text: cleanText, delivered: true }] : []),
          ...attachments.map((a) => a.segment),
        ];
      }
    } else {
      // No attachments: verbatim text (direct-mode contract), behind the
      // advisory only when the guard fired.
      if (options?.onTarget?.(channel.name, replyTarget.chatId) === false) return CALLED_OFF;
      const sent = await channel.send({ chatId: replyTarget.chatId, text: guard(text), ...(replyToId ? { replyTo: replyToId } : {}), ...(effect ? { effect } : {}), ...(options?.plainText ? { plainText: true } : {}), ...(options?.onTarget ? { onFallback: options.onTarget } : {}) })
        .catch(logDirectSendFailure);
      messageIds = sent?.messageIds;
    }

    // What the transcript records and the pending note describes: the model's
    // text verbatim on a clean send. On a partial one the transcript marks
    // pieces not known to have shipped (`DELIVERY_FAILED_MARKER`) and the note
    // names only what landed.
    const transcriptText = segments
      ? segments.map((s) => (s.delivered ? s.text : `${DELIVERY_FAILED_MARKER}${s.text}`)).join("\n")
      : text;
    const deliveredText = segments
      ? segments.filter((s) => s.delivered).map((s) => s.text).join("\n")
      : text;

    // Attribute the send in the target session's record. Only claim it came
    // from the summoning identity's main session when the caller is that
    // session: any session can direct-send into a summoned group.
    const summoned = this.deps.getSummonedIdentity(replyTarget.channelName, replyTarget.chatId);
    const fromSummoner = summoned !== undefined && callerSessionKey === dmSessionKeyForIdentity(summoned);

    try {
      this.deps.appendAssistantTranscript(
        sessionKey,
        fromSummoner ? `[via dm:${summoned} (summoned)] ${transcriptText}` : `[proactive] ${transcriptText}`,
        routedNote !== undefined ? channel.name : replyTarget.channelName,
        ...(mirrored ? [{ mediaRef }] : options?.question !== undefined ? [{ asks: options.question }] : []),
      );
      if (routedNote !== undefined) this.deps.routedRecorded?.(channel);
    } catch (err) {
      // The channel send already succeeded. Reporting a tool failure here
      // invites the caller to retry and duplicate the user-visible message.
      log.warn({ err, sessionKey }, "Message delivered but transcript persistence failed");
      // Routed to the app, the record was the delivery of the text: without
      // it the text is nowhere. It goes to the chat in full instead (the
      // pictures and files are already there).
      const fallbackText = mediaPaths.length > 0 || stickerIds.length > 0 ? cleanText : text;
      if (routedNote !== undefined && fallbackText.trim()) {
        this.deps.cancelPing?.(chatChannel, replyTarget.chatId, channel);
        if (options?.onTarget?.(chatChannel.name, replyTarget.chatId) === false) return CALLED_OFF;
        const sent = await chatChannel.send({ chatId: replyTarget.chatId, text: guard(fallbackText), ...(options?.plainText ? { plainText: true } : {}) }).catch(logDirectSendFailure);
        messageIds = sent?.messageIds;
        routedNote = `Note: the owner's app conversation could not be written, so the text went to their ${replyTarget.channelName} chat in full.`;
      }
    }

    const quoted = neutralizeTomoEventTags(deliveredText);
    const sendNote = formatTomoEvent("direct-send", fromSummoner
      ? `Tomo from ${summoned}'s main session (dm:${summoned}), summoned into this group at the time, sent the following message here: "${quoted}"`
      : callerSessionKey === sessionKey
        ? `You sent the following message to this conversation earlier as a direct send: "${quoted}"`
        : `Tomo from another session sent the following message to this conversation earlier: "${quoted}"`);
    this.deps.queuePendingNote(sessionKey, sendNote);

    log.info({ sessionKey, channel: replyTarget.channelName, chars: text.length, effect, fabricatedMarkers: fabricated.length || undefined }, "Message sent (direct)");
    noteDirectSend(callerSessionKey, sessionKey);
    const note = [cutNote, fabricatedNote, effectNote, attachmentNote, routedNote].filter((n): n is string => n !== undefined).join(" ");
    return { ok: true, ...(note ? { note } : {}), ...(messageIds ? { messageIds } : {}) };
  }

  /**
   * Delegate mode: queue a request for the target session to compose and send
   * a message in its own voice; returns once dispatched. The caller's audience
   * is resolved now, while its turn is still registered, and the delegated
   * turn runs under it, so a summoned group's delegate stays group-scoped. No
   * caller is judged as a group's for where it may go, and its turn carries no
   * audience. Refused for a caller whose turn spans several audiences, which
   * would launder into full scope. Delegate-to-self is allowed: it queues one
   * extra turn and cannot loop.
   */
  async delegateToSession(target: string, request: string, callerSessionKey?: string): Promise<SendResult> {
    const callerAudiences = callerSessionKey === undefined ? undefined : this.deps.originAudience(callerSessionKey);
    if (callerSessionKey !== undefined && !callerAudiences) {
      return {
        ok: false,
        error: "delegate mode is unavailable on this turn: its messages span more than one audience (a private DM and a summoned group, or two groups), so the delegated turn cannot be attributed to one of them. Reply in this conversation instead, or use mode \"direct\" to send verbatim text.",
      };
    }
    // The rule of direct mode, judged by the audience the delegated turn will
    // carry; no caller is a group's, as there. Under any other key (a handle
    // nobody owns, a group's key with a typo) the turn would also be nobody's
    // and held by nothing.
    const resolved = this.resolveSendTarget(target);
    const groupCaller = callerSessionKey === undefined || (callerAudiences ?? []).some((a) => a !== "dm");
    if (groupCaller && !(resolved && this.groupMayMessage(resolved))) {
      log.warn({ target, callerSessionKey }, "Delegate refused: a group's turn named a chat that is neither the owner nor one of the owner's groups");
      return GROUP_SEND_REFUSAL;
    }
    if (!resolved) {
      return { ok: false, error: `Unknown target "${target}". Call list_sessions to see the owner and valid groups.` };
    }
    const { sessionKey, replyTarget } = resolved;

    if (!this.deps.getChannel(replyTarget.channelName)) {
      return { ok: false, error: `Channel "${replyTarget.channelName}" is not connected` };
    }

    // A group in `groupFullAccess` has the owner's reach on its own session
    // (permissions/group-policy.ts). A turn another group started there would
    // not, but a background agent it launched could outlive that turn and
    // work with the group's reach. So another group may not start a turn
    // there; the owner's own delegate ("dm") and the group's own may.
    if (resolveGroupPolicy(sessionKey, config).own.ownerEquivalent && (callerAudiences ?? []).some((a) => a !== "dm" && a !== sessionKey)) {
      return { ok: false, error: `delegate mode is unavailable into "${target}" from here: that group has full access, so only its own members or the owner may start a turn in it. Use mode "direct" to send verbatim text instead.` };
    }

    // The same where a group policy is in play, on either side: what the turn
    // leaves behind (a schedule, a hand-over to itself, a background agent) is
    // the target's own, and would be a way past what the caller's policy
    // closes, or into what the target's gives.
    const others = (callerAudiences ?? []).filter((a) => a !== "dm" && a !== sessionKey);
    if (isGroupSessionKey(sessionKey) && others.length > 0 && [sessionKey, ...others].some((key) => Object.hasOwn(config.groupPolicies ?? {}, key))) {
      return { ok: false, error: `delegate mode is unavailable into "${target}" from here: one of the two groups has its own policy, so neither may start a turn in the other. Use mode "direct" to send verbatim text instead.` };
    }

    const systemMsg = formatTomoEvent(
      "delegate",
      `From your other conversation, you were asked to: ${neutralizeTomoEventTags(request)}. Use this conversation's context, tone, and participants to respond appropriately. Reply NO_REPLY if you judge it shouldn't be sent.`,
    );

    // Fire-and-forget: handleCronMessage enqueues per session and runs a
    // normal turn. A raw channel:chatId target canonicalized to a dm key pins delivery to
    // the named channel, like direct mode; otherwise the turn resolves its
    // own delivery target from the session's reply policy.
    this.deps.runDelegateTurn(systemMsg, sessionKey, resolved.rawReplyTarget, callerAudiences).catch((err) => {
      log.error({ err, sessionKey }, "Delegated send failed");
    });

    log.info({ sessionKey, channel: replyTarget.channelName, chars: request.length }, "Proactive message dispatched (delegate)");
    return { ok: true };
  }

  /** Rename a group chat via its channel API and persist the local title immediately. */
  async renameGroupChat(target: string, title: string, reach: ChatReach = "any"): Promise<SendResult> {
    if (!title.trim()) {
      return { ok: false, error: "Group title cannot be empty" };
    }
    // The rules a sent message gets (block-render.ts): a title is shown to the
    // whole group. No advisory fits in a title, so a marker-shaped one is
    // refused where a message would be marked.
    const finalised = prepareToolText(title);
    if (finalised.kind === "scaffold-only") {
      return { ok: false, error: `Nothing was renamed: the title was all ${HARNESS_FRAMING}.` };
    }
    if (finalised.kind === "silent") {
      return { ok: false, error: "The title is NO_REPLY, so nothing was renamed." };
    }
    if (finalised.fabricatedMarkers.length > 0) {
      return { ok: false, error: "Nothing was renamed: the title has the shape of an inbound message's marker, which would read as a message to the group. Choose a plain title." };
    }
    const trimmedTitle = finalised.text.trim();

    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return unknownTarget(reach, `Unknown target "${target}". Call list_sessions to see valid group keys.`);
    }
    const { sessionKey, replyTarget } = resolved;
    // Before saying what kind of chat the target is, for the same reason.
    const refused = outOfReach(reach, replyTarget.channelName, replyTarget.chatId);
    if (refused) return refused;
    const rawKey = rawSessionKey(replyTarget.channelName, replyTarget.chatId);

    if (!isGroupSessionKey(rawKey)) {
      return { ok: false, error: `Target "${target}" is not a group chat session` };
    }

    const channel = this.deps.getChannel(replyTarget.channelName);
    if (!channel) {
      return { ok: false, error: `Channel "${replyTarget.channelName}" is not connected` };
    }
    if (!channel.setChatTitle) {
      return { ok: false, error: `Channel "${replyTarget.channelName}" does not support renaming group chats` };
    }

    try {
      await channel.setChatTitle(replyTarget.chatId, trimmedTitle);
    } catch (err) {
      log.warn({ err }, "Chat action failed");
      return { ok: false, error: shortErrorMessage(err) };
    }

    this.deps.setChatTitle(sessionKey, trimmedTitle);
    log.info({ sessionKey, channel: replyTarget.channelName }, "Group chat title renamed");
    return finalised.scaffoldCut
      ? { ok: true, note: `Note: the title was set shorter than written: it held a line of ${HARNESS_FRAMING}, so that line and everything after it were cut.` }
      : { ok: true };
  }

  /**
   * React/tapback to a provider message in a session: the latest inbound one
   * by default, or the newest recent message whose text contains `match`.
   */
  async reactToMessage(target: string, reaction: MessageReaction, remove = false, match?: string, reach: ChatReach = "any"): Promise<SendResult> {
    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return unknownTarget(reach, `Unknown target "${target}". Use the current session key or call list_sessions.`);
    }

    const latest = this.latestInboundMessages.get(resolved.sessionKey);

    // Chat scope: an explicitly named channel:chat target pins it; otherwise
    // the latest-inbound record pins the chat messages actually arrived in
    // (a dm session can span channels), falling back to the resolved reply
    // target so `match` still works before any inbound message is seen.
    const chatRef = resolved.rawReplyTarget
      ?? latest
      ?? { channelName: resolved.replyTarget.channelName, chatId: resolved.replyTarget.chatId };
    // Before `match` reads the chat: a miss would tell what is not in it.
    const outside = outOfReach(reach, chatRef.channelName, chatRef.chatId);
    if (outside) return outside;

    const channel = this.deps.getChannel(chatRef.channelName);
    if (!channel) {
      return { ok: false, error: `Channel "${chatRef.channelName}" is not connected` };
    }
    if (!channel.reactToMessage) {
      return { ok: false, error: `Channel "${chatRef.channelName}" does not support message reactions` };
    }

    let chatId: string;
    let messageId: string;
    if (match !== undefined) {
      // Own messages are excluded: tapbacking one's own message is never the intent.
      const found = this.matchRecentMessage(channel, chatRef.chatId, match, { from: "others" });
      if (!found.ok) return found;
      chatId = chatRef.chatId;
      messageId = found.message.id;
    } else {
      if (!latest) {
        return { ok: false, error: `No latest inbound message is known for "${resolved.sessionKey}" since Tomo started` };
      }
      // The recorded message id belongs to the chat it arrived in, not the
      // pinned scope: react where the message lives.
      chatId = latest.chatId;
      messageId = latest.messageId;
      const elsewhere = outOfReach(reach, chatRef.channelName, chatId);
      if (elsewhere) return elsewhere;
    }

    try {
      await channel.reactToMessage(chatId, messageId, reaction, remove);
    } catch (err) {
      log.warn({ err }, "Chat action failed");
      return { ok: false, error: shortErrorMessage(err) };
    }

    log.info({ sessionKey: resolved.sessionKey, channel: chatRef.channelName, reaction, remove, matched: match !== undefined || undefined }, "Reacted to message");
    // Where the message is recorded, when it came in since Tomo started (else nothing: no guess).
    const reacted = this.inboundRecords.get(inboundRecordKey(channel.name, chatId, messageId));
    return { ok: true, ...(reacted ? { reacted } : {}) };
  }

  /**
   * Edit the text of a message Tomo previously sent in a session: the most
   * recent own message by default, or the newest own message whose text
   * contains `match`.
   */
  async editSentMessage(target: string, rawNewText: string, match?: string, reach: ChatReach = "any"): Promise<SendResult> {
    if (!rawNewText.trim()) {
      return { ok: false, error: "Edited message text cannot be empty" };
    }
    // An edit is an outlet as a send is (docs/outlets.md), with the same rules
    // (block-render.ts). NO_REPLY would replace the message with the word.
    const finalised = prepareToolText(rawNewText);
    if (finalised.kind === "scaffold-only") {
      return { ok: false, error: `Nothing was edited: the new text was all ${HARNESS_FRAMING}. Write the message itself.` };
    }
    if (finalised.kind === "silent") {
      return { ok: false, error: "The new text is NO_REPLY, so nothing was edited. To take the message back, use unsend_message." };
    }
    const newText = finalised.text;

    const resolved = this.resolveOwnMessage(target, match, "editMessage", reach);
    if (!resolved.ok) return resolved;

    // The marker guard, as for a direct send: the advisory on the wire copy.
    const fabricated = finalised.fabricatedMarkers;
    recordFabricatedMarkers(resolved.sessionKey, fabricated);
    const wire = fabricated.length > 0 ? markFabricatedText(newText) : newText;

    try {
      await resolved.channel.editMessage!(resolved.chatId, resolved.message.id, wire);
    } catch (err) {
      log.warn({ err }, "Chat action failed");
      return { ok: false, error: shortErrorMessage(err) };
    }

    log.info({ sessionKey: resolved.sessionKey, channel: resolved.channel.name, matched: match !== undefined || undefined }, "Edited sent message");
    const note = [
      finalised.scaffoldCut ? `Note: the message now reads shorter than the new text: it held a line of ${HARNESS_FRAMING}, so that line and everything after it were cut.` : undefined,
      fabricated.length > 0 ? "Note: the new text had a line that looks like a fabricated inbound marker; it was edited in whole, with a harness advisory prepended so the reader does not take the quoted \"message\" as real." : undefined,
    ].filter((n): n is string => n !== undefined).join(" ");
    return note ? { ok: true, note } : { ok: true };
  }

  /**
   * Unsend/delete a message Tomo previously sent in a session: the most
   * recent own message by default, or the newest own message whose text
   * contains `match`.
   */
  async unsendMessage(target: string, match?: string, reach: ChatReach = "any"): Promise<SendResult> {
    const resolved = this.resolveOwnMessage(target, match, "unsendMessage", reach);
    if (!resolved.ok) return resolved;

    try {
      await resolved.channel.unsendMessage!(resolved.chatId, resolved.message.id);
    } catch (err) {
      log.warn({ err }, "Chat action failed");
      return { ok: false, error: shortErrorMessage(err) };
    }

    log.info({ sessionKey: resolved.sessionKey, channel: resolved.channel.name, matched: match !== undefined || undefined }, "Unsent message");
    return { ok: true };
  }

  /**
   * Resolve a target + optional `match` to one of Tomo's own recent messages
   * in the chat, checking that the channel supports `capability`. Shared by
   * edit/unsend, which only operate on messages Tomo sent.
   */
  private resolveOwnMessage(
    target: string,
    match: string | undefined,
    capability: "editMessage" | "unsendMessage",
    reach: ChatReach,
  ): { ok: true; channel: Channel; chatId: string; message: RecentChatMessage; sessionKey: string } | { ok: false; error: string } {
    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return unknownTarget(reach, `Unknown target "${target}". Use the current session key or call list_sessions.`);
    }

    // Chat scope mirrors reactToMessage: an explicitly named channel:chat
    // target pins it; otherwise the latest-inbound record pins the chat the
    // conversation actually lives in (a dm session can span channels).
    const latest = this.latestInboundMessages.get(resolved.sessionKey);
    const chatRef = resolved.rawReplyTarget
      ?? latest
      ?? { channelName: resolved.replyTarget.channelName, chatId: resolved.replyTarget.chatId };
    const outside = outOfReach(reach, chatRef.channelName, chatRef.chatId);
    if (outside) return outside;

    const channel = this.deps.getChannel(chatRef.channelName);
    if (!channel) {
      return { ok: false, error: `Channel "${chatRef.channelName}" is not connected` };
    }
    if (!channel[capability]) {
      const verb = capability === "editMessage" ? "editing sent messages" : "unsending messages";
      return { ok: false, error: `Channel "${chatRef.channelName}" does not support ${verb}` };
    }

    const editable = (message: RecentChatMessage) => {
      if (this.deps.isPermissionPrompt?.(channel.name, chatRef.chatId, message.id)) {
        return { ok: false as const, error: "Permission prompts cannot be edited or unsent." };
      }
      return { ok: true as const, channel, chatId: chatRef.chatId, message, sessionKey: resolved.sessionKey };
    };
    if (match !== undefined) {
      const found = this.matchRecentMessage(channel, chatRef.chatId, match, { from: "self" });
      if (!found.ok) return found;
      return editable(found.message);
    }

    if (!channel.recentMessages) {
      return { ok: false, error: `Channel "${chatRef.channelName}" does not track recent messages` };
    }
    // Not the doorbell's ping (agent/doorbell.ts): it is not a message the model wrote.
    const newestOwn = channel.recentMessages(chatRef.chatId).find((m) => m.fromMe && !this.deps.isPing?.(m.text));
    if (!newestOwn) {
      return { ok: false, error: `No message sent by Tomo is known in this chat since Tomo started` };
    }
    return editable(newestOwn);
  }

  /** Newest recent message in a chat whose text contains `query` (case-insensitive). */
  private matchRecentMessage(
    channel: Channel,
    chatId: string,
    query: string,
    options: { from: "others" | "self" | "anyone" },
  ): { ok: true; message: RecentChatMessage } | { ok: false; error: string } {
    if (!channel.recentMessages) {
      return { ok: false, error: `Channel "${channel.name}" does not track recent messages, so text matching is unavailable` };
    }
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return { ok: false, error: "Match text cannot be empty" };
    }
    const fromOk = (m: RecentChatMessage) =>
      options.from === "anyone" || (options.from === "self") === m.fromMe;
    const found = channel.recentMessages(chatId).find(
      (m) => fromOk(m) && m.text.toLowerCase().includes(needle),
    );
    if (!found) {
      const scope = options.from === "self" ? "message sent by Tomo" : "recent message";
      return { ok: false, error: `No ${scope} in this chat matches "${query}"` };
    }
    return { ok: true, message: found };
  }

  /**
   * May a turn a group has a part in send here? Both judged by the chat the
   * text would land in, not the key it was named by (a stored reply target
   * can point anywhere): the owner's session only on one of the owner's
   * handles or their web chat, a group only where admission lets it in now
   * (`OwnerRouter.isAllowed`; a session entry or a summon does not make a
   * group one of the owner's). Anything else would be Tomo writing, from its
   * Telegram bot or the owner's own iMessage account, to whoever a group
   * member names. Other allowlisted groups stay open: relaying between the
   * owner's groups is what a group may ask for.
   */
  private groupMayMessage({ sessionKey, replyTarget }: { sessionKey: string; replyTarget: ReplyTarget }): boolean {
    const { channelName, chatId } = replyTarget;
    if (config.owner && sessionKey === ownerSessionKey(config.owner)) {
      return channelName === "web" ? chatId === "owner" : isOwnerHandle(config.owner, channelName, chatId);
    }
    return isGroupSessionKey(sessionKey) && this.deps.isAllowedChat(channelName, chatId);
  }

  /** Resolve a send_message `target` (identity name or session key) to (sessionKey, replyTarget). */
  private resolveSendTarget(
    target: string,
  ): { sessionKey: string; replyTarget: ReplyTarget; rawReplyTarget?: ReplyTarget } | undefined {
    const normalized = normalizeSendTarget(target, config.owner);
    if (!normalized) return undefined;
    const { sessionKey, rawReplyTarget } = normalized;

    if (dmIdentityFromSessionKey(sessionKey) !== undefined) {
      // A raw channel:chatId target canonicalized to this dm key keeps its
      // named channel for delivery; router policy only picks the channel
      // when the caller didn't name one.
      const replyTarget = rawReplyTarget ?? this.deps.dmReplyTarget(sessionKey);
      return replyTarget ? { sessionKey, replyTarget, rawReplyTarget } : undefined;
    }

    // Non-dm session key (channel:<chatId> form, possibly a group). The caller
    // explicitly named a target, so honor group chats too.
    const replyTarget = this.deps.sessionReplyTarget(sessionKey);
    return replyTarget ? { sessionKey, replyTarget } : undefined;
  }

  /** Catalog of valid send_message targets, with friendly metadata for groups. Backs the `list_sessions` tool.
   *  Uses active entries (not just linked SDK sessions) so groups known only
   *  through metadata (summoned before ever running their own turn) are
   *  still listed as send targets. A group's turn is shown its own chat only. */
  listSessionCatalog(reach: ChatReach = "any"): SessionCatalog {
    const owner = config.owner
      ? { name: config.owner.name, ...(config.owner.displayName ? { displayName: config.owner.displayName } : {}) }
      : null;
    const identities = owner ? [{ name: owner.name }] : [];
    const groups: SessionCatalog["groups"] = [];
    for (const entry of this.deps.listActiveEntries()) {
      const key = entry.channelKey;
      if (!isGroupSessionKey(key)) continue;
      const chat = parseRawSessionKey(key);
      if (!chat || outOfReach(reach, chat.channelName, chat.chatId)) continue;
      groups.push({
        key,
        ...(entry.chatTitle ? { title: entry.chatTitle } : {}),
        ...(entry.participants && entry.participants.length > 0 ? { participants: entry.participants } : {}),
      });
    }
    return { owner, identities, groups };
  }

  /** `recorded`: its transcript line's words (InboundTranscript.formatGroupText); absent, the message's own text. */
  recordLatestInboundMessage(sessionKey: string, channel: Channel, message: IncomingMessage, recorded = message.text): void {
    // Incoming channels are expected to provide provider message ids; keep the
    // guard defensive so synthetic/test messages cannot poison reaction state.
    if (!message.id) return;
    // A reaction's id names the reaction, not a message: keep the last real one.
    if (message.isReaction) return;
    this.latestInboundMessages.set(sessionKey, {
      channelName: channel.name,
      chatId: message.chatId,
      messageId: message.id,
    });
    const recordKey = inboundRecordKey(channel.name, message.chatId, message.id);
    this.inboundRecords.delete(recordKey);
    this.inboundRecords.set(recordKey, {
      session: sessionKey, channel: channel.name, chatId: message.chatId, at: message.timestamp,
      text: Array.from(recorded.replace(/\s+/g, " ").trim()).slice(0, REACTED_TEXT_LIMIT).join(""),
    });
    while (this.inboundRecords.size > MAX_INBOUND_RECORDS) this.inboundRecords.delete(this.inboundRecords.keys().next().value!);
  }
}

function inboundRecordKey(channel: string, chatId: string, messageId: string): string {
  return `${channel}\u0000${chatId}\u0000${messageId}`;
}

/**
 * A direct send's rejection escapes to the MCP server, which hands only its
 * message to the model. Log the whole error (RPC data, stderr) first, so the
 * diagnostic is not lost, then rethrow unchanged.
 */
function logDirectSendFailure(err: unknown): never {
  log.warn({ err }, "Direct send failed");
  throw err;
}
