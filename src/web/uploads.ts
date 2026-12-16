import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { convertHeicImage, heicHasAlpha } from "../channels/heic.js";
import { DEFAULT_STORAGE_POLICY, MAX_STORED_FILE_BYTES, roomChecker, StorageRefusal, streamToNewFile, type InboundStoragePolicy } from "../channels/inbound-storage.js";
import { sniffImageType } from "./image-type.js";

/**
 * Images the owner attached in the browser, between upload and send.
 *
 * The web process stages each upload under `<tomoHome>/data/web/uploads/`
 * as `<id>.<ext>` (a random 128-bit id; the type from the file's own leading
 * bytes, never from the browser). Sending a message names the ids; the
 * daemon then TAKES them (read + delete) and files them through the
 * channels' own inbound image store (`memory/incoming-images/…`, the same
 * names and marker as Telegram and iMessage). An upload never sent expires
 * after UPLOAD_TTL_MS and is swept.
 *
 * Any other file (when file uploads are on) is staged as `<id>.bin`, with no
 * name and no type: both come with the message that sends it, and the daemon
 * files it through the channels' own inbound file store
 * (`memory/incoming-files/…`, the same names, cap and marker as iMessage).
 * It is written to disk as it arrives, never held in memory, in a sibling
 * directory (`uploads.partial/`) until it is whole: what is in the staging
 * directory is always a complete upload.
 * Staged and filed copies are written 0600/0644-style data files — never
 * executable, never run.
 */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** Any other file: what the inbound file store keeps from the owner (channels/inbound-storage.ts). */
export const MAX_UPLOAD_FILE_BYTES = MAX_STORED_FILE_BYTES;
/** The staged extension of a non-image file. */
const FILE_EXT = "bin";
/** Longer than the slowest upload allowed (http.ts): a photo has to outlast the video attached beside it. */
export const UPLOAD_TTL_MS = 12 * 60 * 60 * 1000;
/** Staged uploads kept at once (all sessions, all tabs); past this a new one is refused. */
export const MAX_STAGED_UPLOADS = 64;
export const UPLOAD_ID = /^[a-f0-9]{32}$/;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic" };
const TYPE_OF = Object.fromEntries(Object.entries(EXT).map(([type, ext]) => [ext, type]));
const STAGED_EXTS = [...Object.values(EXT), FILE_EXT];
export type UploadKind = "image" | "file";

export const uploadsDir = (tomoHome: string) => join(tomoHome, "data", "web", "uploads");

export class UploadError extends Error {
  constructor(readonly code: "not_image" | "too_large" | "no_space" | "upload_limit" | "upload_missing") { super(code); }
}

/**
 * Where an upload that is GONE for good is recorded (`<id>`, empty): sent
 * (its message recorded), discarded, or expired. A sibling of the staging
 * directory, so the staged set stays exactly the uploads. Written BEFORE the
 * staged or claimed file is removed, and never by a claim or its release —
 * so "gone" is one file's existence, not an inference from two lookups that
 * a claim landing and releasing in between can fool (see peekUpload).
 * Tombstones are kept GONE_TTL_MS, past the TTL: after that the id's own
 * date answers (newUploadId), so a kept upload's answer is always definite.
 */
export const GONE_TTL_MS = 2 * UPLOAD_TTL_MS;
/**
 * An upload id: when it was staged (48-bit ms, 12 hex) then 80 random bits —
 * still unguessable, and it dates itself, so an id of any age has a definite
 * answer: one staged longer ago than the TTL is gone, record or no record.
 * (The kept tray that asks is new with this scheme: no older id is ever asked about.)
 */
function newUploadId(now: number): string {
  return Math.max(0, Math.floor(now)).toString(16).padStart(12, "0").slice(-12) + randomBytes(10).toString("hex");
}
function stagedAt(uploadId: string): number { return Number.parseInt(uploadId.slice(0, 12), 16); }
// Only the past settles it: a date ahead of this clock (the clock moved back) is no answer.
const outlived = (uploadId: string, now: number) => now - stagedAt(uploadId) > UPLOAD_TTL_MS;
const goneDir = (dir: string) => join(dirname(dir), `${basename(dir)}.gone`);
function markGone(dir: string, uploadId: string): void {
  if (!UPLOAD_ID.test(uploadId)) return;
  try { mkdirSync(goneDir(dir), { recursive: true, mode: 0o700 }); writeFileSync(join(goneDir(dir), uploadId), "", { mode: 0o600 }); } catch { /* best effort: the page then keeps it as failed, never drops it */ }
}
function isGone(dir: string, uploadId: string): boolean {
  try { return statSync(join(goneDir(dir), uploadId)).isFile(); } catch { return false; }
}

