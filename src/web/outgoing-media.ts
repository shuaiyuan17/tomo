import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendLinesSync, fsyncDirQuietly, fsyncFileSync, isEnoent, writeFileAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import { sniffImageType } from "./image-type.js";
import { findAttachmentTags } from "../agent/text-utils.js";
import { SEND_MARKER } from "../sessions/send-marker.js";
import { MAX_FILE_BYTES, sanitizeAttachmentFilename } from "../channels/fileStore.js";

/**
 * What the agent sent (`MEDIA:` / `STICKER:` paths), as the web UI shows it.
 * The path is the model's and can name anything, so at delivery the file is
 * copied into `<tomoHome>/data/web/outgoing/` under a random id; the browser
 * asks only by id, and history shows the id or "gone", never the path. Under
 * `data/`, which no group's turn reads.
 *
 * Only regular files. A file the web chat itself sends, or a task hands back,
 * is judged here (`isPrivate`): filing it is the send. One already delivered on
 * another channel is filed as delivered (`delivered`, mirrorMedia): the check
 * was the one before that send. Pictures by their bytes are shown; other files
 * are stored as `<id>.bin` and served only as downloads.
 *
 * Until 2026-12 the store was `memory/outgoing-images/` in the workspace.
 * {@link migrateOutgoingMedia} moves it; meanwhile, and if that cannot finish,
 * a copy still there is read from there (`legacyDir`).
 * Pruned by age then bytes. Only the daemon writes, synchronously, so the
 * index read-modify-write has no rival; the web process only reads.
 */
export const MAX_OUTGOING_BYTES = 15 * 1024 * 1024;
/** Non-image files: the channels' own inbound file cap (channels/fileStore.ts). */
export const MAX_OUTGOING_FILE_BYTES = MAX_FILE_BYTES;
const ID = /^[a-f0-9]{32}$/;
/** The store's type for a file that is not a picture. */
export const OUTGOING_FILE_TYPE = "application/octet-stream";
export const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", [OUTGOING_FILE_TYPE]: "bin" };
/** `MEDIA:web:<id>`, `MEDIA:web:file:<id>:<bytes>:<name>` (name sanitised) or `MEDIA:web:gone`. */
const WEB_MEDIA_TOKEN = "MEDIA:web:";
export interface OutgoingFiled { id: string; type: string; name?: string; size?: number; width?: number; height?: number }
const tokenFor = (entry: OutgoingFiled) => entry.type === OUTGOING_FILE_TYPE
  ? `${WEB_MEDIA_TOKEN}file:${entry.id}:${entry.size ?? 0}:${entry.name ?? "file"}` : `${WEB_MEDIA_TOKEN}${entry.id}`;

/** Where the store was until it moved under `data/`: read from still, never written. */
export function outgoingImagesDir(workspaceDir: string): string { return join(workspaceDir, "memory", "outgoing-images"); }
/** The store: beside the tools' pictures (tool-images.ts), where no group's turn reads. */
export function outgoingMediaDir(tomoHome: string): string { return join(tomoHome, "data", "web", "outgoing"); }

/** One line of a store's index. */
export interface Entry { id: string; type: string; sessionKey: string; keys: string[]; at: number; name?: string; size?: number; width?: number; height?: number }
interface Retention { maxAgeMs: number; maxBytes: number }
const RETENTION: Retention = { maxAgeMs: 90 * 24 * 60 * 60 * 1000, maxBytes: 1024 * 1024 * 1024 };
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
/** A stored picture or file: `<id>.<ext>`. */
export const STORED = /^([a-f0-9]{32})\.[a-z]+$/;
/** An unindexed file younger than this may be a `file()` between its two writes. */
export const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

export function parseEntry(line: string): Entry | undefined {
  try {
    const e = JSON.parse(line) as Entry;
    if (typeof e?.id === "string" && ID.test(e.id) && EXT[e.type] && typeof e.sessionKey === "string" && Array.isArray(e.keys)
      && (e.type !== OUTGOING_FILE_TYPE || (typeof e.name === "string" && /^[A-Za-z0-9._-]{1,120}$/.test(e.name) && Number.isSafeInteger(e.size) && e.size! >= 0))) return e;
  } catch { /* a torn last line */ }
  return undefined;
}
export const keyOf = (sessionKey: string, turn: string, path: string) => createHash("sha256").update(`${sessionKey}\0${turn}\0${path}`).digest("hex");
/** A leading `~` as the home directory. Concatenated, not `join`ed: `..` stays for the kernel-order resolve below. */
const expand = (path: string) => (path === "~" || path.startsWith("~/") ? `${homedir().replace(/\/+$/, "")}${path.slice(1)}` : path);

