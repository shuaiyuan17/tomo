import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { SessionStore } from "./store.js";
import type { SessionMessage } from "./types.js";

/**
 * `v` is the meaning of `order` (2: file index × FILE_ORDER_STRIDE + line).
 * A cursor without it was issued by an older reader whose `order` counted
 * lines across files; it reads as `history_changed`, so the page starts again
 * from the latest page instead of paging with a mismatched tie-break.
 */
const CURSOR_VERSION = 2;
const cursorSchema = z.object({ v: z.number().int().optional(), time: z.number().finite(), order: z.number().int().nonnegative(), revision: z.string().max(64) }).strict();
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
/**
 * A record's timestamp is set before it is written, so a file last modified
 * well before a time holds nothing later than it. That is an assumption about
 * clocks, not a proof: the margin covers timestamps from another clock (a
 * platform's server time) and a local clock stepped back by up to a day after
 * a write. Archives are months apart, so it costs nothing.
 */
const MTIME_MARGIN_MS = 24 * 60 * 60 * 1000;
/** Per-file stride of a record's `order`: file index × stride + line number. */
const FILE_ORDER_STRIDE = 2 ** 40;
export class HistoryReadError extends Error {
  constructor(readonly code: "invalid_cursor" | "history_changed" | "history_too_large") { super(code); }
}
export interface HistoryRecord extends SessionMessage { id: string }
interface CandidateRecord {
  fileName: string;
  ordinal: number;
  line: string;
  order: number;
  role: SessionMessage["role"];
  content: string;
  timestamp: number;
  channel: string;
  requestId?: string;
  turnId?: string;
  mediaRef?: string;
}
const position = (m: { timestamp: number; order: number }) => ({ time: m.timestamp, order: m.order });
const compare = (a: { time: number; order: number }, b: { time: number; order: number }) =>
  a.time - b.time || a.order - b.order;

/** Bounded, read-only pagination over the store's canonical AND legacy read
 * sets. Records keep independent identities even when sidecar seqs collide. */
export async function readHistoryPage(
  dirs: { sessionsDir: string; sdkSessionsDir: string }, key: string, cursor?: string,
): Promise<{ messages: HistoryRecord[]; nextCursor: string | null; revision: string }> {
  let before: z.infer<typeof cursorSchema> | undefined;
  if (cursor) {
    try {
      if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
      before = cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
    } catch { throw new HistoryReadError("invalid_cursor"); }
  }
  const files = SessionStore.readHistoryFiles(dirs.sessionsDir, dirs.sdkSessionsDir, key).reverse();
  if (files.length > 1024) throw new HistoryReadError("history_too_large");
  const revision = createHash("sha256").update(files.map((file) => basename(file)).join("\n")).digest("base64url");
  if (before && (before.revision !== revision || before.v !== CURSOR_VERSION)) throw new HistoryReadError("history_changed");
  // Bytes actually read count against MAX_SCAN_BYTES; a file the page cannot
  // reach is not read at all. A record's `order` (the tie-break among equal
  // timestamps, and part of the cursor) is its file's place in the read set
  // and its line in that file, so it does not depend on which files a read
  // skipped, or on how far a newer file has grown since the cursor was made.
  // Files are visited most recently modified first, so the page fills from the
  // newest and older archives are skipped once it is provably full without them.
  const visit = files.map((file, index) => ({ file, index, mtime: lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity }))
    .sort((a, b) => b.mtime - a.mtime || a.index - b.index);
  let scanned = 0;
  const tail: CandidateRecord[] = [];
  for (const { file, index } of visit) {
    const fileName = basename(file);
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!fd) continue;
    try {
      const stat = await fd.stat();
      if (!stat.isFile()) throw new Error("Invalid history file");
      // The page plus the one record that says there is more are already
      // held, and by its mtime everything in this file is older than all of
      // them (see MTIME_MARGIN_MS for what that assumes).
      if (tail.length > 100 && stat.mtimeMs + MTIME_MARGIN_MS < tail[100].timestamp) continue;
      scanned += stat.size;
      if (scanned > MAX_SCAN_BYTES) throw new HistoryReadError("history_too_large");
      // Snapshot this file's byte length so an active writer cannot make an
      // otherwise bounded read run forever. Ignore its incomplete last line.
      if (!stat.size) continue;
      const stream = fd.createReadStream({ autoClose: false, start: 0, end: stat.size - 1, encoding: "utf8" });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      let ordinal = 0;
      try {
        for await (const line of lines) {
          ordinal++;
          const order = index * FILE_ORDER_STRIDE + ordinal;
          let value: unknown;
          try { value = JSON.parse(line); } catch { continue; }
          if (!value || typeof value !== "object") continue;
          const m = value as SessionMessage;
          if ((m.role !== "user" && m.role !== "assistant" && m.role !== "tool_summary") || typeof m.content !== "string"
            || !Number.isFinite(m.timestamp) || typeof m.channel !== "string") continue;
          if (before && (m.timestamp > before.time || (m.timestamp === before.time && order >= before.order))) continue;
          // Prune records older than the 101st candidate before binary search or hashing.
          if (tail.length > 100) {
            const cutoff = tail[100];
            if (m.timestamp < cutoff.timestamp || (m.timestamp === cutoff.timestamp && order <= cutoff.order)) continue;
          }
          const candidate: CandidateRecord = { fileName, ordinal, line, order, role: m.role, content: m.content,
            timestamp: m.timestamp, channel: m.channel, ...(m.requestId ? { requestId: m.requestId } : {}),
            ...(m.turnId ? { turnId: m.turnId } : {}),
            ...(typeof m.mediaRef === "string" && m.mediaRef.length <= 64 ? { mediaRef: m.mediaRef } : {}) };
          const candidatePos = position(candidate);
          let low = 0; let high = tail.length;
          while (low < high) {
            const middle = (low + high) >>> 1;
            if (compare(position(tail[middle]), candidatePos) > 0) low = middle + 1;
            else high = middle;
          }
          tail.splice(low, 0, candidate);
          if (tail.length > 101) tail.pop();
        }
      } finally { lines.close(); stream.destroy(); }
    } finally { await fd.close(); }
  }
  const hasMore = tail.length > 100;
  const selected = tail.slice(0, 100).reverse();
  // Hash only the selected page (at most 100 records) rather than every scanned line.
  const messages: HistoryRecord[] = selected.map(({ fileName, ordinal, line, order, ...message }) => {
    void order;
    const id = createHash("sha256").update(`${fileName}:${ordinal}:${line}`).digest("base64url");
    return { id, ...message };
  });
  if (Buffer.byteLength(JSON.stringify(messages)) > 2 * 1024 * 1024) throw new HistoryReadError("history_too_large");
  return { messages, revision, nextCursor: hasMore
    ? Buffer.from(JSON.stringify({ v: CURSOR_VERSION, ...position(selected[0]), revision })).toString("base64url") : null };
}
