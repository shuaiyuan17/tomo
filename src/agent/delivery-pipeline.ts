import { existsSync } from "node:fs";
import { config } from "../config.js";
import { log } from "../logger.js";
import { describeError, shortErrorMessage } from "../error-text.js";
import {
  AttachmentUnreadableError,
  GROUP_MAX_PARTS,
  isDefiniteFailure,
  partsSent,
  PartialSendError,
  type Channel,
  type GroupPart,
  type OutgoingMessage,
  type SendResult,
} from "../channels/types.js";
import { deliverText } from "../channels/delivery.js";
import { DELIVERY_FAILED_MARKER } from "./block-transcript.js";
import { formatVisibleError, isSafeguardError } from "./api-errors.js";
import { isPrivateAttachmentPath } from "./permissions.js";
import {
  anchorAttachmentPath,
  endsWithTrailingNoReply,
  extractAttachments,
  hasAttachmentTag,
  isSilentReply,
  MEDIA_RE,
  STICKER_RE,
  stripTrailingNoReply,
} from "./text-utils.js";

/**
 * One independently deliverable piece of a block — the caption text, one
 * `MEDIA:<path>`, one `STICKER:<id>` — and whether it is KNOWN to have shipped.
 * `delivered: false` covers both a definite failure and an ambiguous one: the
 * transcript marker means "not known to have reached the owner", never "known
 * not to have".
 */
export interface DeliverySegment {
  /** The piece as it appeared in the block. */
  text: string;
  delivered: boolean;
  /** The caption, not an attachment: its text can begin like a tag (one cut before its path). */
  caption?: boolean;
}

/**
 * A block that partly shipped: at least one piece failed, and the rest were
 * still given their chance. Carries the per-piece outcome, in model order, so
 * the transcript can record exactly what the owner is known to have received
 * (`failedDeliveryEntry`) instead of marking the whole block failed — which
 * would have recall later deny him text that was on his phone.
 */
export class PartialDeliveryError extends Error {
  /** Full diagnostic of `failure` (stderr, RPC data, …), for logs only. */
  readonly detail: string;
  constructor(
    /** The first failure, verbatim. */
    readonly failure: unknown,
    readonly segments: readonly DeliverySegment[],
    /** Some piece was ALSO withheld by policy (not merely failed). */
    readonly withheld = false,
  ) {
    const failed = segments.filter((s) => !s.delivered).length;
    // The message is the short form (it can be shown); the full diagnostic
    // rides along as `detail`, an own enumerable field the log serializer keeps.
    super(`Block partly delivered: ${failed} of ${segments.length} part(s) not known to have shipped — ${shortErrorMessage(failure)}`, { cause: failure });
    this.name = "PartialDeliveryError";
    this.detail = describeError(failure);
  }
}

/**
 * What a block's send reports when it RESOLVED but did not ship every piece —
 * an attachment withheld by policy (one a barred turn may not read).
 * Not an error: nothing failed, the harness refused on purpose, and the rest
 * of the block went out. But the transcript must not record the withheld piece
 * as something the reader received, so the per-piece outcome comes back here.
 */
export interface DeliveryReceipt {
  segments: readonly DeliverySegment[];
}

/** The transcript entry for a block whose send resolved: the block verbatim,
 *  or — when the send withheld pieces — each piece with the not-delivered
 *  marker on the ones that did not ship. */
export function deliveredEntry(block: string, receipt: DeliveryReceipt | void): string {
  if (!receipt) return block;
  return piecesEntry(block, receipt.segments);
}

/**
 * Per-piece outcomes of a send, recorded against the model's own block.
 * The outcomes describe the WIRE copy, which can differ from the block in its
 * caption text only: the outlet guard's advisory (inbound-markers.ts), or the
 * error a failed turn's cut-off reply carries (TurnRunner). The transcript
 * records the model's own words, so each piece's outcome is mapped back onto
 * the ORIGINAL block's pieces — same tags, same order. Should they ever not
 * line up, the whole block is marked rather than guessing which piece is which.
 */