/** Remove staged uploads older than the TTL (recorded as gone), and expired tombstones. Returns how many uploads remain. */
export function sweepUploads(dir: string, now = Date.now()): number {
  // Old tombstones first: the ones this sweep writes are new.
  try {
    for (const name of readdirSync(goneDir(dir))) {
      try { if (now - statSync(join(goneDir(dir), name)).mtimeMs > GONE_TTL_MS) unlinkSync(join(goneDir(dir), name)); } catch { /* raced */ }
    }
  } catch { /* none yet */ }
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  let left = 0;
  for (const name of names) {
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      // A claimed one is being filed right now, however old it is: dated from its claim (a rename moves ctime).
      const since = name.includes(".claim-") ? Math.max(stat.mtimeMs, stat.ctimeMs) : stat.mtimeMs;
      if (now - since > UPLOAD_TTL_MS) { markGone(dir, name.split(".")[0]); unlinkSync(path); }
      else left++;
    } catch { /* gone already */ }
  }
  return left;
}

/**
 * Web process, before staging: HEIC becomes JPEG (PNG when it has alpha), as
 * the iMessage channel does — the model cannot read HEIC. A failed
 * conversion keeps the original; the daemon's marker then says so.
 */
export async function convertUpload(bytes: Buffer): Promise<Buffer> {
  if (sniffImageType(bytes.subarray(0, 16)) !== "image/heic") return bytes;
  const dir = await mkdtemp(join(tmpdir(), "tomo-web-heic-"));
  try {
    const source = join(dir, "upload.heic");
    await writeFile(source, bytes, { mode: 0o600 });
    const out = await convertHeicImage(source, (await heicHasAlpha(source)) === true ? "png" : "jpeg");
    if (!out) return bytes;
    try { return await readFile(out); } finally { await rm(out, { force: true }); }
  } catch { return bytes; }
  finally { await rm(dir, { recursive: true, force: true }); }
}

/**
 * Web process: check and stage one upload. An image (by its bytes) is staged
 * as one; anything else is refused, or — with `allowFiles` — staged as a
 * plain file (at most MAX_UPLOAD_FILE_BYTES). `allowImages` false: every
 * upload is a plain file.
 */
export function stageUpload(dir: string, bytes: Buffer, now = Date.now(), allowFiles = false, allowImages = true): { uploadId: string; type: string; size: number; kind: UploadKind } {
  // Images off (saveInboundImages false) but files on: a picture goes as a plain file.
  const type = allowImages ? sniffImageType(bytes.subarray(0, 16)) : undefined;
  if (!type && !allowFiles) throw new UploadError("not_image");
  if (bytes.length > (type ? MAX_UPLOAD_BYTES : MAX_UPLOAD_FILE_BYTES)) throw new UploadError("too_large");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (sweepUploads(dir, now) >= MAX_STAGED_UPLOADS) throw new UploadError("upload_limit");
  const uploadId = newUploadId(now);
  writeFileSync(join(dir, `${uploadId}.${type ? EXT[type] : FILE_EXT}`), bytes, { flag: "wx", mode: 0o600 });
  return type ? { uploadId, type, size: bytes.length, kind: "image" } : { uploadId, type: "application/octet-stream", size: bytes.length, kind: "file" };
}

const partialDir = (dir: string) => join(dirname(dir), `${basename(dir)}.partial`);

/** Web process start, before it listens: half-arrived uploads a killed process left behind. */
export function clearPartialUploads(dir: string): void {
  rmSync(partialDir(dir), { recursive: true, force: true });
}

export interface ReceiveOptions {
  images: boolean;
  files: boolean;
  /** The request's Content-Length, when it has one. */
  declaredBytes?: number;
  /** Default MAX_UPLOAD_FILE_BYTES. */
  maxFileBytes?: number;
  disk?: InboundStoragePolicy["disk"];
}

/**
 * Web process: receive one upload as it arrives. An image (by its leading
 * bytes) is held in memory, as it must be converted and shown to the model:
 * at most MAX_UPLOAD_BYTES; a larger one is a plain file when those are taken.
 * Anything else goes to disk chunk by chunk, counted on the way. Over the
 * limit, out of disk space or cut off: nothing of it stays.
 */
