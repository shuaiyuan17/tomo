import { existsSync } from "node:fs";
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
import { ReplyFiles, inReply } from "../channels/shelf-links.js";
import { DELIVERY_FAILED_MARKER } from "./block-transcript.js";
import { formatVisibleError, isSafeguardError, isUsageLimitError } from "./api-errors.js";
import { isPrivateAttachmentPath } from "./private-memory-guard.js";
import {
  endsWithTrailingNoReply,
  extractAttachments,
  findAttachmentTags,
  hasAttachmentTag,
  isExistingFile,
  isSilentReply,
  quoteBareTags,
  stripTrailingNoReply,
  type AttachableCheck,
} from "./text-utils.js";

/**
 * One deliverable piece of a block (caption, a `MEDIA:`, a `STICKER:`).
 * `delivered: false` means "not known to have reached the owner", never
 * "known not to have".
 */
export interface DeliverySegment {
  /** The piece as it appeared in the block. */
  text: string;
  delivered: boolean;
  /** The caption, not an attachment: its text can begin like a tag (one cut before its path). */
  caption?: boolean;
  /** A tag's path or sticker id. */
  value?: string;
}

/**
 * A block that partly shipped, with the per-piece outcome in order, so the
 * transcript marks only what failed and recall never denies text the owner got.
 */