function piecesEntry(block: string, wire: readonly DeliverySegment[]): string {
  const original = planSegments(block, extractAttachments(block).cleanText.trim()).segments;
  // Matched by kind, not by index: the tags keep their order on the wire, but
  // the caption is placed where its first word is, and a prefixed advisory
  // moves that ahead of a tag the block opened with.
  const isTag = (s: DeliverySegment): boolean => s.caption !== true;
  const wireTags = wire.filter(isTag);
  const wireCaption = wire.filter((s) => !isTag(s));
  const originalTags = original.filter(isTag);
  if (wireTags.length !== originalTags.length || wireCaption.length !== original.length - originalTags.length || wireCaption.length > 1) {
    return `${DELIVERY_FAILED_MARKER}${block}`;
  }
  let tag = 0;
  return original
    .map((s) => ((isTag(s) ? wireTags[tag++]! : wireCaption[0]!).delivered ? s.text : `${DELIVERY_FAILED_MARKER}${s.text}`))
    .join("\n");
}

/**
 * The transcript entry for a block whose `deliver()` rejected. A partial
 * failure marks only the pieces that are not known to have shipped; anything
 * else marks the whole block, as before.
 */
export function failedDeliveryEntry(block: string, err: unknown): string {
  if (!(err instanceof PartialDeliveryError)) return `${DELIVERY_FAILED_MARKER}${block}`;
  return piecesEntry(block, err.segments);
}

/**
 * Local-file error codes: the send failed while READING the attachment,
 * before any request went out. Defence in depth behind the channels' own
 * pre-checks, for a wrapper (grammY's HttpError keeps the underlying error on
 * `error`, Node on `cause`) around an fs error the channel did not intercept.
 */
const PREFLIGHT_FS_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);

/**
 * Can this failure PROVE nothing reached the owner?
 *
 * The distinction decides whether the caption may be re-sent by another
 * route. Both channels already refuse to retry an AMBIGUOUS failure (a
 * timeout, a dead child, a dropped connection) because the message may have
 * landed — see the `ImsgRpcResponseError` discrimination in imessage-imsg.ts
 * and the Markdown fallback in telegram.ts. A caption fallback is a retry of
 * the caption, so it honours the same rule: only a failure the channel can
 * vouch for (`markDefiniteFailure` — the file could not be read, or the
 * provider answered and refused) frees the caption. Anything else, and a
 * second copy is the likelier outcome of "helping".
 */
export function provablyUndelivered(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current !== null && typeof current === "object" && depth < 5; depth++) {
    if (isDefiniteFailure(current) || current instanceof AttachmentUnreadableError) return true;
    const { code, cause, error } = current as { code?: unknown; cause?: unknown; error?: unknown };
    if (typeof code === "string" && PREFLIGHT_FS_CODES.has(code)) return true;
    current = cause ?? error;
  }
  return false;
}

/**
 * A `MEDIA:` path as every later step sees it: a relative one read against the
 * workspace ({@link anchorAttachmentPath}). Applied where a tag is parsed, so
 * the guard, the existence check, the channel and the web view are all handed
 * the same string, and none of them resolves it against the daemon's cwd.
 */
function mediaPathOf(match: RegExpMatchArray): string {
  return anchorAttachmentPath(String(match[1] ?? match[2]).trim(), config.workspaceDir);
}

/**
 * The block's independently deliverable pieces, IN THE ORDER THEY APPEAR and
 * with each tag's original text, so a failure entry reads like the block the
 * model wrote (a quoted path stays quoted, a sticker before a picture stays
 * before it). The caption sits where the first non-tag text does. The send
 * order is a separate matter — pictures, then the caption if it has no
 * picture to ride, then stickers — and unchanged. A piece's `text` is the tag
 * as written; a media `path` is anchored ({@link mediaPathOf}). A sticker id
 * is kept as written: on Telegram it is a file_id, not a path.
 */
