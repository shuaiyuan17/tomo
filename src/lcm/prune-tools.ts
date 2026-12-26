import { existsSync, openSync, closeSync } from "node:fs";
import { FileReplacedError, refuseIfReplaced, writeFileAtomicSync } from "../fs-utils.js";
import { getSdkSessionPath } from "../sessions/index.js";
import { appendCompactTrigger, archiveEvents } from "./compact.js";
import { log } from "../logger.js";
import {
  drainOldInodeAfterRename, readLateAppends, readWholeFileFromFd, type SdkEntry, type SdkEvent,
} from "./transcript-io.js";
import { isRawJsonlLine, parseJsonl, reportRawJsonlLines, serializeJsonlRecord } from "../jsonl.js";
import { errorMessage } from "../error-text.js";
import { isRecord } from "../is-record.js";

/** Entries smaller than this many characters are left alone unless a caller asks otherwise. */
export const DEFAULT_PRUNE_MIN_SIZE = 500;

export interface PruneToolsRequest {
  sdkSessionId: string;
  /** Claude SDK project directory derived from the configured workspace. */
  sdkSessionsDir: string;
  /** Default {@link DEFAULT_PRUNE_MIN_SIZE}. */
  minSize?: number;
  /** Only prune these tool names (e.g. ["Read", "Bash"]). Prunes all if empty. */
  tools?: string[];
  /** Also prune base64 image blocks (default true). */
  includeImages?: boolean;
  dryRun?: boolean;
  /** Off by default (`--drop-unparseable`). */
  dropUnparseable?: boolean;
  /**
   * The session's archive (`compactionArchivePath`): the records a prune
   * stubs go there as they were, before the rename. Every caller that
   * rewrites passes it; without it the originals are not kept.
   */
  archivePath?: string;
}

interface PrunedEntry {
  category: "tool" | "image";
  tool?: string;
  mediaType?: string;
  originalSize: number;
}

export interface PruneToolsResult {
  success: boolean;
  pruned: PrunedEntry[];
  totalCharsRemoved: number;
  error?: string;
  /** Published, but the reload trigger could not be written. */
  triggerMissing?: true;
  /** Published, but the drain after the rename failed (`drainOldInodeAfterRename`). */
  drainIncomplete?: true;
}

/**
 * Stubs bulky tool results and images, keeping structure, chain and
 * tool_use_id pairing. Runs while the SDK appends the turn that started it,
 * hence compactSession's concurrent-append machinery.
 */
export function pruneTools(req: PruneToolsRequest): PruneToolsResult {
  const path = getSdkSessionPath(req.sdkSessionId, req.sdkSessionsDir);
  if (!existsSync(path)) {
    return { success: false, pruned: [], totalCharsRemoved: 0, error: "Session file not found" };
  }

  const sourceFd = openSync(path, "r");
  try {
    return pruneToolsWithFd(req, path, sourceFd);
  } finally {
    // Open across the rename, to drain SDK writes that land on the old inode
    // (see compactSession).
    closeSync(sourceFd);
  }
}

