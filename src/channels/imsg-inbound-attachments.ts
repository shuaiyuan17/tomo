import { readFile, rm, stat, unlink } from "node:fs/promises";
import { basename } from "node:path";
import type { IncomingMessage, MessageHandler, ImageAttachment, DocumentAttachment } from "./types.js";
import { formatImageMarker, formatStickerMarker, MAX_IMAGE_BYTES } from "./imageStore.js";
import { formatDocumentMarker, isSupportedDocumentMime, MAX_DOCUMENT_BYTES } from "./documentStore.js";
import { buildDocumentAttachment, buildImageAttachment } from "./attachments.js";
import {
  FALLBACK_MIME,
  formatFileMarker,
  sanitizeAttachmentFilename,
  type SavedFileNotice,
} from "./fileStore.js";
import { DEFAULT_STORAGE_POLICY, SMALL_FILE_BYTES, storeLocalFile, type CloneFile, type InboundStoragePolicy } from "./inbound-storage.js";
import { log } from "../logger.js";
import { isAudioAttachment } from "../voice/inbound.js";
import {
  ChatDbAttachmentLookup,
  expandChatDbPath,
  TRANSFER_STATE_COMPLETE,
  TRANSFER_STATE_FAILED,
  type AttachmentLookup,
  type AttachmentRow,
} from "./imsg-attachment-lookup.js";
import { convertHeicImage, heicHasAlpha, looksLikeHeic, SIPS_TIMEOUT_MS, type HeicTargetFormat } from "./heic.js";
import type { ImsgChannelConfig } from "./imsg-channel-config.js";
import { DEFAULT_CHAT_DB_PATH } from "./imsg-rpc.js";
import { truncate } from "../truncate.js";
import { sleep } from "../sleep.js";

/** Per message: conversions run one after another, so the per-`sips` deadline alone would let ten HEICs stall the inbound FIFO ten times over. */
const MESSAGE_CONVERSION_BUDGET_MS = 60_000;

/**
 * chat.db can show a message row minutes before its attachment file lands
 * (`missing: true`). The in-order FIFO cannot wait that long, so the message
 * goes at once with a "still downloading" marker and the files are re-checked
 * in the background; what lands follows as a separate inbound message.
 */
const DEFERRED_ATTACHMENT_POLL_INTERVAL_MS = 5_000;
const DEFERRED_ATTACHMENT_TIMEOUT_MS = 180_000;
/** With a file among them (a long video downloads for minutes); giving up is told to the agent, which was promised a follow-up. */
const DEFERRED_FILE_TIMEOUT_MS = 20 * 60_000;
/** Past it a handler counts as not-accepted for this poll and is retried next; a call still running is never repeated. */
const DEFERRED_FOLLOWUP_DISPATCH_TIMEOUT_MS = 30_000;
/** Longest shutdown waits for a deferred-attachment re-check already running. */
const DEFERRED_CHECK_STOP_WAIT_MS = 10_000;
/** Bound on remembered finished deferred-attachment watches (replay dedupe). */
const DEFERRED_ATTACHMENT_DONE_MEMORY = 256;
/** Past it a message gets the plain marker with no follow-up promised: a flood must not grow timers without bound. */
const MAX_DEFERRED_ATTACHMENT_WATCHES = 32;

/**
 * chat.db's synthetic link-preview rows: every URL sent gets a companion
 * `attachment` row with a rich-link plist, which must not become a notice.
 * A missing MIME is no test (`.jsonl` and the like have none). Both the
 * `.pluginPayloadAttachment` name and its dynamic UTI (a stable encoding, not
 * per machine) are checked, since either alone is one rename from failing
 * open. Missing this is the safe direction: a stray notice line, not a lost file.
 */
const PLUGIN_PAYLOAD_SUFFIX = ".pluginpayloadattachment";
const PLUGIN_PAYLOAD_UTI = "dyn.age81a5dzq7y066dbtf0g82peqf4hk2pdrb00n5xy";

function isPluginPayloadAttachment(att: Record<string, unknown>): boolean {
  const uti = typeof att.uti === "string" ? att.uti.toLowerCase() : "";
  if (uti === PLUGIN_PAYLOAD_UTI) return true;
  for (const key of ["transfer_name", "filename", "original_path", "path"] as const) {
    const value = att[key];
    if (typeof value === "string" && value.toLowerCase().endsWith(PLUGIN_PAYLOAD_SUFFIX)) return true;
  }
  return false;
}

/** `remaining` shrinks as files land; the watch ends when it is empty or the deadline passes. */
interface DeferredAttachment {
  att: Record<string, unknown>;
  /** Position in the message's attachment list. */
  index: number;
  /** Size seen at the previous poll (size-stability fallback). */
  lastSize: number | null;
}

/** Tracked per handler: one that accepted is never handed it again, one still running is not called a second time. */
interface DeferredFollowUp {
  atts: Array<Record<string, unknown>>;
  /** Files already in the store, which only this message names. */
  files: readonly SavedFileNotice[];
  message: IncomingMessage;
  acceptedBy: Set<MessageHandler>;
  inFlight: Map<MessageHandler, Promise<boolean>>;
  /** The queued FIFO link delivering it, while one is outstanding. */
  queued: Promise<void> | null;
}

interface DeferredAttachmentWatch {
  key: string;
  messageId: string;
  chatGuid: string;
  /** Every attachment on the original message, in imsg's order. */
  entries: DeferredAttachment[];
  /** The subset of `entries` still waiting for its file. */
  remaining: DeferredAttachment[];
  /** Loaded, not yet accepted by every handler; delivered in order. */
  undelivered: DeferredFollowUp[];
  /** Routing fields copied from the original message (sender, chat, group/mention state). */
  origin: Pick<IncomingMessage, "id" | "chatId" | "senderName" | "senderId" | "isGroup" | "isMentioned" | "chatTitle">;
  /** Short quote of the original text so the agent can tie the follow-up back to it. */
  excerpt: string;
  /** Next re-check. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Overall give-up, independent of any re-check that may be stuck awaiting. */
  deadlineTimer: ReturnType<typeof setTimeout> | null;
}

/** How long an audio attachment that has not landed yet is waited for (see storeFileAttachment). */
const AUDIO_ARRIVAL_WAIT_MS = 5_000;
const AUDIO_ARRIVAL_POLL_MS = 250;

/**
 * Messages can put a small preview at the final path before the full file
 * lands, so a file short of imsg's declared size is deferred to the watch
 * (whose own test is transfer_state, else a size held across polls). A
 * converted file or one with no declared size is exempt.
 */
function shortOfDeclaredSize(onDisk: { att: Record<string, unknown>; path: string; size: number }): boolean {
  if (typeof onDisk.att.converted_path === "string" && onDisk.path === onDisk.att.converted_path) return false;
  const declared = onDisk.att.total_bytes ?? onDisk.att.byte_size;
  return typeof declared === "number" && declared > 0 && onDisk.size < declared;
}