function planSegments(block: string, caption: string): {
  segments: DeliverySegment[];
  captionSegment: DeliverySegment | null;
  media: Array<{ path: string; segment: DeliverySegment }>;
  stickers: Array<{ id: string; segment: DeliverySegment }>;
} {
  type Placed = { index: number; segment: DeliverySegment };
  const placed: Placed[] = [];
  const media: Array<{ path: string; segment: DeliverySegment }> = [];
  const stickers: Array<{ id: string; segment: DeliverySegment }> = [];
  // Media first, then stickers over the text with the media spans blanked —
  // the same precedence extractAttachments applies, so the two agree on
  // which tags exist.
  let blanked = block;
  for (const m of block.matchAll(MEDIA_RE)) {
    const segment = { text: m[0], delivered: false };
    media.push({ path: mediaPathOf(m), segment });
    placed.push({ index: m.index, segment });
    blanked = blanked.slice(0, m.index) + " ".repeat(m[0].length) + blanked.slice(m.index + m[0].length);
  }
  for (const m of blanked.matchAll(STICKER_RE)) {
    const segment = { text: m[0], delivered: false };
    stickers.push({ id: String(m[1] ?? m[2]).trim(), segment });
    placed.push({ index: m.index, segment });
    blanked = blanked.slice(0, m.index) + " ".repeat(m[0].length) + blanked.slice(m.index + m[0].length);
  }
  let captionSegment: DeliverySegment | null = null;
  if (caption) {
    captionSegment = { text: caption, delivered: false, caption: true };
    const firstText = blanked.search(/\S/);
    placed.push({ index: firstText === -1 ? 0 : firstText, segment: captionSegment });
  }
  placed.sort((a, b) => a.index - b.index);
  return { segments: placed.map((p) => p.segment), captionSegment, media, stickers };
}

/**
 * Text and pictures as ONE grouped message: the text runs and the usable
 * `MEDIA:` pictures of `text`, in its order. Null when grouping has nothing to
 * add (no text, or no picture that can go) or there are more parts than a
 * group takes. Text runs are cleaned as a caption is (sticker tags and
 * tag-only lines out); stickers are not parts, they go on their own.
 * `files` are the indexes (in `MEDIA:` order) of the pictures the group holds.
 * `usable` is asked about, and a part carries, the anchored path
 * ({@link mediaPathOf}): the same string the separate sends use.
 */
export function groupParts(
  text: string,
  usable: (path: string) => boolean,
): { parts: GroupPart[]; files: number[] } | null {
  const parts: GroupPart[] = [];
  const files: number[] = [];
  let hasText = false;
  let from = 0;
  const addText = (slice: string) => {
    const run = keepIndent(withoutStickerTags(slice));
    if (run) { parts.push({ text: run }); hasText = true; }
  };
  let i = 0;
  for (const m of text.matchAll(MEDIA_RE)) {
    addText(text.slice(from, m.index));
    from = m.index + m[0].length;
    const path = mediaPathOf(m);
    if (usable(path)) {
      parts.push({ file: path });
      files.push(i);
    }
    i++;
  }
  addText(text.slice(from));
  if (!hasText || files.length === 0 || parts.length > GROUP_MAX_PARTS) return null;
  return { parts, files };
}

/**
 * A text run without the blank lines and spaces a tag left around it, but with
 * the indentation of its first line (code, a quoted list) kept when the run
 * starts on a line of its own.
 */
function keepIndent(run: string): string {
  const end = run.replace(/\s+$/, "");
  const blankLines = /^\s*\n/.exec(end);
  return blankLines ? end.slice(blankLines[0].length) : end.replace(/^[ \t]+/, "");
}

/** The run without its sticker tags (and lines that held only one), untrimmed. */
function withoutStickerTags(run: string): string {
  if (!hasAttachmentTag(run)) return run;
  return run
    .split("\n")
    .filter((line) => !(line.replace(STICKER_RE, "") !== line && line.replace(STICKER_RE, "").trim() === ""))
    .join("\n")
    .replace(STICKER_RE, "");
}

/** {@link groupParts} over a block's planned media pieces. */
function groupPlan(
  block: string,
  media: ReadonlyArray<{ path: string; segment: DeliverySegment }>,
  usable: (path: string) => boolean,
): { parts: GroupPart[]; media: Array<{ path: string; segment: DeliverySegment }> } | null {
  const plan = groupParts(block, usable);
  if (!plan) return null;
  return { parts: plan.parts, media: plan.files.map((i) => media[i]!) };
}

