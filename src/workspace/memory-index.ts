// The memory files list: which files exist, their description and version.
// One set of data for memory_list and the prompt's memory files list.
// Pure fs + path: no runtime-path or config imports.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { foldPath, isInside, isInsideExact } from "../agent/permission-paths.js";
import { isEnoent } from "../fs-utils.js";
import { landsInPrivate } from "../agent/private-memory-reach.js";
import { transcriptFileStem } from "../sessions/transcript-names.js";
import { PRIVATE_MEMORY_SUBDIR } from "./private-memory.js";

/** Lines or bytes, whichever first. Over the soft budget the core still goes in whole; only past the hard limit is it cut. */
export const MEMORY_SOFT_LINES = 200;
export const MEMORY_SOFT_KB = 16;
export const MEMORY_HARD_LINES = 400;
export const MEMORY_HARD_KB = 32;
export const MEMORY_FILE_HARD_KB = 64;
export const DESCRIPTION_MAX_CHARS = 200;

/** The longest path, in characters, and the most levels below memory/ that the memory tools and the web Study accept. */
export const MEMORY_PATH_MAX_CHARS = 1024;
export const MEMORY_PATH_MAX_DEPTH = 9;
/** How long a scan of the topic files may take: memory_search's, and the weekly said-line check's. */
export const MEMORY_SCAN_BUDGET_MS = 300;

/** A core's lines and bytes the way the prompt measures it (trimmed, then split). */
export function coreSize(text: string): { lines: number; bytes: number } {
  const trimmed = text.trim();
  if (!trimmed) return { lines: 0, bytes: 0 };
  return { lines: trimmed.split("\n").length, bytes: Buffer.byteLength(trimmed, "utf8") };
}

