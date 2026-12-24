import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, readdir, readFile, rename, stat, statfs, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { inheritedEnv } from "../child-env.js";
import { diskPressure, GIB } from "../disk-guard.js";
import { isEnoent } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { IMAGE_HEAD_BYTES, imageSize, sniffImageType } from "./image-type.js";
import { EXT, keyOf, ORPHAN_MIN_AGE_MS, OutgoingMediaStore, parseEntry, STORED, type Entry } from "./outgoing-media.js";
import { MAX_LINE_BYTES } from "./subagent-reader.js";

/**
 * The pictures tools returned (Read on an image, a screenshot), kept as they
 * were when the result arrived, for the chat to show under the call. Taken
 * from the result itself and never from the path it names: that file may have
 * been overwritten since, and a read by path would open any file to the page.
 * A copy, because pruning takes them out of the transcript.
 *
 * Kept as what Tomo sends is (outgoing-media.ts: random ids, one conversation's
 * own, 0600), under `data/`, which no group can read: the owner's private
 * pictures are among them.
 *
 * The daemon writes, one step at a time on its own queue (`work`): no turn
 * waits for it, a failure is only logged, and an append never meets a prune's
 * rewrite. A result's pictures enter the index together, once their files are
 * whole; `onFiled` then says so, for a page that read the result before.
 */
export const toolImagesDir = (tomoHome: string): string => join(tomoHome, "data", "web", "tool-images");

/** A picture a tool returned, kept as it was then: `GET /sessions/:id/tool-images/<id>`. Its size as shown (the file may be a smaller copy of the same shape). */
export interface ToolPicture { id: string; width: number; height: number }

/** Pictures kept of one result. */
const MAX_PER_RESULT = 8;
/** Decoded, a picture takes four bytes a pixel, whatever its file's size. */
const MAX_PIXELS = 50_000_000;
/** Base64 held in memory until it is written (a slow disk, many pictures at once): a result that would go past it is not kept. */
const MAX_WAITING_CHARS = 64 * 1024 * 1024;
/** With less free than this, nothing is kept. */
const MIN_FREE_BYTES = 5 * GIB;
/** One this small is kept as it came. */
const SMALL_BYTES = 200 * 1024;
/** The smaller copy's long side: enough to read a screenshot in the viewer. */
const COPY_PX = 1600;
const COPY_QUALITY = 70;
const SIPS_TIMEOUT_MS = 10_000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 200 * 1024 * 1024;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
/** This much written since the last prune asks for one before the hour is up. */
const PRUNE_AFTER_BYTES = 50 * 1024 * 1024;
const HEAD_CHARS = Math.ceil(IMAGE_HEAD_BYTES / 3) * 4;

const execFileP = promisify(execFile);
const nameOf = (n: number) => `image:${n}`;
const newId = () => randomBytes(16).toString("hex");
const drop = (path: string) => unlink(path).catch(() => undefined);

export interface ToolImagesOptions {
  /** A result's pictures can be read now. */
  onFiled?: (sessionKey: string, toolUseId: string) => void;
  maxAgeMs?: number;
  maxBytes?: number;
  freeBytes?: (dir: string) => Promise<number>;
}
interface Picture { data: string; type: string; width: number; height: number }

/** The base64 of a result's images, undecoded. */
function* encoded(content: unknown): Generator<string> {
  if (!Array.isArray(content)) return;
  for (const part of content as unknown[]) if (isRecord(part) && part.type === "image" && isRecord(part.source) && typeof part.source.data === "string") yield part.source.data;
}

/** About how long the transcript line of these values is (a Read's holds its picture twice): their text, less quotes and escapes. */
function textLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 0;
  return Object.values(value).reduce<number>((sum, one) => sum + textLength(one), 0);
}

/** What a picture's first bytes say it is: only these are decoded. HEIC is not drawn by most browsers. */
function pictureOf(data: string): Picture | undefined {
  const head = Buffer.from(data.slice(0, HEAD_CHARS), "base64");
  const type = sniffImageType(head.subarray(0, 16));
  const size = type && type !== "image/heic" ? imageSize(head) : undefined;
  return type && size && size.width * size.height <= MAX_PIXELS ? { data, type, ...size } : undefined;
}

