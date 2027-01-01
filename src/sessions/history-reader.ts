import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { isDmSessionKey } from "./keys.js";
import { SessionStore } from "./store.js";
import { leftByProject, mainConversationLine } from "./main-conversation-line.js";
import { summonedGroupLine, type SummonedGroupLine } from "./summoned-group-line.js";
import type { LeftByProject, PickedAnswer, SaidBlock, SessionMessage } from "./types.js";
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
 * own `groupOrigin` is not sent, nor a user entry's `inboxId` (Tomo's own bookkeeping, holding a chat id).
 * `groupChat`: that group's session key, for the route to authorize the line's attachments; the route
 * removes it before sending.
 */
export interface HistoryRecord extends Omit<SessionMessage, "groupOrigin" | "inboxId"> { id: string; group?: SummonedGroupLine; groupChat?: string }
/** The record before a page's first (protocol.ts, HistoryPage). */
export interface PreviousRecord { id: string; role: SessionMessage["role"]; at: number; saidAt?: number }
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
  fromMain?: true;
  fromProject?: LeftByProject;
  picked?: PickedAnswer;
  asks?: number;
}
const recordId = ({ fileName, ordinal, line }: Pick<CandidateRecord, "fileName" | "ordinal" | "line">) =>
  createHash("sha256").update(`${fileName}:${ordinal}:${line}`).digest("base64url");
const position = (m: { timestamp: number; order: number }) => ({ time: m.timestamp, order: m.order });
const compare = (a: { time: number; order: number }, b: { time: number; order: number }) =>
  a.time - b.time || a.order - b.order;

/** Bounded, read-only pagination over the store's canonical and legacy read
 * sets. Records keep their own identities even when sidecar seqs collide. */
export async function readHistoryPage(
  dirs: { sessionsDir: string; sdkSessionsDir: string }, key: string, cursor?: string,
): Promise<{ messages: HistoryRecord[]; nextCursor: string | null; previous?: PreviousRecord; revision: string }> {
  const before = cursor ? parseCursor(cursor) : undefined;
  const files = SessionStore.readHistoryFiles(dirs.sessionsDir, dirs.sdkSessionsDir, key).reverse();
  if (files.length > 1024) throw new HistoryReadError("history_too_large");
  const revision = createHash("sha256").update(files.map((file) => basename(file)).join("\n")).digest("base64url");
  if (before && (before.revision !== revision || before.v !== CURSOR_VERSION)) throw new HistoryReadError("history_changed");
  // `order` is the file's place in the read set and the line in it, so it
  // does not depend on which files were skipped. Newest mtime first, so older
  // archives are skipped once the page is provably full.
  const visit = files.map((file, index) => ({ file, index, mtime: lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity }))
    .sort((a, b) => b.mtime - a.mtime || a.index - b.index);
  const scan = new HistoryScan(before, key);
  for (const { file, index } of visit) await scan.read(file, index);
  return scan.page(revision);
}

type Cursor = z.infer<typeof cursorSchema>;

function parseCursor(cursor: string): Cursor {
  try {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
    return cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
  } catch { throw new HistoryReadError("invalid_cursor"); }
}

/** A transcript line that is a message a page can show, or undefined. */
function historyMessage(line: string): SessionMessage | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== "object") return undefined;
  const m = value as SessionMessage;
  if ((m.role !== "user" && m.role !== "assistant" && m.role !== "tool_summary") || typeof m.content !== "string"
    || !Number.isFinite(m.timestamp) || typeof m.channel !== "string") return undefined;
  return m;
}