/** A file's version: the first 12 hex characters of the sha256 of its bytes. */
export function memoryVersion(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

/** Path segments, case- and Unicode-folded the way the private-memory guard compares them. */
function folded(rel: string): string[] {
  return foldPath(rel).split("/");
}

/** At or under `memory/private/`, by the folded first segment. */
export function isPrivateMemoryPath(rel: string): boolean {
  return folded(rel)[0] === PRIVATE_MEMORY_SUBDIR;
}

/**
 * Each space's own memory: `private/spaces/<id>/`. Written by that space only;
 * the memory files list, the scans and the checks leave it out, so the owner's
 * conversation carries none of it unless it asks (memory_read, memory_list
 * with the folder, memory_search with include_spaces).
 */
export const SPACES_MEMORY_DIR = `${PRIVATE_MEMORY_SUBDIR}/spaces`;

/** A space's MEMORY.md: its prompt carries it whole, so the tools don't let it grow past this. */
export const SPACE_MEMORY_CORE_KB = 8;

export function spaceMemoryDir(spaceId: string): string {
  return `${SPACES_MEMORY_DIR}/${spaceId}`;
}

/** At or under `private/spaces/`, folded as the private-memory guard compares. */
export function isSpaceMemoryPath(rel: string): boolean {
  const f = folded(rel);
  return f.length >= 2 && f[0] === PRIVATE_MEMORY_SUBDIR && f[1] === "spaces";
}

/** The id of the space a path is in the folder of, folded (`private/spaces/<id>` or under it); undefined for any other path. */
export function spaceIdOfMemoryPath(rel: string): string | undefined {
  const f = folded(rel);
  return f.length >= 3 && isSpaceMemoryPath(rel) ? f[2] : undefined;
}

/** A space's own MEMORY.md: `private/spaces/<id>/MEMORY.md`, which its prompt carries. */
export function isSpaceCoreMemoryPath(rel: string): boolean {
  const f = folded(rel);
  return f.length === 4 && isSpaceMemoryPath(rel) && f[3] === "memory.md";
}

/** Where group chats save: one folder per group, `groups/<dir>/`. */
export const GROUPS_MEMORY_SUBDIR = "groups";

/** The stem is injective up to case folding, so no two groups share a folder. */
export function groupMemoryDir(groupKey: string): string {
  return `${GROUPS_MEMORY_SUBDIR}/${transcriptFileStem(groupKey)}`;
}

/** "" for a file directly in groups/; undefined outside groups/ and for groups/ itself. */
function groupFolderOf(rel: string, folder: boolean): string | undefined {
  const parts = rel.split("/");
  if (folded(rel)[0] !== GROUPS_MEMORY_SUBDIR || parts.length < 2) return undefined;
  if (parts.length === 2 && !folder) return "";
  return parts[1];
}

/**
 * groups/ matched in any case, the turn's own folder only as spelled (a case
 * variant is another folder on a case-sensitive disk). A file directly in
 * groups/ is another's; groups/ itself is not. No `ownDir`: all are others'.
 */
export function isOtherGroupMemoryPath(rel: string, ownDir: string | undefined, folder = false): boolean {
  const g = groupFolderOf(rel, folder);
  if (g === undefined) return false;
  const own = ownDir === undefined ? undefined : groupFolderOf(ownDir, true);
  return own === undefined || g !== own;
}

/** Spelled exactly: case variants are different folders. */
export function isInsideMemoryFolder(rel: string, dir: string): boolean {
  const f = rel.split("/");
  const d = dir.split("/");
  return f.length > d.length && d.every((part, i) => f[i] === part);
}

/** `MEMORY.md` or `private/MEMORY.md`. */
export function isCoreMemoryPath(rel: string): boolean {
  const f = folded(rel);
  return (f.length === 1 && f[0] === "memory.md") || (f.length === 2 && f[0] === PRIVATE_MEMORY_SUBDIR && f[1] === "memory.md");
}

/** The people registry (`people/`, `private/people/`): written by upsert_person, not the memory tools. */
export function isPeopleMemoryPath(rel: string): boolean {
  const f = folded(rel);
  return f[0] === "people" || (f[0] === PRIVATE_MEMORY_SUBDIR && f[1] === "people");
}

/** Inbound attachments (`incoming-images/`, `incoming-files/`, ...): not memory notes. */
export function isIncomingMemoryPath(rel: string): boolean {
  const [top = ""] = folded(rel);
  return top.startsWith("incoming-");
}

/** Which shared memory a turn sees (a group's `memory` policy, permissions/group-policy.ts): the folders under memory/, or all; MEMORY.md or not. */
export interface MemoryViewLike { visible: "all" | readonly string[]; core: boolean }

/**
 * MEMORY.md if the view has it, the turn's own group folder, inbound
 * attachments, folders `view.visible` names. Compared as written (refuses
 * more). Private and other groups' folders are judged first, elsewhere.
 */
export function isMemoryPathVisible(rel: string, view: MemoryViewLike, ownGroupDir?: string): boolean {
  const clean = rel.replace(/^\/+|\/+$/g, "");
  if (isCoreMemoryPath(clean) && clean.split("/").length === 1) return view.core;
  if (view.visible === "all") return true;
  if (clean === "") return false;
  if (isIncomingMemoryPath(clean)) return true;
  const inside = (dir: string) => clean === dir || isInsideMemoryFolder(clean, dir);
  if (ownGroupDir !== undefined && inside(ownGroupDir)) return true;
  return view.visible.some(inside);
}

/** Does `view` show everything (nothing to hold back)? */
export function seesAllMemory(view: MemoryViewLike | undefined): boolean {
  return view === undefined || (view.visible === "all" && view.core);
}

/** Under a `journal/` folder at any depth. */
export function isJournalMemoryPath(rel: string): boolean {
  return folded(rel).slice(0, -1).includes("journal");
}

/** Under an `archive/` folder at any depth. */
export function isArchiveMemoryPath(rel: string): boolean {
  return folded(rel).slice(0, -1).includes("archive");
}

/** Not the cores, journal/, archive/, the spaces' memory, the people registry or attachments. */
export function isListedMemoryPath(rel: string): boolean {
  return !isCoreMemoryPath(rel) && !isJournalMemoryPath(rel) && !isArchiveMemoryPath(rel)
    && !isPeopleMemoryPath(rel) && !isIncomingMemoryPath(rel) && !isSpaceMemoryPath(rel);
}

/** Folded and literal blocks are joined by spaces; quotes dropped. */
export function parseDescription(text: string): string | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return undefined;
  // A frontmatter block that is never closed is not frontmatter.
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (close === -1) return undefined;
  const block = lines.slice(1, close);
  for (const [i, line] of block.entries()) {
    const [, raw] = /^description\s*:\s*(.*)$/.exec(line) ?? [];
    if (raw === undefined) continue;
    let value = raw.trim();
    if (/^[>|][+-]?$/.test(value)) {
      const parts: string[] = [];
      for (const next of block.slice(i + 1)) {
        if (!/^\s+\S/.test(next)) break;
        parts.push(next.trim());
      }
      value = parts.join(" ");
    }
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1).trim();
    }
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