async function freeAt(dir: string): Promise<number> { const fs = await statfs(dir); return fs.bavail * fs.bsize; }

export class ToolImages {
  private readonly reader: OutgoingMediaStore;
  private work: Promise<void> = Promise.resolve();
  private waitingChars = 0;
  private writtenBytes = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly dir: string | undefined, private readonly options: ToolImagesOptions = {}) {
    this.reader = new OutgoingMediaStore(dir);
  }

  /** Prunes now and then every hour, whether or not anything is kept. */
  start(): void {
    this.enqueue(() => this.prune());
    this.timer ??= setInterval(() => this.enqueue(() => this.prune()), PRUNE_EVERY_MS);
    this.timer.unref();
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  /** Returns at once and never throws: a picture that could not be kept is only not shown. `record`: what the result's transcript line holds. */
  file(sessionKey: string, toolUseId: string, content: unknown, record: readonly unknown[] = [content]): void {
    const { dir } = this;
    if (!dir) return;
    try {
      const images: string[] = [];
      for (const data of encoded(content)) { if (images.length === MAX_PER_RESULT) break; images.push(data); }
      // A line the page cannot read whole (subagent-reader.ts) shows no call to put a picture under.
      if (!images.length || textLength(record) >= MAX_LINE_BYTES) return;
      const chars = images.reduce((sum, data) => sum + data.length, 0);
      if (this.waitingChars + chars > MAX_WAITING_CHARS) { log.warn({ sessionKey }, "Too many tools' pictures waiting to be kept; this result's are not"); return; }
      this.waitingChars += chars;
      this.enqueue(async () => {
        try { await this.keep(dir, sessionKey, toolUseId, images); } finally { this.waitingChars -= chars; }
        if (this.writtenBytes >= PRUNE_AFTER_BYTES) await this.prune();
      });
    } catch (err) { log.warn({ err, sessionKey }, "Could not keep a tool's picture for the web view"); }
  }

  /** What is kept of a call's pictures, in the result's order. */
  of(sessionKey: string, toolUseId: string): ToolPicture[] {
    const found: ToolPicture[] = [];
    for (let n = 0; n < MAX_PER_RESULT; n++) {
      const filed = this.reader.lookup(sessionKey, [toolUseId], nameOf(n));
      if (filed?.width === undefined || filed.height === undefined) break;
      found.push({ id: filed.id, width: filed.width, height: filed.height });
    }
    return found;
  }

  /** Only `sessionKey`'s own. */
  read(sessionKey: string, id: string): { type: string; bytes: Buffer } | undefined { return this.reader.read(sessionKey, id); }

  /** What was asked for so far is done. */
  settled(): Promise<void> { return this.work; }

  private enqueue(step: () => Promise<void>): void {
    this.work = this.work.then(step).catch((err: unknown) => { log.warn({ err }, "Could not keep or prune tools' pictures for the web view"); });
  }

  private async keep(dir: string, sessionKey: string, toolUseId: string, images: readonly string[]): Promise<void> {
    const pictures = images.flatMap((data) => pictureOf(data) ?? []);
    if (!pictures.length || diskPressure() === "critical") return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (await (this.options.freeBytes ?? freeAt)(dir) < MIN_FREE_BYTES) return;
    const entries: Entry[] = [];
    try {
      for (const [n, { data, type, width, height }] of pictures.entries()) {
        const kept = await writePicture(dir, Buffer.from(data, "base64"), type, Math.max(width, height));
        entries.push({ ...kept, sessionKey, keys: [keyOf(sessionKey, toolUseId, nameOf(n))], at: Date.now(), width, height });
      }
      await appendEntries(join(dir, "index.jsonl"), entries);
    } catch (err) {
      await Promise.all(entries.map((entry) => drop(join(dir, fileName(entry)))));
      throw err;
    }
    this.writtenBytes += entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
    this.options.onFiled?.(sessionKey, toolUseId);
  }

  /** What is past its age, the oldest past the cap, and files no entry names (a crash between the two writes). The index goes first. */
  private async prune(): Promise<void> {
    const { dir } = this;
    if (!dir) return;
    this.writtenBytes = 0;
    let names: string[];
    try { names = await readdir(dir); } catch (err) { if (isEnoent(err)) return; throw err; }
    const index = join(dir, "index.jsonl"), now = Date.now();
    const text = await readFile(index, "utf8").catch((err: unknown) => { if (isEnoent(err)) return ""; throw err; });
    const entries = text.split("\n").flatMap((line) => parseEntry(line) ?? []);
    let bytes = 0;
    const kept = entries.reverse().filter((entry) => {
      bytes += entry.size ?? 0;
      return now - entry.at <= (this.options.maxAgeMs ?? MAX_AGE_MS) && bytes <= (this.options.maxBytes ?? MAX_BYTES);
    }).reverse();
    if (kept.length < entries.length) {
      const next = join(dir, `${newId()}.tmp`);
      try {
        await writeFile(next, kept.map((entry) => JSON.stringify(entry) + "\n").join(""), { flag: "wx", mode: 0o600 });
        await rename(next, index);
      } catch (err) { await drop(next); throw err; }
    }
    const indexed = new Set(kept.map(fileName)), dropped = new Set(entries.map(fileName));
    let removed = 0;
    for (const name of names) {
      if (!STORED.test(name) || indexed.has(name)) continue;
      const path = join(dir, name);
      const gone = dropped.has(name) || await stat(path).then(({ mtimeMs }) => now - mtimeMs >= ORPHAN_MIN_AGE_MS, () => false);
      if (gone) { await drop(path); removed++; }
    }
    if (removed) log.info({ files: removed }, "Pruned tools' pictures kept for the web view");
  }
}