/** `waiting`: incomplete or too big to copy while the chat waits; the watch may still get it, else `notice` says so. */
interface FileOutcome { notice: SavedFileNotice; waiting: boolean }

/** What {@link ImsgAttachmentIntake} needs from the channel that owns it. */
export interface ImsgAttachmentIntakeDeps {
  /** The channel's message handlers (the live array; follow-ups go to each). */
  readonly handlers: readonly MessageHandler[];
  /** True once ingestion has closed. */
  isStopping(): boolean;
  /** Append a link to the channel's watch FIFO (see ImsgRpcClient). */
  appendToWatchChain(build: (tail: Promise<void>) => Promise<void>): Promise<void>;
}

/** A message's attachments once loaded (`ImsgAttachmentIntake.loadAttachments`). */
export interface LoadedAttachments {
  images: ImageAttachment[];
  documents: DocumentAttachment[];
  files: SavedFileNotice[];
  /** Attachments that are not on disk yet (still downloading). A file among them also has its notice in `waitingFiles`. */
  deferred: Array<Record<string, unknown>>;
  /** What to say about each deferred file when nothing will follow up on it (see {@link waitingNotices}). */
  waitingFiles: SavedFileNotice[];
  /** Image/document attachments whose read/store threw. */
  failed: Array<Record<string, unknown>>;
  /** Image/document attachments too large to load. Each has a notice in `files`. */
  oversized: Array<Record<string, unknown>>;
}

/** An attachment found on disk: which of its paths, its size, and whether the file is empty. */
type OnDiskAttachment = { att: Record<string, unknown>; path: string; size: number; empty: boolean };

/** What one loadAttachments call shares across its attachments (`conversionDeadline`: see MESSAGE_CONVERSION_BUDGET_MS). */
interface LoadPass { chatGuid: string; conversionDeadline: number; options: { recheck?: boolean; isGroup?: boolean; cancelled?: () => boolean } }

/** Where an image or document on disk goes: deferred to the watch, failed, filed as too large, or loaded. */
type OnDiskOutcome = { kind: "deferred" | "failed" } | { kind: "oversized"; notice: SavedFileNotice }
  | { kind: "image"; image: ImageAttachment } | { kind: "document"; document: DocumentAttachment };

/** Inbound attachment loading (HEIC conversion, the file store) and the watch for attachments that land after their message. */
export class ImsgAttachmentIntake {
  private readonly imageStoreBaseDir: string | undefined;
  private readonly fileStoreBaseDir: string | undefined;
  private readonly convertHeicFn: (srcPath: string, format: HeicTargetFormat, timeoutMs?: number) => Promise<string | null>;
  private readonly conversionBudgetMs: number;
  private readonly deferredAttachmentPollIntervalMs: number;
  private readonly deferredAttachmentTimeoutMs: number;
  private readonly deferredFileTimeoutMs: number;
  private readonly storagePolicy: InboundStoragePolicy;
  private readonly cloneFileFn: CloneFile | undefined;
  private readonly maxDeferredAttachmentWatches: number;
  private readonly deferredFollowUpDispatchTimeoutMs: number;
  private readonly deferredCheckStopWaitMs: number;
  readonly attachmentLookup: AttachmentLookup;
  /** Active deferred-attachment watches, keyed by message GUID (or rowid). */
  private deferredWatches = new Map<string, DeferredAttachmentWatch>();
  /** Keys of finished watches (bounded), so a re-seen message never re-arms one. */
  private deferredWatchesDone = new Set<string>();
  /** Deferred-attachment checks currently running (awaited on shutdown). */
  private deferredChecksInFlight = new Set<Promise<void>>();
  /** The one bounded shutdown wait for in-flight checks (shared by quiesce and teardown). */
  private deferredSettle: Promise<void> | null = null;
  private readonly probeHeicAlphaFn: (srcPath: string, timeoutMs?: number) => Promise<boolean | null>;
  private readonly audioArrivalWaitMs: number;

  constructor(config: ImsgChannelConfig, private readonly deps: ImsgAttachmentIntakeDeps) {
    this.imageStoreBaseDir = config.imageStoreBaseDir;
    // No image-store fallback: undefined takes the `storage-disabled` notice, so the agent still hears a file arrived.
    this.fileStoreBaseDir = config.fileStoreBaseDir;
    this.convertHeicFn = config.convertHeic ?? convertHeicImage;
    this.conversionBudgetMs = config.conversionBudgetMs ?? MESSAGE_CONVERSION_BUDGET_MS;
    this.deferredAttachmentPollIntervalMs = config.deferredAttachmentPollIntervalMs ?? DEFERRED_ATTACHMENT_POLL_INTERVAL_MS;
    this.deferredAttachmentTimeoutMs = config.deferredAttachmentTimeoutMs ?? DEFERRED_ATTACHMENT_TIMEOUT_MS;
    this.deferredFileTimeoutMs = config.deferredFileTimeoutMs ?? DEFERRED_FILE_TIMEOUT_MS;
    this.storagePolicy = config.storagePolicy ?? DEFAULT_STORAGE_POLICY;
    this.cloneFileFn = config.cloneFile;
    this.maxDeferredAttachmentWatches = config.maxDeferredAttachmentWatches ?? MAX_DEFERRED_ATTACHMENT_WATCHES;
    this.deferredFollowUpDispatchTimeoutMs = config.deferredFollowUpDispatchTimeoutMs ?? DEFERRED_FOLLOWUP_DISPATCH_TIMEOUT_MS;
    this.deferredCheckStopWaitMs = config.deferredCheckStopWaitMs ?? DEFERRED_CHECK_STOP_WAIT_MS;
    this.attachmentLookup = config.attachmentLookup ?? new ChatDbAttachmentLookup(config.dbPath ?? DEFAULT_CHAT_DB_PATH);
    this.probeHeicAlphaFn = config.probeHeicAlpha ?? heicHasAlpha;
    this.audioArrivalWaitMs = config.audioArrivalWaitMs ?? AUDIO_ARRIVAL_WAIT_MS;
  }