function pruneToolsWithFd(req: PruneToolsRequest, path: string, sourceFd: number): PruneToolsResult {
  // Pinned snapshot up to the last complete line; partial mid-write bytes
  // stay outside it and are handled by the late-splice loop below.
  const snapshot = readWholeFileFromFd(sourceFd);
  // This rewrites the file it read, so unparseable lines are carried: they
  // have no `message`, so the prune loops skip them, and they are re-emitted
  // where they were.
  const events: SdkEntry[] = req.dropUnparseable
    ? parseJsonl<SdkEvent>(snapshot.text)
    : parseJsonl<SdkEvent>(snapshot.text, { preserveUnparseable: true });
  if (!req.dropUnparseable) {
    reportRawJsonlLines(events, { sessionId: req.sdkSessionId, op: "prune-tools" }, { dryRun: req.dryRun === true });
  }

  const pruner = new BlockPruner(req, toolNamesById(events));
  for (const [idx, evt] of events.entries()) {
    if (!isRawJsonlLine(evt)) pruner.pruneEvent(evt, idx);
  }
  const pruned = pruner.pruned;

  if (pruned.length === 0) {
    return { success: true, pruned: [], totalCharsRemoved: 0 };
  }

  const totalCharsRemoved = pruned.reduce((sum, p) => sum + p.originalSize, 0);

  if (req.dryRun) {
    return { success: true, pruned, totalCharsRemoved };
  }

  // Late-arrival splice, as in compactSession. Late events are appended as
  // they are (this turn's fresh activity).
  const { late: lateEvents, seenLateUuids, cursor, partial } = readLateAppends(sourceFd, snapshot.size);

  // An SDK write still in flight would be clobbered: abort, nothing written.
  if (partial) {
    log.warn({ sessionId: req.sdkSessionId }, "Prune aborted: SDK partial write still pending after retries");
    return { success: false, pruned: [], totalCharsRemoved: 0, error: "Partial SDK write in flight; retry" };
  }

  // The stubbed records as they were, archived before the rename, so a kill
  // never leaves a stub whose original is nowhere. Only those records: a
  // whole-file copy would grow the archive by the session at every prune and
  // fill the dedupe's tail window. Deduped by uuid under the archive lock, so
  // a retry after a kill keeps each original once. A failure leaves the
  // session untouched and is reported.
  if (req.archivePath) {
    try {
      archiveEvents(req.archivePath, pruner.originals);
    } catch (err) {
      log.warn({ err, sessionId: req.sdkSessionId, archivePath: req.archivePath },
        "Prune aborted: could not archive the originals of the stubbed records");
      return {
        success: false,
        pruned: [],
        totalCharsRemoved: 0,
        error: `Could not archive the originals of the stubbed records to ${req.archivePath}: ` +
          `${errorMessage(err)}; session left unchanged`,
      };
    }
  }

  // Staged and renamed into place, as in compactSession, unless another
  // rewrite published meanwhile: renaming would undo it.
  const output = [...events, ...lateEvents].map(serializeJsonlRecord).join("\n") + "\n";
  try {
    writeFileAtomicSync(path, output, { fsync: true, beforeRename: refuseIfReplaced(path, sourceFd) });
  } catch (err) {
    if (!(err instanceof FileReplacedError)) throw err;
    log.warn({ sessionId: req.sdkSessionId }, "Prune aborted: session file replaced before the rename");
    return { success: false, pruned: [], totalCharsRemoved: 0, error: "Session transcript was replaced by another rewrite; nothing was pruned — retry" };
  }

  const postRenameDrain = drainOldInodeAfterRename({
    sourceFd,
    startOffset: cursor,
    path,
    removedUuids: new Set(),
    summaryUuid: "",
    seenLateUuids,
  });
  if (postRenameDrain.partialStillPending) {
    log.warn({ sessionId: req.sdkSessionId }, "Post-rename old-inode drain stopped with partial SDK write still pending");
  }

  const triggered = appendCompactTrigger(req.sdkSessionId, req.sdkSessionsDir, "prune");

  log.info({
    sessionId: req.sdkSessionId,
    prunedCount: pruned.length,
    charsRemoved: totalCharsRemoved,
    lateAppended: lateEvents.length,
    postRenameDrained: postRenameDrain.appended,
  }, "Tool results pruned");

  return {
    success: true, pruned, totalCharsRemoved,
    ...(triggered ? {} : { triggerMissing: true as const }),
    ...(postRenameDrain.drainIncomplete ? { drainIncomplete: true as const } : {}),
  };
}

/** Each tool_use's tool name, by its id. */
function toolNamesById(events: readonly SdkEntry[]): Map<string, string> {
  const toolNameById = new Map<string, string>();
  for (const evt of events) {
    if (isRawJsonlLine(evt)) continue;
    for (const block of contentBlocks(evt)) {
      if (isRecord(block) && block.type === "tool_use" && isNonEmptyString(block.id) && isNonEmptyString(block.name)) {
        toolNameById.set(block.id, block.name);
      }
    }
  }
  return toolNameById;
}

/**
 * One prune pass over a transcript's events: what it stubbed, in order. Each
 * bulky block is stubbed in place, unless it is a dry run.
 */