/** Is `real` (resolved) inside `dir`, resolved the same way? An unresolvable `dir` holds nothing. */
function resolvesInside(real: string, dir: string): boolean {
  let root: string;
  try { root = realpathSync.native(dir); } catch { return false; }
  return real.startsWith(root.endsWith("/") ? root : `${root}/`);
}

export class OutgoingMediaError extends Error {
  constructor(readonly code: "private" | "missing" | "too_large" | "outside") { super(code); }
}

export class OutgoingMediaStore {
  private cache?: { stamp: string; byId: Map<string, Entry>; byKey: Map<string, Entry> };
  private lastPrune = 0;
  /** `legacyDir`: the store's old place, whose copies are read while they are still there. */
  constructor(
    private readonly dir: string | undefined,
    private readonly options: { isPrivate?: (sessionKey: string, path: string) => boolean; retention?: Retention; legacyDir?: string } = {},
  ) {}

  /** Who judges a path to be filed: nobody for Tomo's own file, or for one already delivered. */
  private judgeOf(opts: { harnessMade?: boolean; delivered?: boolean }): ((sessionKey: string, path: string) => boolean) | undefined {
    return opts.harnessMade || opts.delivered ? undefined : this.options.isPrivate;
  }

  /** The directories read, the store's own first. */
  private dirs(): string[] {
    return [this.dir, this.options.legacyDir].filter((dir): dir is string => dir !== undefined);
  }