/** The fields of `m` a record carries, and where it was read. */
function candidateRecord(m: SessionMessage, at: { fileName: string; ordinal: number; line: string; order: number }, key: string): CandidateRecord {
  const candidate: CandidateRecord = { ...at, role: m.role, content: m.content,
    timestamp: m.timestamp, channel: m.channel, ...(m.requestId ? { requestId: m.requestId } : {}),
    ...(m.turnId ? { turnId: m.turnId } : {}),
    ...(typeof m.mediaRef === "string" && m.mediaRef.length <= 64 ? { mediaRef: m.mediaRef } : {}) };
  const said = m.role === "assistant" ? readSaid(m.content, m.timestamp, m.said) : undefined;
  if (said) candidate.said = said;
  if (m.role === "user" && m.picked) candidate.picked = m.picked;
  if (m.role === "assistant" && Number.isSafeInteger(m.asks)) candidate.asks = m.asks!;
  // What the main conversation left a project: its text alone, marked, however the record was written.
  const left = mainConversationLine(key, m);
  if (left !== undefined) return { ...candidate, content: left, fromMain: true };
  const project = leftByProject(key, m);
  if (project) return { ...candidate, fromProject: project };
  const read = isDmSessionKey(key) ? summonedGroupLine(m) : undefined;
  if (read) {
    candidate.group = read.line;
    if (read.chat !== undefined) candidate.groupChat = read.chat;
  }
  return candidate;
}

/** The newest 101 records before the cursor across the files read, newest first: the page plus one. */
class HistoryScan {
  private readonly tail: CandidateRecord[] = [];
  private scanned = 0;

  constructor(private readonly before: Cursor | undefined, private readonly key: string) {}

  async read(file: string, index: number): Promise<void> {
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!fd) return;
    try {
      const stat = await fd.stat();
      if (!stat.isFile()) throw new Error("Invalid history file");
      // The page plus one are held, and by mtime this file is older than all of them.
      const oldestHeld = this.tail[100];
      if (oldestHeld !== undefined && stat.mtimeMs + MTIME_MARGIN_MS < oldestHeld.timestamp) return;
      this.scanned += stat.size;
      if (this.scanned > MAX_SCAN_BYTES) throw new HistoryReadError("history_too_large");
      // Read only up to the size snapshot, so an active writer cannot make the
      // read run forever. An incomplete last line fails to parse and is skipped.
      if (!stat.size) return;
      const stream = fd.createReadStream({ autoClose: false, start: 0, end: stat.size - 1, encoding: "utf8" });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      const fileName = basename(file);
      let ordinal = 0;
      try {
        for await (const line of lines) {
          ordinal++;
          this.add(line, { fileName, ordinal, line, order: index * FILE_ORDER_STRIDE + ordinal });
        }
      } finally { lines.close(); stream.destroy(); }
    } finally { await fd.close(); }
  }

  private add(line: string, at: { fileName: string; ordinal: number; line: string; order: number }): void {
    const m = historyMessage(line);
    if (!m) return;
    const { before } = this;
    if (before && (m.timestamp > before.time || (m.timestamp === before.time && at.order >= before.order))) return;
    // Prune records older than the 101st candidate before binary search or hashing.
    const cutoff = this.tail[100];
    if (cutoff !== undefined
      && (m.timestamp < cutoff.timestamp || (m.timestamp === cutoff.timestamp && at.order <= cutoff.order))) return;
    this.insert(candidateRecord(m, at, this.key));
  }

  private insert(candidate: CandidateRecord): void {
    const { tail } = this;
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

  page(revision: string): { messages: HistoryRecord[]; nextCursor: string | null; previous?: PreviousRecord; revision: string } {
    const { tail } = this;
    const selected = tail.slice(0, 100).reverse();
    const [oldest] = selected;
    const previous = tail[100];
    // Hash only the selected page (and the record before it), not every scanned line.
    const messages: HistoryRecord[] = selected.map(({ fileName, ordinal, line, order: _order, ...message }) => ({ id: recordId({ fileName, ordinal, line }), ...message }));
    if (Buffer.byteLength(JSON.stringify(messages)) > 2 * 1024 * 1024) throw new HistoryReadError("history_too_large");
    return { messages, revision, ...(previous ? { previous: { id: recordId(previous), role: previous.role, at: previous.timestamp, ...(previous.said ? { saidAt: previous.said.at(-1)!.at } : {}) } } : {}), nextCursor: previous && oldest !== undefined
      ? Buffer.from(JSON.stringify({ v: CURSOR_VERSION, ...position(oldest), revision })).toString("base64url") : null };
  }
}
