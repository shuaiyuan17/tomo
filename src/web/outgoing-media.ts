import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendLinesSync, isEnoent, writeFileAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import { sniffImageType } from "./image-type.js";
import { findAttachmentTags } from "../agent/text-utils.js";
import { MAX_FILE_BYTES, sanitizeAttachmentFilename } from "../channels/fileStore.js";

/**
 * What the agent sent (`MEDIA:` / `STICKER:` paths), as the web UI shows it.
 * The path is the model's and can name anything, so at delivery the file is
 * copied into `memory/outgoing-images/` under a random id; the browser asks
 * only by id, and history shows the id or "gone", never the path.
 *
 * Only regular files outside memory/private. Pictures by their bytes are shown;
 * other files are stored as `<id>.bin` and served only as downloads. Filed for
 * web turns and for the owner's deliveries on other channels (mirrorMedia).
 * Pruned by age then bytes. Only the daemon writes, synchronously, so the
 * index read-modify-write has no rival; the web process only reads.
 */
export const MAX_OUTGOING_BYTES = 15 * 1024 * 1024;
/** Non-image files: the channels' own inbound file cap (channels/fileStore.ts). */
export const MAX_OUTGOING_FILE_BYTES = MAX_FILE_BYTES;
const ID = /^[a-f0-9]{32}$/;
/** The store's type for a file that is not a picture. */
export const OUTGOING_FILE_TYPE = "application/octet-stream";
/** The store's type for a picture whose bytes may be replaced by a smaller copy of another format: they say what it is. */
const ANY_PICTURE = "image/*";
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", [OUTGOING_FILE_TYPE]: "bin", [ANY_PICTURE]: "img" };
/** `MEDIA:web:<id>`, `MEDIA:web:file:<id>:<bytes>:<name>` (name sanitised) or `MEDIA:web:gone`. */
const WEB_MEDIA_TOKEN = "MEDIA:web:";
export interface OutgoingFiled { id: string; type: string; name?: string; size?: number; width?: number; height?: number }
const tokenFor = (entry: OutgoingFiled) => entry.type === OUTGOING_FILE_TYPE
  ? `${WEB_MEDIA_TOKEN}file:${entry.id}:${entry.size ?? 0}:${entry.name ?? "file"}` : `${WEB_MEDIA_TOKEN}${entry.id}`;

export function outgoingImagesDir(workspaceDir: string): string { return join(workspaceDir, "memory", "outgoing-images"); }

interface Entry { id: string; type: string; sessionKey: string; keys: string[]; at: number; name?: string; size?: number; width?: number; height?: number }
interface Retention { maxAgeMs: number; maxBytes: number; pruneEveryMs?: number }
const RETENTION: Retention = { maxAgeMs: 90 * 24 * 60 * 60 * 1000, maxBytes: 1024 * 1024 * 1024 };
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
/** A stored picture or file: `<id>.<ext>`. */
const STORED = /^([a-f0-9]{32})\.[a-z]+$/;
/** An unindexed file younger than this may be a `file()` between its two writes. */
const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

function parseEntry(line: string): Entry | undefined {
  try {
    const e = JSON.parse(line) as Entry;
    if (typeof e?.id === "string" && ID.test(e.id) && EXT[e.type] && typeof e.sessionKey === "string" && Array.isArray(e.keys)
      && (e.type !== OUTGOING_FILE_TYPE || (typeof e.name === "string" && /^[A-Za-z0-9._-]{1,120}$/.test(e.name) && Number.isSafeInteger(e.size) && e.size! >= 0))) return e;
  } catch { /* a torn last line */ }
  return undefined;
}
const keyOf = (sessionKey: string, turn: string, path: string) => createHash("sha256").update(`${sessionKey}\0${turn}\0${path}`).digest("hex");
/** A leading `~` as the home directory. Concatenated, not `join`ed: `..` stays for the kernel-order resolve below. */
const expand = (path: string) => (path === "~" || path.startsWith("~/") ? `${homedir().replace(/\/+$/, "")}${path.slice(1)}` : path);

export class OutgoingMediaError extends Error {
  constructor(readonly code: "private" | "missing" | "too_large") { super(code); }
}

export class OutgoingMediaStore {
  private cache?: { stamp: string; byId: Map<string, Entry>; byKey: Map<string, Entry> };
  private lastPrune = 0;
  constructor(
    private readonly dir: string | undefined,
    private readonly options: { isPrivate?: (sessionKey: string, path: string) => boolean; retention?: Retention } = {},
  ) {}

