import { closeSync, copyFileSync, fstatSync, openSync, readSync } from "node:fs";
import { log } from "../logger.js";
import { isEnoent, refuseIfReplaced, writeFileAtomicSync } from "../fs-utils.js";
import { isRawJsonlLine, parseJsonl, reportRawJsonlLines, serializeJsonlRecord } from "../jsonl.js";
import { drainOldInodeAfterRename, readLateAppends, readWholeFileFromFd, type SdkEntry, type SdkEvent } from "../lcm/transcript-io.js";
import type { SessionMessage } from "./types.js";
import { getSdkSessionPath } from "./store.js";
import { errorMessage } from "../error-text.js";
import { isRecord } from "../is-record.js";

const EMPTY_TEXT_PLACEHOLDER = "[empty text block repaired by Tomo]";

export interface SdkSessionRepairResult {
  path: string;
  repaired: boolean;
  changedEvents: number;
  changedBlocks: number;
  transcriptFilled: number;
  placeholderFilled: number;
  error?: string;
  /** Repaired, but the drain after the rename failed (`drainOldInodeAfterRename`). */
  drainIncomplete?: true;
}

export function repairSdkSessionForResume(
  sessionId: string,
  transcript: SessionMessage[] | undefined,
  sdkSessionsDir: string,
): SdkSessionRepairResult {
  return repairSdkSessionFile(getSdkSessionPath(sessionId, sdkSessionsDir), transcript);
}

export function repairSdkSessionFile(path: string, transcript: SessionMessage[] = []): SdkSessionRepairResult {
  const result: SdkSessionRepairResult = {
    path,
    repaired: false,
    changedEvents: 0,
    changedBlocks: 0,
    transcriptFilled: 0,
    placeholderFilled: 0,
  };
  // Read through an fd that stays open to the rename, so a file another
  // rewrite (a compact from a terminal) published meanwhile is not undone.
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if (!isEnoent(err)) result.error = `Could not open the SDK session file: ${errorMessage(err)}`;
    return result;
  }
  try {
    return repairFromFd(path, fd, transcript, result);
  } catch (err) {
    // Only before the publishing rename (a read, the backup copy): the file
    // is as it was, and the resume goes ahead unrepaired. Never a throw, which
    // would fail the session's creation.
    return { ...result, repaired: false, error: `Could not repair the SDK session file: ${errorMessage(err)}` };
  } finally {
    closeSync(fd);
  }
}

/**
 * As the other rewriters of a live SDK file (lcm/transcript-io.ts): a snapshot
 * to the last complete line, unparseable lines carried byte for byte, lines
 * appended meanwhile spliced in before the rename (a line still in flight
 * refuses), and the old inode drained after it. The writer this guards against
 * is another process on the same file: an orphan CLI, or a `claude --resume`
 * in a terminal. A last line that is a whole object without its newline counts
 * as complete (`unterminatedRecordAt`).
 */
function repairFromFd(path: string, fd: number, transcript: SessionMessage[], result: SdkSessionRepairResult): SdkSessionRepairResult {
  const snapshot = readWholeFileFromFd(fd);
  const events: SdkEntry[] = parseJsonl<SdkEvent>(snapshot.text, { preserveUnparseable: true });
  let snapshotEnd = snapshot.size;
  const lastLine = snapshot.hasPartialTail ? unterminatedRecordAt(fd, snapshotEnd) : undefined;
  if (lastLine) {
    events.push(lastLine.event);
    snapshotEnd = lastLine.end;
  }
  if (events.length === 0) return result;
  reportRawJsonlLines(events, { file: path, op: "repair" });

  const assistantTranscript = transcript
    .filter((m) => m.role === "assistant" && m.content.trim())
    .sort((a, b) => a.timestamp - b.timestamp);
  let transcriptCursor = 0;
  const repairAll = (entries: readonly SdkEntry[]) => {
    for (const event of entries) {
      if (isRawJsonlLine(event)) continue;
      let replacementConsumed = false;
      const consumeReplacement = () => {
        if (replacementConsumed) return undefined;
        replacementConsumed = true;
        const replacement = chooseTranscriptReplacement(event, assistantTranscript, transcriptCursor);
        if (!replacement) return undefined;
        transcriptCursor = replacement.nextCursor;
        return replacement.text;
      };
      const repaired = repairSdkEvent(event, consumeReplacement);
      if (repaired.changedBlocks > 0) {
        result.changedEvents++;
        result.changedBlocks += repaired.changedBlocks;
        result.transcriptFilled += repaired.transcriptFilled;
        result.placeholderFilled += repaired.placeholderFilled;
      }
    }
  };
  repairAll(events);
  if (result.changedBlocks === 0) return result;

  const { late, seenLateUuids, cursor: lateEnd, partial } = readLateAppends(fd, snapshotEnd);
  let cursor = lateEnd;
  if (partial) {
    const lateLast = unterminatedRecordAt(fd, cursor);
    if (!lateLast) {
      result.error = "A write to the SDK session file is unfinished; not repaired this time";
      return result;
    }
    late.push(lateLast.event);
    if (lateLast.event.uuid) seenLateUuids.add(lateLast.event.uuid);
    cursor = lateLast.end;
  }
  repairAll(late);

  copyFileSync(path, `${path}.repair.bak`);
  try {
    writeFileAtomicSync(path, [...events, ...late].map(serializeJsonlRecord).join("\n") + "\n", { fsync: true, beforeRename: refuseIfReplaced(path, fd) });
  } catch (err) {
    // FileReplacedError among them: another rewrite published, keep it.
    result.error = errorMessage(err);
    return result;
  }
  const drain = drainOldInodeAfterRename({ sourceFd: fd, startOffset: cursor, path, removedUuids: new Set(), summaryUuid: "", seenLateUuids });
  if (drain.drainIncomplete) result.drainIncomplete = true;
  result.repaired = true;
  log.warn(
    { path, changedEvents: result.changedEvents, changedBlocks: result.changedBlocks },
    "Repaired SDK session empty text blocks before resume",
  );
  return result;
}