/** The frontmatter block's text, or "" when there is none. */
function frontmatterOf(text: string): string {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return "";
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  return close === -1 ? "" : lines.slice(1, close).join("\n");
}

/** What is wrong with a file's description, or null when it has a usable one. */
export function descriptionProblem(text: string): "missing" | "multi-line" | "too-long" | null {
  const d = parseDescription(text);
  if (d === undefined) return "missing";
  // The tools take a one-line description only: a YAML block (`>`, `|`) can
  // run past what this parser reads, and past the limit with it.
  if (/^description\s*:\s*[>|]/m.test(frontmatterOf(text))) return "multi-line";
  return Array.from(d).length > DESCRIPTION_MAX_CHARS ? "too-long" : null;
}

/** Why {@link readMemoryFile} refused a file. */
export type UnreadableReason = "link" | "not-plain" | "outside" | "private" | "other-group" | "moved";

/**
 * `O_NOFOLLOW`, a single-link regular file, and after opening, its real
 * location inside `memoryDir` (not private/ when `excludePrivate`) and the
 * file opened, so a swap for a link is refused. Null when absent.
 */
export function readMemoryFile(abs: string, memoryDir: string, excludePrivate: boolean, ownGroupDir?: string, headBytes?: number, exact = false):
  { bytes: Buffer; partial?: true } | { refused: UnreadableReason } | null {
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "ELOOP") return { refused: "link" };
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return { refused: "not-plain" };
    const real = realpathSync(abs);
    // `exact` for a boundary that allows (a space's folder): folding only ever widens it.
    if (!(exact ? isInsideExact(real, memoryDir) : isInside(real, memoryDir))) return { refused: "outside" };
    if (excludePrivate && landsInPrivate(real, { cwd: memoryDir, memoryDir, privateDir: join(memoryDir, PRIVATE_MEMORY_SUBDIR) })) return { refused: "private" };
    // With private/ closed, so is every group's folder but the turn's own: by where the file really is.
    if (excludePrivate && isOtherGroupMemoryPath(relative(memoryDir, real).split(sep).join("/"), ownGroupDir)) return { refused: "other-group" };
    const now = statSync(real);
    if (now.ino !== st.ino || now.dev !== st.dev) return { refused: "moved" };
    if (headBytes !== undefined) {
      // The first part only (the frontmatter is at the top): one bounded read,
      // whatever the size was at fstat (the file may be growing).
      // The buffer is sized by the file, not the bound, unless it grew since.
      let head = Buffer.alloc(Math.min(headBytes, st.size + 1));
      let n = readSync(fd, head, 0, head.length, 0);
      if (n === head.length && n < headBytes) {
        head = Buffer.alloc(headBytes);
        n = readSync(fd, head, 0, headBytes, 0);
      }
      return n === headBytes ? { bytes: head.subarray(0, n), partial: true } : { bytes: head.subarray(0, n) };
    }
    return { bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

export interface MemoryFileEntry {
  /** Relative to memory/, `/`-separated. */
  path: string;
  description?: string;
  version: string;
  bytes: number;
  /** Would the memory files list show it (see {@link isListedMemoryPath}). */
  listed: boolean;
  /** The bytes the version was taken from, when asked for (`withContent`). */
  content?: Buffer;
  /** It exists but could not be read just now (`reportUnreadable`): no description, no version. */
  unreadable?: true;
}

export interface CollectOptions {
  /** The memory root (an absolute, real directory). */
  memoryDir: string;
  /** Leave out everything under private/ (a group turn), and every group's folder under groups/ but `ownGroupDir`. */
  excludePrivate: boolean;
  /** With `excludePrivate`: the one group folder the turn may see (groupMemoryDir); undefined, none. */
  ownGroupDir?: string;
  /** Only paths under this folder (relative, no leading or trailing slash). */
  prefix?: string;
  /** Include files the list leaves out (journal/, archive/). People and attachments are never included. */
  includeUnlisted?: boolean;
  /** Include MEMORY.md and private/MEMORY.md (memory_search looks in them; the list does not). */
  includeCores?: boolean;
  /** Keep each file's bytes on its entry. */
  withContent?: boolean;
  /** Keep a file that exists but could not be read (an I/O error) as an entry marked `unreadable`, instead of skipping it. */
  reportUnreadable?: boolean;
  /** Read only this many bytes from the top of each file, enough for its frontmatter: the version is then not known (""). For the prompt's list. */
  headBytes?: number;
  /** Leave out groups/ altogether, without reading it (the weekly `said` scan: members' words are never `said`). */
  skipGroups?: boolean;
  /** Leave out journal/ folders, without reading them, also with `includeUnlisted`. */
  skipJournal?: boolean;
  /** Walk into `private/spaces/` too. Without it the spaces' memory is not read at all, unless `prefix` lies in it. */
  includeSpaces?: boolean;
  /**
   * `memoryDir` is one space's own folder: each file must really be inside it,
   * compared without folding case (readMemoryFile's `exact`), and memory/'s
   * own layout (people/, incoming-*) means nothing there.
   */
  ownFolder?: boolean;
  /** Stop after this many files (default 5000). */
  maxFiles?: number;
  /** Stop after this long (default 500 ms). */
  budgetMs?: number;
  /** Skip reading files above this size: they get no description (default 1 MiB). */
  maxFileBytes?: number;
  now?: () => number;
}

/** Never follows a symlink; sorted by path so the list stays stable. */
export function collectMemoryFiles(opts: CollectOptions): { entries: MemoryFileEntry[]; truncated: boolean; unreadableDirs: string[] } {
  const walk = new MemoryWalk(opts);
  walk.folder("", 0);
  const { entries, truncated, unreadableDirs } = walk;
  // By whole path (a folder's walk would put work/a.md before work.md).
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, truncated, unreadableDirs };
}