  /**
   * `turns`: ids the recorded message may carry. `harnessMade`: a file Tomo
   * wrote for this reply (a spoken reply), exempt from the private-path
   * refusal, which is about what the model names.
   */
  file(sessionKey: string, turns: readonly string[], path: string, opts: { harnessMade?: boolean } = {}): OutgoingFiled {
    if (!this.dir) throw new OutgoingMediaError("missing");
    const wanted = expand(path.trim());
    if (!wanted.startsWith("/")) throw new OutgoingMediaError("missing");
    // Asked twice: as written and with symlinks resolved, like the delivery guard.
    const isPrivate = opts.harnessMade ? undefined : this.options.isPrivate;
    if (isPrivate?.(sessionKey, wanted)) throw new OutgoingMediaError("private");
    let real: string;
    // `.native`: kernel order, as the guards resolve. Node's own folds `..`
    // before following links, and would open a different file from the one judged.
    try { real = realpathSync.native(wanted); } catch { throw new OutgoingMediaError("missing"); }
    if (isPrivate?.(sessionKey, real)) throw new OutgoingMediaError("private");
    let fd: number;
    try { fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw new OutgoingMediaError("missing"); }
    let bytes: Buffer;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new OutgoingMediaError("missing");
      if (stat.size > Math.max(MAX_OUTGOING_BYTES, MAX_OUTGOING_FILE_BYTES)) throw new OutgoingMediaError("too_large");
      bytes = Buffer.alloc(stat.size);
      let read = 0;
      while (read < bytes.length) { const n = readSync(fd, bytes, read, bytes.length - read, read); if (!n) break; read += n; }
      bytes = bytes.subarray(0, read);
    } finally { closeSync(fd); }
    // A picture too big to show inline is still offered, as a download.
    const sniffed = sniffImageType(bytes.subarray(0, 16));
    const image = sniffed && bytes.length <= MAX_OUTGOING_BYTES ? sniffed : undefined;
    if (!image && bytes.length > MAX_OUTGOING_FILE_BYTES) throw new OutgoingMediaError("too_large");
    const type = image ?? OUTGOING_FILE_TYPE;
    // The name the card shows: the path's last part, sanitised as an inbound file's is.
    const named = image ? {} : { name: sanitizeAttachmentFilename(real.split("/").pop(), undefined), size: bytes.length };
    return { id: this.keep(this.dir, { type, sessionKey, keys: [...new Set(turns.filter(Boolean))].map((turn) => keyOf(sessionKey, turn, path.trim())), ...named }, bytes), type, ...named };
  }

  /** A picture the caller already holds, found again by `turn` and `name` (`lookup`). `path`: where it lies, for a smaller copy to take its place. */
  filePicture(sessionKey: string, turn: string, name: string, bytes: Buffer, size: { width: number; height: number }): { id: string; path: string } | undefined {
    if (!this.dir || bytes.length > MAX_OUTGOING_BYTES) return undefined;
    const id = this.keep(this.dir, { type: ANY_PICTURE, sessionKey, keys: [keyOf(sessionKey, turn, name)], width: size.width, height: size.height }, bytes);
    return { id, path: join(this.dir, `${id}.${EXT[ANY_PICTURE]}`) };
  }

  private keep(dir: string, what: Omit<Entry, "id" | "at">, bytes: Buffer): string {
    const id = randomBytes(16).toString("hex");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${id}.${EXT[what.type]}`), bytes, { flag: "wx", mode: 0o600 });
    const entry: Entry = { id, ...what, at: Date.now() };
    appendLinesSync(join(dir, "index.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
    if (entry.at - this.lastPrune >= (this.options.retention?.pruneEveryMs ?? PRUNE_EVERY_MS)) {
      this.lastPrune = entry.at;
      try { this.prune(entry.at); } catch (err) { log.warn({ err }, "Could not prune the web view's pictures and files"); }
    }
    return id;
  }

  /** Index first, then files, then orphans. Unparseable lines are kept; an unreadable index throws before anything goes. */
  private prune(now: number): void {
    const dir = this.dir!;
    const index = join(dir, "index.jsonl");
    let text: string;
    try { text = readFileSync(index, "utf8"); } catch (err) { if (isEnoent(err)) return; throw err; }
    const { maxAgeMs, maxBytes } = this.options.retention ?? RETENTION;
    const lines = text.split("\n").filter((line) => line.trim());
    const keep = new Array<boolean>(lines.length).fill(true);
    const indexed = new Set<string>();
    const dropped: Entry[] = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      const entry = line === undefined ? undefined : parseEntry(line);
      if (!entry) continue;
      indexed.add(entry.id);
      bytes += entry.size ?? this.storedSize(entry);
      if (now - entry.at > maxAgeMs || bytes > maxBytes) { keep[i] = false; dropped.push(entry); }
    }
    if (dropped.length > 0) {
      const rest = lines.filter((_, i) => keep[i]);
      writeFileAtomicSync(index, rest.length ? `${rest.join("\n")}\n` : "", { mode: 0o600 });
      this.cache = undefined;
    }
    let removed = 0;
    const unlink = (name: string) => { try { unlinkSync(join(dir, name)); removed++; } catch { /* already gone */ } };
    for (const entry of dropped) unlink(`${entry.id}.${EXT[entry.type]}`);
    for (const name of readdirSync(dir)) {
      const id = STORED.exec(name)?.[1];
      if (!id || indexed.has(id)) continue;
      try { if (now - lstatSync(join(dir, name)).mtimeMs >= ORPHAN_MIN_AGE_MS) unlink(name); } catch { /* gone */ }
    }
    if (dropped.length > 0 || removed > 0) log.info({ entries: dropped.length, files: removed }, "Pruned the web view's pictures and files");
  }

  /** The bytes a picture's entry holds on disk (its size is not in the index); 0 once it is gone. */
  private storedSize(entry: Entry): number {
    try { return statSync(join(this.dir!, `${entry.id}.${EXT[entry.type]}`)).size; } catch { return 0; }
  }

  /** The index, re-read when it changes (the web process reads what the daemon writes). */
  private entries(): { byId: ReadonlyMap<string, Entry>; byKey: ReadonlyMap<string, Entry> } {
    const none = { byId: new Map<string, Entry>(), byKey: new Map<string, Entry>() };
    if (!this.dir) return none;
    const path = join(this.dir, "index.jsonl");
    let stamp: string;
    try { const stat = statSync(path); stamp = `${stat.mtimeMs}:${stat.size}`; } catch { return none; }
    if (this.cache?.stamp === stamp) return this.cache;
    const { byId, byKey } = none;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const entry = line ? parseEntry(line) : undefined;
      if (!entry) continue;
      byId.set(entry.id, entry);
      // Filed again under the same key: the latest one is what it means.
      for (const key of entry.keys) byKey.set(key, entry);
    }
    this.cache = { stamp, byId, byKey };
    return this.cache;
  }

  /** What a turn's tag was filed as, if anything. */
  lookup(sessionKey: string, turns: readonly (string | undefined)[], path: string): OutgoingFiled | undefined {
    const { byKey } = this.entries();
    const found = turns.flatMap((turn) => (turn ? byKey.get(keyOf(sessionKey, turn, path.trim())) : undefined) ?? [])
      .filter((entry) => entry.sessionKey === sessionKey);
    const e = found.reduce<Entry | undefined>((latest, entry) => latest && latest.at > entry.at ? latest : entry, undefined);
    if (e) return { id: e.id, type: e.type, ...(e.name !== undefined ? { name: e.name, size: e.size } : {}), ...(e.width !== undefined ? { width: e.width, height: e.height } : {}) };
    return undefined;
  }

  /**
   * Each tag the senders would have acted on becomes its token: what was
   * filed at delivery, else "gone" (a Telegram sticker file_id, a file
   * refused, pruned or deleted since, or one that was never there). Judged
   * without the file: history outlives it, and a tag that may once have been
   * sent never shows its path. Any other `MEDIA:web:` in the text is broken
   * up, so the model cannot write a token of its own.
   */
  rewrite(sessionKey: string, turns: readonly (string | undefined)[], content: string): { content: string; ids: string[] } {
    if (!/MEDIA:|STICKER:/.test(content)) return { content, ids: [] };
    const ids: string[] = [];
    const defuse = (text: string) => text.replaceAll(WEB_MEDIA_TOKEN, "MEDIA:\u2060web:");
    let out = "";
    let from = 0;
    for (const tag of findAttachmentTags(content, () => true)) {
      const filed = this.lookup(sessionKey, turns, tag.value);
      if (filed) ids.push(filed.id);
      out += defuse(content.slice(from, tag.index)) + (filed ? tokenFor(filed) : `${WEB_MEDIA_TOKEN}gone`);
      from = tag.index + tag.text.length;
    }
    return { content: out + defuse(content.slice(from)), ids };
  }

  /** Only `sessionKey`'s own; a file comes with its name, for a download. */
  read(sessionKey: string, id: string): { type: string; bytes: Buffer; name?: string } | undefined {
    if (!this.dir || !ID.test(id)) return undefined;
    const entry = this.entries().byId.get(id);
    if (entry?.sessionKey !== sessionKey) return undefined;
    const name = `${id}.${EXT[entry.type]}`;
    const path = join(this.dir, name);
    let fd: number | undefined;
    try {
      // The file itself, in the store: never a link out of it.
      if (realpathSync(path) !== join(realpathSync(this.dir), name)) return undefined;
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      const file = entry.type === OUTGOING_FILE_TYPE;
      if (!stat.isFile() || stat.nlink > 1 || stat.size > (file ? MAX_OUTGOING_FILE_BYTES : MAX_OUTGOING_BYTES)) return undefined;
      const bytes = readFileSync(fd);
      if (file) return bytes.length === entry.size ? { type: entry.type, bytes, name: entry.name } : undefined;
      const type = sniffImageType(bytes.subarray(0, 16));
      return type && (type === entry.type || entry.type === ANY_PICTURE) ? { type, bytes } : undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
}