  /** `rawAttachments` excludes what was too large to load (those have a file notice). */
  attachmentMarkers(
    rawAttachments: Array<Record<string, unknown>>,
    images: ImageAttachment[],
    documents: DocumentAttachment[],
    deferred: Array<Record<string, unknown>>,
  ): { stickerMarker: string; imageMarker: string; docMarker: string } {
    // Stickers counted apart: "an image" buries the expressive act.
    const isImageAtt = (a: Record<string, unknown>) => this.attachmentMime(a).startsWith("image/");
    const isStickerAtt = (a: Record<string, unknown>) => isImageAtt(a) && a.is_sticker === true;
    const isPlainImageAtt = (a: Record<string, unknown>) => isImageAtt(a) && a.is_sticker !== true;
    const isDocAtt = (a: Record<string, unknown>) => isSupportedDocumentMime(this.attachmentMime(a));
    const intendedStickerCount = rawAttachments.filter(isStickerAtt).length;
    const intendedImageCount = rawAttachments.filter(isPlainImageAtt).length;
    const intendedDocumentCount = rawAttachments.filter(isDocAtt).length;

    const imageSavedPaths = images.filter((i) => !i.isSticker).map((i) => i.savedPath).filter((p): p is string => Boolean(p));
    const stickerSavedPaths = images.filter((i) => i.isSticker).map((i) => i.savedPath).filter((p): p is string => Boolean(p));
    const docSavedPaths = documents.map((d) => d.savedPath).filter((p): p is string => Boolean(p));
    // The same partition as the counts above, so the note never claims more unconverted than were sent.
    const unconvertedImages = images.filter((i) => !i.isSticker && i.conversionFailed).length;
    const unconvertedStickers = images.filter((i) => i.isSticker && i.conversionFailed).length;
    return {
      stickerMarker: formatStickerMarker(intendedStickerCount, stickerSavedPaths, unconvertedStickers, deferred.filter(isStickerAtt).length),
      imageMarker: formatImageMarker(intendedImageCount, imageSavedPaths, unconvertedImages, deferred.filter(isPlainImageAtt).length),
      docMarker: formatDocumentMarker(intendedDocumentCount, docSavedPaths, deferred.filter(isDocAtt).length),
    };
  }

  // --- Deferred (still-downloading) attachments ---

  /**
   * `arm` once the row is committed; `active`: a watch already runs (re-seen
   * row), so the marker may promise a follow-up; `skip`: none will come
   * (stopping, watch finished, cap reached).
   */
  planDeferredAttachmentWatch(key: string, count: number): "arm" | "active" | "skip" {
    if (this.deps.isStopping()) return "skip";
    if (this.deferredWatches.has(key)) return "active";
    if (this.deferredWatchesDone.has(key)) return "skip";
    if (this.deferredWatches.size >= this.maxDeferredAttachmentWatches) {
      log.warn(
        { messageId: key, count, active: this.deferredWatches.size, max: this.maxDeferredAttachmentWatches },
        "Too many imsg messages with attachments still downloading; not watching this one — its missing attachments will not be delivered",
      );
      return "skip";
    }
    return "arm";
  }

  startDeferredAttachmentWatch(
    key: string,
    deferred: Array<Record<string, unknown>>,
    rawAttachments: Array<Record<string, unknown>>,
    original: IncomingMessage,
    originalText: string,
  ): void {
    // Rows are serialized on the FIFO, so only shutdown can have changed since planning.
    if (this.deps.isStopping()) return;
    const trimmed = originalText.trim().replace(/\s+/g, " ");
    const entries: DeferredAttachment[] = rawAttachments.map((att, index) => ({ att, index, lastSize: null }));
    const watch: DeferredAttachmentWatch = {
      key,
      messageId: original.id,
      chatGuid: original.chatId,
      entries,
      remaining: entries.filter((e) => deferred.includes(e.att)),
      undelivered: [],
      origin: {
        id: original.id,
        chatId: original.chatId,
        senderName: original.senderName,
        senderId: original.senderId,
        isGroup: original.isGroup,
        isMentioned: original.isMentioned,
        chatTitle: original.chatTitle,
      },
      excerpt: truncate(trimmed, 80),
      timer: null,
      deadlineTimer: null,
    };
    this.deferredWatches.set(key, watch);
    const timeoutMs = watch.remaining.some((e) => this.isKeptByPath(e.att))
      ? Math.max(this.deferredFileTimeoutMs, this.deferredAttachmentTimeoutMs) : this.deferredAttachmentTimeoutMs;
    log.info(
      {
        messageId: original.id,
        chatGuid: original.chatId,
        count: deferred.length,
        pollMs: this.deferredAttachmentPollIntervalMs,
        timeoutMs,
      },
      "imsg attachment(s) not on disk yet (still downloading); delivered the message now, will re-check in the background",
    );
    const pathless = deferred.filter((att) => !this.hasAttachmentPath(att)).length;
    if (pathless > 0) {
      log.warn(
        { messageId: original.id, count: pathless },
        "Deferred imsg attachment has no local path; re-querying chat.db for it on every re-check",
      );
    }
    // The give-up runs on its own timer, so a re-check stuck in an await
    // (a hung handler, a slow conversion) cannot postpone it.
    watch.deadlineTimer = setTimeout(() => this.giveUpDeferredWatch(watch, timeoutMs), timeoutMs);
    watch.deadlineTimer.unref?.();
    this.scheduleDeferredCheck(watch);
  }

  private isLiveWatch(watch: DeferredAttachmentWatch): boolean {
    return !this.deps.isStopping() && this.deferredWatches.get(watch.key) === watch;
  }

  private scheduleDeferredCheck(watch: DeferredAttachmentWatch): void {
    watch.timer = setTimeout(() => {
      watch.timer = null;
    // Off the FIFO, concurrent with new rows; only the follow-up dispatch is
    // queued on it. Tracked so shutdown waits for it.
      const check = this.checkDeferredAttachments(watch).catch((err) => {
        log.error({ err, messageId: watch.messageId }, "Error re-checking deferred imsg attachments");
        this.finishDeferredWatch(watch);
      });
      this.deferredChecksInFlight.add(check);
      void check.finally(() => this.deferredChecksInFlight.delete(check));
    }, this.deferredAttachmentPollIntervalMs);
    watch.timer.unref?.();
  }