/**
 * The bytes from `offset` to EOF, when they hold no newline and are one whole
 * JSON object. No proper prefix of an object parses, so a writer's single
 * `line + "\n"` write seen part way is missing at most its newline: the line is
 * complete, and a newline that lands on the old inode after the rename drains
 * as a blank line. Anything else is a line still in flight.
 */
function unterminatedRecordAt(fd: number, offset: number): { event: SdkEvent; end: number } | undefined {
  const size = fstatSync(fd).size;
  if (size <= offset) return undefined;
  const buf = Buffer.alloc(size - offset);
  let total = 0;
  while (total < buf.length) {
    const n = readSync(fd, buf, total, buf.length - total, offset + total);
    if (n === 0) break;
    total += n;
  }
  const bytes = buf.subarray(0, total);
  if (bytes.includes(0x0a)) return undefined;
  const entries = parseJsonl<SdkEvent>(bytes.toString("utf-8"), { preserveUnparseable: true });
  const [entry] = entries;
  if (entries.length !== 1 || !entry || isRawJsonlLine(entry)) return undefined;
  return { event: entry, end: offset + total };
}

interface RepairEventResult {
  changedBlocks: number;
  transcriptFilled: number;
  placeholderFilled: number;
}

function emptyRepairResult(): RepairEventResult {
  return { changedBlocks: 0, transcriptFilled: 0, placeholderFilled: 0 };
}

function repairSdkEvent(event: unknown, consumeReplacement: () => string | undefined): RepairEventResult {
  if (!isRecord(event)) return emptyRepairResult();
  const message = event.message;
  if (!isRecord(message)) return emptyRepairResult();

  const content = message.content;
  if (Array.isArray(content)) {
    const repaired = repairContentArray(content, consumeReplacement);
    if (repaired.changedBlocks > 0) {
      message.content = repaired.content;
    }
    return repaired;
  }

  if (content === "") {
    const replacement = consumeReplacement();
    message.content = replacement ?? EMPTY_TEXT_PLACEHOLDER;
    return {
      changedBlocks: 1,
      transcriptFilled: replacement ? 1 : 0,
      placeholderFilled: replacement ? 0 : 1,
    };
  }

  return emptyRepairResult();
}

function repairContentArray(
  content: unknown[],
  consumeReplacement: () => string | undefined,
): { content: unknown[] } & RepairEventResult {
  let changedBlocks = 0;
  let transcriptFilled = 0;
  let placeholderFilled = 0;
  const repairedBlocks = content.map((block) => {
    if (!isRecord(block)) return block;
    const nested = block.content;
    if (Array.isArray(nested)) {
      const repaired = repairContentArray(nested, consumeReplacement);
      if (repaired.changedBlocks > 0) {
        block.content = repaired.content;
        changedBlocks += repaired.changedBlocks;
        transcriptFilled += repaired.transcriptFilled;
        placeholderFilled += repaired.placeholderFilled;
      }
    }
    return block;
  });

  const emptyTextBlocks = repairedBlocks.filter(isEmptyTextBlock);
  if (emptyTextBlocks.length === 0) {
    return { content: repairedBlocks, changedBlocks, transcriptFilled, placeholderFilled };
  }

  const nonEmptyBlocks = repairedBlocks.filter((block) => !isEmptyTextBlock(block));
  changedBlocks += emptyTextBlocks.length;
  if (nonEmptyBlocks.length > 0) {
    return { content: nonEmptyBlocks, changedBlocks, transcriptFilled, placeholderFilled };
  }

  const first = emptyTextBlocks[0];
  const replacement = consumeReplacement();
  if (isRecord(first)) {
    first.text = replacement ?? EMPTY_TEXT_PLACEHOLDER;
  }
  if (replacement) {
    transcriptFilled++;
  } else {
    placeholderFilled++;
  }
  return { content: [first], changedBlocks, transcriptFilled, placeholderFilled };
}

function chooseTranscriptReplacement(
  event: unknown,
  assistantTranscript: SessionMessage[],
  cursor: number,
): { text: string; nextCursor: number } | null {
  if (!isRecord(event) || event.type !== "assistant") return null;
  const timestamp = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
  if (!Number.isFinite(timestamp)) return null;

  let best: { msg: SessionMessage; index: number } | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  const windowMs = 120_000;
  for (let i = cursor; i < assistantTranscript.length; i++) {
    const msg = assistantTranscript[i];
    if (msg === undefined) break;
    const delta = Math.abs(msg.timestamp - timestamp);
    if (delta < bestDelta) {
      best = { msg, index: i };
      bestDelta = delta;
    }
    if (msg.timestamp > timestamp + windowMs) break;
  }

  if (best === null || bestDelta > windowMs) return null;
  return { text: best.msg.content, nextCursor: best.index + 1 };
}

function isEmptyTextBlock(value: unknown): boolean {
  return isRecord(value) && value.type === "text" && value.text === "";
}
