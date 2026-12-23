import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { isDmSessionKey } from "./keys.js";
import { SessionStore } from "./store.js";
import { summonedGroupLine, type SummonedGroupLine } from "./summoned-group-line.js";
import type { SaidBlock, SessionMessage } from "./types.js";
import { readSaid } from "./said-blocks.js";

/** Another `v` reads as `history_changed`, so paging restarts instead of using a mismatched tie-break. */
const CURSOR_VERSION = 2;
const cursorSchema = z.object({ v: z.number().int().optional(), time: z.number().finite(), order: z.number().int().nonnegative(), revision: z.string().max(64) }).strict();
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
/**
 * A file last modified well before a time holds nothing later: an assumption
 * about clocks, with a margin for another clock's timestamps and a clock
 * stepped back. Archives are months apart, so it costs nothing.
 */
const MTIME_MARGIN_MS = 24 * 60 * 60 * 1000;
/** Per-file stride of a record's `order`: file index × stride + line number. */
const FILE_ORDER_STRIDE = 2 ** 40;
export class HistoryReadError extends Error {
  constructor(readonly code: "invalid_cursor" | "history_changed" | "history_too_large") { super(code); }
}
/**
 * `group`: a summoned group's message in the owner's conversation (summoned-group-line.ts); the record's
 * own `groupOrigin` is not sent. `groupChat`: that group's session key, for the route to authorize the
 * line's attachments; the route removes it before sending.
 */
export interface HistoryRecord extends Omit<SessionMessage, "groupOrigin"> { id: string; group?: SummonedGroupLine; groupChat?: string }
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
  said?: SaidBlock[];
  group?: SummonedGroupLine;
  groupChat?: string;
}
const position = (m: { timestamp: number; order: number }) => ({ time: m.timestamp, order: m.order });
const compare = (a: { time: number; order: number }, b: { time: number; order: number }) =>
  a.time - b.time || a.order - b.order;

/** Bounded, read-only pagination over the store's canonical and legacy read
 * sets. Records keep their own identities even when sidecar seqs collide. */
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
  const summonsInto = isDmSessionKey(key);
  const files = SessionStore.readHistoryFiles(dirs.sessionsDir, dirs.sdkSessionsDir, key).reverse();
  if (files.length > 1024) throw new HistoryReadError("history_too_large");
  const revision = createHash("sha256").update(files.map((file) => basename(file)).join("\n")).digest("base64url");
  if (before && (before.revision !== revision || before.v !== CURSOR_VERSION)) throw new HistoryReadError("history_changed");
    // `order` is the file's place in the read set and the line in it, so it
    // does not depend on which files were skipped. Newest mtime first, so older
    // archives are skipped once the page is provably full.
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
      // The page plus one are held, and by mtime this file is older than all of them.
      const oldestHeld = tail[100];
      if (oldestHeld !== undefined && stat.mtimeMs + MTIME_MARGIN_MS < oldestHeld.timestamp) continue;
      scanned += stat.size;
      if (scanned > MAX_SCAN_BYTES) throw new HistoryReadError("history_too_large");
      // Read only up to the size snapshot, so an active writer cannot make the
      // read run forever. An incomplete last line fails to parse and is skipped.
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
          const cutoff = tail[100];
          if (cutoff !== undefined
            && (m.timestamp < cutoff.timestamp || (m.timestamp === cutoff.timestamp && order <= cutoff.order))) continue;
          const candidate: CandidateRecord = { fileName, ordinal, line, order, role: m.role, content: m.content,
            timestamp: m.timestamp, channel: m.channel, ...(m.requestId ? { requestId: m.requestId } : {}),
            ...(m.turnId ? { turnId: m.turnId } : {}),
            ...(typeof m.mediaRef === "string" && m.mediaRef.length <= 64 ? { mediaRef: m.mediaRef } : {}) };
          const said = m.role === "assistant" ? readSaid(m.content, m.timestamp, m.said) : undefined;
          if (said) candidate.said = said;
          const read = summonsInto ? summonedGroupLine(m) : undefined;
          if (read) {
            candidate.group = read.line;
            if (read.chat !== undefined) candidate.groupChat = read.chat;
          }
          const candidatePos = position(candidate);
          let low = 0; let high = tail.length;
          while (low < high) {
            const middle = (low + high) >>> 1;
            const pivot = tail[middle];
            if (pivot !== undefined && compare(position(pivot), candidatePos) > 0) low = middle + 1;
            else high = middle;
          }
          tail.splice(low, 0, candidate);
          if (tail.length > 101) tail.pop();
        }
      } finally { lines.close(); stream.destroy(); }
    } finally { await fd.close(); }
  }
  const selected = tail.slice(0, 100).reverse();
  const [oldest] = selected;
  // Hash only the selected page, not every scanned line.
  const messages: HistoryRecord[] = selected.map(({ fileName, ordinal, line, order: _order, ...message }) => {
    const id = createHash("sha256").update(`${fileName}:${ordinal}:${line}`).digest("base64url");
    return { id, ...message };
  });
  if (Buffer.byteLength(JSON.stringify(messages)) > 2 * 1024 * 1024) throw new HistoryReadError("history_too_large");
  return { messages, revision, nextCursor: tail.length > 100 && oldest !== undefined
    ? Buffer.from(JSON.stringify({ v: CURSOR_VERSION, ...position(oldest), revision })).toString("base64url") : null };
}