  /** Resolve true when `p` settles within `ms`, false when the deadline wins. */
  private async withDeadline(p: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([p.then(() => true, () => true), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Bounded; called from quiesce() and teardown(), but waits (and warns) once per stop. */
  settleDeferredChecks(): Promise<void> {
    this.deferredSettle ??= this.settleDeferredChecksOnce();
    return this.deferredSettle;
  }

  private async settleDeferredChecksOnce(): Promise<void> {
    if (this.deferredChecksInFlight.size === 0) return;
    const settled = await this.withDeadline(
      (async () => {
        while (this.deferredChecksInFlight.size > 0) await Promise.allSettled([...this.deferredChecksInFlight]);
      })(),
      this.deferredCheckStopWaitMs,
    );
    if (!settled) {
      log.warn(
        { inFlight: this.deferredChecksInFlight.size, waitedMs: this.deferredCheckStopWaitMs },
        "Deferred imsg attachment re-check still running at shutdown; not waiting for it any longer",
      );
    }
  }

  /**
   * One-to-one, with no attachment id to join on: by chat.db path first, then
   * path-less ones by transfer name and ordinal (rows in ROWID order, imsg's
   * order), then by position when counts match. Each row is consumed once, so
   * two same-named attachments never read one row.
   */
  private bindAttachmentRows(watch: DeferredAttachmentWatch, rows: AttachmentRow[]): Map<DeferredAttachment, AttachmentRow> {
    const bound = new Map<DeferredAttachment, AttachmentRow>();
    const used = new Set<AttachmentRow>();
    for (const entry of watch.entries) {
      const paths = this.chatDbPathsOf(entry.att);
      if (paths.length === 0) continue;
      const row = rows.find((r) => !used.has(r) && r.path !== "" && paths.includes(r.path));
      if (row) {
        bound.set(entry, row);
        used.add(row);
      }
    }
    for (const entry of watch.entries) {
      if (bound.has(entry) || this.attachmentPath(entry.att)) continue;
      const name = typeof entry.att.transfer_name === "string" ? entry.att.transfer_name : "";
      if (!name) continue;
      const row = rows.find((r) => !used.has(r) && r.transferName === name);
      if (row) {
        bound.set(entry, row);
        used.add(row);
      }
    }
    if (rows.length === watch.entries.length) {
      for (const entry of watch.entries) {
        if (bound.has(entry) || this.attachmentPath(entry.att)) continue;
        const row = rows[entry.index];
        if (row && !used.has(row)) {
          bound.set(entry, row);
          used.add(row);
        }
      }
    }
    return bound;
  }

  /** imsg's `filename` (chat.db's column verbatim) and the original path; not imsg's converted cache. */
  private chatDbPathsOf(att: Record<string, unknown>): string[] {
    const out: string[] = [];
    if (typeof att.filename === "string" && att.filename.includes("/")) out.push(expandChatDbPath(att.filename));
    if (typeof att.original_path === "string" && att.original_path) out.push(att.original_path);
    if (typeof att.path === "string" && att.path) out.push(att.path);
    return out;
  }

  private async checkDeferredAttachments(watch: DeferredAttachmentWatch): Promise<void> {
    if (!this.isLiveWatch(watch)) return;

    const sorted = await this.sortPending(watch);
    if (!sorted || !this.isLiveWatch(watch)) return;
    const { ready, transferFailed } = sorted;

    if (transferFailed.length > 0) {
      watch.remaining = watch.remaining.filter((p) => !transferFailed.includes(p));
      log.warn(
        { messageId: watch.messageId, chatGuid: watch.chatGuid, count: transferFailed.length },
        "imsg attachment transfer failed (chat.db transfer_state); no longer waiting for it",
      );
      this.tellFilesLost(watch, transferFailed);
    }

    if (ready.length > 0) {
      const readyAtts = ready.map((p) => p.att);
      const { images, documents, files, deferred, failed, oversized } = await this.loadAttachments(readyAtts, watch.chatGuid, {
        recheck: true, isGroup: watch.origin.isGroup === true, cancelled: () => !this.isLiveWatch(watch),
      });
      if (!this.isLiveWatch(watch)) {
        // Given up (and said so) while this was copying: nobody will ever name these.
        for (const file of files) if (file.savedPath) await rm(file.savedPath, { force: true }).catch(() => undefined);
        return;
      }
      // Anything that vanished again or failed to read stays pending (and is
      // retried at the next poll) until the deadline, never counted as done.
      const retry = new Set([...deferred, ...failed]);
      const arrived = readyAtts.filter((att) => !retry.has(att));
      watch.remaining = watch.remaining.filter((p) => !arrived.includes(p.att));
      if (arrived.length > 0) watch.undelivered.push(this.buildFollowUp(watch, arrived, { images, documents, files, oversized }));
    }

    // Deliver in order. One not fully accepted stays queued (and blocks the
    // ones after it, preserving order) for the next poll.
    for (let next = watch.undelivered[0]; next !== undefined; next = watch.undelivered[0]) {
      if (!this.isLiveWatch(watch)) return;
      if (!await this.deliverFollowUp(watch, next)) break;
      watch.undelivered.shift();
    }
    if (!this.isLiveWatch(watch)) return;

    if (watch.remaining.length === 0 && watch.undelivered.length === 0) {
      log.info({ messageId: watch.messageId, chatGuid: watch.chatGuid }, "Deferred imsg attachment watch finished");
      this.finishDeferredWatch(watch);
      return;
    }
    this.scheduleDeferredCheck(watch);
  }

  /**
   * Which pending attachments are ready and which failed in transfer. Done when
   * chat.db's transfer_state says so and the file is non-empty; without a
   * usable row, a non-zero size held across two polls (weaker: a paused write
   * holds its size too). Null when Tomo began stopping mid-check.
   */
  private async sortPending(watch: DeferredAttachmentWatch): Promise<{ ready: DeferredAttachment[]; transferFailed: DeferredAttachment[] } | null> {
    const bound = this.bindAttachmentRows(watch, this.attachmentLookup.attachmentsForMessage(watch.messageId));
    const ready: DeferredAttachment[] = [];
    const transferFailed: DeferredAttachment[] = [];
    for (const pending of watch.remaining) {
      // A stop mid-check must not keep probing the disk or chat.db.
      if (this.deps.isStopping()) return null;
      const row = bound.get(pending);
      if (row?.path && !this.hasAttachmentPath(pending.att)) {
        log.info({ messageId: watch.messageId, path: row.path }, "Deferred imsg attachment path resolved from chat.db");
        pending.att = { ...pending.att, original_path: row.path };
      }
      const onDisk = await this.resolveOnDiskAttachment(pending.att);
      const size = onDisk && !onDisk.empty ? onDisk.size : null;
      const verdict = this.pendingVerdict(pending, onDisk, size, row?.transferState ?? null);
      if (verdict === "failed") transferFailed.push(pending);
      else if (verdict === "ready") ready.push(pending);
      pending.lastSize = size;
    }
    return { ready, transferFailed };
  }

  /** One pending attachment by chat.db's transfer state when there is one, else by its size held across two polls. */
  private pendingVerdict(pending: DeferredAttachment, onDisk: OnDiskAttachment | null, size: number | null, state: number | null): "ready" | "failed" | "waiting" {
    if (state !== null) {
      if (state === TRANSFER_STATE_FAILED) return "failed";
      // Complete and empty: an empty file, if a file is what was sent.
      return state === TRANSFER_STATE_COMPLETE && (size !== null || (onDisk && this.isFileAttachment(pending.att) && !shortOfDeclaredSize(onDisk))) ? "ready" : "waiting";
    }
    if (size === null || size !== pending.lastSize) return "waiting";
    // A paused video or PDF holds its size and looks whole: without chat.db's word, short of declared is not taken.
    return this.attachmentMime(pending.att).startsWith("image/") || !onDisk || !shortOfDeclaredSize(onDisk) ? "ready" : "waiting";
  }

  private giveUpDeferredWatch(watch: DeferredAttachmentWatch, timeoutMs: number): void {
    watch.deadlineTimer = null;
    if (this.deferredWatches.get(watch.key) !== watch) return;
    // Accepted by every handler: delivered, no warning. One still inside a
    // handler is reported apart from those never handed over.
    const unaccepted = watch.undelivered.filter((f) => !this.deps.handlers.every((h) => f.acceptedBy.has(h)));
    const handOffPending = unaccepted.filter((f) => f.inFlight.size > 0).reduce((n, f) => n + f.atts.length, 0);
    const undelivered = unaccepted.filter((f) => f.inFlight.size === 0).reduce((n, f) => n + f.atts.length, 0);
    if (watch.remaining.length === 0 && unaccepted.length === 0) {
      log.info({ messageId: watch.messageId }, "Deferred imsg attachment watch reached its deadline after delivery completed");
      this.finishDeferredWatch(watch);
      return;
    }
    log.warn(
      {
        messageId: watch.messageId,
        chatGuid: watch.chatGuid,
        count: watch.remaining.length + undelivered + handOffPending,
        neverArrived: watch.remaining.length,
        undelivered,
        handOffPending,
        timeoutMs,
      },
      "imsg attachment(s) never finished downloading or could not be delivered; giving up — the agent was told they were still downloading and will not receive them",
    );
    const lost = watch.remaining;
    this.finishDeferredWatch(watch);
    // Stored files whose follow-up never reached a handler: they are on disk
    // under a name nobody has been told, so it gets one last, unwatched try.
    for (const followUp of unaccepted) {
      if (followUp.inFlight.size === 0 && followUp.files.some((f) => f.savedPath)) {
        this.sendOnce(watch, followUp.message, this.deps.handlers.filter((h) => !followUp.acceptedBy.has(h)));
      }
    }
    this.tellFilesLost(watch, lost);
  }

  /** Files only: an image or PDF small enough for the model is only logged. */
  private tellFilesLost(watch: DeferredAttachmentWatch, lost: readonly DeferredAttachment[]): void {
    const files = lost.filter((e) => this.isKeptByPath(e.att));
    if (files.length === 0 || this.deps.isStopping()) return;
    const notices = files.map((e) => this.fileNotice(e.att, "source-missing"));
    const quote = watch.excerpt ? ` ("${watch.excerpt}")` : "";
    // The path is Messages' own, so it is only of use where the agent may read it.
    const later = watch.origin.isGroup ? "" : " Messages may still finish it: look for its name under ~/Library/Messages/Attachments on this Mac.";
    const message: IncomingMessage = {
      ...watch.origin,
      inboxKey: `attachments-lost:${files.map((e) => e.index).join(",")}`,
      text: `[Attachments from an earlier message${quote} did not finish downloading; no longer waiting.${later} Otherwise ask the sender to send it again.] ${formatFileMarker(notices)}`,
      timestamp: Date.now(),
    };
    this.sendOnce(watch, message, this.deps.handlers);
  }

  /** One attempt, queued on the inbound FIFO like any follow-up, for a watch that is over. */
  private sendOnce(watch: DeferredAttachmentWatch, message: IncomingMessage, handlers: readonly MessageHandler[]): void {
    if (this.deps.isStopping()) return;
    const sent = this.deps.appendToWatchChain((tail) => tail.then(async () => {
      if (this.deps.isStopping()) return;
      const calls = handlers.map((handler) => Promise.resolve().then(() => handler(message))
        .catch((err) => { log.error({ err, messageId: watch.messageId }, "Could not tell the agent how an attachment ended up"); }));
      await this.withDeadline(Promise.all(calls), this.deferredFollowUpDispatchTimeoutMs);
    }));
    this.deferredChecksInFlight.add(sent);
    void sent.finally(() => this.deferredChecksInFlight.delete(sent));
  }

  /** Routed exactly like the original, under its id, so a reply or tapback lands on the message the photos belong to. */
  private buildFollowUp(
    watch: DeferredAttachmentWatch,
    atts: Array<Record<string, unknown>>,
    { images, documents, files, oversized }: {
      images: ImageAttachment[];
      documents: DocumentAttachment[];
      files: SavedFileNotice[];
      oversized: Array<Record<string, unknown>>;
    },
  ): DeferredFollowUp {
    const { stickerMarker, imageMarker, docMarker } = this.attachmentMarkers(atts.filter((a) => !oversized.includes(a)), images, documents, []);
    const quote = watch.excerpt ? ` ("${watch.excerpt}")` : "";
    const header = `[Attachments from an earlier message${quote} finished downloading]`;
    const text = [header, stickerMarker, imageMarker, docMarker, formatFileMarker(files)].filter(Boolean).join(" ");
    // Same GUID as the original, so the inbox key says which attachments this follow-up carries.
    const indices = watch.entries.filter((e) => atts.includes(e.att)).map((e) => e.index);
    return {
      atts,
      files,
      message: {
        ...watch.origin,
        inboxKey: `attachments:${indices.join(",")}`,
        text,
        images: images.length > 0 ? images : undefined,
        documents: documents.length > 0 ? documents : undefined,
        timestamp: Date.now(),
      },
      acceptedBy: new Set(),
      inFlight: new Map(),
      queued: null,
    };
  }

  /**
   * Queued on the FIFO and bounded at every step, so a hung handler costs one
   * poll. Retried per handler, unlike a row: re-running the whole dispatch would
   * hand a handler that accepted a duplicate. True once every handler accepted.
   */
  private async deliverFollowUp(watch: DeferredAttachmentWatch, followUp: DeferredFollowUp): Promise<boolean> {
    if (!followUp.queued) {
      const link: Promise<void> = this.deps.appendToWatchChain((tail) => tail
        .then(() => this.runFollowUpHandlers(watch, followUp))
        .catch((err) => { log.error({ err, messageId: watch.messageId }, "Failed to deliver deferred imsg attachments"); })
        .finally(() => { if (followUp.queued === link) followUp.queued = null; }));
      followUp.queued = link;
    }
    await this.withDeadline(followUp.queued, this.deferredFollowUpDispatchTimeoutMs);
    const done = this.deps.handlers.every((h) => followUp.acceptedBy.has(h));
    if (done) {
      log.info(
        { messageId: watch.messageId, chatGuid: watch.chatGuid, count: followUp.atts.length, stillPending: watch.remaining.length },
        "Delivered deferred imsg attachment(s) as a follow-up message",
      );
    } else {
      log.warn(
        { messageId: watch.messageId, count: followUp.atts.length, accepted: followUp.acceptedBy.size, handlers: this.deps.handlers.length },
        "Deferred imsg attachment follow-up not accepted by every handler; will retry until the watch times out",
      );
    }
    return done;
  }

  private async runFollowUpHandlers(watch: DeferredAttachmentWatch, followUp: DeferredFollowUp): Promise<void> {
    // Waited past the give-up: the agent was already told these would not arrive.
    if (!this.isLiveWatch(watch)) return;
    const calls = this.deps.handlers.filter((h) => !followUp.acceptedBy.has(h)).map((handler) => {
      let call = followUp.inFlight.get(handler);
      if (!call) {
        const started: Promise<boolean> = Promise.resolve()
          .then(() => handler(followUp.message))
          .then(
            (accepted) => {
              // Recorded even when it lands after the deadline, so the retry
              // never re-sends to a handler that did take it.
              if (accepted) followUp.acceptedBy.add(handler);
              return accepted;
            },
            (err) => {
              log.error({ err, messageId: watch.messageId }, "Deferred imsg attachment follow-up handler threw");
              return false;
            },
          )
          .finally(() => { if (followUp.inFlight.get(handler) === started) followUp.inFlight.delete(handler); });
        followUp.inFlight.set(handler, started);
        call = started;
      }
      return this.withDeadline(call, this.deferredFollowUpDispatchTimeoutMs);
    });
    await Promise.all(calls);
  }

  private finishDeferredWatch(watch: DeferredAttachmentWatch): void {
    if (watch.timer) {
      clearTimeout(watch.timer);
      watch.timer = null;
    }
    if (watch.deadlineTimer) {
      clearTimeout(watch.deadlineTimer);
      watch.deadlineTimer = null;
    }
    if (this.deferredWatches.get(watch.key) === watch) this.deferredWatches.delete(watch.key);
    this.deferredWatchesDone.add(watch.key);
    if (this.deferredWatchesDone.size > DEFERRED_ATTACHMENT_DONE_MEMORY) {
      const oldest = this.deferredWatchesDone.values().next().value;
      if (oldest !== undefined) this.deferredWatchesDone.delete(oldest);
    }
  }

  /** Watches are in memory and nothing replays them: what is pending is lost, and said so per message. */
  cancelDeferredAttachmentWatches(): void {
    if (this.deferredWatches.size === 0) return;
    const abandoned = [...this.deferredWatches.values()].map((watch) => {
      if (watch.timer) clearTimeout(watch.timer);
      if (watch.deadlineTimer) clearTimeout(watch.deadlineTimer);
      watch.timer = null;
      watch.deadlineTimer = null;
      return {
        messageId: watch.messageId,
        count: watch.remaining.length + watch.undelivered.reduce((n, f) => n + f.atts.length, 0),
      };
    });
    log.warn(
      { watches: abandoned },
      "imsg channel stopping with attachments still downloading; they will not be delivered",
    );
    this.deferredWatches.clear();
  }

  /** Number of active deferred-attachment watches. Test/diagnostic seam. */
  get pendingDeferredAttachmentWatches(): number {
    return this.deferredWatches.size;
  }

  // --- Attachments ---

  private attachmentMime(att: Record<string, unknown>): string {
    // Prefer the converted flavor (convert_attachments: true rewrites e.g.
    // HEIC/CAF into web-friendly types).
    const converted = att.converted_mime_type;
    if (typeof converted === "string" && converted) return converted;
    const mime = att.mime_type;
    return typeof mime === "string" ? mime : "";
  }

  /** Neither an image nor a document the model reads: kept by path (see storeFileAttachment). */
  private isFileAttachment(att: Record<string, unknown>): boolean {
    const mime = this.attachmentMime(att);
    return !mime.startsWith("image/") && !isSupportedDocumentMime(mime);
  }

  /** Ends up as a path in the file store: no type the model reads, or declared too large for it. */
  private isKeptByPath(att: Record<string, unknown>): boolean {
    if (this.isFileAttachment(att)) return true;
    const declared = att.total_bytes ?? att.byte_size;
    return typeof declared === "number" && declared > (this.attachmentMime(att).startsWith("image/") ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES);
  }

  private attachmentPath(att: Record<string, unknown>): string {
    if (typeof att.converted_path === "string" && att.converted_path) return att.converted_path;
    // v0.12.x emits `original_path`; older docs call it `path`. Accept both.
    if (typeof att.original_path === "string" && att.original_path) return att.original_path;
    if (typeof att.path === "string" && att.path) return att.path;
    return "";
  }

  /**
   * `recheck`: the watch reloading files it saw land and hold their size, so
   * imsg's stale `missing` is ignored and a large file may be copied (the first
   * pass holds up every chat). `cancelled` stops a copy.
   */
  async loadAttachments(attachments: Array<Record<string, unknown>>, chatGuid: string,
    options: { recheck?: boolean; isGroup?: boolean; cancelled?: () => boolean } = {}): Promise<LoadedAttachments> {
    const images: ImageAttachment[] = [];
    const documents: DocumentAttachment[] = [];
    const files: SavedFileNotice[] = [];
    const waitingFiles: SavedFileNotice[] = [];
    const deferred: Array<Record<string, unknown>> = [];
    const failed: Array<Record<string, unknown>> = [];
    const oversized: Array<Record<string, unknown>> = [];

    // See MESSAGE_CONVERSION_BUDGET_MS.
    const conversionDeadline = Date.now() + this.conversionBudgetMs;
    // One wait for late audio per message, however many attachments it has.
    const audioArrivalDeadline = Date.now() + this.audioArrivalWaitMs;

    for (const att of attachments) {
      const mimeType = this.attachmentMime(att);
      // Only a positively identified link-preview payload is skipped (see
      // isPluginPayloadAttachment); any other MIME-less row is a real file.
      if (!mimeType && isPluginPayloadAttachment(att)) continue;

      const isImage = mimeType.startsWith("image/");
      const isDocument = isSupportedDocumentMime(mimeType);
      if (!isImage && !isDocument) {
        // Not attached (the model can't read a zip): stored, and always a notice, never a silent drop.
        const { notice, waiting } = await this.storeFileAttachment(att, mimeType, chatGuid, audioArrivalDeadline, options);
        if (waiting) {
          deferred.push(att);
          waitingFiles.push(notice);
        } else files.push(notice);
        continue;
      }

      // "No bytes yet" is not "no bytes": deferred to the watch. `missing: true`
      // defers even with a file there (it may be half written), and a zero-byte
      // file never counts as landed.
      const onDisk = await this.resolveOnDiskAttachment(att);
      if (!onDisk || onDisk.empty || (att.missing === true && !options.recheck) || (!options.recheck && shortOfDeclaredSize(onDisk))) { deferred.push(att); continue; }
      const loaded = await this.loadOnDisk(att, onDisk, isImage, mimeType, { chatGuid, conversionDeadline, options });
      if (loaded.kind === "deferred") deferred.push(att);
      else if (loaded.kind === "oversized") { files.push(loaded.notice); oversized.push(att); }
      else if (loaded.kind === "image") images.push(loaded.image);
      else if (loaded.kind === "document") documents.push(loaded.document);
      else failed.push(att);
    }

    return { images, documents, files, deferred, waitingFiles, failed, oversized };
  }

  /** An image or a document whose bytes have landed: loaded, or filed by path when too large for the model. */
  private async loadOnDisk(att: Record<string, unknown>, onDisk: OnDiskAttachment, isImage: boolean, mimeType: string, pass: LoadPass): Promise<OnDiskOutcome> {
    const filePath = onDisk.path;
    const loadMime = this.attachmentMime(onDisk.att) || mimeType;
    try {
      // Capped before reading, with a notice instead of the content. Only a
      // document's declared size counts; an image's describes the original.
      const limitBytes = isImage ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES;
      const declared = isSupportedDocumentMime(mimeType) ? att.total_bytes ?? att.byte_size : undefined;
      const actual = (await stat(filePath)).size;
      const byteSize = typeof declared === "number" ? Math.max(declared, actual) : actual;
      if (byteSize > limitBytes) {
        // Too large for the model, not too large to keep: filed by path like any other file.
        const name = (typeof att.transfer_name === "string" && att.transfer_name) || basename(filePath);
        const notice = { filename: sanitizeAttachmentFilename(name, loadMime), mimeType: loadMime, byteSize };
        const stored = this.fileStoreBaseDir ? await this.keepFile(filePath, loadMime, name, pass.chatGuid, this.fileStoreBaseDir, pass.options) : null;
        if (stored?.status === "needs-copy") return { kind: "deferred" };
        log.warn({ path: filePath, byteSize, max: limitBytes, stored: stored?.status }, "Inbound attachment over size cap; not loaded");
        return { kind: "oversized", notice: { ...notice, ...(stored ?? { limitBytes, status: "too-large" as const }) } };
      }

      const buffer = await readFile(filePath);
      const meta = { sessionKey: `imessage_${pass.chatGuid}`, guid: (typeof att.filename === "string" && att.filename) || basename(filePath) };

      if (isImage) {
        // HEIC is converted before it is stored (see normalizeHeicImage).
        const isSticker = att.is_sticker === true;
        const { buffer: imageBuffer, mimeType: imageMime, conversionFailed } = await this.normalizeHeicImage(buffer, loadMime, filePath, isSticker, pass.conversionDeadline);
        const image = await buildImageAttachment(imageBuffer, imageMime, meta, this.imageStoreBaseDir);
        if (isSticker) image.isSticker = true;
        if (conversionFailed) image.conversionFailed = true;
        return { kind: "image", image };
      }
      const filename = (typeof att.transfer_name === "string" && att.transfer_name) || basename(filePath);
      return { kind: "document", document: await buildDocumentAttachment(buffer, loadMime, { ...meta, filename }, this.imageStoreBaseDir) };
    } catch (err) {
      log.error({ err, path: filePath }, "Failed to read imsg attachment");
      return { kind: "failed" };
    }
  }

  /** The notices for `waitingFiles`: "will follow" when a watch is on them, else why there is nothing. */
  waitingNotices(waitingFiles: readonly SavedFileNotice[], followUp: boolean): SavedFileNotice[] {
    return waitingFiles.map((notice) => (followUp ? { ...notice, status: "downloading" as const } : notice));
  }

  private keepFile(path: string, mimeType: string, filename: string, chatGuid: string, baseDir: string, options: { recheck?: boolean; isGroup?: boolean; cancelled?: () => boolean }) {
    return storeLocalFile(path, mimeType, { sessionKey: `imessage_${chatGuid}`, filename }, baseDir, {
      group: options.isGroup === true, policy: this.storagePolicy, clone: this.cloneFileFn, cancelled: options.cancelled, quickOnly: !options.recheck,
    });
  }

  /**
   * Null when not there yet. Prefers imsg's converted copy, else strips the
   * `converted_*` fields so the MIME matches the bytes. The disk is the
   * authority over `missing`; `total_bytes` is not compared (it could defer
   * forever).
   */
  private async resolveOnDiskAttachment(
    att: Record<string, unknown>,
  ): Promise<OnDiskAttachment | null> {
    const converted = typeof att.converted_path === "string" ? att.converted_path : "";
    const convertedStat = converted ? await this.fileStat(converted) : null;
    if (convertedStat) return { att, path: converted, ...convertedStat };

    const original = (typeof att.original_path === "string" && att.original_path)
      || (typeof att.path === "string" && att.path)
      || "";
    if (!original) return null;
    const originalStat = await this.fileStat(original);
    if (!originalStat) return null;
    if (!converted) return { att, path: original, ...originalStat };
    const rest = { ...att };
    delete rest.converted_path;
    delete rest.converted_mime_type;
    return { att: rest, path: original, ...originalStat };
  }

  /** `empty`: a zero-byte regular file, created but not yet written. */
  private async fileStat(path: string): Promise<{ size: number; empty: boolean } | null> {
    try {
      const st = await stat(path);
      return { size: st.size, empty: st.isFile() && st.size === 0 };
    } catch {
      return null;
    }
  }

  /** True when the attachment row carries any local path at all. */
  private hasAttachmentPath(att: Record<string, unknown>): boolean {
    return ["converted_path", "original_path", "path"].some((k) => typeof att[k] === "string" && att[k] !== "");
  }

  /** What is known about a file attachment without touching its bytes, as a notice. */
  private fileNotice<S extends SavedFileNotice["status"]>(att: Record<string, unknown>, status: S): SavedFileNotice & { status: S } {
    const mimeType = this.attachmentMime(att);
    // Declared size still tells a 2 KB key from a 2 GB video.
    const declared = [att.total_bytes, att.byte_size].find((size) => typeof size === "number");
    return {
      filename: sanitizeAttachmentFilename(this.fileName(att), mimeType),
      // Flagged unknown, so "octet-stream" is not read as an identification.
      mimeType: mimeType || FALLBACK_MIME,
      mimeUnknown: !mimeType,
      byteSize: declared as number | undefined,
      status,
    };
  }

  /** The sender's name for it ("id_rsa.zip") beats the on-disk copy's. */
  private fileName(att: Record<string, unknown>): string {
    const path = this.attachmentPath(att);
    return (typeof att.transfer_name === "string" && att.transfer_name)
      || (typeof att.filename === "string" && att.filename)
      || (path ? basename(path) : "");
  }

  /**
   * Cloned or copied out of Messages' TCC-protected, pruned attachments folder
   * into the workspace (a group's sandbox can read it there). Always a notice:
   * without one an attachment-only message would be discarded as a ghost row.
   * An incomplete file is `waiting`, never stored half-written.
   */
  private async storeFileAttachment(
    att: Record<string, unknown>,
    mimeType: string,
    chatGuid: string,
    audioArrivalDeadline: number,
    options: { recheck?: boolean; isGroup?: boolean; cancelled?: () => boolean },
  ): Promise<FileOutcome> {
    const filePath = this.attachmentPath(att);
    const limits = options.isGroup ? this.storagePolicy.group : this.storagePolicy.owner;
    const announced = this.fileNotice(att, "source-missing");
    if (this.fileStoreBaseDir && announced.byteSize !== undefined && announced.byteSize > limits.maxFileBytes) {
      // Refused on its declared size: not worth waiting for, or copying.
      log.warn({ path: filePath || undefined, declared: announced.byteSize, max: limits.maxFileBytes }, "Inbound file over size cap; not stored");
      return { notice: { ...announced, status: "too-large", limitBytes: limits.maxFileBytes }, waiting: false };
    }
    const unavailable = (status: "source-missing" | "source-unavailable"): FileOutcome => {
      log.warn(
        { path: filePath || undefined, mimeType: announced.mimeType, name: announced.filename, status },
        "Inbound file announced but not complete on disk; reporting it anyway",
      );
      // With the store off there is nowhere to put it when it does land.
      return { notice: { ...announced, status }, waiting: this.fileStoreBaseDir !== undefined };
    };

    // Audio is transcribed with its message, so its arrival is waited for here,
    // briefly (on the FIFO); still incomplete, it goes to the watch.
    const audio = !options.recheck && filePath !== "" && isAudioAttachment(mimeType, this.fileName(att));
    if (audio) {
      if (!await this.waitForAudioFile(att, filePath, att.missing === true, audioArrivalDeadline)) return unavailable("source-missing");
    } else if (att.missing === true && !options.recheck) return unavailable("source-missing");
    if (!filePath) return unavailable("source-unavailable");

    const onDisk = await this.resolveOnDiskAttachment(att);
    if (!onDisk) return unavailable("source-missing");
    if (!options.recheck) {
      // A large file with no declared size cannot be told from half of one here; the watch can.
      // (Declared as 0 counts as undeclared.) An empty one is most likely created but not written yet.
      const unsure = onDisk.empty || (!announced.byteSize && onDisk.size > SMALL_FILE_BYTES);
      if (shortOfDeclaredSize(onDisk) || (unsure && this.fileStoreBaseDir)) return unavailable("source-missing");
    }

    const base = { ...this.fileNotice(onDisk.att, "saved"), byteSize: onDisk.size };
    // `localPath`: a voice message is still transcribed when its file is not kept.
    if (!this.fileStoreBaseDir) return { notice: { ...base, status: "storage-disabled", localPath: onDisk.path }, waiting: false };
    const stored = await this.keepFile(onDisk.path, base.mimeType, this.fileName(att), chatGuid, this.fileStoreBaseDir, options);
    if (stored.status === "needs-copy") return { notice: { ...base, status: "save-failed" }, waiting: true };
    return { notice: { ...base, ...stored, ...(stored.status === "saved" ? {} : { localPath: onDisk.path }) }, waiting: false };
  }

  /** False when the wait ran out; a complete file costs one stat. */
  private async waitForAudioFile(att: Record<string, unknown>, filePath: string, reportedMissing: boolean, deadline: number): Promise<boolean> {
    const complete = async (): Promise<boolean> => {
      try {
        const size = (await stat(filePath)).size;
        return size > 0 && !shortOfDeclaredSize({ att, path: filePath, size });
      } catch {
        return false;
      }
    };
    if (await complete()) return true;
    while (Date.now() < deadline && !this.deps.isStopping()) {
      await sleep(AUDIO_ARRIVAL_POLL_MS);
      if (await complete()) {
        log.info({ path: filePath, reportedMissing }, "Audio attachment landed after its message; reading it now");
        return true;
      }
    }
    return false;
  }

  /**
   * HEIC to JPEG/PNG (heic.ts); anything else, or a failed conversion, passes
   * through unchanged. Never throws. Stickers go to PNG without the alpha probe
   * (transparent art, and PNG is what `send.sticker` takes back); other HEICs go
   * to JPEG unless `sips -g hasAlpha` says otherwise.
   */
  private async normalizeHeicImage(
    buffer: Buffer,
    mimeType: string,
    filePath: string,
    isSticker = false,
    conversionDeadline = Date.now() + this.conversionBudgetMs,
  ): Promise<{ buffer: Buffer; mimeType: string; conversionFailed?: boolean }> {
    if (!looksLikeHeic(mimeType, filePath, buffer)) return { buffer, mimeType };

    // Whatever is left of the message-wide budget, capped at the per-child
    // deadline. Exhausted: do not spawn at all.
    const remainingMs = conversionDeadline - Date.now();
    if (remainingMs <= 0) {
      log.error(
        { path: filePath, budgetMs: this.conversionBudgetMs },
        "Per-message HEIC conversion budget exhausted; delivering the original bytes unconverted",
      );
      return { buffer, mimeType, conversionFailed: true };
    }
    const timeoutMs = Math.min(SIPS_TIMEOUT_MS, remainingMs);

    let format: HeicTargetFormat;
    if (isSticker) {
      format = "png";
    } else {
      const alpha = await this.probeHeicAlphaFn(filePath, timeoutMs).catch(() => null);
      format = alpha === true ? "png" : "jpeg";
    }

    const outPath = await this.convertHeicFn(filePath, format, Math.max(0, conversionDeadline - Date.now())).catch((err) => {
      log.error({ err, path: filePath, format }, "HEIC conversion threw; keeping original attachment");
      return null;
    });
    // Every failure: the agent gets HEIC bytes it cannot display, and is told so.
    if (!outPath) return { buffer, mimeType, conversionFailed: true };

    try {
      if ((await stat(outPath)).size > MAX_IMAGE_BYTES) {
        log.warn({ path: filePath, max: MAX_IMAGE_BYTES }, "Converted image over size cap; keeping original attachment");
        return { buffer, mimeType, conversionFailed: true };
      }
      const converted = await readFile(outPath);
      return { buffer: converted, mimeType: format === "png" ? "image/png" : "image/jpeg" };
    } catch (err) {
      log.error({ err, path: filePath, outPath }, "Failed to read converted image; keeping original attachment");
      return { buffer, mimeType, conversionFailed: true };
    } finally {
      await unlink(outPath).catch(() => undefined);
    }
  }
}
