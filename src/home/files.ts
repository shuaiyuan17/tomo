import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join } from "node:path";
import { ASSET_NAME, MAX_SCENE_BYTES, MODEL_NAME } from "./scene.js";
import { pictureRefusal } from "./image-size.js";
import { inspectGlb, MODEL_HEAD_BYTES, MODEL_LIMITS, type HomeModelMeta, type ModelInspection } from "./model.js";
import { sniffImageType } from "../web/image-type.js";

/**
 * The home's files, read one careful way by the daemon and the web process:
 * `home/scene.json`, drafts `home/<draft>.json`, pictures and models
 * `home/assets/<name>`.
 * Rules in src/home/AGENTS.md (Assets confined). No config, no logger: this
 * runs in the web process too.
 */

export const HOME_DIR = "home";
export const ASSETS_DIR = "assets";
export const SCENE_FILE = "scene.json";
/** Largest picture served or used. */
export const MAX_ASSET_BYTES = 512 * 1024;
/** Most entries of home/assets/ looked at. */
export const MAX_ASSET_ENTRIES = 256;
/** A file Tomo may name for home_check: a JSON file directly in home/ (never a dot file). */
export const DRAFT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,58}(?:\.[A-Za-z0-9_-]{1,20})*\.json$/;

const ASSET_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml" };

export type HomeReadError = "missing" | "not_a_file" | "linked" | "too_large" | "outside" | "unreadable";
export type HomeRead = { ok: true; text: string; stat: Stats } | { ok: false; error: HomeReadError };

/** Undefined unless a real directory exactly there (not a symlink). */
export function homeDirectory(workspaceDir: string, sub?: typeof ASSETS_DIR): string | undefined {
  try {
    const workspace = realpathSync.native(workspaceDir);
    const want = sub ? join(workspace, HOME_DIR, sub) : join(workspace, HOME_DIR);
    const stat = lstatSync(want);
    if (!stat.isDirectory()) return undefined;
    // lstat says it is not a link; realpath confirms no component above moved it.
    return realpathSync.native(want) === want ? want : undefined;
  } catch { return undefined; }
}

/** Reads at most `limit` bytes of an already-opened regular file; refuses more. */
function readOpened(fd: number, limit: number): { text?: Buffer; stat: Stats; error?: HomeReadError } {
  const stat = fstatSync(fd);
  if (!stat.isFile()) return { stat, error: "not_a_file" };
  if (stat.nlink !== 1) return { stat, error: "linked" };
  if (stat.size > limit) return { stat, error: "too_large" };
  const buffer = Buffer.alloc(Math.min(stat.size, limit) + 1);
  let length = 0;
  while (length < buffer.length) {
    const n = readSync(fd, buffer, length, buffer.length - length, null);
    if (n === 0) break;
    length += n;
  }
  if (length > limit) return { stat, error: "too_large" };
  return { text: buffer.subarray(0, length), stat };
}