/** A failed send that provably put nothing out: undelivered, and no part of it sent (so what it carried may go again). */
export function provablyNoPartSent(err: unknown): boolean {
  return provablyUndelivered(err) && !((partsSent(err)?.sent ?? 0) > 0);
}

interface DeliveryPipelineDeps {
  queuePendingErrorNote(sessionKey: string, visibleError: string): void;
}

export interface DeliverOptions {
  /** Thread the reply to this provider message id, if the channel supports it. */
  replyTo?: string;
  /**
   * Is `memory/private/` closed to the turn being delivered? A GETTER, and for
   * the same reason the PreToolUse guard's is (private-memory-guard.ts): a dm:
   * session's entitlement changes turn to turn while a group is summoned into
   * it, and a sender outlives the moment it was opened.
   *
   * When it answers true, a `MEDIA:` path (or an iMessage `STICKER:` path)
   * the turn may not read (under private/, or, for a sandboxed group, outside
   * its read policy: `attachmentBarred`) is DROPPED before the send. THE
   * ATTACHMENT IS THE READ: the channel opens the file and puts its contents
   * in the chat, so a turn that the hook stopped from
   * `Read`ing `memory/private/x` could still write `MEDIA:"memory/private/x"`
   * and have the harness carry it into the group. The tool guard and this one
   * ask {@link isPrivateAttachmentPath} the same question, symlinks resolved.
   *
   * Left undefined (tests, callers with no audience notion) nothing is dropped.
   */
  blockPrivateMedia?: () => boolean;
  /**
   * Given that the turn is barred, must this attachment path be dropped? The
   * group-aware question (`Agent.isAttachmentBarred`): a sandboxed group may
   * ship only what it may read. Absent, the private-memory check alone.
   */
  attachmentBarred?: (path: string) => boolean;
  /**
   * Called for each `MEDIA:` path (and path `STICKER:`) once its send has
   * RESOLVED — the reader has it. The web view files it from here, so a
   * picture the owner's conversation sent on iMessage also shows on the web
   * (Channel.mirrorMedia). Must not throw; a throw is logged and ignored.
   */
  onMediaShipped?: (path: string) => void;
}

/**
 * Ships a turn's blocks, one at a time, as each completes.
 *
 * One sender per turn: the reply target is one-shot and has to survive from
 * the block that was offered it to the block that finally takes it, which
 * cannot be expressed by independent per-block calls.
 */
export interface BlockSender {
  /** Ship one completed block. Resolves when it has reached the channel —
   *  with a receipt when some piece was withheld rather than sent (see
   *  {@link DeliveryReceipt}). */
  deliver(block: string, token?: symbol): Promise<DeliveryReceipt | void>;
}