const fileName = ({ id, type }: Pick<Entry, "id" | "type">) => `${id}.${EXT[type]}`;

/** All of them or none: a part written before a failure is taken back. */
async function appendEntries(index: string, entries: readonly Entry[]): Promise<void> {
  const before = await stat(index).then(({ size }) => size, () => 0);
  // A new line first: a crash may have left the last one torn. A line that cannot be read is skipped, and dropped at
  // the next prune: these are copies for 30 days, and one lost is a picture not shown.
  try { await appendFile(index, "\n" + entries.map((entry) => JSON.stringify(entry) + "\n").join(""), { mode: 0o600 }); }
  catch (err) { await truncate(index, before).catch(() => undefined); throw err; }
}

/** The picture's file, or a smaller JPEG in its place; nothing of it stays when it cannot be written. */
async function writePicture(dir: string, bytes: Buffer, type: string, longSide: number): Promise<{ id: string; type: string; size: number }> {
  const id = newId(), path = join(dir, fileName({ id, type }));
  try { await writeFile(path, bytes, { flag: "wx", mode: 0o600 }); } catch (err) { await drop(path); throw err; }
  const smaller = bytes.length > SMALL_BYTES ? await shrink(dir, path, bytes.length, longSide) : undefined;
  return smaller ?? { id, type, size: bytes.length };
}

/** A smaller JPEG for the picture at `path`, which then goes (`sips`, on macOS). Without one, or where it would not be smaller, the picture stays as it came. */
async function shrink(dir: string, path: string, size: number, longSide: number): Promise<{ id: string; type: string; size: number } | undefined> {
  if (process.platform !== "darwin") return undefined;
  const id = newId(), copy = join(dir, fileName({ id, type: "image/jpeg" }));
  try {
    await execFileP("sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(COPY_QUALITY), ...(longSide > COPY_PX ? ["-Z", String(COPY_PX)] : []), path, "--out", copy],
      { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", env: inheritedEnv() });
    await chmod(copy, 0o600);
    const made = (await stat(copy)).size;
    if (made < size) { await drop(path); return { id, type: "image/jpeg", size: made }; }
  } catch (err) { log.warn({ err }, "Could not make a smaller copy of a tool's picture; kept as it came"); }
  await drop(copy);
  return undefined;
}