/** One walk of memory/ for collectMemoryFiles: what it found, and whether it stopped short. */
class MemoryWalk {
  readonly entries: MemoryFileEntry[] = [];
  readonly unreadableDirs: string[] = [];
  truncated = false;
  private readonly now: () => number;
  private readonly deadline: number;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly prefix: string;

  constructor(private readonly opts: CollectOptions) {
    this.now = opts.now ?? Date.now;
    this.deadline = this.now() + (opts.budgetMs ?? 500);
    this.maxFiles = opts.maxFiles ?? 5000;
    this.maxBytes = opts.maxFileBytes ?? 1024 * 1024;
    this.prefix = opts.prefix ? foldPath(opts.prefix.replace(/\/+$/, "")) : "";
  }

  folder(relDir: string, depth: number): void {
    const { opts } = this;
    let names: string[];
    try { names = readdirSync(relDir ? join(opts.memoryDir, relDir) : opts.memoryDir); } catch (err) {
      // A folder that can't be read is not an empty one: say so, so it doesn't read as its files being deleted.
      if (!isEnoent(err)) this.unreadableDirs.push(relDir);
      return;
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (this.entries.length >= this.maxFiles || this.now() > this.deadline) { this.truncated = true; return; }
      if (name.startsWith(".")) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (!this.underPrefix(rel)) continue;
      let st;
      try { st = lstatSync(join(opts.memoryDir, rel)); } catch (err) {
        // Listed and not examinable (a folder that can be read but not searched): not gone.
        if (!isEnoent(err) && !this.skipped(rel, false) && !this.skipped(rel, true) && !this.unreadableDirs.includes(relDir)) this.unreadableDirs.push(relDir);
        continue;
      }
      if (st.isSymbolicLink() || this.skipped(rel, st.isDirectory())) continue;
      if (st.isDirectory()) {
        if (this.entersFolder(name, rel) && depth < 8) this.folder(rel, depth + 1);
        continue;
      }
      if (st.isFile() && this.wantsFile(name, rel)) this.file(rel, st.size);
    }
  }

  private skipped(rel: string, folder: boolean): boolean {
    const { opts } = this;
    return (opts.excludePrivate
      && (isPrivateMemoryPath(rel) || isOtherGroupMemoryPath(rel, opts.ownGroupDir, folder)))
      || (!opts.ownFolder && (isPeopleMemoryPath(rel) || isIncomingMemoryPath(rel)))
      || (opts.skipGroups === true && folded(rel)[0] === GROUPS_MEMORY_SUBDIR);
  }

  private underPrefix(rel: string): boolean {
    const { prefix } = this;
    if (!prefix) return true;
    const f = foldPath(rel);
    return f === prefix || f.startsWith(`${prefix}/`) || prefix.startsWith(`${f}/`);
  }

