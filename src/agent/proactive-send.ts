import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Channel, IncomingMessage, MessageReaction, RecentChatMessage } from "../channels/types.js";
import { IMESSAGE_SEND_EFFECTS } from "../channels/types.js";
import { config } from "../config.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { log } from "../logger.js";
import { shortErrorMessage } from "../error-text.js";
import type { ReplyTarget, SessionEntry } from "../sessions/types.js";
import {
  isGroupSessionKey,
  dmIdentityFromSessionKey,
  isDmSessionKey,
} from "../sessions/keys.js";
import { anchorAttachmentPath, extractAttachments, isSilentReply } from "./text-utils.js";
import { isPrivateAttachmentPath } from "./permissions.js";
import { DELIVERY_FAILED_MARKER } from "./block-transcript.js";
import { groupParts, provablyNoPartSent, type DeliverySegment } from "./delivery-pipeline.js";
import { detectFabricatedMarkers, markFabricatedText, recordFabricatedMarkers } from "./inbound-markers.js";
import { normalizeSendTarget } from "./send-target.js";
import { formatTomoEvent } from "../tomo-event.js";

export type SendResult = { ok: true; note?: string; reacted?: ReactedMessage } | { ok: false; error: string };

/**
 * The message a reaction went on, as its session's transcript recorded it (appendInboundUser): the
 * session key, the channel, the provider's timestamp (the record's `timestamp`, the same number) and
 * its recorded words, whitespace squeezed, cut at REACTED_TEXT_LIMIT code points (a group line with its
 * sender in front, as the record has it). A client finds the one record with that channel and time whose
 * squeezed content is that text (cut: starts with it) and shows the reaction there.
 */
export interface ReactedMessage { session: string; channel: string; at: number; text: string; /** The chat it came in from. */ chatId: string }
/** Inbound messages remembered for ReactedMessage, the most recent first to go last. */
const MAX_INBOUND_RECORDS = 1_000;
/** What ReactedMessage carries of the text: enough to tell two messages of one second (Telegram's grain) apart. */
const REACTED_TEXT_LIMIT = 60;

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
  /** Is `memory/private/` closed to the turn in flight on this (CALLER)
   *  session right now? `Agent.isPrivateMemoryBarred` — the same answer the
   *  PreToolUse guard and the reply pipeline use. */
  isPrivateMemoryBarred(sessionKey: string): boolean;
  /** On a barred turn, must this attachment be dropped? (Agent.isAttachmentBarred.) */
  isAttachmentBarred(sessionKey: string, path: string): boolean;
  getSummonedIdentity(channelName: string, chatId: string): string | undefined;
  /** Router.dmReplyTarget: persisted target, else the owner's configured handle. */
  dmReplyTarget(sessionKey: string): ReplyTarget | undefined;
  /** Router.sessionReplyTarget: dm keys as above; raw keys (groups included) persisted, else parsed. */
  sessionReplyTarget(sessionKey: string): ReplyTarget | undefined;
  appendAssistantTranscript(sessionKey: string, content: string, channelName: string, correlation?: { mediaRef?: string }): void;
  /** File a delivered attachment for the web view under `ref` (Channel.mirrorMedia, via the agent). */
  mirrorMedia?(sessionKey: string, ref: string, path: string): void;
  setChatTitle(sessionKey: string, title: string): void;
  /**
   * Where a direct send to the owner goes when it is proactive (the doorbell,
   * agent/doorbell.ts): `target` itself, or an outlet for the app
   * conversation. `named`: the caller named the channel explicitly.
   */
  /** Take back the doorbell's waiting ping for this chat (Doorbell.cancel). */
  cancelPing?(channel: Channel, chatId: string): void;
  /** Is this text the doorbell's fixed ping line (Doorbell.isPing)? */
  isPing?(text: string): boolean;
  routeOwnerSend?(sessionKey: string, callerSessionKey: string | undefined, target: { channel: Channel; chatId: string }, named: boolean): { channel: Channel; chatId: string };
  listActiveEntries(): SessionEntry[];
  queuePendingNote(sessionKey: string, note: string): void;
  /** Queue a delegate request as a system turn on the target session
   *  (Agent.handleCronMessage — per-session queue, never rejects).
   *  `deliveryTarget` pins the turn's delivery to a specific channel/chat
   *  instead of the session's reply-target resolution. `audiences` is the
   *  CALLER's audience (see agent/audience.ts `originAudienceFor`), registered
   *  for the delegated turn so its session-scoped tools are judged against
   *  where the request came from, not the session it landed on. */
  runDelegateTurn(
    systemMsg: string,
    sessionKey: string,
    deliveryTarget?: ReplyTarget,
    audiences?: string[],
  ): Promise<boolean>;
}