class BlockPruner {
  readonly pruned: PrunedEntry[] = [];
  /** Each stubbed record as it was before its first stub, by its index in the file. */
  readonly originals = new Map<number, SdkEvent>();
  private current?: { evt: SdkEvent; idx: number };
  private readonly minSize: number;
  private readonly toolFilter: Set<string> | null;
  private readonly includeImages: boolean;
  private readonly dryRun: boolean;

  constructor(req: PruneToolsRequest, private readonly toolNameById: ReadonlyMap<string, string>) {
    this.minSize = req.minSize ?? DEFAULT_PRUNE_MIN_SIZE;
    this.toolFilter = req.tools ? new Set(req.tools.map((t) => t.toLowerCase())) : null;
    this.includeImages = req.includeImages !== false; // default true
    this.dryRun = Boolean(req.dryRun);
  }

  pruneEvent(evt: SdkEvent, idx: number): void {
    this.current = { evt, idx };
    const content = contentBlocks(evt);
    for (let i = 0; i < content.length; i++) {
      // A block that is not an object is carried as it is: the rewrite keeps
      // what it cannot read, like an unparseable line.
      const block = content[i];
      if (!isRecord(block)) continue;
      if (block.type === "tool_result") this.toolResult(block);
      else this.imageBlock(content, i, block);
    }
    this.preview(evt);
  }

  private toolResult(block: Record<string, unknown>): void {
    const useId = block.tool_use_id;
    const toolName = (typeof useId === "string" ? this.toolNameById.get(useId) : undefined) ?? "unknown";
    if (this.toolFilter && !this.toolFilter.has(toolName.toLowerCase())) return;
    const resultContent = block.content;
    let size: number;
    if (typeof resultContent === "string") {
      size = resultContent.length;
    } else if (Array.isArray(resultContent)) {
      size = resultContent.reduce((sum: number, c: unknown) => sum + JSON.stringify(c).length, 0);
    } else {
      return;
    }
    if (size < this.minSize) return;
    this.pruned.push({ category: "tool", tool: toolName, originalSize: size });
    if (!this.dryRun) {
      this.keepOriginal();
      block.content = `[pruned — ${size.toLocaleString()} chars from ${toolName}]`;
    }
  }

  private imageBlock(content: unknown[], i: number, block: Record<string, unknown>): void {
    const source = block.source;
    if (!(this.includeImages && block.type === "image" && isRecord(source) && source.type === "base64")) return;
    const size = stringOr(source.data, "").length;
    if (size < this.minSize) return;
    const mediaType = stringOr(source.media_type, "image/unknown");
    const sizeKb = Math.round(size / 1024);
    this.pruned.push({ category: "image", mediaType, originalSize: size });
    if (!this.dryRun) {
      this.keepOriginal();
      content[i] = {
        type: "text",
        text: `[pruned — ${mediaType}, ${sizeKb}KB base64]`,
      };
    }
  }

  /** Called before each stub: copies the record once, before anything in it changed. */
  private keepOriginal(): void {
    const at = this.current;
    if (at && !this.originals.has(at.idx)) this.originals.set(at.idx, structuredClone(at.evt));
  }

  /** The event-level toolUseResult (SDK visual previews). */
  private preview(evt: SdkEvent): void {
    const tur = evt.toolUseResult;
    if (!(this.includeImages && isRecord(tur) && tur.type === "image" && isRecord(tur.file))) return;
    const size = stringOr(tur.file.base64 ?? tur.file.data, "").length;
    if (size < this.minSize) return;
    const mediaType = stringOr(tur.file.type ?? tur.file.media_type, "image/unknown");
    const sizeKb = Math.round(size / 1024);
    this.pruned.push({ category: "image", mediaType, originalSize: size });
    if (!this.dryRun) {
      this.keepOriginal();
      evt.toolUseResult = { type: "text", text: `[pruned — ${mediaType}, ${sizeKb}KB base64]` };
    }
  }
}

/** The event's content blocks, in place (the prune edits them); none when `content` is not an array. */
function contentBlocks(evt: SdkEvent): unknown[] {
  const content = evt.message?.content;
  return Array.isArray(content) ? content : [];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}