export class PartialDeliveryError extends Error {
  /** Full diagnostic of `failure` (stderr, RPC data, …), for logs only. */
  readonly detail: string;
  constructor(
    /** The first failure, verbatim. */
    readonly failure: unknown,
    readonly segments: readonly DeliverySegment[],
    /** Some piece was also withheld by policy (not merely failed). */
    readonly withheld = false,
    /** The paths withheld by policy, as the block named them (anchored). */
    readonly withheldPaths: readonly string[] = [],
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
 * A send that resolved without shipping every piece (an attachment withheld by
 * policy): not an error, but the transcript must not record the withheld piece.
 */
export interface DeliveryReceipt {
  segments: readonly DeliverySegment[];
  /** The `MEDIA:` / `STICKER:` paths withheld by policy, for the turn's own note to the model. */
  withheld?: readonly string[];
}

/** The transcript entry for a block whose send resolved: the block verbatim,
 *  or, when the send withheld pieces, each piece with the not-delivered
 *  marker on the ones that did not ship. */
export function deliveredEntry(block: string, receipt: DeliveryReceipt | void): string {
  if (!receipt) return block;
  return piecesEntry(block, receipt.segments);
}

/**
 * Per-piece outcomes of the wire copy mapped back onto the model's own block
 * (the wire caption may carry an advisory or error text). If the pieces do
 * not line up, the whole block is marked rather than guessed.
 */
function piecesEntry(block: string, wire: readonly DeliverySegment[]): string {
  // The block is parsed again with the send's own verdicts, not the disk's:
  // a file that vanished since (or a withheld one never there) was a tag.
  const values = new Set(wire.flatMap((s) => (s.caption !== true && s.value !== undefined ? [s.value] : [])));
  const attachable: AttachableCheck = (path) => values.has(path);
  const original = planSegments(block, extractAttachments(block, attachable).cleanText.trim(), attachable).segments;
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

/** The entry for a block whose `deliver()` rejected: a partial failure marks only pieces not known shipped. */
export function failedDeliveryEntry(block: string, err: unknown): string {
  if (!(err instanceof PartialDeliveryError)) return `${DELIVERY_FAILED_MARKER}${block}`;
  return piecesEntry(block, err.segments);
}

/** Local-file errors: the send failed reading the attachment before any request, in whatever wrapper (`error`, `cause`). */
const PREFLIGHT_FS_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);

/**
 * Can this failure prove nothing reached the owner? Only then may the caption
 * be re-sent another way: as the channels themselves never retry an ambiguous
 * failure, only one marked `markDefiniteFailure` (unreadable file, provider
 * refused) frees it.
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
 * The block's deliverable pieces in written order, each with its tag's text,
 * so a failure entry reads like the block (the caption where the first
 * non-tag text is). Send order differs: pictures, the caption if no picture
 * carries it, stickers.
 */
function planSegments(block: string, caption: string, attachable: AttachableCheck): {
  segments: DeliverySegment[];
  captionSegment: DeliverySegment | null;
  media: Array<{ path: string; segment: DeliverySegment }>;
  stickers: Array<{ id: string; segment: DeliverySegment }>;
} {
  type Placed = { index: number; segment: DeliverySegment };
  const placed: Placed[] = [];
  const media: Array<{ path: string; segment: DeliverySegment }> = [];
  const stickers: Array<{ id: string; segment: DeliverySegment }> = [];
  let blanked = block;
  for (const tag of findAttachmentTags(block, attachable)) {
    const segment = { text: tag.text, delivered: false, value: tag.value };
    if (tag.kind === "media") media.push({ path: tag.value, segment });
    else stickers.push({ id: tag.value, segment });
    placed.push({ index: tag.index, segment });
    blanked = blanked.slice(0, tag.index) + " ".repeat(tag.text.length) + blanked.slice(tag.index + tag.text.length);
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

const STICKER_PLACEHOLDER = "\u0000";

/**
 * Text and pictures as one grouped message: text runs (cleaned as a caption)
 * and usable `MEDIA:` pictures in order; stickers go on their own. Null when
 * grouping adds nothing or exceeds a group's parts. `files`: the `MEDIA:`
 * indexes held.
 */
export function groupParts(
  text: string,
  usable: (path: string) => boolean,
  attachable: AttachableCheck = isExistingFile,
): { parts: GroupPart[]; files: number[] } | null {
  const parts: GroupPart[] = [];
  const files: number[] = [];
  let hasText = false;
  let from = 0;
  let run = "";
  const addText = () => {
    const cleaned = keepIndent(withoutStickerLines(run));
    run = "";
    if (cleaned) { parts.push({ text: cleaned }); hasText = true; }
  };
  let i = 0;
  for (const tag of findAttachmentTags(text, attachable)) {
    run += text.slice(from, tag.index);
    from = tag.index + tag.text.length;
    if (tag.kind === "sticker") { run += STICKER_PLACEHOLDER; continue; }
    addText();
    if (usable(tag.value)) {
      parts.push({ file: tag.value });
      files.push(i);
    }
    i++;
  }
  run += text.slice(from);
  addText();
  if (!hasText || files.length === 0 || parts.length > GROUP_MAX_PARTS) return null;
  return { parts, files };
}

/** A text run without the blank lines a tag left, keeping its first line's indentation when it starts a line. */
function keepIndent(run: string): string {
  const end = run.replace(/\s+$/, "");
  const blankLines = /^\s*\n/.exec(end);
  return blankLines ? end.slice(blankLines[0].length) : end.replace(/^[ \t]+/, "");
}

/** The run without its sticker tags (and lines that held only one), untrimmed. */
function withoutStickerLines(run: string): string {
  if (!run.includes(STICKER_PLACEHOLDER)) return run;
  return run
    .split("\n")
    .filter((line) => !(line.includes(STICKER_PLACEHOLDER) && line.replaceAll(STICKER_PLACEHOLDER, "").trim() === ""))
    .join("\n")
    .replaceAll(STICKER_PLACEHOLDER, "");
}

/** {@link groupParts} over a block's planned media pieces. */
function groupPlan(
  block: string,
  media: ReadonlyArray<{ path: string; segment: DeliverySegment }>,
  usable: (path: string) => boolean,
  attachable: AttachableCheck,
): { parts: GroupPart[]; media: Array<{ path: string; segment: DeliverySegment }> } | null {
  const plan = groupParts(block, usable, attachable);
  if (!plan) return null;
  return { parts: plan.parts, media: plan.files.map((i) => media[i]!) };
}

/** A failed send that provably put nothing out: undelivered, and no part of it sent (so what it carried may go again). */
export function provablyNoPartSent(err: unknown): boolean {
  return provablyUndelivered(err) && !((partsSent(err)?.sent ?? 0) > 0);
}

interface DeliveryPipelineDeps {
  queuePendingErrorNote(sessionKey: string, visibleError: string): void;
  /** Moves the session's `lastReplyAt` (SessionStore.noteReply). Absent: nothing keeps it. */
  noteReplyShown?(sessionKey: string, at: number): void;
}

export interface DeliverOptions {
  /** Thread the reply to this provider message id, if the channel supports it. */
  replyTo?: string;
  /**
   * Is `memory/private/` closed to the turn being delivered? A getter: a dm:
   * session's entitlement changes per turn. When true, a `MEDIA:` or iMessage
   * `STICKER:` path the turn may not read is dropped before the send: the
   * channel reading the file is a read the tool guard would have refused.
   * Same question as the guard ({@link isPrivateAttachmentPath}), symlinks
   * resolved. Undefined: nothing dropped.
   */
  blockPrivateMedia?: () => boolean;
  /** On a barred turn, must this path be dropped (`SessionAccess.isAttachmentBarred`)? Absent: the private-memory check alone. */
  attachmentBarred?: (path: string) => boolean;
  /** Each `MEDIA:` (and path `STICKER:`) once its send resolved, for the web view (Channel.mirrorMedia). Must not throw. */
  onMediaShipped?: (path: string) => void;
}

/**
 * {@link quoteBareTags} for one turn's text, judged as its block sender judges
 * a path: a path barred to the turn is never looked for, so the words do not
 * tell which private files exist. The answer for a text stands for the turn,
 * and holds for that text inside a longer one (the joined response), so the
 * record made after the sends reads as they did.
 */
export function tagQuoter(options: Pick<DeliverOptions, "blockPrivateMedia" | "attachmentBarred">): (text: string) => string {
  const attachable: AttachableCheck = (path) => {
    if (options.blockPrivateMedia?.() && (options.attachmentBarred ?? isPrivateAttachmentPath)(path)) return "unseen";
    return isExistingFile(path);
  };
  const answers = new Map<string, string>();
  return (text) => {
    let quoted = answers.get(text);
    if (quoted === undefined) {
      quoted = text;
      for (const [from, to] of answers) if (from !== to) quoted = quoted.replaceAll(from, () => to);
      answers.set(text, quoted = quoteBareTags(quoted, attachable));
    }
    return quoted;
  };
}

/** What a turn of `key` may attach, asked when each block goes out. */
export function attachmentBar(
  access: { isPrivateMemoryBarred(key: string): boolean; isAttachmentBarred(key: string, path: string): boolean },
  key: string,
): Required<Pick<DeliverOptions, "blockPrivateMedia" | "attachmentBarred">> {
  return { blockPrivateMedia: () => access.isPrivateMemoryBarred(key), attachmentBarred: (path) => access.isAttachmentBarred(key, path) };
}

/**
 * Ships a turn's blocks as each completes. One sender per turn: the one-shot
 * reply target has to survive until some block takes it.
 */
export interface BlockSender {
  /** Ship one completed block. Resolves when it has reached the channel,
   *  with a receipt when some piece was withheld rather than sent (see
   *  {@link DeliveryReceipt}). `saidAt`: see OutgoingMessage. */
  deliver(block: string, saidAt?: number): Promise<DeliveryReceipt | void>;
}

/**
 * The CLI's error line standing as a whole response (no blocks, so no typed
 * frame to read: LiveSessionManager's fallbacks). Its 429 lines put words
 * before the status ("API Error: Request rejected (429) · …", "API Error:
 * Server is temporarily limiting requests …"), and its plan-limit line names
 * any window ("You've hit your 5-hour limit · …").
 */
export function isAgentErrorResponse(response: string): boolean {
  const text = response.trim();
  return /^API Error: (?:\d+|Request rejected \(\d{3}\)|Server is temporarily limiting requests\b)/i.test(text)
    || isSafeguardError(text)
    || /^Failed to authenticate\.\s+API Error: \d+/i.test(text)
    || /^\{"type":"error"/.test(text)
    || isUsageLimitError(text);
}

/**
 * Outbound delivery, one completed content block at a time: no token deltas
 * (a flood of messages), no waiting for the turn (a reply before a long tool
 * call would sit). Newlines stay inside one message. Nothing here inspects the
 * words to decide whether they are a reply (renderBlock decided by type).
 */
export class DeliveryPipeline {
  constructor(private deps: DeliveryPipelineDeps) {}

  /**
   * A block this pipeline put on the web channel is on a client's screen, said at `at`. Told as it
   * happens, not with the turn's record: a client that reads the catalog mid-turn must find the time of
   * the last block it was shown. Never throws: the block is out, and the turn goes on.
   */
  replyShown(sessionKey: string, at: number): void {
    try { this.deps.noteReplyShown?.(sessionKey, at); } catch (err) { log.warn({ err, sessionKey }, "Could not note when a reply was shown"); }
  }

  /**
   * Deliver a whole response as one block, for responses that never had blocks
   * (LiveSessionManager's fabricated fallbacks, agent-error text). Silence and
   * errors are classified on the raw response, then trailing NO_REPLY is
   * stripped; callers with their own silent policy pass `isSilent`.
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

    // Trailing bare NO_REPLY lines ship nothing (housekeeping narration); a
    // mid-line mention still delivers.
    const { visible, hadTrailingNoReply } = stripTrailingNoReply(response);
    if (hadTrailingNoReply || isSilent(response) || !visible.trim()) {
      log.info("Silent reply (no message sent)");
      return;
    }

    return this.createBlockSender(replyChannel, replyChatId, options).deliver(visible);
  }

  /**
   * Open a sender for one turn; every completed block goes through it in
   * order. Attachments are extracted per block, so they land where the model
   * put them and a caption rides only its own block's media. One block is one
   * message (the next is not written yet).
   */
  createBlockSender(channel: Channel, chatId: string, options: DeliverOptions = {}): BlockSender {
    // Thread only the first shipped message of the turn, which is why the
    // sender is per turn. A step may decline to send, or a channel send without
    // threading (imsg stickers), so the target is offered to each send and
    // retired only once one confirms it took it.
    let pendingReplyTo = options.replyTo;
    const offerReplyTo = (): { replyTo?: string } => (pendingReplyTo ? { replyTo: pendingReplyTo } : {});
    /** `null`: nothing shipped; `threaded: false`: shipped unthreaded. Both keep the target pending. */
    const settleReplyTo = (result: SendResult | null | void): void => {
      if (result && result.threaded !== false) pendingReplyTo = undefined;
    };
    // The files this reply has sent, shared by its sends, so a file goes once
    // per turn whether a Shelf link or a MEDIA: tag sends it (channels/shelf-links.ts).
    const sentFiles = new ReplyFiles();
    /** channel.send returns nothing on the happy path; that counts as taken. */
    const send = async (message: OutgoingMessage): Promise<void> => {
      settleReplyTo(await channel.send(inReply(message, sentFiles)) ?? {});
    };

    return {
      deliver: async (block: string, saidAt?: number): Promise<DeliveryReceipt | void> => {
        const said = saidAt !== undefined ? { saidAt } : {};
        // Defence in depth: renderBlock already drops a bare-NO_REPLY block,
        // but callers that hand over raw text get the drop here too.
        if (endsWithTrailingNoReply(block)) return;

        // Resolved once per block, not once per path: the bar cannot change
        // part-way through one block's delivery, and blocks with no tag never
        // call the getter.
        const barred = hasAttachmentTag(block) && (options.blockPrivateMedia?.() ?? false);
        // Judged once per path: the verdict must not change between the steps below.
        const verdicts = new Map<string, boolean>();
        const isBarred = (path: string): boolean => {
          if (!barred) return false;
          let verdict = verdicts.get(path);
          if (verdict === undefined) verdicts.set(path, verdict = (options.attachmentBarred ?? isPrivateAttachmentPath)(path));
          return verdict;
        };
        // On a barred turn a path it may not read is a tag (withheld) whether
        // or not a file is there: going out as text only when missing would
        // tell the turn which private files exist.
        const attachable: AttachableCheck = barred ? (path) => (isBarred(path) ? "unseen" : isExistingFile(path)) : isExistingFile;
        const { cleanText, mediaPaths, stickerIds } = extractAttachments(block, attachable);
        if (mediaPaths.length === 0 && stickerIds.length === 0) {
          // No tags stripped, so no blank line to collapse: ship it verbatim.
          settleReplyTo(await deliverText(channel, chatId, block, { ...offerReplyTo(), sentFiles, ...said }));
          return;
        }

        const caption = cleanText.trim();
        // Outcome per independently deliverable piece, for the transcript
        // should anything fail. A path that no longer exists at this instant
        // is never attempted, silently, and so stays not-known-delivered.
        const { segments, captionSegment, media, stickers } = planSegments(block, caption, attachable);
        // The first failure, boxed so a rejection with `null` or `undefined`
        // still counts as one; surfaced once the rest of the block has had
        // its chance. Losing the picture must not also lose the text.
        let failure: { err: unknown } | undefined;
        /** A failed send may have spent the reply target; only a provable one cannot have. */
        const noteFailure = (err: unknown, definite: boolean): void => {
          failure ??= { err };
          if (!definite) pendingReplyTo = undefined;
        };
        // "pending": not yet on a send known to have failed, so it may still go
        // out. "unknown": it rode an ambiguous failure, so it is not re-sent
        // (provablyUndelivered) and is recorded as not known.
        let captionState: "pending" | "sent" | "unknown" = captionSegment ? "pending" : "sent";
        let captionOffered = false;
        const shipped = (path: string) => {
          try { options.onMediaShipped?.(path); } catch (err) { log.warn({ err, chatId }, "Could not file a delivered attachment for the web view"); }
        };
        /** The pieces refused by policy: reported in the receipt. */
        const withheldPaths: string[] = [];
        // A file an earlier block's Shelf link already sent is not sent again;
        // its tag stands delivered, as the file is in the chat.
        const sentForLink = new Set<string>();
        for (const { path, segment } of media) {
          if (isBarred(path) || !sentFiles.sentForLink(path)) continue;
          sentForLink.add(path);
          segment.delivered = true;
          shipped(path);
        }

        // Text and pictures as one grouped message where the channel can, only
        // with no reply target pending (a group cannot thread). A refusal proving
        // nothing went out falls through to separate sends; any other failure
        // may have delivered, so nothing is sent again.
        let grouped = false;
        const group = !pendingReplyTo && channel.sendGroup && channel.canSendGroup?.(chatId)
          ? groupPlan(block, media, (path) => !isBarred(path) && !sentForLink.has(path) && existsSync(path), attachable)
          : null;
        if (group) {
          try {
            await channel.sendGroup!(inReply({ chatId, parts: group.parts }, sentFiles));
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
                withheldPaths.push(path);
              }
            }
          }
        }
        for (const { path, segment } of grouped ? [] : media) {
          // Like a missing file: never attempted, recorded as unsent; the
          // caption falls through to `deliverText`.
          if (isBarred(path)) {
            log.warn({ chatId, path }, "Dropped an attachment the turn may not read (under memory/private/, or outside what this group may read)");
            withheldPaths.push(path);
            continue;
          }
          if (sentForLink.has(path) || !existsSync(path)) continue;
          // The caption rides the first readable picture, once.
          const carriesCaption = captionState === "pending" && !captionOffered;
          if (carriesCaption) captionOffered = true;
          try {
            await send({ chatId, photo: path, text: carriesCaption ? caption : "", ...offerReplyTo(), ...said });
            // Only on a resolved send: the file may vanish after existsSync.
            segment.delivered = true;
            shipped(path);
            if (carriesCaption) {
              captionSegment!.delivered = true;
              captionState = "sent";
            }
          } catch (raw) {
            // PartialSendError: the picture landed, only the caption is in doubt.
            const partial = raw instanceof PartialSendError ? raw : null;
            const err = partial ? partial.failure : raw;
            if (partial?.shipped.photo) { segment.delivered = true; shipped(path); }
            // A definite failure still may not free a caption sent as several
            // parts, some already landed: then it is "unknown", never re-sent.
            const definite = provablyNoPartSent(err);
            // A picture that shipped may have taken the reply target, whatever
            // became of its caption, so a partial send always retires it.
            noteFailure(raw, definite && partial === null);
            if (carriesCaption && definite) {
              // Nothing of the caption went out: it is still free. It rides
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
            settleReplyTo(await deliverText(channel, chatId, cleanText, { ...offerReplyTo(), sentFiles, ...said }));
            if (captionSegment) captionSegment.delivered = true;
          } catch (err) {
            noteFailure(err, provablyUndelivered(err));
            log.warn({ err, chatId }, "Caption send failed; delivering the rest of the block");
          }
        }
        for (const { id, segment } of stickers) {
          // A sticker value is a file path on iMessage: the same read as MEDIA:,
          // the same check, dropped and recorded as not delivered.
          if (isBarred(id)) {
            log.warn({ chatId, sticker: id }, "Dropped a sticker the turn may not read (under memory/private/, or outside what this group may read)");
            withheldPaths.push(id);
            continue;
          }
          try {
            await send({ chatId, text: "", sticker: id, ...offerReplyTo(), ...said });
            segment.delivered = true;
            if (/^[/~]/.test(id)) shipped(id);
          } catch (err) {
            noteFailure(err, provablyUndelivered(err));
            log.warn({ err, sticker: id, chatId }, "Sticker send failed; delivering the rest of the block");
          }
        }
        // Surfaced only while something is not known to have shipped: the
        // caller marks exactly those pieces (failedDeliveryEntry). A failure
        // the block fully recovered from is a warn line.
        if (failure && segments.some((s) => !s.delivered)) {
          throw new PartialDeliveryError(failure.err, segments, withheldPaths.length > 0, withheldPaths);
        }
        // A policy refusal is not a failure (nothing to retry), but it is a
        // piece the reader did not get, and the model has to be told.
        if (withheldPaths.length > 0) return { segments, withheld: withheldPaths };
      },
    };
  }
}
