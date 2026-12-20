import { appendFileSync, existsSync, mkdirSync, openSync, closeSync } from "node:fs";
import { dirname } from "node:path";
import { appendFileDurableSync, FileReplacedError, refuseIfReplaced, writeFileAtomicSync } from "../fs-utils.js";
import { getSdkSessionPath } from "../sessions/index.js";
import { getCompactTriggerPath } from "./compact.js";
import { log } from "../logger.js";
import { withArchiveLockSync } from "../sessions/archive-lock.js";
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
  /**
   * Drop lines that cannot be parsed instead of preserving them verbatim.
   * See `tomo lcm prune-tools --drop-unparseable`; off by default.
   */
  dropUnparseable?: boolean;
  /** Where the pre-prune snapshot is archived. */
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
}

/**
 * Replaces bulky tool_result content (and base64 images) in an SDK session
 * JSONL file with a short stub, keeping the event structure, the parentUuid
 * chain and the tool_use_id pairing.
 *
 * Same concurrent-append machinery as compactSession: this usually runs while
 * the SDK is appending the very turn that started it to the same file, and a
 * plain read and in-place write would truncate those appends.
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
  const minSize = req.minSize ?? DEFAULT_PRUNE_MIN_SIZE;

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

  const toolNameById = new Map<string, string>();
  for (const evt of events) {
    if (isRawJsonlLine(evt)) continue;
    for (const block of contentBlocks(evt)) {
      if (isRecord(block) && block.type === "tool_use" && isNonEmptyString(block.id) && isNonEmptyString(block.name)) {
        toolNameById.set(block.id, block.name);
      }
    }
  }

  const pruned: PrunedEntry[] = [];
  const toolFilter = req.tools ? new Set(req.tools.map((t) => t.toLowerCase())) : null;
  const includeImages = req.includeImages !== false; // default true

  for (const evt of events) {
    if (isRawJsonlLine(evt)) continue;
    const content = contentBlocks(evt);

    for (let i = 0; i < content.length; i++) {
      // A block that is not an object is carried as it is: the rewrite keeps
      // what it cannot read, like an unparseable line.
      const block = content[i];
      if (!isRecord(block)) continue;

      if (block.type === "tool_result") {
        const useId = block.tool_use_id;
        const toolName = (typeof useId === "string" ? toolNameById.get(useId) : undefined) ?? "unknown";

        if (toolFilter && !toolFilter.has(toolName.toLowerCase())) continue;

        const resultContent = block.content;
        let size: number;
        if (typeof resultContent === "string") {
          size = resultContent.length;
        } else if (Array.isArray(resultContent)) {
          size = resultContent.reduce((sum: number, c: unknown) => sum + JSON.stringify(c).length, 0);
        } else {
          continue;
        }

        if (size < minSize) continue;

        pruned.push({ category: "tool", tool: toolName, originalSize: size });

        if (!req.dryRun) {
          block.content = `[pruned — ${size.toLocaleString()} chars from ${toolName}]`;
        }
        continue;
      }

      const source = block.source;
      if (includeImages && block.type === "image" && isRecord(source) && source.type === "base64") {
        const size = stringOr(source.data, "").length;
        if (size < minSize) continue;

        const mediaType = stringOr(source.media_type, "image/unknown");
        const sizeKb = Math.round(size / 1024);
        pruned.push({ category: "image", mediaType, originalSize: size });

        if (!req.dryRun) {
          content[i] = {
            type: "text",
            text: `[pruned — ${mediaType}, ${sizeKb}KB base64]`,
          };
        }
        continue;
      }
    }

    // The event-level toolUseResult (SDK visual previews).
    const tur = evt.toolUseResult;
    if (includeImages && isRecord(tur) && tur.type === "image" && isRecord(tur.file)) {
      const size = stringOr(tur.file.base64 ?? tur.file.data, "").length;
      if (size >= minSize) {
        const mediaType = stringOr(tur.file.type ?? tur.file.media_type, "image/unknown");
        const sizeKb = Math.round(size / 1024);
        pruned.push({ category: "image", mediaType, originalSize: size });

        if (!req.dryRun) {
          evt.toolUseResult = { type: "text", text: `[pruned — ${mediaType}, ${sizeKb}KB base64]` };
        }
      }
    }
  }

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

  // The archive is the pinned snapshot, not a re-read that could race further
  // appends. It is written before the rewrite, as in compactSession: a failure
  // (ENOSPC, EACCES, an archive directory that is not a directory) leaves the
  // session file untouched and is reported, rather than escaping as a raw
  // stack after the originals were dropped.
  if (req.archivePath) {
    try {
      archiveOriginals(req.archivePath, snapshot.text, req.sdkSessionId);
    } catch (err) {
      log.warn({ err, sessionId: req.sdkSessionId, archivePath: req.archivePath },
        "Prune aborted: could not archive the pre-prune snapshot");
      return {
        success: false,
        pruned: [],
        totalCharsRemoved: 0,
        error: `Could not archive the pre-prune snapshot to ${req.archivePath}: ` +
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

  // The trigger makes the harness reload the live session. Appended: a compact
  // earlier in the same turn left its own line there.
  appendFileSync(getCompactTriggerPath(req.sdkSessionId, req.sdkSessionsDir), `prune ${new Date().toISOString()}\n`);

  log.info({
    sessionId: req.sdkSessionId,
    prunedCount: pruned.length,
    charsRemoved: totalCharsRemoved,
    lateAppended: lateEvents.length,
    postRenameDrained: postRenameDrain.appended,
  }, "Tool results pruned");

  return { success: true, pruned, totalCharsRemoved };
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

function archiveOriginals(archivePath: string, snapshotText: string, sessionId: string): void {
  const dir = dirname(archivePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Under the archive lock: the image strip swaps this file by rename.
  withArchiveLockSync(archivePath, () => {
    appendFileDurableSync(archivePath, `# pre-prune snapshot of ${sessionId} at ${new Date().toISOString()}\n${snapshotText}`);
  });
}