  /**
   * `turns`: ids the recorded message may carry. `harnessMade`: a file Tomo
   * wrote for this reply (a spoken reply), exempt from the private-path
   * refusal, which is about what the model names. `delivered`: a file that
   * has just gone out on another channel, judged before that send and not
   * again. `within`: the file must resolve inside this directory (resolved
   * too). `size` comes back for a picture as well.
   */
  file(sessionKey: string, turns: readonly string[], path: string, opts: { harnessMade?: boolean; delivered?: boolean; within?: string } = {}): OutgoingFiled {
    if (!this.dir) throw new OutgoingMediaError("missing");
    const wanted = expand(path.trim());
    if (!wanted.startsWith("/")) throw new OutgoingMediaError("missing");
    // Asked twice: as written and with symlinks resolved, like the delivery guard.
    const isPrivate = this.judgeOf(opts);
    if (isPrivate?.(sessionKey, wanted)) throw new OutgoingMediaError("private");
    let real: string;
    // `.native`: kernel order, as the guards resolve. Node's own folds `..`
    // before following links, and would open a different file from the one judged.
    try { real = realpathSync.native(wanted); } catch { throw new OutgoingMediaError("missing"); }
    if (isPrivate?.(sessionKey, real)) throw new OutgoingMediaError("private");
    if (opts.within !== undefined && !resolvesInside(real, opts.within)) throw new OutgoingMediaError("outside");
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
    const id = randomBytes(16).toString("hex");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, `${id}.${EXT[type]}`), bytes, { flag: "wx", mode: 0o600 });
    const entry: Entry = { id, type, sessionKey, keys: [...new Set(turns.filter(Boolean))].map((turn) => keyOf(sessionKey, turn, path.trim())), at: Date.now(), ...named };
    appendLinesSync(join(this.dir, "index.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
    if (entry.at - this.lastPrune >= PRUNE_EVERY_MS) {
      this.lastPrune = entry.at;
      try { this.prune(entry.at); } catch (err) { log.warn({ err }, "Could not prune the web view's sent pictures and files"); }
    }
    return { id, type, ...named, size: bytes.length };
  }

  /**
   * Take back copies just filed that nothing will name (a finish that was then
   * refused): their index lines, then their files. Unparseable lines are kept.
   */
  discard(sessionKey: string, ids: readonly string[]): void {
    if (!this.dir || ids.length === 0) return;
    const index = join(this.dir, "index.jsonl");
    const lines = readFileSync(index, "utf8").split("\n").filter((line) => line.trim());
    const gone: Entry[] = [];
    const rest = lines.filter((line) => {
      const entry = parseEntry(line);
      if (!entry || entry.sessionKey !== sessionKey || !ids.includes(entry.id)) return true;
      gone.push(entry);
      return false;
    });
    if (gone.length === 0) return;
    writeFileAtomicSync(index, rest.length ? `${rest.join("\n")}\n` : "", { mode: 0o600 });
    this.cache = undefined;
    for (const entry of gone) { try { unlinkSync(join(this.dir, `${entry.id}.${EXT[entry.type]}`)); } catch { /* already gone */ } }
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
    // While the move from the old place is not over, a copy here may be one whose index line is still to come: no sweep.
    for (const name of this.moving() ? [] : readdirSync(dir)) {
      const id = STORED.exec(name)?.[1];
      if (!id || indexed.has(id)) continue;
      try { if (now - lstatSync(join(dir, name)).mtimeMs >= ORPHAN_MIN_AGE_MS) unlink(name); } catch { /* gone */ }
    }
    if (dropped.length > 0 || removed > 0) log.info({ entries: dropped.length, files: removed }, "Pruned the web view's sent pictures and files");
  }

  /**
   * Is the move from the old place ({@link migrateOutgoingMedia}) still to be finished? Its index is the last
   * thing the move removes, so while it is there (or cannot be looked at) the move is pending or under way.
   */
  private moving(): boolean {
    if (this.options.legacyDir === undefined) return false;
    try { lstatSync(join(this.options.legacyDir, "index.jsonl")); return true; } catch (err) { return !isEnoent(err); }
  }

  /** The bytes a picture's entry holds on disk (its size is not in the index); 0 once it is gone. */
  private storedSize(entry: Entry): number {
    for (const dir of this.dirs()) { try { return statSync(join(dir, `${entry.id}.${EXT[entry.type]}`)).size; } catch { /* not here */ } }
    return 0;
  }

  /** The index, re-read when it changes (the web process reads what the daemon writes). */
  private entries(): { byId: ReadonlyMap<string, Entry>; byKey: ReadonlyMap<string, Entry> } {
    const none = { byId: new Map<string, Entry>(), byKey: new Map<string, Entry>() };
    // The old place first: what was filed there is older than anything here.
    const indexes = this.dirs().reverse().map((dir) => join(dir, "index.jsonl"));
    const stamps = indexes.map((path) => { try { const stat = statSync(path); return `${stat.mtimeMs}:${stat.size}`; } catch { return ""; } });
    if (stamps.every((stamp) => !stamp)) return none;
    const stamp = stamps.join("|");
    if (this.cache?.stamp === stamp) return this.cache;
    const { byId, byKey } = none;
    for (const path of indexes) {
      let text: string;
      try { text = readFileSync(path, "utf8"); } catch (err) { if (isEnoent(err)) continue; throw err; }
      for (const line of text.split("\n")) {
        const entry = line ? parseEntry(line) : undefined;
        if (!entry) continue;
        byId.set(entry.id, entry);
        // Filed again under the same key: the latest one is what it means.
        for (const key of entry.keys) byKey.set(key, entry);
      }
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
   * Each tag the senders acted on becomes its token: what was
   * filed at delivery, else "gone" (a Telegram sticker file_id, a file
   * refused, pruned or deleted since, or one that was never there). Judged
   * without the file: history outlives it, and a tag that may once have been
   * sent never shows its path. Where an unquoted path ends is in the record
   * (quoteBareTags) or in what was filed; a record with neither goes
   * by its words. Read past the marker of a direct send, which is not in what
   * the senders saw: a tag that opens the message opens its line. Any other
   * `MEDIA:web:` in the text is broken up, so the model cannot write a token of its own.
   */
  rewrite(sessionKey: string, turns: readonly (string | undefined)[], content: string): { content: string; ids: string[] } {
    if (!/MEDIA:|STICKER:/.test(content)) return { content, ids: [] };
    const ids: string[] = [];
    const defuse = (text: string) => text.replaceAll(WEB_MEDIA_TOKEN, "MEDIA:\u2060web:");
    const marker = SEND_MARKER.exec(content)?.[0] ?? "";
    const body = content.slice(marker.length);
    let out = marker;
    let from = 0;
    const sent = (path: string) => (this.lookup(sessionKey, turns, path) ? true : "unseen");
    for (const tag of findAttachmentTags(body, sent)) {
      const filed = this.lookup(sessionKey, turns, tag.value);
      if (filed) ids.push(filed.id);
      out += defuse(body.slice(from, tag.index)) + (filed ? tokenFor(filed) : `${WEB_MEDIA_TOKEN}gone`);
      from = tag.index + tag.text.length;
    }
    return { content: out + defuse(body.slice(from)), ids };
  }

  /** Is `sessionKey`'s copy still here? Its bytes are not read. False only for one known gone: a store that cannot be read does not say so. */
  has(sessionKey: string, id: string): boolean {
    try {
      const entry = this.entries().byId.get(id);
      if (entry?.sessionKey !== sessionKey) return false;
      for (const dir of this.dirs()) {
        try { if (lstatSync(join(dir, `${id}.${EXT[entry.type]}`)).isFile()) return true; } catch (err) { if (!isEnoent(err)) return true; }
      }
      return false;
    } catch (err) { return !isEnoent(err); }
  }

  /** Only `sessionKey`'s own; a file comes with its name, for a download. */
  read(sessionKey: string, id: string): { type: string; bytes: Buffer; name?: string } | undefined {
    const stored = this.open(sessionKey, id);
    if (!stored) return undefined;
    try {
      const { entry, fd } = stored;
      const bytes = readFileSync(fd);
      if (entry.type === OUTGOING_FILE_TYPE) return bytes.length === entry.size ? { type: entry.type, bytes, name: entry.name } : undefined;
      return sniffImageType(bytes.subarray(0, 16)) === entry.type ? { type: entry.type, bytes } : undefined;
    } catch { return undefined; }
    finally { closeSync(stored.fd); }
  }

  /** `read`'s file (never a picture) left open, for a route that serves a part of it; the caller closes `fd`. */
  openFile(sessionKey: string, id: string): { fd: number; size: number; name: string } | undefined {
    const stored = this.open(sessionKey, id);
    if (!stored) return undefined;
    const { entry, fd, size } = stored;
    if (entry.type === OUTGOING_FILE_TYPE && entry.name !== undefined && size === entry.size) return { fd, size, name: entry.name };
    closeSync(fd);
    return undefined;
  }

  private open(sessionKey: string, id: string): { entry: Entry; fd: number; size: number } | undefined {
    if (!ID.test(id)) return undefined;
    let entry: Entry | undefined;
    try { entry = this.entries().byId.get(id); } catch { return undefined; }
    if (entry?.sessionKey !== sessionKey) return undefined;
    for (const dir of this.dirs()) {
      const opened = this.openIn(dir, entry);
      if (opened) return opened;
    }
    return undefined;
  }

  private openIn(dir: string, entry: Entry): { entry: Entry; fd: number; size: number } | undefined {
    const name = `${entry.id}.${EXT[entry.type]}`;
    const path = join(dir, name);
    let fd: number | undefined;
    try {
      // The file itself, in the store: never a link out of it.
      if (realpathSync(path) !== join(realpathSync(dir), name)) return undefined;
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink > 1 || stat.size > (entry.type === OUTGOING_FILE_TYPE ? MAX_OUTGOING_FILE_BYTES : MAX_OUTGOING_BYTES)) return undefined;
      const opened = { entry, fd, size: stat.size };
      fd = undefined; // The caller's now.
      return opened;
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A regular file's bytes, never through a link; undefined when it is not there. */
async function readStored(path: string): Promise<Buffer | undefined> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (err) { if (isEnoent(err)) return undefined; throw err; }
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
    return await handle.readFile();
  } finally { await handle.close(); }
}

/**
 * One of the old store's files, put in `dir` under its name unless the same bytes are there: written beside
 * the name, synced, read back, compared, then named. Its hash; undefined for what is not a file of the store's.
 */
async function copyStored(legacyDir: string, dir: string, name: string): Promise<string | undefined> {
  // Only a file the store wrote: a link or a folder under one of its names is not its own, and stays.
  const is = await lstat(join(legacyDir, name)).catch((err: unknown) => { if (isEnoent(err)) return undefined; throw err; });
  if (!is?.isFile()) return undefined;
  const bytes = await readStored(join(legacyDir, name));
  if (!bytes) return undefined;
  const sum = sha256(bytes);
  const target = join(dir, name);
  const there = await readStored(target);
  if (there && sha256(there) === sum) return sum;
  const part = `${target}.migrating`;
  await unlink(part).catch(() => {});
  const handle = await open(part, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  const written = await readStored(part);
  if (!written || sha256(written) !== sum) { await unlink(part).catch(() => {}); throw new Error("the copy does not match"); }
  await rename(part, target);
  return sum;
}

/**
 * Move the store from its old place (`legacyDir`, in the workspace) to `dir`.
 * Each copy is written beside its final name, read back and compared, and only
 * then given its name; the index lines follow, once every copy is in place;
 * the old files go last. Stopped anywhere, the next start goes on from there:
 * a copy already in place is not written again, a line already there is not
 * added again, and until the end every copy is still in one place or both
 * (the store reads both). A copy that cannot be moved leaves the old place
 * whole, for the next start. While the old index is there the store sweeps no
 * unindexed file from `dir` (`moving`), and an old file goes only once its
 * copy has been read again and found the same, after the index is on disk. Only the daemon runs it. Resolves to how many
 * copies are now in `dir` from the old place, or undefined when there was no
 * old place.
 */
export async function migrateOutgoingMedia(legacyDir: string, dir: string): Promise<number | undefined> {
  let names: string[];
  try {
    // A link in the workspace where the store was is not followed.
    if (!(await lstat(legacyDir)).isDirectory()) return undefined;
    names = await readdir(legacyDir);
  } catch (err) { if (isEnoent(err)) return undefined; throw err; }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const moved: Array<{ name: string; sum: string }> = [];
  let failed = 0;
  for (const name of names.filter((n) => STORED.test(n))) {
    try {
      const sum = await copyStored(legacyDir, dir, name);
      if (sum === undefined) continue;
      moved.push({ name, sum });
    } catch (err) {
      failed++;
      log.warn({ err: (err as NodeJS.ErrnoException).code ?? (err as Error).message }, "A copy of something Tomo sent could not be moved to the web view's new store");
    }
  }
  if (failed > 0) {
    log.warn({ failed, copied: moved.length }, "The web view's store of sent pictures and files was not moved whole; the old copies are kept and read, and the next start tries again");
    return moved.length;
  }
  // The switch: the old lines this index lacks go ahead of its own (they are older). No await between
  // the read and the write, so nothing the daemon files meanwhile is lost.
  const linesOf = (path: string) => { try { return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()); } catch (err) { if (isEnoent(err)) return []; throw err; } };
  const old = linesOf(join(legacyDir, "index.jsonl"));
  const index = join(dir, "index.jsonl");
  const own = linesOf(index);
  const have = new Set(own);
  const ids = new Set(own.flatMap((line) => parseEntry(line)?.id ?? []));
  const missing = old.filter((line) => { const id = parseEntry(line)?.id; return id === undefined ? !have.has(line) : !ids.has(id); });
  // On disk, with the copies' names, before anything old goes: a power cut must not leave the lines nowhere.
  if (missing.length > 0) writeFileAtomicSync(index, `${[...missing, ...own].join("\n")}\n`, { mode: 0o600, fsync: true });
  else if (own.length > 0) fsyncFileSync(index);
  fsyncDirQuietly(dir);
  // Last, what is now in both places leaves the old one, each only once its copy is read again and is
  // the same. Anything else there is not the store's and stays.
  let kept = 0;
  let gone = 0;
  for (const { name, sum } of moved) {
    const copy = await readStored(join(dir, name)).catch(() => undefined);
    if (!copy || sha256(copy) !== sum) {
      // Its line has left the index since (too old, pruned with its copy): nothing names it, and the old one goes too.
      const id = STORED.exec(name)?.[1];
      if (id !== undefined && !linesOf(index).some((line) => parseEntry(line)?.id === id) && old.some((line) => parseEntry(line)?.id === id)) { await unlink(join(legacyDir, name)).catch(() => {}); continue; }
      kept++;
      continue;
    }
    await unlink(join(legacyDir, name)).catch(() => {});
    gone++;
  }
  if (kept > 0) {
    log.warn({ kept, moved: gone }, "Copies moved to the web view's new store were no longer there; the old ones are kept and read, and the next start moves them again");
    return gone;
  }
  await unlink(join(legacyDir, "index.jsonl")).catch(() => {});
  await rmdir(legacyDir).catch(() => {});
  if (gone > 0 || old.length > 0) log.info({ copies: gone, entries: missing.length }, "Moved the web view's store of sent pictures and files out of the workspace");
  return gone;
}

/**
 * The daemon's store, with the move from its old place started in the
 * background (once per start; the old copies are read from there meanwhile).
 */
export function outgoingMediaStoreMoving(
  dirs: { tomoHome: string; workspaceDir: string },
  options: { isPrivate: (sessionKey: string, path: string) => boolean },
): OutgoingMediaStore {
  const legacyDir = outgoingImagesDir(dirs.workspaceDir);
  const dir = outgoingMediaDir(dirs.tomoHome);
  // Looked at here, so that a start with nothing to move (every one after the first) leaves no file request behind it.
  if (existsSync(legacyDir)) void migrateOutgoingMedia(legacyDir, dir).catch((err: unknown) => {
    log.warn({ err }, "The web view's store of sent pictures and files could not be moved out of the workspace; the old copies are kept and read");
  });
  return new OutgoingMediaStore(dir, { ...options, legacyDir });
}