export async function receiveUpload(dir: string, body: AsyncIterable<Buffer>, options: ReceiveOptions): Promise<ReturnType<typeof stageUpload>> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (sweepUploads(dir) >= MAX_STAGED_UPLOADS) throw new UploadError("upload_limit");
  const incoming = body[Symbol.asyncIterator]();
  try {
    const held: Buffer[] = [];
    let bytes = 0;
    let ended = false;
    /** Read on until `enough` bytes are held, or the body ends. */
    const hold = async (enough: number) => {
      while (!ended && bytes < enough) {
        const next = await incoming.next();
        if (next.done) ended = true;
        else { held.push(next.value); bytes += next.value.length; }
      }
    };
    await hold(16);
    const image = options.images && sniffImageType(Buffer.concat(held).subarray(0, 16)) !== undefined;
    if (!image && !options.files) throw new UploadError("not_image");
    if (image) {
      await hold(MAX_UPLOAD_BYTES + 1);
      if (bytes <= MAX_UPLOAD_BYTES) return stageUpload(dir, await convertUpload(Buffer.concat(held)), Date.now(), options.files, true);
      if (!options.files) throw new UploadError("too_large");
    }
    const maxBytes = options.maxFileBytes ?? MAX_UPLOAD_FILE_BYTES;
    const rest = async function* () {
      yield* held.splice(0);
      while (!ended) {
        const next = await incoming.next();
        if (next.done) return;
        yield next.value;
      }
    };
    const { owner, disk } = DEFAULT_STORAGE_POLICY;
    const partial = partialDir(dir);
    mkdirSync(partial, { recursive: true, mode: 0o700 });
    const path = join(partial, randomBytes(16).toString("hex"));
    const size = await streamToNewFile(path, rest(), {
      maxBytes, mode: 0o600,
      checkRoom: roomChecker(dir, Math.min(options.declaredBytes ?? maxBytes, maxBytes), owner, options.disk ?? disk),
    });
    try {
      // Others may have finished while this one was arriving.
      if (sweepUploads(dir) >= MAX_STAGED_UPLOADS) throw new UploadError("upload_limit");
      // Dated now, so its time to be sent starts when it is here.
      const uploadId = newUploadId(Date.now());
      renameSync(path, join(dir, `${uploadId}.${FILE_EXT}`));
      return { uploadId, type: "application/octet-stream", size, kind: "file" };
    } catch (error) { rmSync(path, { force: true }); throw error; }
  } catch (error) {
    if (error instanceof StorageRefusal && error.reason === "too-large") throw new UploadError("too_large");
    if (error instanceof StorageRefusal && error.reason === "no-space") throw new UploadError("no_space");
    throw error;
  } finally { await incoming.return?.(); }
}

/** Web process: drop a staged upload the owner removed (× on its thumbnail). */
export function discardUpload(dir: string, uploadId: string): void {
  if (!UPLOAD_ID.test(uploadId)) return;
  markGone(dir, uploadId);
  for (const ext of STAGED_EXTS) { try { unlinkSync(join(dir, `${uploadId}.${ext}`)); } catch { /* not this one */ } }
}

/**
 * Daemon: read one staged upload WITHOUT removing it (it goes only once the
 * message that names it is durably recorded — see removeUpload). Undefined
 * when the id is malformed, unknown, expired, or no longer an image by its bytes.
 */