export function isAgentErrorResponse(response: string): boolean {
  const text = response.trim();
  return /^API Error: \d+/i.test(text)
    || isSafeguardError(text)
    || /^Failed to authenticate\.\s+API Error: \d+/i.test(text)
    || /^\{"type":"error"/.test(text)
    || /^You['’]ve hit (?:your )?(?:session )?limit\b/i.test(text);
}

/**
 * Outbound delivery, one completed content block at a time.
 *
 * Delivery is non-streaming but not end-of-turn: there are no token deltas to
 * split on (that was the rejected "几十条消息" design), and there is no waiting
 * for the turn either (#292's regression — a reply written before a
 * twenty-minute tool call sat in a buffer until the tool returned). A block
 * ships the moment the SDK closes it. Newlines inside a block are formatting
 * and stay inside one message.
 *
 * Nothing in this file inspects the model's words to decide whether they are
 * "really" a reply; block TYPE decided that already (live-session.ts
 * renderBlock).
 */
export class DeliveryPipeline {
  constructor(private deps: DeliveryPipelineDeps) {}

  /**
   * Deliver a WHOLE response string as one block.
   *
   * The model's own turns do not come through here any more — their blocks
   * ship individually via `createBlockSender`. What is left are responses that
   * never had blocks to begin with: the fabricated fallbacks in
   * LiveSessionManager and agent-error text.
   *
   * Order matters: silence and agent errors are classified on the response as
   * the model produced it, then trailing bare-NO_REPLY suppression runs, then
   * whatever survives ships. Callers with a different silent-reply policy (see
   * TurnRunner's silent matchers) pass their own `isSilent`.
   */
  async deliverResponse(
    sessionKey: string,
    replyChannel: Channel,
    replyChatId: string,
    response: string,
    isSilent: (response: string) => boolean = isSilentReply,
    options: DeliverOptions = {},
  ): Promise<DeliveryReceipt | void> {
    if (isAgentErrorResponse(response)) {
      const visibleError = formatVisibleError("reply", response);
      if (!isSafeguardError(response)) this.deps.queuePendingErrorNote(sessionKey, formatVisibleError("reply", response, "en"));
      await replyChannel.send({ chatId: replyChatId, text: visibleError });
      return;
    }

    // A response whose trailing line(s) are bare NO_REPLY ships NOTHING — no
    // text, no media, no stickers (owner decision 2026-07-08). The agent
    // narrates housekeeping turns and ends with NO_REPLY, and that narration
    // is not for the channel. Only TRAILING lines are inspected, so prose that
    // merely mentions NO_REPLY mid-line still delivers (#222).
    const { visible, hadTrailingNoReply } = stripTrailingNoReply(response);
    if (hadTrailingNoReply || isSilent(response) || !visible.trim()) {
      log.info("Silent reply (no message sent)");
      return;
    }

    return this.createBlockSender(replyChannel, replyChatId, options).deliver(visible);
  }

  /**
   * Open a sender for ONE turn. Every completed block of that turn goes
   * through it, in order, as it completes.
   *
   * Attachments are extracted PER BLOCK, never from a joined turn, so a
   * block's MEDIA:/STICKER: lands where the model put it: blocks `A`,
   * `MEDIA:x`, `B` ship A → photo → B, and a caption rides the media of its
   * own block only.
   *
   * There is deliberately no merging of adjacent text blocks. Under
   * end-of-turn delivery the whole turn was in hand at once and merging kept
   * an all-text turn to a single bubble; mid-turn there is no second block to
   * merge with — it has not been written yet — so a merge step here would be
   * code for a case that cannot occur. One completed block is one message.
   */
  createBlockSender(channel: Channel, chatId: string, options: DeliverOptions = {}): BlockSender {
    // Thread only the FIRST shipped message of the turn — one reply, not one
    // per send. This is why the sender is per turn and not per block.
    //
    // "Shipped" is the whole difficulty. A step can decline to send (a block
    // that is empty after filtering, a tag-only block whose MEDIA: path does
    // not exist) and a channel can send without threading (imsg stickers).
    // Either way the target must survive to the next send, so it is offered to
    // each send and only retired once a send confirms it took it.
    let pendingReplyTo = options.replyTo;
    const offerReplyTo = (): { replyTo?: string } => (pendingReplyTo ? { replyTo: pendingReplyTo } : {});
    /**
     * `null` = nothing shipped; `threaded: false` = shipped but the channel
     * could not thread it. Both keep the target pending.
     */
    const settleReplyTo = (result: SendResult | null | void): void => {
      if (result && result.threaded !== false) pendingReplyTo = undefined;
    };
    /** channel.send returns nothing on the happy path; that counts as taken. */
    const send = async (message: OutgoingMessage): Promise<void> => {
      settleReplyTo(await channel.send(message) ?? {});
    };

    return {
      deliver: async (block: string, token?: symbol): Promise<DeliveryReceipt | void> => {
        // Defence in depth: the bare-NO_REPLY drop already happened per block
        // in renderBlock, but callers that hand us raw text get it here too.
        if (endsWithTrailingNoReply(block)) return;

        // Only the caption and "is there a tag at all" come from here. The
        // paths that are judged and sent are planSegments' (anchored at the
        // workspace), never these, which are as the model spelled them.
        const { cleanText, mediaPaths, stickerIds } = extractAttachments(block);
        if (mediaPaths.length === 0 && stickerIds.length === 0) {
          // No tags stripped, so no blank line to collapse: ship it verbatim.
          settleReplyTo(await deliverText(channel, chatId, block, { ...offerReplyTo(), blockToken: channel.retractBlock ? token : undefined }));
          return;
        }

        const caption = cleanText.trim();
        // Outcome per independently deliverable piece, for the transcript
        // should anything fail. A path that no longer exists at this instant
        // is never attempted (that silence is finding #35, out of scope here)
        // and so stays not-known-delivered.
        const { segments, captionSegment, media, stickers } = planSegments(block, caption);
        // The FIRST failure, boxed so a rejection with `null` or `undefined`
        // still counts as one; surfaced once the rest of the block has had
        // its chance. Losing the picture must not also lose the text.
        let failure: { err: unknown } | undefined;
        /** A failed send may have spent the reply target; only a provable one cannot have. */
        const noteFailure = (err: unknown, definite: boolean): void => {
          failure ??= { err };
          if (!definite) pendingReplyTo = undefined;
        };
        // "pending": the caption has not been given to any send that resolved
        // and is known undelivered, so it may still go out — on the next
        // readable picture, or as text.
        // "unknown": it rode a send that failed AMBIGUOUSLY — it may be on the
        // owner's phone, so re-sending it risks a duplicate (see
        // provablyUndelivered); it is left alone and recorded as not known.
        let captionState: "pending" | "sent" | "unknown" = captionSegment ? "pending" : "sent";
        let captionOffered = false;
        // Resolved once per block, not once per path: the bar cannot change
        // part-way through one block's delivery, and this keeps the getter off
        // the hot path for the overwhelming majority of blocks that carry no
        // media at all.
        const barred = (media.length > 0 || stickers.length > 0) && (options.blockPrivateMedia?.() ?? false);
        const shipped = (path: string) => {
          try { options.onMediaShipped?.(path); } catch (err) { log.warn({ err, chatId }, "Could not file a delivered attachment for the web view"); }
        };
        /** Some piece was refused by policy: reported in the receipt. */
        let withheld = false;
        const isBarred = (path: string) => barred && (options.attachmentBarred ?? isPrivateAttachmentPath)(path);

        // Text and pictures as ONE grouped message, in the order the block
        // has them, where the channel can (imsg send.multipart). Only with no
        // reply target pending: a grouped send cannot thread, and the separate
        // path threads its first piece. A refusal that proves nothing went out
        // falls through to the separate sends below; any other failure may
        // have delivered, so nothing of the group is sent again.
        let grouped = false;
        const group = !pendingReplyTo && channel.sendGroup && channel.canSendGroup?.(chatId)
          ? groupPlan(block, media, (path) => !isBarred(path) && existsSync(path))
          : null;
        if (group) {
          try {
            await channel.sendGroup!({ chatId, parts: group.parts });
            log.info({ chatId, parts: group.parts.length }, "Sent a grouped message");
            grouped = true;
            for (const { path, segment } of group.media) { segment.delivered = true; shipped(path); }
            if (captionSegment) captionSegment.delivered = true;
            captionState = "sent";
          } catch (err) {
            if (provablyNoPartSent(err)) {
              log.warn({ err, chatId }, "Grouped send refused before anything went out; sending the pieces separately");
            } else {
              grouped = true;
              noteFailure(err, false);
              captionState = "unknown";
              log.warn({ err, chatId }, "Grouped send failed ambiguously; not sending its pieces again");
            }
          }
          if (grouped) {
            // What the group left out is accounted for as the loop below would.
            for (const { path } of media) {
              if (isBarred(path)) {
                log.warn({ chatId, path }, "Dropped an attachment the turn may not read (under memory/private/, or outside what this group may read)");
                withheld = true;
              }
            }
          }
        }
        for (const { path, segment } of grouped ? [] : media) {
          // Handled exactly like a file that is not there: never attempted, so
          // the segment stays not-known-delivered and the transcript records
          // the picture as unsent — while the caption falls through to
          // `deliverText` below and the reader still gets the words.
          if (isBarred(path)) {
            log.warn({ chatId, path }, "Dropped an attachment the turn may not read (under memory/private/, or outside what this group may read)");
            withheld = true;
            continue;
          }
          if (!existsSync(path)) continue;
          // The caption rides the first readable picture, once.
          const carriesCaption = captionState === "pending" && !captionOffered;
          if (carriesCaption) captionOffered = true;
          try {
            await send({ chatId, photo: path, text: carriesCaption ? caption : "", ...offerReplyTo() });
            // Set only on a send that RESOLVED. Setting it on having called
            // send is what lost the caption: the existsSync above and the
            // channel's own open are different instants, and a file that
            // vanishes in between takes the whole send down.
            segment.delivered = true;
            shipped(path);
            if (carriesCaption) {
              captionSegment!.delivered = true;
              captionState = "sent";
            }
          } catch (raw) {
            // A channel that ships a captioned picture as two calls says so
            // when the second one failed: the picture is known delivered and
            // only the caption is in doubt, with the second call's own
            // definite/ambiguous character.
            const partial = raw instanceof PartialSendError ? raw : null;
            const err = partial ? partial.failure : raw;
            if (partial?.shipped.photo) { segment.delivered = true; shipped(path); }
            // Definite is not enough to free the caption: a captioned picture
            // whose caption went out as several text parts may have had a
            // LATER part refused (definite) after earlier parts landed.
            // Re-sending the caption would repeat those, so a caption with any
            // part already sent is "unknown", never re-sent.
            const definite = provablyNoPartSent(err);
            // A picture that shipped may have taken the reply target, whatever
            // became of its caption — so a partial send always retires it.
            noteFailure(raw, definite && partial === null);
            if (carriesCaption && definite) {
              // Nothing of the caption went out: it is still free — it rides
              // the next readable picture, or falls through to deliverText
              // below like any other captionless media.
              captionOffered = false;
            } else if (carriesCaption) {
              captionState = "unknown";
            }
            log.warn(
              { err: raw, path, chatId, definite },
              definite
                ? "Attachment send failed before delivery; delivering the rest of the block"
                : "Attachment send failed ambiguously; delivering the rest of the block without re-sending the caption",
            );
          }
        }
        if (captionState === "pending") {
          // Either no readable picture to ride, or the one that carried it
          // was refused outright. The caption's own send speaks for it.
          try {
            settleReplyTo(await deliverText(channel, chatId, cleanText, offerReplyTo()));
            if (captionSegment) captionSegment.delivered = true;
          } catch (err) {
            noteFailure(err, provablyUndelivered(err));
            log.warn({ err, chatId }, "Caption send failed; delivering the rest of the block");
          }
        }
        for (const { id, segment } of stickers) {
          // A sticker value is a local FILE PATH on iMessage (sendSticker falls
          // back to a plain attachment send), so it is the same read a MEDIA:
          // path is and gets the same check. Dropped like a private picture:
          // never attempted, recorded as not delivered.
          if (barred && (options.attachmentBarred ?? isPrivateAttachmentPath)(id)) {
            log.warn({ chatId, sticker: id }, "Dropped a sticker the turn may not read (under memory/private/, or outside what this group may read)");
            withheld = true;
            continue;
          }
          try {
            await send({ chatId, text: "", sticker: id, ...offerReplyTo() });
            segment.delivered = true;
            if (/^[/~]/.test(id)) shipped(id);
          } catch (err) {
            noteFailure(err, provablyUndelivered(err));
            log.warn({ err, sticker: id, chatId }, "Sticker send failed; delivering the rest of the block");
          }
        }
        // Surfaced, not swallowed — but only when something is still not known
        // to have shipped. The caller records the block through
        // failedDeliveryEntry, which marks exactly those pieces, so the
        // transcript never claims a delivery that did not happen and never
        // denies one that did. A failure the block recovered from entirely
        // (a refused picture whose caption then went out as text, and no
        // other pieces) is a warn line, not a failed block.
        if (failure && segments.some((s) => !s.delivered)) {
          throw new PartialDeliveryError(failure.err, segments, withheld);
        }
        // A policy refusal is not a failure (nothing to retry, no error to
        // surface) but it IS a piece the reader did not get.
        if (withheld) return { segments };
      },
    };
  }
}
