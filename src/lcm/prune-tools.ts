import { appendFileSync, existsSync, mkdirSync, openSync, closeSync } from "node:fs";
import { dirname } from "node:path";
import { appendFileDurableSync, writeFileAtomicSync } from "../fs-utils.js";
import { getSdkSessionPath } from "../sessions/index.js";
import { getCompactTriggerPath } from "./compact.js";
import { log } from "../logger.js";
import { withArchiveLockSync } from "../sessions/archive-lock.js";
import {
  drainOldInodeAfterRename, readSinceOffsetFromFd, readWholeFileFromFd, sleepMs, type SdkEntry, type SdkEvent,
} from "./transcript-io.js";
import { isRawJsonlLine, parseJsonl, reportRawJsonlLines, serializeJsonlRecord } from "../jsonl.js";
import { errorMessage } from "../error-text.js";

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

export interface PrunedEntry {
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
    const content = evt.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_use" && block.id && block.name) {
        toolNameById.set(block.id, block.name);
      }
    }
  }

  const pruned: PrunedEntry[] = [];
  const toolFilter = req.tools ? new Set(req.tools.map((t) => t.toLowerCase())) : null;
  const includeImages = req.includeImages !== false; // default true

  for (const evt of events) {
    if (isRawJsonlLine(evt)) continue;
    const content = evt.message?.content;
    if (!Array.isArray(content)) continue;

    for (let i = 0; i < content.length; i++) {
      const block = content[i];

      if (block.type === "tool_result") {
        const toolName = toolNameById.get(block.tool_use_id) ?? "unknown";

        if (toolFilter && !toolFilter.has(toolName.toLowerCase())) continue;

        const resultContent = block.content;
        let size: number;
        if (typeof resultContent === "string") {
          size = resultContent.length;
        } else if (Array.isArray(resultContent)) {
          size = resultContent.reduce((sum: number, c: any) => sum + JSON.stringify(c).length, 0);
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

      if (includeImages && block.type === "image" && block.source?.type === "base64") {
        const data = block.source.data ?? "";
        const size = data.length;
        if (size < minSize) continue;

        const mediaType = block.source.media_type ?? "image/unknown";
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
    if (includeImages && evt.toolUseResult && typeof evt.toolUseResult === "object") {
      const tur = evt.toolUseResult;
      if (tur.type === "image" && tur.file) {
        const data = tur.file.base64 ?? tur.file.data ?? "";
        const size = data.length;
        if (size >= minSize) {
          const mediaType = tur.file.type ?? tur.file.media_type ?? "image/unknown";
          const sizeKb = Math.round(size / 1024);
          pruned.push({ category: "image", mediaType, originalSize: size });

          if (!req.dryRun) {
            evt.toolUseResult = { type: "text", text: `[pruned — ${mediaType}, ${sizeKb}KB base64]` };
          }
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
  const lateEvents: SdkEntry[] = [];
  const seenLateUuids = new Set<string>();
  let cursor = snapshot.size;
  let partialStillPending = false;
  for (let pass = 0; pass < 8; pass++) {
    const { events: late, readUpTo, hasPartialTail } = readSinceOffsetFromFd(sourceFd, cursor);
    for (const e of late) {
      if (isRawJsonlLine(e)) {
        lateEvents.push(e);
        continue;
      }
      if (e.uuid && seenLateUuids.has(e.uuid)) continue;
      lateEvents.push(e);
      if (e.uuid) seenLateUuids.add(e.uuid);
    }
    cursor = readUpTo;
    partialStillPending = hasPartialTail;
    if (!hasPartialTail) break;
    if (pass < 7) sleepMs(5);
  }

  // An SDK write still in flight would be clobbered: abort, nothing written.
  if (partialStillPending) {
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

  // Staged and renamed into place, as in compactSession.
  const output = [...events, ...lateEvents].map(serializeJsonlRecord).join("\n") + "\n";
  writeFileAtomicSync(path, output, { fsync: true });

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

function archiveOriginals(archivePath: string, snapshotText: string, sessionId: string): void {
  const dir = dirname(archivePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Under the archive lock: the image strip swaps this file by rename.
  withArchiveLockSync(archivePath, () => {
    appendFileDurableSync(archivePath, `# pre-prune snapshot of ${sessionId} at ${new Date().toISOString()}\n${snapshotText}`);
  });
}