export function readUpload(dir: string, uploadId: string, now = Date.now()): { bytes: Buffer; type: string } | undefined {
  if (!UPLOAD_ID.test(uploadId)) return undefined;
  for (const ext of Object.values(EXT)) {
    let fd: number;
    try { fd = openSync(join(dir, `${uploadId}.${ext}`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { continue; }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_UPLOAD_BYTES || now - stat.mtimeMs > UPLOAD_TTL_MS) return undefined;
      const bytes = readFileSync(fd);
      const type = sniffImageType(bytes.subarray(0, 16));
      return type && type === TYPE_OF[ext] ? { bytes, type } : undefined;
    } finally { closeSync(fd); }
  }
  return undefined;
}

/**
 * Web process: a staged upload the page still holds after a reload (its tray
 * is kept in sessionStorage): an image's bytes, for the thumbnail, or a
 * file's size; "claimed" while a message that names it is being filed;
 * "unsettled" when it cannot tell (see markGone). Undefined — gone — only
 * when the id is malformed or recorded gone (sent, discarded, expired) —
 * the page then drops it.
 */
export function peekUpload(dir: string, uploadId: string, now = Date.now()): { kind: "image"; bytes: Buffer; type: string } | { kind: "file"; size: number } | { kind: "claimed" } | { kind: "unsettled" } | undefined {
  if (!UPLOAD_ID.test(uploadId)) return undefined;
  // Gone only on the record of it (markGone): a claim is a rename that can land
  // and release between any two lookups here, any number of times.
  if (isGone(dir, uploadId)) return undefined;
  const staged = stagedUpload(dir, uploadId, now);
  if (staged) return staged;
  // Still there but past its TTL: expired, so gone (a claim refuses it too), swept or not.
  for (const ext of STAGED_EXTS) { try { if (now - statSync(join(dir, `${uploadId}.${ext}`)).mtimeMs > UPLOAD_TTL_MS) return undefined; } catch { /* not this one */ } }
  try { if (readdirSync(dir).some((name) => name.startsWith(`${uploadId}.`) && name.includes(".claim-"))) return { kind: "claimed" }; } catch { /* no directory */ }
  // No file either way: the id's own date settles it (checked last, so a clock moved back cannot hide a live upload).
  if (outlived(uploadId, now)) return undefined;
  // Dated within the TTL, neither staged nor claimed, not recorded gone: caught
  // mid-claim. Not an answer either way: the page keeps it, with Retry.
  return { kind: "unsettled" };
}
function stagedUpload(dir: string, uploadId: string, now: number): { kind: "image"; bytes: Buffer; type: string } | { kind: "file"; size: number } | undefined {
  const image = readUpload(dir, uploadId, now);
  if (image) return { kind: "image", ...image };
  let fd: number;
  try { fd = openSync(join(dir, `${uploadId}.${FILE_EXT}`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= MAX_UPLOAD_FILE_BYTES && now - stat.mtimeMs <= UPLOAD_TTL_MS ? { kind: "file", size: stat.size } : undefined;
  } finally { closeSync(fd); }
}

/**
 * Daemon start: claims a crash left behind (claimed, receipt maybe not
 * written). A claim whose request has a receipt was recorded — its staged
 * copy is no longer needed and goes. Any other goes back to staging under
 * its original upload id, so the page can send it again. Returns how many
 * were put back.
 */
export function recoverClaims(dir: string, recorded: (requestId: string) => boolean): number {
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  let restored = 0;
  for (const name of names) {
    const match = /^([a-f0-9]{32}\.[a-z]+)\.claim-([A-Za-z0-9-]{1,64})$/.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    try {
      if (recorded(match[2])) { markGone(dir, match[1].split(".")[0]); unlinkSync(path); }
      else { renameSync(path, join(dir, match[1])); restored++; }
    } catch { /* raced */ }
  }
  return restored;
}

/**
 * A claimed image's bytes, or where a claimed file (staged as `.bin`, of any
 * size: never read here) is until `finalize` or `release`. `image`: the type
 * of a file that is a picture by its leading bytes, staged as a file for its size.
 */
export type ClaimedUpload = { id: string; kind: "image"; bytes: Buffer; type: string } | { id: string; kind: "file"; path: string; size: number; image?: string };
export interface UploadClaim { files: ClaimedUpload[]; release(): void; finalize(): void }
/**
 * Daemon: CLAIM every upload of one message, atomically per file — each is
 * renamed to `<name>.claim-<tag>` (a rename either happens or not, so two
 * messages naming one upload cannot both get it) — then read and checked
 * (unexpired, an image). Every id is checked before any is used: a
 * duplicate, a missing or a bad one releases the claims taken so far and
 * answers undefined, leaving every upload as it was. `release` puts the
 * files back (the message was not recorded: the page may retry the ids);
 * `finalize` removes them (it was).
 */
export function claimUploads(dir: string, uploadIds: readonly string[], tag: string, now = Date.now()): UploadClaim | undefined {
  if (new Set(uploadIds).size !== uploadIds.length || !/^[A-Za-z0-9-]{1,64}$/.test(tag)) return undefined;
  const claimed: Array<{ id: string; from: string; to: string; ext: string }> = [];
  const release = () => { for (const c of claimed.splice(0)) { try { renameSync(c.to, c.from); } catch { /* swept */ } } };
  for (const id of uploadIds) {
    if (!UPLOAD_ID.test(id)) { release(); return undefined; }
    let got = false;
    for (const ext of STAGED_EXTS) {
      const from = join(dir, `${id}.${ext}`);
      const to = `${from}.claim-${tag}`;
      try { renameSync(from, to); } catch { continue; }
      claimed.push({ id, from, to, ext });
      got = true;
      break;
    }
    if (!got) { release(); return undefined; }
  }
  const files: UploadClaim["files"] = [];
  for (const c of claimed) {
    let fd: number | undefined;
    try {
      fd = openSync(c.to, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      const file = c.ext === FILE_EXT;
      if (!stat.isFile() || stat.size > (file ? MAX_UPLOAD_FILE_BYTES : MAX_UPLOAD_BYTES) || now - stat.mtimeMs > UPLOAD_TTL_MS) throw new Error("bad");
      if (file) {
        const head = Buffer.alloc(16);
        const image = sniffImageType(head.subarray(0, readSync(fd, head, 0, 16, 0)));
        files.push({ id: c.id, kind: "file", path: c.to, size: stat.size, ...(image ? { image } : {}) });
        continue;
      }
      const bytes = readFileSync(fd);
      const type = sniffImageType(bytes.subarray(0, 16));
      if (!type || type !== TYPE_OF[c.ext]) throw new Error("bad");
      files.push({ id: c.id, bytes, type, kind: "image" });
    } catch { release(); return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return { files, release, finalize: () => { for (const c of claimed.splice(0)) { markGone(dir, c.id); try { unlinkSync(c.to); } catch { /* gone */ } } } };
}
