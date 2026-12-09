import { closeSync, existsSync, openSync } from "node:fs";
import { log } from "../logger.js";
import { writeFileAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { errorMessage } from "../error-text.js";
import { getSdkSessionPath } from "../sessions/store.js";
import { drainOldInodeAfterRename, pathStillOnInode, readWholeFileFromFd, sleepMs } from "./transcript-io.js";

/**
 * Attach records written AFTER a compact, but parented on a record it
 * removed, to the summary that replaced that record.
 *
 * A compact rewrites the file; the CLI that has the session open keeps its
 * own conversation in memory. When the range reached the end of the file
 * (`tomo lcm compact --to-time <now>`), whatever that CLI writes next — the
 * result of the very tool call that ran the compact, or a whole turn — names
 * a parent that is gone. The SDK's loader then starts the chain at that
 * record and silently drops everything before it, the summaries included.
 * Neither the rewrite nor its pre-publish check can see these records: they
 * do not exist yet.
 *
 * So each summary remembers the last records it replaced (`compactedTail`,
 * compact.ts), and before a session is resumed this pass follows it. Only a
 * parent listed there is touched: a record with no parent (a second root) or
 * with a parent nobody knows is left as it is.
 *
 * Returns the number of records re-linked. Never throws: an unreadable file
 * is the resume's problem, not this pass's.
 */
export function relinkCompactOrphans(sdkSessionId: string, sdkSessionsDir: string): number {
  const path = getSdkSessionPath(sdkSessionId, sdkSessionsDir);
  if (!existsSync(path)) return 0;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const source = fd;
    let snapshot = readWholeFileFromFd(source);
    // A write in flight: give it a moment to finish, as compact does.
    for (let pass = 0; snapshot.hasPartialTail && pass < 7; pass++) {
      sleepMs(5);
      snapshot = readWholeFileFromFd(source);
    }
    if (snapshot.hasPartialTail) {
      // Still unfinished: never rename over bytes someone may be writing. A
      // line a dead writer left is ended by the next append, and the resume
      // after that re-links.
      log.warn({ sessionId: sdkSessionId }, "A write to the session file is unfinished; not checking it for orphaned records");
      return 0;
    }
    const lines = snapshot.text.split("\n");
    const relinked = relinkLines(lines);
    if (relinked === 0) return 0;
    writeFileAtomicSync(path, lines.join("\n"), {
      fsync: true,
      // Another rewrite published meanwhile: renaming would undo it.
      beforeRename: () => { if (!pathStillOnInode(path, source)) throw new Error("the session file was replaced meanwhile"); },
    });
    drainOldInodeAfterRename({
      sourceFd: source, startOffset: snapshot.size, path,
      removedUuids: new Set(), summaryUuid: "", seenLateUuids: new Set(),
    });
    log.warn({ sessionId: sdkSessionId, relinked }, "Re-linked records written after a compact onto its summary");
    return relinked;
  } catch (err) {
    log.warn({ sessionId: sdkSessionId, error: errorMessage(err) }, "Could not check the session for records orphaned by a compact");
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Rewrites the affected lines in place. Only lines that can matter are parsed: session files run to tens of MB. */
function relinkLines(lines: string[]): number {
  const replacedBy = new Map<string, string>();
  for (const line of lines) {
    if (!line.includes('"compactedTail"')) continue;
    const event = parse(line);
    if (event?.isCompactSummary !== true || typeof event.uuid !== "string") continue;
    for (const uuid of compactedTailOf(event)) replacedBy.set(uuid, event.uuid);
  }
  if (replacedBy.size === 0) return 0;
  // A listed record that is in the file after all (restored by hand) is a
  // parent like any other.
  for (const line of lines) {
    for (const [, uuid] of line.matchAll(/"uuid":"([^"]+)"/g)) {
      if (replacedBy.has(uuid) && parse(line)?.uuid === uuid) replacedBy.delete(uuid);
    }
  }
  let relinked = 0;
  lines.forEach((line, i) => {
    let hit = false;
    for (const [, uuid] of line.matchAll(/"parentUuid":"([^"]+)"/g)) hit ||= replacedBy.has(uuid);
    if (!hit) return;
    const event = parse(line);
    const summary = typeof event?.parentUuid === "string" ? replacedBy.get(event.parentUuid) : undefined;
    if (!event || !summary || summary === event.uuid) return;
    lines[i] = JSON.stringify({ ...event, parentUuid: summary });
    relinked++;
  });
  return relinked;
}

function parse(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The uuids a summary event says it replaced last; [] for any other event. */
export function compactedTailOf(event: Record<string, unknown>): string[] {
  const tail = event.compactedTail;
  return Array.isArray(tail) ? tail.filter((u): u is string => typeof u === "string") : [];
}