/**
 * Proactive messaging into other sessions: direct sends, delegate requests,
 * group renames, reactions, and edit/unsend of own messages. Backs the
 * tomo-internal MCP tools (send_message, list_sessions, rename_group_chat,
 * react_to_message, edit_message, unsend_message) via the Agent's public
 * delegate methods.
 */
export class ProactiveSendService {
  private latestInboundMessages = new Map<string, { channelName: string; chatId: string; messageId: string }>();
  /** Where each inbound message was recorded, by channel, chat and provider id (ReactedMessage). */
  private inboundRecords = new Map<string, ReactedMessage>();

  constructor(private readonly deps: ProactiveSendDeps) {}

  /**
   * Direct mode: post a verbatim message to a target session via Channel.send().
   * No Claude query is invoked for the recipient — the message arrives as-is.
   * A pending note is queued so the recipient's next Claude turn has context.
   */
  async sendToSession(target: string, rawText: string, callerSessionKey?: string, options?: { replyTo?: string; effect?: string }): Promise<SendResult> {
    const text = rawText;
    // A text that is NO_REPLY and nothing else is the model choosing silence,
    // exactly as on a reply block (TurnRunner's `silentMatcher`): nothing is
    // sent, recorded, noted or rung. Direct mode is the one outlet for model
    // text that did not apply it, so a sub-session or job writing a lone
    // NO_REPLY to the owner had it shown verbatim, most visibly in the app
    // when the doorbell routed it there. Only the whole text: one that merely
    // mentions NO_REPLY, or ends with it after real words, is sent as written.
    if (isSilentReply(text)) {
      log.info({ target, callerSessionKey }, "Direct send skipped: the text is NO_REPLY");
      return { ok: true, note: "Note: the message was NO_REPLY, so nothing was sent and nothing was recorded." };
    }
    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return { ok: false, error: `Unknown target "${target}". Call list_sessions to see the owner and valid groups.` };
    }
    const { sessionKey, replyTarget } = resolved;

    const chatChannel = this.deps.getChannel(replyTarget.channelName);
    if (!chatChannel) {
      return { ok: false, error: `Channel "${replyTarget.channelName}" is not connected` };
    }
    let channel: Channel = chatChannel;

    // The outlet guard, same as for a reply block (inbound-markers.ts): a line
    // that starts with one of Tomo's own inbound marker shapes is the model
    // writing a "message" nobody sent. Direct mode was the one outlet that
    // shipped model text without it. Same policy — MARK, DON'T TRUNCATE: the
    // advisory is prepended to the copy that goes on the wire only. The
    // transcript and the pending note below record the model's words
    // verbatim, exactly as the block path keeps its transcript clean, and the
    // tool result says what happened so the caller learns. Counted here, at
    // detection, with the TARGET session as attribution — that is the
    // conversation the fabricated line would have misled.
    const fabricated = detectFabricatedMarkers(text);
    recordFabricatedMarkers(sessionKey, fabricated);
    const guard = (wire: string): string => (fabricated.length > 0 ? markFabricatedText(wire) : wire);
    const fabricatedNote = fabricated.length > 0
      ? `Note: the text contained ${fabricated.length === 1 ? "a line" : `${fabricated.length} lines`} that look like a fabricated inbound marker (${[...new Set(fabricated.map((m) => m.shape))].join(", ")}); it was delivered whole, with a harness advisory prepended so the reader does not take the quoted "message" as real.`
      : undefined;