  private entersFolder(name: string, rel: string): boolean {
    const { opts, prefix } = this;
    // Nothing under journal/ or archive/ can be listed: without includeUnlisted, don't spend the budget there.
    if (!opts.includeUnlisted && ["journal", "archive"].includes(foldPath(name))) return false;
    if (opts.skipJournal && foldPath(name) === "journal") return false;
    return !(isSpaceMemoryPath(rel) && !opts.includeSpaces && !(prefix && isSpaceMemoryPath(prefix)));
  }

  private wantsFile(name: string, rel: string): boolean {
    const { opts, prefix } = this;
    if (!/\.md$/i.test(name)) return false;
    if (isCoreMemoryPath(rel) && !opts.includeCores) return false;
    if (!isListedMemoryPath(rel) && !opts.includeUnlisted && !(opts.includeCores && isCoreMemoryPath(rel))) return false;
    return !(prefix && foldPath(rel) !== prefix && !foldPath(rel).startsWith(`${prefix}/`));
  }

  private file(rel: string, size: number): void {
    const { opts } = this;
    const listed = isListedMemoryPath(rel);
    let content: Buffer;
    let partial: boolean;
    try {
      const read = readMemoryFile(join(opts.memoryDir, rel), opts.memoryDir, opts.excludePrivate, opts.ownGroupDir, opts.headBytes, opts.ownFolder);
      if (read === null || "refused" in read) return;
      content = read.bytes;
      partial = read.partial === true;
    } catch {
      if (opts.reportUnreadable) this.entries.push({ path: rel, version: "", bytes: 0, listed, unreadable: true });
      return;
    }
    const description = content.length <= this.maxBytes ? parseDescription(content.toString("utf8")) : undefined;
    this.entries.push({
      path: rel,
      ...(description !== undefined ? { description } : {}),
      version: opts.headBytes !== undefined ? "" : memoryVersion(content),
      bytes: partial ? size : content.length,
      listed,
      ...(opts.withContent ? { content } : {}),
    });
  }
}

// ------------------------------------------------------------ the prompt list

/** A folder holding more listable files than this (its subfolders included) is folded into one line. */
export const LIST_FOLD_FILES = 12;
/** The list's size, as rendered, past which it is cut (by path order) and the rest counted. */
export const LIST_BUDGET_KB = 8;

export const MEMORY_FILES_HEADER =
  "Path and description of each topic file. Read one with memory_read when its description bears on the task; memory_list with a folder shows a folded one.";
export const NO_TOPIC_FILES = "(no topic files yet)";
const NO_DESCRIPTION = "⚠ no description yet: add one next time you touch this file";

export interface MemoryFilesListOptions {
  /** `full`: everything, each group folder one line. `shared`: no private/, no groups/. */
  audience: "full" | "shared";
  /** A group folder's display name (`groups/<dir>` → the chat's title), when known. */
  groupLabel?: (dir: string) => string | undefined;
}

/** The most a line after the list (the cut, a notice) takes: a shortened path (80 code points, 4 bytes each at most) and its words. */
export const LIST_NOTE_MAX_BYTES = 80 * 4 + 120;

/** A path for a notice line: at most 80 code points (4 bytes each at most), the end kept. */
export function shortPath(path: string): string {
  const chars = Array.from(path);
  return chars.length <= 80 ? path : `…${chars.slice(-79).join("")}`;
}