/** After opening, the path must still resolve to itself and the opened inode, so a directory swapped for a link is refused. */
export function openNoFollow(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    const now = lstatSync(path);
    if (realpathSync.native(path) !== path || now.ino !== opened.ino || now.dev !== opened.dev) {
      throw Object.assign(new Error("moved"), { code: "ELOOP" });
    }
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

/** A name not matching DRAFT_NAME reads as outside. */
export function readHomeJson(workspaceDir: string, name: string = SCENE_FILE): HomeRead {
  if (!DRAFT_NAME.test(name)) return { ok: false, error: "outside" };
  const home = homeDirectory(workspaceDir);
  if (!home) return { ok: false, error: "missing" };
  const path = join(home, name);
  let fd: number;
  try { fd = openNoFollow(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, error: code === "ENOENT" ? "missing" : code === "ELOOP" || code === "EMLINK" ? "linked" : "unreadable" };
  }
  try {
    const read = readOpened(fd, MAX_SCENE_BYTES);
    if (read.error || !read.text) return { ok: false, error: read.error ?? "unreadable" };
    return { ok: true, text: read.text.toString("utf8"), stat: read.stat };
  } catch { return { ok: false, error: "unreadable" }; }
  finally { closeSync(fd); }
}

/** Plain words for a read error of `home/<name>`, for problems and the tool. */
export function describeHomeReadError(name: string, error: HomeReadError): string {
  switch (error) {
    case "missing": return `home/${name} does not exist; write the scene there (the starter is in the home skill).`;
    case "not_a_file": return `home/${name} is not an ordinary file; replace it with a JSON file.`;
    case "linked": return `home/${name} is a link (symbolic or hard); the home only reads ordinary files, so write the scene as a plain file there.`;
    case "too_large": return `home/${name} is larger than ${MAX_SCENE_BYTES / 1024} KiB; use kinds for repeated things instead of copying them.`;
    case "outside": return `${JSON.stringify(name)} is not a file directly in home/; name a .json file there, like "draft.json".`;
    case "unreadable": return `home/${name} could not be read; check that it is a plain file Tomo can read.`;
  }
}

interface HomeAsset { name: string; size: number; mtimeMs: number; ino: number }
/** A model file that can be used, and what the home keeps of it (model.ts): never its content. */
interface HomeModelFile extends HomeAsset { model: HomeModelMeta }
export interface HomeAssets {
  /** Pictures that can be used: a name ASSET_NAME accepts, an ordinary single-link file, at most MAX_ASSET_BYTES, content of the type its extension says. */
  usable: HomeAsset[];
  /** Files in assets/ that cannot be used, and why (for problems). */
  refused: Map<string, string>;
  /** Models that can be used: a name MODEL_NAME accepts, an ordinary single-link file, a glb model.ts accepts. */
  models: HomeModelFile[];
  /** Model files that cannot be used, and why. */
  refusedModels: Map<string, string>;
  /** `home/assets/` is there but could not be listed: what is in it is not known. */
  unlistable?: true;
}
/** No file at all. */
export function noHomeAssets(): HomeAssets { return { usable: [], refused: new Map(), models: [], refusedModels: new Map() }; }

/** SVG by content: text whose first element (after a BOM, an XML declaration, comments, a doctype) is <svg. */
function looksLikeSvg(head: Buffer): boolean {
  const text = head.toString("utf8").replace(/^\uFEFF/, "");
  if (text.includes("\u0000")) return false;
  const rest = text.replace(/^\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*/i, "");
  return /^<svg[\s>]/i.test(rest);
}

/** The content type of an asset whose bytes agree with its name's extension; undefined when they do not. */
function assetType(name: string, head: Buffer): string | undefined {
  const ext = /\.([a-z]+)$/.exec(name)?.[1] ?? "";
  const type = ASSET_TYPES[ext];
  if (!type) return undefined;
  if (type === "image/svg+xml") return looksLikeSvg(head) ? type : undefined;
  return sniffImageType(head.subarray(0, 16)) === type ? type : undefined;
}

/** The pictures and models in home/assets/ (sync; bounded by MAX_ASSET_ENTRIES). A model's file is read only when it changed (`judged`). */
export function listHomeAssets(workspaceDir: string): HomeAssets {
  const result = noHomeAssets();
  const dir = homeDirectory(workspaceDir, ASSETS_DIR);
  if (!dir) return result;
  let names: string[];
  // A folder that is there and cannot be listed is not an empty one: said, so nothing is judged missing on its account.
  try { names = readdirSync(dir).sort().slice(0, MAX_ASSET_ENTRIES); } catch { result.unlistable = true; return result; }
  for (const name of names) {
    if (MODEL_NAME.test(name)) {
      const read = readModel(dir, name, false);
      if ("error" in read) result.refusedModels.set(name, read.error);
      else result.models.push({ name, size: read.stat.size, mtimeMs: read.stat.mtimeMs, ino: read.stat.ino, model: read.model });
      continue;
    }
    if (!ASSET_NAME.test(name)) continue;
    const read = readAsset(dir, name, 4096);
    if ("error" in read) result.refused.set(name, read.error);
    else result.usable.push({ name, size: read.stat.size, mtimeMs: read.stat.mtimeMs, ino: read.stat.ino });
  }
  return result;
}

/** `headOnly`: read only that many bytes (for listing). */
function readAsset(dir: string, name: string, headOnly?: number): { bytes: Buffer; type: string; stat: Stats } | { error: string } {
  let fd: number;
  try { fd = openNoFollow(join(dir, name)); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { error: code === "ELOOP" ? "it is a symbolic link; pictures must be ordinary files" : "it cannot be read" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { error: "it is not an ordinary file" };
    if (stat.nlink !== 1) return { error: "it is a hard link; copy the picture in as its own file" };
    if (stat.size > MAX_ASSET_BYTES) return { error: `it is ${Math.ceil(stat.size / 1024)} KiB; a picture can be at most ${MAX_ASSET_BYTES / 1024} KiB` };
    const want = headOnly ? Math.min(headOnly, stat.size) : stat.size;
    const bytes = Buffer.alloc(want);
    let length = 0;
    while (length < want) { const n = readSync(fd, bytes, length, want - length, null); if (n === 0) break; length += n; }
    if (!headOnly && length !== stat.size) return { error: "it changed while being read" };
    const type = assetType(name, bytes.subarray(0, length));
    if (!type) return { error: `its content is not the kind of image its name ends with (.${name.split(".").pop()})` };
    const refusal = type === "image/svg+xml" ? undefined : pictureSized(fd, join(dir, name), stat, bytes.subarray(0, length));
    if (refusal) return { error: refusal };
    return { bytes: bytes.subarray(0, length), type, stat };
  } catch { return { error: "it cannot be read" }; }
  finally { closeSync(fd); }
}

/**
 * What a picture's own header says of its size in pixels, kept like a
 * model's verdict for as long as the file is the same one: the file is read
 * for it once per change. Per process.
 */
const sized = new Map<string, { stamp: string; refusal: string | undefined }>();
/** How many pictures' headers were sized since the process started (tests). */
export const pictureReads = { count: 0 };

/** Why a raster picture cannot be used for its pixels; undefined when it can. `had`: the bytes of its start already read. */
function pictureSized(fd: number, path: string, stat: Stats, had: Buffer): string | undefined {
  const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const known = sized.get(path);
  if (known?.stamp === stamp) return known.refusal;
  // The whole file (it is at most MAX_ASSET_BYTES): a JPEG says its size after its metadata, however much of that there is.
  let whole = had;
  if (had.length < stat.size) { whole = Buffer.alloc(stat.size); whole = whole.subarray(0, fill(fd, whole)); }
  pictureReads.count++;
  const refusal = pictureRefusal(whole);
  if (sized.size >= MAX_JUDGED) sized.clear();
  sized.set(path, { stamp, refusal });
  return refusal;
}

/** A picture for the browser, or undefined (not found, refused). */
export function readHomeAsset(workspaceDir: string, name: string): { bytes: Buffer; type: string } | undefined {
  if (!ASSET_NAME.test(name)) return undefined;
  const dir = homeDirectory(workspaceDir, ASSETS_DIR);
  if (!dir) return undefined;
  const read = readAsset(dir, name);
  return "error" in read ? undefined : { bytes: read.bytes, type: read.type };
}

/**
 * What model.ts said of a file, kept for as long as the file is the same one
 * (device, inode, size, both times): a model is read and parsed once per
 * change, not once per look. Per process; bounded.
 */
const judged = new Map<string, { stamp: string; result: ModelInspection }>();
const MAX_JUDGED = MAX_ASSET_ENTRIES * 2;
/** How many model files were read and parsed since the process started (tests). */
export const modelReads = { count: 0 };

function fill(fd: number, bytes: Buffer, from = 0): number {
  let length = 0;
  while (length < bytes.length) { const n = readSync(fd, bytes, length, bytes.length - length, from + length); if (n === 0) break; length += n; }
  return length;
}

/** A model as the checks of `readAsset` and model.ts leave it; its bytes only when asked for (the browser), and only when it can be used. */
function readModel(dir: string, name: string, withBytes: boolean): { model: HomeModelMeta; stat: Stats; bytes?: Buffer } | { error: string } {
  const path = join(dir, name);
  let fd: number;
  try { fd = openNoFollow(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { error: code === "ELOOP" ? "it is a symbolic link; models must be ordinary files" : "it cannot be read" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { error: "it is not an ordinary file" };
    if (stat.nlink !== 1) return { error: "it is a hard link; copy the model in as its own file" };
    const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    let known = judged.get(path);
    if (known?.stamp !== stamp) {
      // Over the size limit: judged by its size alone, nothing of it is read.
      const head = Buffer.alloc(stat.size > MODEL_LIMITS.fileBytes ? 0 : Math.min(stat.size, MODEL_HEAD_BYTES));
      const length = fill(fd, head);
      modelReads.count++;
      // An embedded image's first bytes, where its own header says how large it is: read from the file, not decoded.
      const readAt = (offset: number, want: number): Buffer => { const part = Buffer.alloc(Math.max(0, Math.min(want, stat.size - offset))); return part.subarray(0, fill(fd, part, offset)); };
      known = { stamp, result: inspectGlb(head.subarray(0, length), stat.size, readAt) };
      if (judged.size >= MAX_JUDGED) judged.clear();
      judged.set(path, known);
    }
    if (!known.result.ok) return { error: known.result.reason };
    if (!withBytes) return { model: known.result.model, stat };
    const bytes = Buffer.alloc(stat.size);
    if (fill(fd, bytes) !== stat.size || fstatSync(fd).mtimeMs !== stat.mtimeMs) return { error: "it changed while being read" };
    return { model: known.result.model, stat, bytes };
  } catch { return { error: "it cannot be read" }; }
  finally { closeSync(fd); }
}

/** A model for the browser, or undefined (not found, refused): the same checks as the listing, every time. */
export function readHomeModel(workspaceDir: string, name: string): { bytes: Buffer; type: string } | undefined {
  if (!MODEL_NAME.test(name)) return undefined;
  const dir = homeDirectory(workspaceDir, ASSETS_DIR);
  if (!dir) return undefined;
  const read = readModel(dir, name, true);
  return "error" in read || !read.bytes ? undefined : { bytes: read.bytes, type: "model/gltf-binary" };
}
