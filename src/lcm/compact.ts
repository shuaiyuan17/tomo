import {
  appendFileSync, existsSync, readFileSync, mkdirSync, unlinkSync,
  openSync, fstatSync, readSync, closeSync, statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { getSdkSessionPath } from "../sessions/index.js";
import { appendFileDurableSync, writeFileAtomicSync, isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { withArchiveLockSync } from "../sessions/archive-lock.js";
import { isRawJsonlLine, parseJsonl, reportRawJsonlLines, serializeJsonlRecord } from "../jsonl.js";
import { errorMessage } from "../error-text.js";
import { removedLoaderIds } from "./loader-ids.js";
import { compactedTailOf } from "./relink.js";
import {
  drainOldInodeAfterRename, readSinceOffsetFromFd, readWholeFileFromFd, sleepMs,
  sweepStaleStagingFiles, type SdkEntry, type SdkEvent,
} from "./transcript-io.js";

// The transcript file IO helpers live in transcript-io.ts; they stay importable
// from here, where they used to be defined.
export {
  drainOldInodeAfterRename, readSinceOffset, readSinceOffsetFromFd, readWholeFile,
  readWholeFileFromFd, sleepMs, sweepStaleStagingFiles, type SdkEntry,
} from "./transcript-io.js";

/**
 * How many of the last removed uuids a summary remembers (`compactedTail`).
 * What a CLI with the session open can still name as a parent is its current
 * leaf or, with tool calls in flight, a record of its last assistant message:
 * a few dozen records at most, attachments included.
 */
const COMPACTED_TAIL_UUIDS = 64;

/** How a compact's line in the trigger file starts. */
const COMPACT_TRIGGER_MARK = "compact ";

/** Path to the compact trigger file for a given session */
export function getCompactTriggerPath(sdkSessionId: string, sdkSessionsDir: string): string {
  return join(sdkSessionsDir, `${sdkSessionId}.compact-trigger`);
}

/**
 * Whether a compact (not only a tool-result prune, which leaves the same
 * file for the same reload) wrote the pending trigger. Read it before
 * checkAndClearCompactTrigger.
 */
export function pendingTriggerIsCompact(sdkSessionId: string, sdkSessionsDir: string): boolean {
  try {
    return readFileSync(getCompactTriggerPath(sdkSessionId, sdkSessionsDir), "utf8").split("\n").some((line) => line.startsWith(COMPACT_TRIGGER_MARK));
  } catch {
    return false;
  }
}

/** Check if a compact happened and clear the trigger */
export function checkAndClearCompactTrigger(sdkSessionId: string, sdkSessionsDir: string): boolean {
  const triggerPath = getCompactTriggerPath(sdkSessionId, sdkSessionsDir);
  // Unlink directly and treat ENOENT as "no trigger": an existsSync pre-check
  // races with a concurrent caller clearing the same trigger, and the loser's
  // unlinkSync would throw out of post-turn bookkeeping.
  try {
    unlinkSync(triggerPath);
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

export interface CompactRequest {
  /** SDK session ID to compact */
  sdkSessionId: string;
  /** Claude SDK project directory derived from the configured workspace. */
  sdkSessionsDir: string;
  /** Start index in the event list (inclusive, 0-based among user/assistant events) */
  fromIdx: number;
  /** End index in the event list (inclusive) */
  toIdx: number;
  /** The summary text (generated externally via SDK query) */
  summary: string;
  /** Path to the transcript archive file */
  transcriptPath: string;
  /**
   * Optional block tag for hierarchical rollups (e.g. "daily 2026-04-17",
   * "weekly 2026-W16"). If a summary event with the same blockTag already
   * exists in the session, the range is expanded to include it so the new
   * summary replaces the old one — supports in-place rebuild (mid-day daily
   * refresh, re-running a weekly rollup, etc).
   */
  blockTag?: string;
  /**
   * Drop lines that cannot be parsed instead of preserving them verbatim.
   * Off by default, and there is no reason to turn it on except to deliberately
   * discard corruption that is jamming a session — see `tomo lcm compact
   * --drop-unparseable`. The dropped bytes are not archived anywhere.
   */
  dropUnparseable?: boolean;
  /**
   * Expected UUIDs of the events at fromIdx/toIdx, captured at range-resolution
   * time. If the file was rewritten between resolution and this call (e.g. two
   * compacts chained in one turn), conversation indices shift; a mismatch here
   * aborts instead of compacting the wrong events. Undefined anchors skip the
   * check (back-compat / anchor event had no uuid).
   */
  expectedFirstUuid?: string;
  expectedLastUuid?: string;
  /**
   * The range by record uuid instead (forced compaction, which works on the
   * active parentUuid chain, where positions among ALL records mean nothing).
   * When both are set, `fromIdx`/`toIdx` are ignored: the range is the file
   * span from the record `fromUuid` through `toUuid`, both user/assistant
   * records, the first not after the second. Either one missing refuses the
   * rewrite (the file changed since the range was chosen).
   */
  fromUuid?: string;
  toUuid?: string;
  /**
   * @internal Test hook: mutate the rewritten event list before it is checked
   * or published, to simulate a bug in the rewrite (e.g. a missed re-point).
   */
  corruptRewriteForTest?: (events: SdkEntry[]) => void;
  /** @internal Test hook for simulating SDK appends in the final pre-rename window. */
  beforeRenameForTest?: () => void;
  /** @internal Test hook for simulating SDK writes through a pre-rename fd. */
  afterRenameForTest?: () => void;
}

export interface CompactResult {
  success: boolean;
  eventsRemoved: number;
  eventsAfter: number;
  error?: string;
  /**
   * Existing summary blocks with the request's blockTag that this rewrite
   * replaced (a rerun of the same rollup). Each was also written to the
   * archive as a `_superseded` record. Absent when nothing was replaced.
   */
  replaced?: ReplacedBlock[];
}

/** A summary block a rebuild replaced, as reported to the caller. */
export interface ReplacedBlock {
  blockTag: string;
  /** Length (characters) of the replaced block's summary text. */
  length: number;
}

/**
 * Compact a range of events in an SDK session JSONL file.
 *
 * Replaces events[fromIdx..toIdx] (among user/assistant events) with a single
 * summary message, fixes the parentUuid chain, and archives the originals.
 */
export function compactSession(req: CompactRequest): CompactResult {
  const opened = openForRewrite(req);
  if ("success" in opened) return opened;
  const { path, sourceFd } = opened;
  try {
    const prepared = prepareRewrite(req, sourceFd);
    if ("success" in prepared) return prepared;
    return publishRewrite(req, path, sourceFd, prepared);
  } finally {
    // Holding this fd keeps the old inode readable after rename, so we can
    // drain SDK writes that land there. Once closed, any SDK writer that had
    // opened the old path pre-rename but delayed writing past our drain window
    // can still write unreachable bytes. Without SDK lock cooperation, that
    // "fd opened but idle" tail is the remaining residual boundary.
    closeSync(sourceFd);
  }
}

/** What a gate sees of a rewrite that is staged but not yet published. */
export interface StagedRewrite {
  /** The rewritten file content as built from the snapshot. */
  output: string;
  /** uuid of the summary event the rewrite inserts. */
  summaryUuid: string;
  /**
   * Loader-visible ids (see `loaderVisibleId`) of every event the rewrite
   * removes, including a rebuilt block: what the SDK's loader will no longer
   * show. Not the same as the file uuids used for parentUuid re-pointing.
   */
  removedLoaderIds: ReadonlySet<string>;
  /** Kept events whose parent the rewrite removed (see `danglingParents`); anything but 0 is a broken rewrite. */
  danglingParents: number;
}

/**
 * `compactSession` with an async gate between building the rewrite and
 * publishing it. The gate returns undefined to let the rewrite publish, or an
 * error to refuse it: a refused rewrite archives nothing, renames nothing and
 * writes no trigger — the session file is untouched. Anything the SDK appends
 * while the gate runs is picked up by the same late-arrival splice that covers
 * appends during the rewrite itself.
 */
export async function compactSessionGated(
  req: CompactRequest,
  gate: (staged: StagedRewrite) => Promise<string | undefined>,
): Promise<CompactResult> {
  const opened = openForRewrite(req);
  if ("success" in opened) return opened;
  const { path, sourceFd } = opened;
  try {
    const prepared = prepareRewrite(req, sourceFd);
    if ("success" in prepared) return prepared;
    const removedIds = removedLoaderIds(prepared.allEvents, (i) => prepared.removeSet.has(i));
    const refusal = await gate({
      output: prepared.newEvents.map(serializeJsonlRecord).join("\n") + "\n",
      summaryUuid: prepared.summaryUuid,
      removedLoaderIds: removedIds,
      danglingParents: danglingParents(prepared.newEvents, prepared.removedUuids),
    });
    const refused = (error: string): CompactResult =>
      ({ success: false, eventsRemoved: 0, eventsAfter: prepared.allEvents.length, error });
    if (refusal !== undefined) return refused(refusal);

    const spliced = spliceLateAppends(req, sourceFd, prepared);
    if ("success" in spliced) return spliced;
    // Lines the SDK appended while the gate ran are now part of the output
    // (re-pointed by the usual rule). They can move the leaf — a new branch —
    // so what would be published is no longer what was checked: check the
    // final content again. Usually nothing arrived and this costs nothing.
    if (spliced.lateAppended > 0) {
      const second = await gate({
        output: prepared.newEvents.map(serializeJsonlRecord).join("\n") + "\n",
        summaryUuid: prepared.summaryUuid,
        removedLoaderIds: removedIds,
        danglingParents: danglingParents(prepared.newEvents, prepared.removedUuids),
      });
      if (second !== undefined) return refused(second);
    }

    // The gate is async: another rewriter (a `--no-daemon-check` CLI run, a
    // restore) may have replaced the session file meanwhile. Publishing now
    // would overwrite that file with a rewrite of the one before it.
    if (!pathStillOnInode(path, sourceFd)) {
      log.warn({ sessionId: req.sdkSessionId }, "Compact aborted: session file replaced during validation");
      return refused("Session transcript was replaced during validation; nothing was written — re-resolve the range and retry");
    }
    return commitRewrite(req, path, sourceFd, prepared, spliced);
  } finally {
    closeSync(sourceFd); // see compactSession
  }
}

/** True while `path` still names the inode `fd` was opened on (same dev + ino). */
function pathStillOnInode(path: string, fd: number): boolean {
  try {
    const opened = fstatSync(fd);
    const current = statSync(path);
    return opened.dev === current.dev && opened.ino === current.ino;
  } catch {
    return false;
  }
}

/** Validation shared by both entry points, then the source fd the rewrite reads through. */
function openForRewrite(req: CompactRequest): CompactResult | { path: string; sourceFd: number } {
  // Before anything else: clear out staging corpses. A compact/prune killed
  // between writing its temp file and renaming it (SIGKILL, an OOM, a laptop
  // lid) leaves a FULL COPY of the session file behind under a name nothing
  // will ever look at again, and these sessions run to tens of megabytes. The
  // in-process error paths already unlink their own, so anything still here
  // after an hour belongs to a process that is not coming back.
  sweepStaleStagingFiles(req.sdkSessionsDir);

  // A blank summary would replace the whole period with an empty block and
  // archive the originals out of the live session — reported as success. This
  // happens in practice when the caller builds the text with
  // `--summary "$(cat file)"` and the file is gone (a reboot clears /tmp): the
  // shell substitutes "" and commander accepts it as a value. Refuse before
  // touching anything, for every entry point (CLI levels, `compact`, MCP).
  if (req.summary.trim() === "") {
    return {
      success: false, eventsRemoved: 0, eventsAfter: 0,
      error: "Summary is empty — refusing to replace events with a blank block",
    };
  }

  const path = getSdkSessionPath(req.sdkSessionId, req.sdkSessionsDir);
  if (!existsSync(path)) {
    return { success: false, eventsRemoved: 0, eventsAfter: 0, error: "Session file not found" };
  }

  return { path, sourceFd: openSync(path, "r") };
}

interface PreparedRewrite {
  allEvents: SdkEntry[];
  removeSet: Set<number>;
  removedUuids: Set<string>;
  summaryUuid: string;
  newEvents: SdkEntry[];
  bytesAtRead: number;
}

function prepareRewrite(req: CompactRequest, sourceFd: number): PreparedRewrite | CompactResult {
  // Atomic read: open once, fstat the FD, then read exactly that many bytes.
  // `bytesAtRead` is pinned to the last-newline boundary (NOT current EOF) so
  // that any partial mid-write tail stays *outside* the snapshot — the
  // late-splice loop will see it as `hasPartialTail` and either consume it
  // on a later pass or abort the compact. Doing `statSync` then
  // `readFileSync` separately would let an SDK append slip into both reads
  // (counted in `allEvents` AND in the late tail), producing duplicate uuids.
  const snapshot = readWholeFileFromFd(sourceFd);
  const bytesAtRead = snapshot.size;
  // preserveUnparseable: this function REWRITES the file it just read, so a
  // line that only the parser could not understand must still be in the
  // output. Carried lines have no `type`, so they never enter convIndices,
  // never anchor a range, and are never archived — they are only relocated.
  const allEvents: SdkEntry[] = req.dropUnparseable
    ? parseJsonl<SdkEvent>(snapshot.text)
    : parseJsonl<SdkEvent>(snapshot.text, { preserveUnparseable: true });
  if (!req.dropUnparseable) {
    reportRawJsonlLines(allEvents, { sessionId: req.sdkSessionId, op: "compact" });
  }

  // Separate conversation events (user/assistant) from metadata events
  // We need to track the original indices so we can reconstruct
  const convIndices: number[] = []; // indices into allEvents for user/assistant
  for (let i = 0; i < allEvents.length; i++) {
    const entry = allEvents[i];
    if (isRawJsonlLine(entry)) continue;
    if (entry.type === "user" || entry.type === "assistant") {
      convIndices.push(i);
    }
  }

  let removeStartGlobal: number;
  let removeEndGlobal: number;
  if (req.fromUuid && req.toUuid) {
    const at = (uuid: string) => convIndices.find((i) => {
      const e = allEvents[i];
      return !isRawJsonlLine(e) && e.uuid === uuid;
    });
    const a = at(req.fromUuid);
    const b = at(req.toUuid);
    if (a === undefined || b === undefined || a > b) {
      return {
        success: false, eventsRemoved: 0, eventsAfter: allEvents.length,
        error: a === undefined || b === undefined
          ? "Range anchors moved (file rewritten since range resolution); re-resolve the range and retry"
          : `Invalid range: ${req.fromUuid} is after ${req.toUuid}`,
      };
    }
    removeStartGlobal = a;
    removeEndGlobal = b;
  } else {
    if (req.fromIdx < 0 || req.toIdx >= convIndices.length || req.fromIdx > req.toIdx) {
      return {
        success: false, eventsRemoved: 0, eventsAfter: allEvents.length,
        error: `Invalid range: ${req.fromIdx}-${req.toIdx} (${convIndices.length} conversation events)`,
      };
    }
    // Map fromIdx/toIdx (conversation-relative) to allEvents indices
    removeStartGlobal = convIndices[req.fromIdx];
    removeEndGlobal = convIndices[req.toIdx];
  }

  // convIndices only ever holds real events, so these two are never carriers;
  // the guard is what tells the compiler that, and is a genuine abort if the
  // invariant is ever broken.
  const firstAnchor = allEvents[removeStartGlobal];
  const lastAnchor = allEvents[removeEndGlobal];
  if (isRawJsonlLine(firstAnchor) || isRawJsonlLine(lastAnchor)) {
    return {
      success: false, eventsRemoved: 0, eventsAfter: allEvents.length,
      error: "Internal: compaction range anchor resolved to an unparseable line",
    };
  }

  if (
    (req.expectedFirstUuid && firstAnchor.uuid !== req.expectedFirstUuid) ||
    (req.expectedLastUuid && lastAnchor.uuid !== req.expectedLastUuid)
  ) {
    log.warn({
      sessionId: req.sdkSessionId,
      fromIdx: req.fromIdx,
      toIdx: req.toIdx,
      expectedFirstUuid: req.expectedFirstUuid,
      actualFirstUuid: firstAnchor.uuid,
      expectedLastUuid: req.expectedLastUuid,
      actualLastUuid: lastAnchor.uuid,
    }, "Compact aborted: range anchors moved");
    return {
      success: false,
      eventsRemoved: 0,
      eventsAfter: allEvents.length,
      error: "Range anchors moved (file rewritten since range resolution); re-resolve the range and retry",
    };
  }

  const origStartGlobal = removeStartGlobal;
  const origEndGlobal = removeEndGlobal;

  // Rebuild semantics: if blockTag matches an existing summary event, expand
  // the range to include it so the new summary replaces the old in place.
  if (req.blockTag) {
    for (let i = 0; i < allEvents.length; i++) {
      const entry = allEvents[i];
      if (isRawJsonlLine(entry)) continue;
      if (entry.isCompactSummary && entry.blockTag === req.blockTag) {
        if (i < removeStartGlobal) removeStartGlobal = i;
        if (i > removeEndGlobal) removeEndGlobal = i;
      }
    }

    const gapConflict = findUnrelatedSummaryInExpansionGap(
      allEvents,
      req.blockTag,
      removeStartGlobal,
      removeEndGlobal,
      origStartGlobal,
      origEndGlobal,
    );
    if (gapConflict) {
      log.warn({
        sessionId: req.sdkSessionId,
        blockTag: req.blockTag,
        conflictTag: gapConflict.tag,
        conflictIndex: gapConflict.index,
        leftGapStart: removeStartGlobal,
        leftGapEnd: origStartGlobal - 1,
        rightGapStart: origEndGlobal + 1,
        rightGapEnd: removeEndGlobal,
      }, "Compact aborted: blockTag expansion would swallow unrelated summary block");
      return {
        success: false,
        eventsRemoved: 0,
        eventsAfter: allEvents.length,
        error: `blockTag expansion would swallow unrelated summary block "${gapConflict.tag}" at index ${gapConflict.index}; ` +
          "adjust the time range to include it explicitly or drop --block-tag",
      };
    }
  }

  // Find events to remove: all events between removeStartGlobal and removeEndGlobal (inclusive),
  // including any metadata events (queue-operation, last-prompt, attachment) that sit between them
  const removeSet = new Set<number>();
  for (let i = removeStartGlobal; i <= removeEndGlobal; i++) {
    // A line we could not parse is not something we can claim to have
    // summarized, and archiveEvents would write `{"_archived":true}` with no
    // payload. It is carried through to the output below instead.
    if (isRawJsonlLine(allEvents[i])) continue;
    removeSet.add(i);
  }

  // Find the parentUuid chain endpoints. Expansion only ever moves the bounds
  // onto an isCompactSummary event, so this is a real event too.
  const firstRemoved = allEvents[removeStartGlobal];
  if (isRawJsonlLine(firstRemoved)) {
    return {
      success: false, eventsRemoved: 0, eventsAfter: allEvents.length,
      error: "Internal: compaction range start resolved to an unparseable line",
    };
  }
  const parentBeforeRange = firstRemoved.parentUuid;

  // Create the summary event
  const summaryUuid = randomUUID();
  const prefix = req.blockTag
    ? `[${req.blockTag} — ${removeSet.size} events summarized]`
    : `[Compacted section — ${removeSet.size} events summarized]`;
  const summaryEvent: SdkEvent = {
    parentUuid: parentBeforeRange ?? null,
    type: "user",
    message: {
      role: "user",
      content: `${prefix}\n\n${req.summary}`,
    },
    uuid: summaryUuid,
    isSidechain: false,
    isCompactSummary: true,
    ...(req.blockTag ? { blockTag: req.blockTag } : {}),
    timestamp: firstRemoved.timestamp,
    sessionId: req.sdkSessionId,
    // Copy common fields from the first removed event
    userType: firstRemoved.userType ?? "external",
    entrypoint: firstRemoved.entrypoint ?? "cli",
    cwd: firstRemoved.cwd ?? "",
    version: firstRemoved.version ?? "2.1.94",
    gitBranch: firstRemoved.gitBranch ?? "HEAD",
    slug: firstRemoved.slug ?? "",
  };

  // Collect UUIDs of every removed event so we can re-stitch any post-range event
  // whose parent pointed into the removed range. The SDK walks parentUuid back from
  // the leaf to build the API payload; any broken link here silently falls back to
  // timestamp-based stitching, which skips the summary.
  const removedUuids = new Set<string>();
  for (const idx of removeSet) {
    const entry = allEvents[idx];
    if (isRawJsonlLine(entry)) continue; // removeSet already excludes these
    // What a removed summary had replaced is now replaced by this one.
    for (const uuid of compactedTailOf(entry)) removedUuids.add(uuid);
    if (entry.uuid) removedUuids.add(entry.uuid);
  }
  // For records a CLI with the session open writes after this (relink.ts).
  summaryEvent.compactedTail = [...removedUuids].slice(-COMPACTED_TAIL_UUIDS);

  const newEvents: SdkEntry[] = [];

  for (let i = 0; i < removeStartGlobal; i++) {
    newEvents.push(allEvents[i]);
  }

  newEvents.push(summaryEvent);

  // Unparseable lines that sat inside the collapsed range. The span they were
  // in is gone, so "in place" is immediately after the summary that replaced
  // it — the closest surviving position, and still before everything that
  // followed them.
  for (let i = removeStartGlobal; i <= removeEndGlobal; i++) {
    if (isRawJsonlLine(allEvents[i])) newEvents.push(allEvents[i]);
  }

  for (let i = removeEndGlobal + 1; i < allEvents.length; i++) {
    const entry = allEvents[i];
    if (isRawJsonlLine(entry)) {
      newEvents.push(entry);
      continue;
    }
    const event = { ...entry };
    if (event.parentUuid && removedUuids.has(event.parentUuid)) {
      event.parentUuid = summaryUuid;
    }
    newEvents.push(event);
  }

  req.corruptRewriteForTest?.(newEvents);
  return { allEvents, removeSet, removedUuids, summaryUuid, newEvents, bytesAtRead };
}

/**
 * Kept events whose parent this rewrite removed. The loader check
 * (chain-check.ts) only sees the active chain; this covers every record.
 * Events with no parent (several roots are legal) and events whose parent was
 * already missing before the rewrite are not counted.
 */
function danglingParents(newEvents: readonly SdkEntry[], removedUuids: ReadonlySet<string>): number {
  const present = new Set<string>();
  for (const e of newEvents) if (!isRawJsonlLine(e) && e.uuid) present.add(e.uuid);
  return newEvents.filter((e) =>
    !isRawJsonlLine(e) && e.parentUuid && removedUuids.has(e.parentUuid) && !present.has(e.parentUuid)).length;
}

function publishRewrite(req: CompactRequest, path: string, sourceFd: number, prepared: PreparedRewrite): CompactResult {
  const spliced = spliceLateAppends(req, sourceFd, prepared);
  if ("success" in spliced) return spliced;
  return commitRewrite(req, path, sourceFd, prepared, spliced);
}

interface LateSplice {
  cursor: number;
  lateAppended: number;
  seenLateUuids: Set<string>;
}

function spliceLateAppends(req: CompactRequest, sourceFd: number, prepared: PreparedRewrite): LateSplice | CompactResult {
  const { allEvents, removedUuids, summaryUuid, newEvents, bytesAtRead } = prepared;
  // Late-arrival splice: re-read any bytes the SDK appended after our initial
  // read. These are events written while we were processing — typically the
  // agent's own thinking/tool_use that triggered this compact via Bash. If we
  // truncate-rewrite without splicing them in, they're lost and any later
  // tool_result lands with a parentUuid pointing at a vanished tool_use.
  //
  // Loop: re-read the tail and splice events one pass at a time, advancing
  // the cursor only to the precise offset readSinceOffset reports as fully
  // consumed (NOT a fresh statSync — that would skip bytes appended between
  // readSinceOffset's internal fstat and the outer stat). When a pass
  // observes a partial trailing line (SDK mid-write in another process),
  // sleep briefly before retrying so the SDK process gets scheduled and can
  // flush the rest. If the partial is *still* pending after all retries,
  // abort the compact rather than rename and clobber the partial bytes.
  let cursor = bytesAtRead;
  let lateAppended = 0;
  const seenLateUuids = new Set<string>();
  let partialStillPending = false;
  for (let pass = 0; pass < 8; pass++) {
    const { events: lateEvents, readUpTo, hasPartialTail } = readSinceOffsetFromFd(sourceFd, cursor);
    for (const e of lateEvents) {
      if (isRawJsonlLine(e)) {
        newEvents.push(e);
        lateAppended++;
        continue;
      }
      // Defense in depth against the duplication race: skip any uuid we've
      // already spliced in. (The atomic read above should make this
      // impossible, but a duplicated splice would corrupt the chain.)
      if (e.uuid && seenLateUuids.has(e.uuid)) continue;
      const event = { ...e };
      if (event.parentUuid && removedUuids.has(event.parentUuid)) {
        event.parentUuid = summaryUuid;
      }
      newEvents.push(event);
      lateAppended++;
      if (e.uuid) seenLateUuids.add(e.uuid);
    }
    cursor = readUpTo;
    partialStillPending = hasPartialTail;
    if (!hasPartialTail) break; // file consumed cleanly through EOF
    // Sub-ms partial: yield enough wall time for the SDK process to flush.
    // 5ms × up-to-7 retries = 35ms worst case, plenty for kernel scheduling.
    if (pass < 7) sleepMs(5);
  }

  // If the SDK is mid-write through the final retry, the file still ends in
  // a partial line. Renaming now would clobber those bytes (the rename
  // unlinks the old inode; the SDK re-opens the path on next append, so the
  // partial bytes are unreachable). Abort instead — the caller's retry path
  // will pick this back up once the SDK finishes its write.
  if (partialStillPending) {
    log.warn({
      sessionId: req.sdkSessionId,
      fromIdx: req.fromIdx,
      toIdx: req.toIdx,
    }, "Compact aborted: SDK partial write still pending after retries");
    return {
      success: false,
      eventsRemoved: 0,
      eventsAfter: allEvents.length,
      error: "Partial SDK write in flight; retry",
    };
  }

  return { cursor, lateAppended, seenLateUuids };
}

function commitRewrite(
  req: CompactRequest, path: string, sourceFd: number, prepared: PreparedRewrite, spliced: LateSplice,
): CompactResult {
  const { allEvents, removeSet, removedUuids, summaryUuid, newEvents } = prepared;
  const { cursor, seenLateUuids } = spliced;
  let { lateAppended } = spliced;
  // Archive the removed events to the transcript BEFORE the rewrite is
  // published. The ordering picks between two failure modes and this is the
  // recoverable one:
  //
  //   archive-after-rename: the rename commits, then the archive throws
  //     (ENOSPC, EACCES, a transcript directory that is not a directory) —
  //     and the events are gone. They are not in the session file any more
  //     and they never reached `_archive_<sdkSessionId>.jsonl`. The throw
  //     also skips the post-rename old-inode drain and the trigger file, and
  //     escapes `compactSession` as a raw stack rather than a result the CLI
  //     can print as `{"status":"error"}`. Nothing recovers that.
  //
  //   archive-before-rename: the archive lands, the rewrite then fails, and
  //     the transcript holds events that are still in the session too. The
  //     retry used to append them a second time — which is why this moved.
  //     `archiveEvents` now skips uuids already present in the archive tail,
  //     so the retry is a no-op and the duplicate never happens.
  //
  // A failure here is therefore reported, not thrown, and leaves the session
  // file exactly as it was: everything above this line is undone by simply
  // not renaming.
  // Replaced blocks (a rerun of the same rollup) are recorded as superseded
  // in the same append, so they share this ordering: written only once the
  // gate has passed, and before the rewrite is published.
  const superseded = supersededRecords(req, prepared);
  try {
    archiveEvents(req.transcriptPath, allEvents, removeSet, superseded);
  } catch (err) {
    log.warn({
      err,
      sessionId: req.sdkSessionId,
      transcriptPath: req.transcriptPath,
    }, "Compact aborted: could not archive the removed events");
    return {
      success: false,
      eventsRemoved: 0,
      eventsAfter: allEvents.length,
      error: `Could not archive removed events to ${req.transcriptPath}: ` +
        `${errorMessage(err)}; session left unchanged`,
    };
  }

  // Atomic write: stage the new content in a sibling temp file and rename
  // into place. The rename is atomic at the filesystem level, so the SDK's
  // appender (which re-opens the path on each append) either sees the old
  // file fully or the new file fully — never a half-written state. The
  // post-rename drain below covers appends that land on the old inode after
  // this final tail read.
  //
  // `writeFileAtomicSync` is that staging, and its temp name carries pid +
  // uuid: `tomo lcm` is a CLI, so two invocations — an agent-triggered
  // compact and a hand-run one, or two sessions' housekeeping turns — can be
  // staging over the same session file at once, and one fixed staging name
  // means one writes into the file the other is about to publish. It also
  // unlinks its own corpse on failure instead of leaving a full copy of the
  // session beside it, and preserves the file's mode across the rename.
  const output = newEvents.map(serializeJsonlRecord).join("\n") + "\n";
  writeFileAtomicSync(path, output, { fsync: true, beforeRename: req.beforeRenameForTest });
  req.afterRenameForTest?.();

  // The final pre-rename tail read still has a tiny race: the SDK can open
  // the old path just before our rename and complete an append to that old
  // inode after the tail read. Keep our read fd to the old inode alive across
  // rename and drain any complete JSONL lines from it into the new file.
  const postRenameDrain = drainOldInodeAfterRename({
    sourceFd,
    startOffset: cursor,
    path,
    removedUuids,
    summaryUuid,
    seenLateUuids,
  });
  lateAppended += postRenameDrain.appended;
  if (postRenameDrain.partialStillPending) {
    // Unlike the pre-rename splice, we cannot abort after rename has committed.
    // Keep the repaired file and warn; a future retry/repair can inspect it.
    log.warn({
      sessionId: req.sdkSessionId,
      fromIdx: req.fromIdx,
      toIdx: req.toIdx,
    }, "Post-rename old-inode drain stopped with partial SDK write still pending");
  }

  // Write trigger file so the harness knows to reload the session
  appendFileSync(getCompactTriggerPath(req.sdkSessionId, req.sdkSessionsDir), `${COMPACT_TRIGGER_MARK}${new Date().toISOString()}\n`);

  const eventsRemoved = removeSet.size;
  const eventsAfter = newEvents.length + postRenameDrain.appended;
  log.info({
    sessionId: req.sdkSessionId,
    eventsRemoved,
    eventsAfter,
    fromIdx: req.fromIdx,
    toIdx: req.toIdx,
    lateAppended,
    postRenameDrained: postRenameDrain.appended,
    postRenamePartialPending: postRenameDrain.partialStillPending,
  }, "Session compacted");

  const replaced = superseded.map((r) => ({ blockTag: r.blockTag, length: r.length }));
  return {
    success: true,
    eventsRemoved,
    eventsAfter,
    ...(replaced.length > 0 ? { replaced } : {}),
  };
}

/**
 * One archive line recording a summary block that a rebuild replaced. The
 * removed block is archived as an ordinary `_archived` event too; this record
 * is what marks it as superseded (which block, when) and carries its text in
 * plain form, so a worse rerun can be undone by hand.
 *
 * It names no replacement block: it is written before the rename publishes,
 * and a publish that fails leaves the record behind while the retry builds a
 * new summary uuid — a pointer to the replacement would name a block that was
 * never published.
 *
 * Deliberately has no `type` / `uuid`: the archive search only reads
 * user/assistant events (the `_archived` copy already covers that), and the
 * archive dedupe keys on `uuid`. Superseded records dedupe on
 * (`supersededUuid`, hash of `summary`) instead.
 */
interface SupersededRecord {
  _superseded: true;
  _archivedAt: string;
  blockTag: string;
  supersededUuid?: string;
  supersededTimestamp?: string;
  summary: string;
  length: number;
}

/** The blocks a rebuild replaces: removed summary events carrying the request's blockTag. */
function supersededRecords(req: CompactRequest, prepared: PreparedRewrite): SupersededRecord[] {
  if (!req.blockTag) return [];
  const records: SupersededRecord[] = [];
  for (const idx of Array.from(prepared.removeSet).sort((a, b) => a - b)) {
    const event = prepared.allEvents[idx];
    if (isRawJsonlLine(event)) continue;
    if (!event.isCompactSummary || event.blockTag !== req.blockTag) continue;
    const content = event.message?.content;
    const summary = typeof content === "string" ? content : JSON.stringify(content ?? "");
    records.push({
      _superseded: true,
      _archivedAt: new Date().toISOString(),
      blockTag: req.blockTag,
      ...(event.uuid ? { supersededUuid: event.uuid } : {}),
      ...(event.timestamp ? { supersededTimestamp: event.timestamp } : {}),
      summary,
      length: summary.length,
    });
  }
  return records;
}

function findUnrelatedSummaryInExpansionGap(
  events: readonly SdkEntry[],
  blockTag: string,
  removeStartGlobal: number,
  removeEndGlobal: number,
  origStartGlobal: number,
  origEndGlobal: number,
): { index: number; tag: string } | null {
  for (let i = removeStartGlobal; i < origStartGlobal; i++) {
    const conflict = unrelatedSummaryConflict(events[i], blockTag, i);
    if (conflict) return conflict;
  }
  for (let i = origEndGlobal + 1; i <= removeEndGlobal; i++) {
    const conflict = unrelatedSummaryConflict(events[i], blockTag, i);
    if (conflict) return conflict;
  }
  return null;
}

function unrelatedSummaryConflict(
  event: SdkEntry,
  blockTag: string,
  index: number,
): { index: number; tag: string } | null {
  // A line nobody could parse is not a summary block.
  if (isRawJsonlLine(event)) return null;
  if (!event.isCompactSummary) return null;
  if (event.blockTag === blockTag) return null;
  return { index, tag: event.blockTag ?? "legacy" };
}

/**
 * How much of the archive tail to scan for uuids that are already there.
 *
 * The duplicate this guards against is a retry of a compact that archived its
 * range and then failed to publish the rewrite, so the lines it would repeat
 * are the newest ones in the file — a bounded tail is enough, and the whole
 * transcript (which grows without limit) is not something to parse on every
 * compact. Both caps apply; whichever bites first wins.
 */
const ARCHIVE_DEDUPE_TAIL_BYTES = 4 * 1024 * 1024;
const ARCHIVE_DEDUPE_TAIL_LINES = 5000;

/**
 * uuids of the events in the tail of an existing archive file.
 *
 * Best-effort by construction: an unreadable or unparseable archive yields an
 * empty set, which only means the caller archives the range as it always did.
 */
function archivedUuidsInTail(transcriptPath: string): Set<string> {
  const uuids = new Set<string>();
  if (!existsSync(transcriptPath)) return uuids;
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return uuids;
    const want = Math.min(size, ARCHIVE_DEDUPE_TAIL_BYTES);
    const start = size - want;
    const buf = Buffer.allocUnsafe(want);
    let read = 0;
    while (read < want) {
      const n = readSync(fd, buf, read, want - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const lines = buf.subarray(0, read).toString("utf-8").split("\n");
    // A byte-offset start almost never lands on a line boundary, so the first
    // chunk is half a line. Drop it rather than fail to parse it.
    if (start > 0) lines.shift();
    for (const line of lines.slice(-ARCHIVE_DEDUPE_TAIL_LINES)) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as {
          uuid?: unknown; _superseded?: unknown; supersededUuid?: unknown; summary?: unknown;
        };
        if (typeof parsed?.uuid === "string") uuids.add(parsed.uuid);
        if (parsed?._superseded === true && typeof parsed.summary === "string") {
          uuids.add(supersededKey(typeof parsed.supersededUuid === "string" ? parsed.supersededUuid : undefined, parsed.summary));
        }
      } catch { /* a line we cannot read is a line we cannot dedupe on */ }
    }
  } catch (err) {
    log.debug({ err, transcriptPath }, "Could not read the archive tail for dedupe");
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
  return uuids;
}

/**
 * Dedupe key for a superseded record: the replaced block's uuid plus a hash of
 * its text, kept apart from plain event uuids. A retried rerun replaces the
 * same block with the same text, so it maps to the same key.
 */
function supersededKey(uuid: string | undefined, summary: string): string {
  const hash = createHash("sha256").update(summary).digest("hex");
  return `superseded:${uuid ?? ""}:${hash}`;
}

/**
 * Archive removed events to a transcript JSONL file.
 *
 * Idempotent over the archive's tail: an event whose uuid is already there is
 * not written again. That is what lets the archive run BEFORE the session
 * rewrite is published (see the call site) — a compact that archives and then
 * fails to publish can simply be re-run, instead of leaving the events in
 * neither place if the ordering were reversed and the archive threw.
 */
function archiveEvents(
  transcriptPath: string,
  allEvents: readonly SdkEntry[],
  removeSet: Set<number>,
  superseded: readonly SupersededRecord[] = [],
): void {
  const dir = dirname(transcriptPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const alreadyArchived = archivedUuidsInTail(transcriptPath);
  const archiveLines: string[] = [];
  let skipped = 0;
  for (const idx of Array.from(removeSet).sort((a, b) => a - b)) {
    const event = allEvents[idx];
    // removeSet never contains a carrier — archiving one would write an
    // `{_archived:true}` stub with no payload and claim it was summarized.
    if (isRawJsonlLine(event)) continue;
    // An event with no uuid cannot be recognised on a retry; archiving it
    // twice is better than losing it.
    if (event.uuid && alreadyArchived.has(event.uuid)) { skipped++; continue; }
    archiveLines.push(JSON.stringify({
      _archived: true,
      _archivedAt: new Date().toISOString(),
      _originalIdx: idx,
      ...event,
    }));
  }

  // Superseded-block records, deduped the same way so a retried rerun does
  // not record the same replaced block twice. Same append as the events.
  for (const record of superseded) {
    if (alreadyArchived.has(supersededKey(record.supersededUuid, record.summary))) { skipped++; continue; }
    archiveLines.push(JSON.stringify(record));
  }

  if (skipped > 0) {
    log.info({ transcriptPath, skipped, archived: archiveLines.length }, "Archive skipped events already in the transcript");
  }
  if (archiveLines.length === 0 && skipped === 0) return;
  // With nothing new to write it still syncs: the lines found there may be from a try whose sync failed.
  // On disk before the rewrite drops them from the session (a power loss must not take both).
  // Under the archive lock: the image strip swaps this file by rename.
  withArchiveLockSync(transcriptPath, () => appendFileDurableSync(transcriptPath, archiveLines.map((line) => `${line}\n`).join("")));
}