/** One line of text, at most 80 characters: a title is data, not a prompt line. */
function oneLine(text: string, max = 80): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is stripped
  const flat = text.replace(/[\u0000-\u001f\u007f\u2028\u2029"]+/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
}

/** Only folders right under the root or private/ fold; deeper ones count toward them. */
function foldKey(path: string): string | undefined {
  const parts = path.split("/");
  const isPrivate = folded(path)[0] === PRIVATE_MEMORY_SUBDIR;
  const depth = isPrivate ? 2 : 1;
  return parts.length > depth ? parts.slice(0, depth).join("/") : undefined;
}

/** The `groups/<dir>` a file is in, or undefined (a file lying directly in groups/ is listed as itself). */
function groupKeyOfPath(path: string): string | undefined {
  const parts = path.split("/");
  return folded(path)[0] === GROUPS_MEMORY_SUBDIR && parts.length > 2 ? parts.slice(0, 2).join("/") : undefined;
}

/**
 * Stable on purpose: path order, and a folder folds by its own count, so one
 * new file changes a line or two. An unreadable file stays as a line (dropped
 * it would read as deleted). Past LIST_BUDGET_KB the rest is counted.
 */
export function renderMemoryFilesList(entries: readonly MemoryFileEntry[], opts: MemoryFilesListOptions): string[] {
  const shown = entries.filter((e) => e.listed && !(opts.audience === "shared"
    && (isPrivateMemoryPath(e.path) || folded(e.path)[0] === GROUPS_MEMORY_SUBDIR)));
  const items = listItems(shown, opts);
  if (items.length === 0) return [NO_TOPIC_FILES];
  // The cut leaves room for its own line and one notice line after the list
  // (memoryFilesLines), each at most LIST_NOTE_MAX_BYTES: paths in them are shortened.
  const budget = LIST_BUDGET_KB * 1024 - 2 * LIST_NOTE_MAX_BYTES;
  let bytes = 0;
  let count = 0;
  for (const item of items) {
    const next = bytes + Buffer.byteLength(item.line, "utf8") + (count > 0 ? 1 : 0);
    if (next > budget) break;
    bytes = next;
    count++;
  }
  const lines = items.slice(0, count).map((i) => i.line);
  if (count < items.length) lines.push(cutLine(items.slice(count)));
  return lines;
}

/** A line of the list, how many files it stands for, and the folder it is in. */
interface ListItem { line: string; files: number; dir: string }

/** One line per file, per group folder, and per folder holding more than LIST_FOLD_FILES files, in path order. */
function listItems(shown: readonly MemoryFileEntry[], opts: MemoryFilesListOptions): ListItem[] {
  const groupCounts = new Map<string, number>();
  const foldCounts = new Map<string, number>();
  // Per folded line: how many of its files could not be read, so a folded line still says so.
  const unreadableIn = new Map<string, number>();
  for (const e of shown) {
    const g = groupKeyOfPath(e.path);
    const k = g ?? foldKey(e.path);
    if (k !== undefined && e.unreadable) unreadableIn.set(k, (unreadableIn.get(k) ?? 0) + 1);
    if (g !== undefined) { groupCounts.set(g, (groupCounts.get(g) ?? 0) + 1); continue; }
    if (k !== undefined) foldCounts.set(k, (foldCounts.get(k) ?? 0) + 1);
  }
  const unreadableNote = (k: string): string => {
    const n = unreadableIn.get(k);
    return n ? ` (⚠ ${n} could not be read just now)` : "";
  };
  const readme = (dir: string): string | undefined =>
    shown.find((e) => foldPath(e.path) === foldPath(`${dir}/README.md`))?.description;
  const items: ListItem[] = [];
  const emitted = new Set<string>();
  for (const e of shown) {
    const g = groupKeyOfPath(e.path);
    if (g !== undefined) {
      if (emitted.has(g)) continue;
      emitted.add(g);
      const n = groupCounts.get(g)!;
      const label = opts.groupLabel?.(g);
      const what = `${n} ${n === 1 ? "file" : "files"} a group chat saved (its members' words)`;
      items.push({ line: `- ${g}/ — ${label ? `"${oneLine(label)}": ` : ""}${what}${unreadableNote(g)}`, files: n, dir: GROUPS_MEMORY_SUBDIR });
      continue;
    }
    const k = foldKey(e.path);
    if (k !== undefined && foldCounts.get(k)! > LIST_FOLD_FILES) {
      if (emitted.has(k)) continue;
      emitted.add(k);
      const n = foldCounts.get(k)!;
      const d = readme(k);
      items.push({ line: `- ${k}/ — ${n} files${d ? `: ${d}` : ""}${unreadableNote(k)}`, files: n, dir: k.split("/").slice(0, -1).join("/") });
      continue;
    }
    const text = e.unreadable ? "⚠ could not be read just now" : e.description ?? NO_DESCRIPTION;
    items.push({ line: `- ${e.path} — ${text}`, files: 1, dir: e.path.split("/").slice(0, -1).join("/") });
  }
  return items;
}

/** The line that counts what the cut left out, and names the folder all of it shares, if any. */
function cutLine(rest: readonly ListItem[]): string {
  const n = rest.reduce((sum, i) => sum + i.files, 0);
  const dirs = rest.map((i) => i.dir.split("/").filter(Boolean));
  const common: string[] = [];
  const [firstDir = []] = dirs;
  for (const [i, part] of firstDir.entries()) {
    if (!dirs.every((d) => d[i] === part)) break;
    common.push(part);
  }
  const where = common.length > 0 ? ` under ${shortPath(`${common.join("/")}/`)}` : "";
  return `(${n} more ${n === 1 ? "file" : "files"}${where} not listed: memory_list shows them)`;
}