    // Expressive-send effect: a delivery property of the send. The failure
    // model is uniform with the channel layer's (degraded bridge, send.rich
    // refusal): THE TEXT ALWAYS DELIVERS, THE EFFECT SILENTLY VANISHES — and
    // the tool result note says so. A fire-and-forget send must never die on
    // a typo'd effect name ("laser" for "lasers"): an error is only right
    // when the caller can retry, and by the time this returns there is no
    // retry that isn't a duplicate message. Only iMessage can render
    // effects; on any other channel the field is dropped before the send, so
    // nothing ever leaks into visible text.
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
    // anything — a failed match must not half-deliver. Own messages are fair
    // game here: threading onto an earlier Tomo message is legitimate.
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
      routedNote = `Note: this went to the owner's conversation in the app and web UI (proactiveDelivery is "${config.proactiveDelivery}"), not to their ${replyTarget.channelName} chat${config.proactiveDelivery === "app" ? ", which got a short ping without the text" : ""}. Pictures and files still went to that chat.`;
    }

    /** Per-piece outcome in model order, set only when something failed. */
    let segments: DeliverySegment[] | undefined;
    const { cleanText, mediaPaths: mediaAsWritten, stickerIds } = extractAttachments(text);
    // A relative MEDIA path means the workspace, and is anchored there before
    // anything judges, checks or opens it: the guard below, existsSync, the
    // channel and the web mirror all get this one string (groupParts anchors
    // the same way). A sticker value stays as written: a Telegram file_id is
    // not a path, and iMessage refuses a relative one.
    const mediaPaths = mediaAsWritten.map((p) => anchorAttachmentPath(p, config.workspaceDir));
    // What a non-web send delivered is filed for the web view under this ref,
    // which the transcript record carries (see Channel.mirrorMedia).
    const mediaRef = randomUUID();
    let mirrored = false;
    const mirror = (path: string) => {
      if (replyTarget.channelName === "web" || !this.deps.mirrorMedia) return;
      try { this.deps.mirrorMedia(sessionKey, mediaRef, path); mirrored = true; } catch { /* best effort */ }
    };

    // PRIVATE ATTACHMENTS FOLLOW THE CALLER'S AUDIENCE. The PreToolUse guard
    // stops a barred turn's send_message; this is the same rule at the outlet,
    // so it holds whatever route reached it. Judged by the turn that is ASKING,
    // not by the target: the owner in his own DM may explicitly share a
    // private file into a group, while a group turn or a summoned turn may
    // not. A caller that cannot be identified is refused when the target is a
    // group (fail closed). NOT covered here: background work a summoned turn
    // started that is still running after the turn ends is judged as the
    // owner (no turn is registered then); see audit P0-4. Checked
    // before anything is sent, so nothing is half-delivered. Sticker values
    // count: on iMessage they are file paths.
    const callerBarred = callerSessionKey === undefined
      ? isGroupSessionKey(sessionKey)
      : this.deps.isPrivateMemoryBarred(callerSessionKey);
    if (callerBarred) {
      const barredPath = callerSessionKey !== undefined
        ? (p: string) => this.deps.isAttachmentBarred(callerSessionKey, p)
        : isPrivateAttachmentPath;
      const privatePaths = [...mediaPaths, ...stickerIds].filter((p) => barredPath(p));
      if (privatePaths.length > 0) {
        log.warn({ sessionKey, callerSessionKey, count: privatePaths.length }, "Direct send refused: an attachment is one the calling turn may not read");
        return {
          ok: false,
          error: `Not sent: ${privatePaths.length === 1 ? "an attachment names" : `${privatePaths.length} attachments name`} a file this turn's audience may not read (under \`memory/private/\`, or outside what this group may read). Nothing was delivered.`,
        };
      }
    }

    if (mediaPaths.length > 0 || stickerIds.length > 0) {
      // Send text first (matches assistant response ordering). The effect
      // rides the text send — it modifies delivery of text, not attachments.
      let textDelivered = false;
      // Text and pictures as ONE grouped message where the channel can (imsg
      // send.multipart), as a reply block does. Not with a reply target or an
      // effect (a grouped send carries neither), nor when the outlet guard
      // fired (its advisory goes on the text send). A refusal that proves
      // nothing went out sends the pieces separately below; any other failure
      // may have delivered, so nothing of the group is sent again.
      const group = cleanText && !replyToId && !effect && fabricated.length === 0
        && channel.sendGroup && channel.canSendGroup?.(replyTarget.chatId)
        ? groupParts(text, (p) => existsSync(p))
        : null;
      /** Indexes (MEDIA order) of the pictures the grouped send took care of. */
      const groupedFiles = new Set<number>();
      if (group) {
        try {
          await channel.sendGroup!({ chatId: replyTarget.chatId, parts: group.parts });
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
        await channel.send({ chatId: replyTarget.chatId, text: guard(cleanText), ...(replyToId ? { replyTo: replyToId } : {}), ...(effect ? { effect } : {}) })
          .catch(logDirectSendFailure);
        textDelivered = true;
      } else if (effect) {
        effectNote = `Note: effect "${effect}" was ignored — an effect needs message text to ride on, and this send had only attachments.`;
      }
      // AN ATTACHMENT THAT FAILS MUST NOT UNSEND THE TEXT. The text send
      // above has already happened and cannot be taken back, so letting a
      // photo or sticker failure propagate produced the worst outcome
      // available: no transcript append (the code below never ran), a tool
      // error, and a model that reasonably reads "the send failed" as "send
      // it again" — so the reader got the text twice and the picture never.
      // Each attachment is attempted on its own and its failure recorded, so
      // one bad path does not cancel the ones behind it; what actually
      // happened comes back as a partial success with the names in it.
      //
      // The outcome is kept PER PIECE, in model order, for the same reason
      // delivery-pipeline.ts keeps `DeliverySegment` for a block: the
      // transcript below has to record exactly what the reader is known to
      // have received, and "the photo failed" is not "the caption failed".
      const attachments: Array<{ label: string; segment: DeliverySegment }> = [];
      const missing = new Set(mediaPaths.filter((p) => !existsSync(p)));
      for (const [index, path] of mediaPaths.entries()) {
        // The transcript keeps the tag's path as the model wrote it.
        const segment: DeliverySegment = { text: `MEDIA:"${mediaAsWritten[index]}"`, delivered: false };
        attachments.push({ label: path, segment });
        if (groupedFiles.has(index)) {
          segment.delivered = true;
          mirror(path);
          continue;
        }
        if (missing.has(path)) continue;
        try {
          await channel.send({ chatId: replyTarget.chatId, photo: path, text: "" });
          segment.delivered = true;
          mirror(path);
        } catch (err) {
          log.warn({ err, sessionKey, path }, "Direct send: attachment failed after the text was delivered");
        }
      }
      for (const stickerId of stickerIds) {
        const segment: DeliverySegment = { text: `STICKER:${stickerId}`, delivered: false };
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
        // NOTHING GOT THROUGH — this is a failure, not a partial success.
        // With no text to carry and every attachment refused, the
        // conversation received nothing at all; reporting `ok: true` had the
        // MCP renderer print "OK (direct)" over a send that never happened,
        // wrote the composed text into the target's transcript as though it
        // had been said, and queued a pending note telling that session a
        // message had arrived. All three are lies about the same event. The
        // caller can and should retry, so say so and stop here, before any
        // of the persistence below.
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
      await channel.send({ chatId: replyTarget.chatId, text: guard(text), ...(replyToId ? { replyTo: replyToId } : {}), ...(effect ? { effect } : {}) })
        .catch(logDirectSendFailure);
    }

    // What the transcript records, and what the pending note describes. On a
    // clean send both are the model's text verbatim, tags and all. On a
    // partial one they diverge: the transcript keeps every piece and marks
    // the ones not known to have shipped with the same `DELIVERY_FAILED_MARKER`
    // `failedDeliveryEntry` uses, so recall does not read a photo that never
    // arrived back as something the reader saw; the note — which is the
    // target session's own account of the event — names only what did land.
    const transcriptText = segments
      ? segments.map((s) => (s.delivered ? s.text : `${DELIVERY_FAILED_MARKER}${s.text}`)).join("\n")
      : text;
    const deliveredText = segments
      ? segments.filter((s) => s.delivered).map((s) => s.text).join("\n")
      : text;

    // Attribute the send in the target session's record. Only claim it came
    // from the summoning identity's main session when the caller actually IS
    // that session — any session can direct-send into a summoned group.
    const summoned = this.deps.getSummonedIdentity(replyTarget.channelName, replyTarget.chatId);
    const fromSummoner = summoned !== undefined && callerSessionKey === `dm:${summoned}`;

    try {
      this.deps.appendAssistantTranscript(
        sessionKey,
        fromSummoner ? `[via dm:${summoned} (summoned)] ${transcriptText}` : `[proactive] ${transcriptText}`,
        routedNote !== undefined ? channel.name : replyTarget.channelName,
        ...(mirrored ? [{ mediaRef }] : []),
      );
    } catch (err) {
      // The channel send already succeeded. Reporting a tool failure here
      // invites the caller to retry and duplicate the user-visible message.
      log.warn({ err, sessionKey }, "Message delivered but transcript persistence failed");
      // Routed to the app, the record WAS the delivery of the text: without
      // it the text is nowhere. It goes to the chat in full instead (the
      // pictures and files are already there).
      const fallbackText = mediaPaths.length > 0 || stickerIds.length > 0 ? cleanText : text;
      if (routedNote !== undefined && fallbackText.trim()) {
        this.deps.cancelPing?.(chatChannel, replyTarget.chatId);
        await chatChannel.send({ chatId: replyTarget.chatId, text: guard(fallbackText) }).catch(logDirectSendFailure);
        routedNote = `Note: the owner's app conversation could not be written, so the text went to their ${replyTarget.channelName} chat in full.`;
      }
    }

    const sendNote = formatTomoEvent("direct-send", fromSummoner
      ? `Tomo from ${summoned}'s main session (dm:${summoned}), summoned into this group at the time, sent the following message here: "${deliveredText}"`
      : callerSessionKey === sessionKey
        ? `You sent the following message to this conversation earlier as a direct send: "${deliveredText}"`
        : `Tomo from another session sent the following message to this conversation earlier: "${deliveredText}"`);
    this.deps.queuePendingNote(sessionKey, sendNote);

    log.info({ sessionKey, channel: replyTarget.channelName, chars: text.length, effect, fabricatedMarkers: fabricated.length || undefined }, "Message sent (direct)");
    const note = [fabricatedNote, effectNote, attachmentNote, routedNote].filter((n): n is string => n !== undefined).join(" ");
    return { ok: true, ...(note ? { note } : {}) };
  }

  /**
   * Delegate mode: queue a system request for the target session's Claude to
   * compose and send a message in its own voice/context. Fire-and-forget — the
   * caller's tool result returns as soon as the request is dispatched, not when
   * the recipient's Claude finishes. The user observes the actual outcome in
   * the recipient channel directly (since they're a participant).
   *
   * `callerAudiences` is the audience of the turn asking for the delegate,
   * already resolved by the Agent (`originAudienceFor`). It rides along so the
   * delegated turn is registered under the TARGET session key with the
   * CALLER's audience: a delegate requested while a summoned group is steering
   * the owner's dm: session stays group-scoped after it lands, instead of
   * picking up the target session's own (owner) scope. Undefined only for
   * callers with no session at all — the CLI and tests.
   *
   * Note: delegate-to-self isn't blocked here. If it happens, the system
   * request is just queued behind the current turn via enqueueForSession —
   * one extra Claude turn fires, no infinite loop. For mid-loop self-progress
   * updates, prefer direct mode (no extra turn).
   */
  async delegateToSession(target: string, request: string, callerAudiences?: string[]): Promise<SendResult> {
    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return { ok: false, error: `Unknown target "${target}". Call list_sessions to see the owner and valid groups.` };
    }
    const { sessionKey, replyTarget } = resolved;

    if (!this.deps.getChannel(replyTarget.channelName)) {
      return { ok: false, error: `Channel "${replyTarget.channelName}" is not connected` };
    }

    // Only the owner's session and a group's are judged by who is steering
    // them. Under any other key (a handle nobody owns, a group's key with a
    // typo) the turn would be nobody's and held by nothing, so a group may
    // not start one there.
    if (!isDmSessionKey(sessionKey) && !isGroupSessionKey(sessionKey) && (callerAudiences ?? []).some((a) => a !== "dm")) {
      return { ok: false, error: `"${target}" is neither the owner nor a group chat, so no turn can be started there from here. Call list_sessions to see the valid targets.` };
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
      `From your other conversation, you were asked to: ${request}. Use this conversation's context, tone, and participants to respond appropriately. Reply NO_REPLY if you judge it shouldn't be sent.`,
    );

    // Fire-and-forget — handleCronMessage enqueues per session and runs through
    // a normal Claude turn. The user verifies the outcome in the channel.
    // A raw channel:chatId target canonicalized to a dm key pins delivery to
    // the named channel, like direct mode; otherwise the turn resolves its
    // own delivery target from the session's reply policy.
    this.deps.runDelegateTurn(systemMsg, sessionKey, resolved.rawReplyTarget, callerAudiences).catch((err) => {
      log.error({ err, sessionKey }, "Delegated send failed");
    });

    log.info({ sessionKey, channel: replyTarget.channelName, chars: request.length }, "Proactive message dispatched (delegate)");
    return { ok: true };
  }

  /** Rename a group chat via its channel API and persist the local title immediately. */
  async renameGroupChat(target: string, title: string): Promise<SendResult> {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      return { ok: false, error: "Group title cannot be empty" };
    }

    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return { ok: false, error: `Unknown target "${target}". Call list_sessions to see valid group keys.` };
    }
    const { sessionKey, replyTarget } = resolved;
    const rawKey = `${replyTarget.channelName}:${replyTarget.chatId}`;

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
    return { ok: true };
  }

  /**
   * React/tapback to a provider message in a session: the latest inbound one
   * by default, or the newest recent message whose text contains `match`.
   */
  async reactToMessage(target: string, reaction: MessageReaction, remove = false, match?: string): Promise<SendResult> {
    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return { ok: false, error: `Unknown target "${target}". Use the current session key or call list_sessions.` };
    }

    const latest = this.latestInboundMessages.get(resolved.sessionKey);

    // Chat scope: an explicitly named channel:chat target pins it; otherwise
    // the latest-inbound record pins the chat messages actually arrived in
    // (a dm session can span channels), falling back to the resolved reply
    // target so `match` still works before any inbound message is seen.
    const chatRef = resolved.rawReplyTarget
      ?? latest
      ?? { channelName: resolved.replyTarget.channelName, chatId: resolved.replyTarget.chatId };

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
      // Own messages are excluded — tapbacking your own message is never the intent.
      const found = this.matchRecentMessage(channel, chatRef.chatId, match, { from: "others" });
      if (!found.ok) return found;
      chatId = chatRef.chatId;
      messageId = found.message.id;
    } else {
      if (!latest) {
        return { ok: false, error: `No latest inbound message is known for "${resolved.sessionKey}" since Tomo started` };
      }
      // The recorded message id belongs to the chat it arrived in, not the
      // pinned scope — react where the message actually lives.
      chatId = latest.chatId;
      messageId = latest.messageId;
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
   * Edit the text of a message Tomo previously sent in a session — the most
   * recent own message by default, or the newest own message whose text
   * contains `match`.
   */
  async editSentMessage(target: string, rawNewText: string, match?: string): Promise<SendResult> {
    const newText = rawNewText;
    if (!newText.trim()) {
      return { ok: false, error: "Edited message text cannot be empty" };
    }

    const resolved = this.resolveOwnMessage(target, match, "editMessage");
    if (!resolved.ok) return resolved;

    try {
      await resolved.channel.editMessage!(resolved.chatId, resolved.message.id, newText);
    } catch (err) {
      log.warn({ err }, "Chat action failed");
      return { ok: false, error: shortErrorMessage(err) };
    }

    log.info({ sessionKey: resolved.sessionKey, channel: resolved.channel.name, matched: match !== undefined || undefined }, "Edited sent message");
    return { ok: true };
  }

  /**
   * Unsend/delete a message Tomo previously sent in a session — the most
   * recent own message by default, or the newest own message whose text
   * contains `match`.
   */
  async unsendMessage(target: string, match?: string): Promise<SendResult> {
    const resolved = this.resolveOwnMessage(target, match, "unsendMessage");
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
   * edit/unsend — both only ever operate on messages Tomo sent.
   */
  private resolveOwnMessage(
    target: string,
    match: string | undefined,
    capability: "editMessage" | "unsendMessage",
  ): { ok: true; channel: Channel; chatId: string; message: RecentChatMessage; sessionKey: string } | { ok: false; error: string } {
    const resolved = this.resolveSendTarget(target);
    if (!resolved) {
      return { ok: false, error: `Unknown target "${target}". Use the current session key or call list_sessions.` };
    }

    // Chat scope mirrors reactToMessage: an explicitly named channel:chat
    // target pins it; otherwise the latest-inbound record pins the chat the
    // conversation actually lives in (a dm session can span channels).
    const latest = this.latestInboundMessages.get(resolved.sessionKey);
    const chatRef = resolved.rawReplyTarget
      ?? latest
      ?? { channelName: resolved.replyTarget.channelName, chatId: resolved.replyTarget.chatId };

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
   *  through metadata — e.g. summoned before ever running their own turn —
   *  are still listed as send targets. */
  listSessionCatalog(): SessionCatalog {
    const owner = config.owner
      ? { name: config.owner.name, ...(config.owner.displayName ? { displayName: config.owner.displayName } : {}) }
      : null;
    const identities = owner ? [{ name: owner.name }] : [];
    const groups: SessionCatalog["groups"] = [];
    for (const entry of this.deps.listActiveEntries()) {
      const key = entry.channelKey;
      if (!isGroupSessionKey(key)) continue;
      groups.push({
        key,
        ...(entry.chatTitle ? { title: entry.chatTitle } : {}),
        ...(entry.participants && entry.participants.length > 0 ? { participants: entry.participants } : {}),
      });
    }
    return { owner, identities, groups };
  }

  /** `recorded`: its transcript line's words (Agent formatGroupText); absent, the message's own text. */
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
