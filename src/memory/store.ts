// The memory tools' operations: synchronous read → check → keep → write → record.
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { isEnoent, writeFileAtomicSync } from "../fs-utils.js";
import { ContentFileError, readContentFile, type ContentFileRules } from "./content-file.js";
import { localDateTag } from "../lcm/blocks.js";
import { landsInPrivate } from "../agent/private-memory-reach.js";
import { isInside, isInsideExact } from "../agent/permission-paths.js";
import {
  collectMemoryFiles,
  coreSize,
  descriptionProblem,
  DESCRIPTION_MAX_CHARS,
  isCoreMemoryPath,
  isInsideMemoryFolder,
  isJournalMemoryPath,
  isOtherGroupMemoryPath,
  isMemoryPathVisible,
  type MemoryViewLike,
  isListedMemoryPath,
  isPeopleMemoryPath,
  isPrivateMemoryPath,
  memoryVersion,
  readMemoryFile,
  MEMORY_FILE_HARD_KB,
  MEMORY_HARD_KB,
  MEMORY_HARD_LINES,
  MEMORY_PATH_MAX_CHARS,
  MEMORY_PATH_MAX_DEPTH,
  MEMORY_SCAN_BUDGET_MS,
  MEMORY_SOFT_KB,
  MEMORY_SOFT_LINES,
  type MemoryFileEntry,
} from "../workspace/memory-index.js";
import { isPrivateIndexLine, PRIVATE_MEMORY_SUBDIR } from "../workspace/private-memory.js";
import { keepOldVersion, MEMORY_HISTORY_DAYS } from "./history.js";
import { findIn, RecallScorer } from "../sessions/recall-score.js";
import { log } from "../logger.js";
import type { MemoryWriteRecord } from "./ledger.js";

/** A refusal the model should read: the message says what to do instead. */
export class MemoryToolError extends Error {
  /** `outside_group`: a group turn's write outside its own folder, which the owner can allow (one call at a time). */
  constructor(message: string, readonly code?: "outside_group") { super(message); }
}

/**
 * What the turn in flight may do. Resolved per call by the caller (see
 * internal-server.ts): a dm: session's audience changes turn to turn.
 */
export interface MemoryAccess {
  /** memory/private/ is closed: a group session, a summoned or mixed turn, a group-scoped task. */
  privateBarred: boolean;
  /** Writes at all (false for a sub-session). */
  canWrite: boolean;
  /** MEMORY.md and private/MEMORY.md: the owner's own turns only. */
  canWriteCore: boolean;
  /**
   * With `privateBarred`: the one group folder the turn belongs to
   * (`groups/<dir>`, see groupMemoryDir). A barred turn writes only inside it
   * and, among groups/, reads only it. Undefined on a barred turn no single
   * group can be held to (a batch spanning several chats): no group's folder
   * is its own, and it writes nowhere. Ignored when not barred.
   */
  groupDir?: string;
  /**
   * With `privateBarred` and `groupDir`: the owner allowed this one write
   * outside the group's folder (a permission request). Still never
   * private/, another group's folder, or MEMORY.md (`canWriteCore`).
   */
  outsideGroupAllowed?: boolean;
  /**
   * memory_write may read its content from a file (`content_file`). Only the
   * owner's own turns and the owner's sub-sessions: never a turn a group is
   * part of (refused whatever this says when `privateBarred`), or a group's
   * members could copy files off the machine into shared memory.
   */
  contentFiles?: boolean;
  /**
   * A sub-session's id (`s12`): it writes only with memory_write and
   * memory_append, only under {@link SUBSESSION_WRITE_FOLDER}/, and what it
   * writes is marked with its id. No str_replace, move or delete.
   */
  subsession?: string;
  /**
   * With `privateBarred`: the shared memory the turn's group sees (its
   * `memory` policy). A path outside it is refused like private memory, and
   * memory_list and memory_search leave it out. Absent: all of it.
   */
  view?: MemoryViewLike;
  /**
   * Who is writing, for the write ledger (`turn`, `pass:<day>`,
   * `upkeep:<week>`, `group:<key>`, `task:<id>`; see memory/origin.ts).
   * Resolved per call with the rest of the access. Absent: `unknown`.
   */
  origin?: string;
}

/** The one folder a sub-session writes in. */
export const SUBSESSION_WRITE_FOLDER = "projects";

export interface MemoryStoreOptions {
  memoryDir: string;
  historyDir: string;
  now?: () => number;
  /** Where `content_file` may read from; absent: content files are refused. */
  contentFileRules?: () => ContentFileRules;
  /** Records each write that landed (memory/ledger.ts). Must not throw; a throw is caught here anyway. Absent: nothing is recorded. */
  ledger?: { record(w: MemoryWriteRecord): void };
}

const KB = 1024;
export const SEARCH_MAX_RESULTS = 50;
export const LIST_MAX_ENTRIES = 300;
const READ_DEFAULT_LINES = 2000;
const READ_MAX_CHARS = 100_000;

export const PEOPLE_PATH_REFUSAL = "People records are written with upsert_person.";
export const PRIVATE_BARRED_REFUSAL =
  `memory/${PRIVATE_MEMORY_SUBDIR}/ is not available on this turn: a group is part of this conversation. Ask again in the owner's own conversation.`;
export const CORE_WRITE_REFUSAL =
  "MEMORY.md can only be changed in the owner's own conversation, not while a group is part of it.";
/** A barred turn writing outside its group's folder. */
export function groupWriteRefusal(groupDir: string): string {
  return `While a group is part of the conversation, memory can only be written under ${groupDir}/. Something every conversation needs is for the owner to ask for in private.`;
}
export const MIXED_WRITE_REFUSAL =
  "This turn's messages come from more than one chat, so nothing can be saved to memory from it. Save it on a turn from a single chat.";
export const HIDDEN_MEMORY_REFUSAL =
  "That part of memory is not open to this group: the owner's policy for it names the folders it sees. Answer from what it can read, or say that the owner can look in their own chat.";
export const OTHER_GROUP_REFUSAL =
  "That folder holds what another group chat saved; it is not available on this turn.";
/** After an owner's write that put something new where group chats can read it (§8.2 of the design). */
export function sharedReminder(rel: string): string {
  return isCoreMemoryPath(rel)
    ? `${rel} is shared: group chats have it in every prompt. If what you added is private (see Layout), put it in private/MEMORY.md instead.`
    : `${rel} is shared: group chats can read it. If this is private (see Layout), move it under private/.`;
}

/** After a sub-session created a file: it has no Layout list to judge by, so the main conversation does. */
export function subsessionSharedReminder(rel: string): string {
  return `${rel} is shared: group chats can read it. If any of it is private (health, money, home, family, other people's details, work that isn't public), say so in your task_finish report so the main conversation moves it under private/.`;
}

/** The non-blank lines `after` has more of than `before` (counting repeats), trimmed. */
function addedLines(before: string, after: string): string[] {
  // Counted, not a set: a line copied under a second heading is a line added.
  const had = new Map<string, number>();
  for (const l of before.split("\n")) if (l.trim()) had.set(l.trim(), (had.get(l.trim()) ?? 0) + 1);
  const added: string[] = [];
  for (const l of after.split("\n")) {
    const t = l.trim();
    if (!t) continue;
    const n = had.get(t) ?? 0;
    if (n === 0) added.push(t);
    else had.set(t, n - 1);
  }
  return added;
}

/** Does `after` have a non-blank line more than `before` (counting repeats)? */
function addsLines(before: string, after: string): boolean {
  return addedLines(before, after).length > 0;
}

/** A core's fact line with its source: `- YYYY-MM-DD [said|inferred|from:<source>] …` (§6.1 of the memory design). */
const PROVENANCE_LINE_RE = /^[-*]\s+\d{4}-\d{2}-\d{2}\s+\[(?:said|inferred|from:[^\]\s][^\]]*)\]\s+\S/;

/**
 * A core's index line: a link to a file with what it holds, `- [Title](path.md) — what's in it`
 * (or `- [Title](path.md)` alone). It points at facts; it isn't one, so no source is asked of it.
 * Only a link at the very start, to a Markdown file by a relative path (no URL), then nothing or a separator.
 */
const INDEX_LINE_RE = /^[-*]\s+\[[^\]\n]+\]\(\s*(?!\/\/)[^()\s:]+\.md(?:#[^()\s]*)?\s*\)\s*(?:$|[—–:-]\s*\S)/i;

/** The reminder after a write that added fact lines to a core without the source prefix. Reminds, never refuses. */
export function provenanceReminder(rel: string, missing: number): string {
  return `${missing === 1 ? "A new line" : `${missing} new lines`} in ${rel} ${missing === 1 ? "has" : "have"} no source: write each fact as \`- YYYY-MM-DD [said|inferred|from:<source>] <fact>\` (see Provenance).`;
}

export const SUBSESSION_WRITE_REFUSAL =
  `A sub-session writes memory only under ${SUBSESSION_WRITE_FOLDER}/ (not MEMORY.md, private/ or other folders). Put anything else in your task_finish report; the main conversation decides where it goes.`;
export const SUBSESSION_OP_REFUSAL =
  "A sub-session can create, replace and append to files under projects/, but not edit in place, move or delete. Replace the whole file with memory_write, or ask in your report.";
export const CONTENT_FILE_REFUSAL =
  "content_file is not available on this turn: a group is part of this conversation. Pass the text as content.";

/** The line a sub-session's write carries, so the main conversation can find what it wrote (memory_search the id). */
export function subsessionMark(id: string, date: string): string {
  return `<!-- written by sub-session ${id}, ${date} -->`;
}

export const READ_ONLY_REFUSAL =
  "Memory is read-only here. Put what should be saved in your report; the main conversation decides what to keep.";

/**
 * A core line seen through HTML comments (`<!-- … -->`, anywhere on the line,
 * possibly over several lines): the text outside them, and whether a comment
 * is still open after it. A note to the reader is not a fact; text before an
 * opening `<!--` or after a closing `-->` still is.
 */
function outsideComment(t: string, open: boolean): { rest: string; open: boolean } {
  // Markers inside inline code (`` `<!--` ``) are text, not comments: found on a copy with code spans blanked.
  const scan = t.replace(/(`+)[^`]*?\1/g, (m) => " ".repeat(m.length));
  let rest = "";
  let i = 0;
  while (i < t.length) {
    if (open) {
      const close = scan.indexOf("-->", i);
      if (close < 0) break;
      i = close + 3;
      open = false;
    } else {
      const start = scan.indexOf("<!--", i);
      if (start < 0) { rest += t.slice(i); break; }
      rest += `${t.slice(i, start)} `;
      i = start + 4;
      open = true;
    }
  }
  return { rest: rest.replace(/\s+/g, " ").trim(), open };
}

/** Each line of a core as the provenance check reads it: without its HTML comments, runs of whitespace as one space ("" when nothing is left). */
function factView(text: string): string[] {
  let open = false;
  return text.split("\n").map((l) => {
    const seen = outsideComment(l.trim(), open);
    open = seen.open;
    return seen.rest;
  });
}

function kb(bytes: number): string {
  return `${(bytes / KB).toFixed(1)} KB`;
}

interface Resolved {
  rel: string;
  abs: string;
}

interface Current {
  bytes: Buffer;
  text: string;
  version: string;
  /** The bytes are valid UTF-8: rewriting from `text` loses nothing. */
  lossless: boolean;
}

/**
 * Memory files, read and written only through here by the memory tools.
 *
 * Every operation is one synchronous stretch, with no `await` between the
 * read, the version check, keeping the old version and the write, so two
 * calls in this process cannot interleave. Writers outside the process (the
 * owner's editor) change the version and are caught by `if_version`, and
 * again right before the rename or unlink. There is no file lock (by design):
 * an outside write that lands in the instant between that last check and the
 * rename can still be lost, as can a folder swapped for a link in that
 * instant redirect the write. Closing that needs `openat`-style calls Node
 * does not have.
 *
 * Every write that landed (write, str_replace, append, move, delete) is then
 * recorded in the write ledger (`opts.ledger`, memory/ledger.ts) with the
 * access's `origin`. Recording comes after the write and never undoes or
 * fails it.
 */
export class MemoryStore {
  private readonly now: () => number;
  constructor(private readonly opts: MemoryStoreOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** The real memory root. Created when missing. */
  private root(): string {
    mkdirSync(this.opts.memoryDir, { recursive: true });
    return realpathSync(this.opts.memoryDir);
  }

  /**
   * Check a model-supplied path: relative to memory/, `.md`, no `..`, no
   * symlink anywhere along it, not the people registry, and allowed for this
   * turn. Throws {@link MemoryToolError} with the reason.
   */
  private resolve(path: unknown, access: MemoryAccess, mode: "read" | "write"): Resolved {
    if (typeof path !== "string" || !path.trim()) throw new MemoryToolError("A path is required, relative to memory/, e.g. \"travel.md\".");
    let rel = path.trim().replace(/^(\.\/)+/, "");
    if (rel.length > MEMORY_PATH_MAX_CHARS || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/") || rel.startsWith("~")) {
      throw new MemoryToolError(`${path} is not a path inside memory/. Give it relative to memory/, e.g. "travel.md" or "private/health.md".`);
    }
    if (/^memory\//i.test(rel)) {
      throw new MemoryToolError(`Paths are relative to memory/: write "${rel.slice("memory/".length)}", not "${rel}".`);
    }
    const parts = rel.split("/");
    if (parts.some((p) => !p || p === "." || p === "..") || parts.length > MEMORY_PATH_MAX_DEPTH) {
      throw new MemoryToolError(`${path} is not a path inside memory/: no "..", empty or "." parts, at most ${MEMORY_PATH_MAX_DEPTH} levels.`);
    }
    // Hidden names are skipped by memory_list and memory_search, so a file there would be lost to them.
    if (parts.some((p) => p.startsWith("."))) {
      throw new MemoryToolError(`${path}: names starting with "." are hidden from memory_list and memory_search; pick a name without the dot.`);
    }
    rel = parts.join("/");
    if (!/\.md$/i.test(rel)) throw new MemoryToolError(`${rel}: memory files are Markdown, so the path ends in .md.`);
    if (isPeopleMemoryPath(rel)) throw new MemoryToolError(PEOPLE_PATH_REFUSAL);
    const root = this.root();
    const abs = join(root, ...parts);
    if (access.privateBarred && (isPrivateMemoryPath(rel)
      || landsInPrivate(abs, { cwd: root, memoryDir: root, privateDir: join(root, PRIVATE_MEMORY_SUBDIR) }))) {
      throw new MemoryToolError(PRIVATE_BARRED_REFUSAL);
    }
    if (mode === "write" && access.canWrite && access.privateBarred && access.groupDir === undefined) throw new MemoryToolError(MIXED_WRITE_REFUSAL);
    if (access.privateBarred && isOtherGroupMemoryPath(rel, access.groupDir)) throw new MemoryToolError(OTHER_GROUP_REFUSAL);
    if (access.privateBarred && access.view && !isMemoryPathVisible(rel, access.view, access.groupDir)) throw new MemoryToolError(HIDDEN_MEMORY_REFUSAL);
    if (mode === "write") {
      if (!access.canWrite) throw new MemoryToolError(READ_ONLY_REFUSAL);
      if (access.subsession !== undefined && (!isInsideMemoryFolder(rel, SUBSESSION_WRITE_FOLDER) || isCoreMemoryPath(rel))) throw new MemoryToolError(SUBSESSION_WRITE_REFUSAL);
      if (isCoreMemoryPath(rel) && !access.canWriteCore) throw new MemoryToolError(CORE_WRITE_REFUSAL);
      if (access.privateBarred) {
        // Unreachable today (refused above); kept as the fail-closed guard and for narrowing.
        if (access.groupDir === undefined) throw new MemoryToolError(MIXED_WRITE_REFUSAL);
        if (!isInsideMemoryFolder(rel, access.groupDir) && !access.outsideGroupAllowed) throw new MemoryToolError(groupWriteRefusal(access.groupDir), "outside_group");
      }
    }
    // No symlink anywhere: each existing folder along the way, then the file.
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      let st;
      try { st = lstatSync(dir); } catch (err) {
        if (isEnoent(err)) break;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) throw new MemoryToolError(`${rel}: ${dir.slice(root.length + 1)} is a link or not a folder; memory tools don't follow links.`);
    }
    return { rel, abs };
  }

  /**
   * The file's bytes, or null when it doesn't exist. Refuses a link, a
   * non-file, a hard-linked file, and one whose real location is outside
   * memory/ (or under private/ on a barred turn) — checked after opening, so
   * swapping a path for a link while a call runs reads nothing it shouldn't.
   */
  private current(r: Resolved, access: MemoryAccess): Current | null {
    const read = readMemoryFile(r.abs, this.root(), access.privateBarred, access.groupDir);
    if (read === null) return null;
    if ("refused" in read) {
      if (read.refused === "private") throw new MemoryToolError(PRIVATE_BARRED_REFUSAL);
      if (read.refused === "other-group") throw new MemoryToolError(OTHER_GROUP_REFUSAL);
      if (read.refused === "not-plain") throw new MemoryToolError(`${r.rel} is not a plain file (a folder, a device or a hard link).`);
      if (read.refused === "moved") throw new MemoryToolError(`${r.rel} changed while it was being read. Try again.`);
      throw new MemoryToolError(`${r.rel} is a link or leads outside memory/; memory tools don't follow links.`);
    }
    const text = read.bytes.toString("utf8");
    return { bytes: read.bytes, text, version: memoryVersion(read.bytes), lossless: Buffer.from(text, "utf8").equals(read.bytes) };
  }

  /**
   * Throws unless the file is still what this call read (`cur`, or absent
   * when null). Run at the last moment before the write lands, so an outside
   * writer (the owner's editor) that changed the file during the call is
   * caught rather than overwritten.
   */
  private unchanged(r: Resolved, cur: Current | null): void {
    let now: Buffer | null;
    try { now = readFileSync(r.abs); } catch (err) {
      if (!isEnoent(err)) throw err;
      now = null;
    }
    if (cur === null && now === null) return;
    if (cur !== null && now !== null && memoryVersion(now) === cur.version) return;
    throw now === null
      ? new MemoryToolError(`${r.rel} was removed while this call ran. Check with memory_list and retry.`)
      : new MemoryToolError(`${r.rel} changed since you read it (now version ${memoryVersion(now)}). Read it again with memory_read and retry.`);
  }

  private stale(rel: string, cur: Current): MemoryToolError {
    return new MemoryToolError(`${rel} changed since you read it (now version ${cur.version}). Read it again with memory_read and retry.`);
  }

  /**
   * Keep the current content before a write that loses some; a failure
   * refuses the write. Returns where the copy is, relative to the history dir.
   */
  private keep(r: Resolved, cur: Current): string {
    try {
      const path = keepOldVersion(this.opts.historyDir, r.rel, cur.bytes, cur.version, this.now());
      return relative(this.opts.historyDir, path).split(sep).join("/");
    } catch (err) {
      const reason = (err as NodeJS.ErrnoException).code ?? (err as Error).message ?? String(err);
      throw new MemoryToolError(`${r.rel} was not changed: its current content could not be kept first (${reason}).`);
    }
  }

  /**
   * The size rules. A write that does not make the file bigger on a dimension
   * is never refused for it, so an over-limit file can always be shortened.
   * Returns the soft-budget reminder for a core, if any.
   */
  private checkSize(rel: string, before: string | null, after: string): string | undefined {
    if (isCoreMemoryPath(rel)) {
      const a = coreSize(after);
      const b = before === null ? { lines: 0, bytes: 0 } : coreSize(before);
      if (a.lines > MEMORY_HARD_LINES && a.lines > b.lines) {
        throw new MemoryToolError(`${rel} would be ${a.lines} lines, over its ${MEMORY_HARD_LINES}-line limit. Write this to a topic file instead, or shorten ${rel} first.`);
      }
      if (a.bytes > MEMORY_HARD_KB * KB && a.bytes > b.bytes) {
        throw new MemoryToolError(`${rel} would be ${kb(a.bytes)}, over its ${MEMORY_HARD_KB} KB limit. Write this to a topic file instead, or shorten ${rel} first.`);
      }
      if (a.lines > MEMORY_SOFT_LINES || a.bytes > MEMORY_SOFT_KB * KB) {
        return `${rel} is now ${a.lines} lines / ${kb(a.bytes)}, over its ${MEMORY_SOFT_LINES}-line / ${MEMORY_SOFT_KB} KB budget: move details into topic files when you can.`;
      }
      return undefined;
    }
    const a = Buffer.byteLength(after, "utf8");
    const b = before === null ? 0 : Buffer.byteLength(before, "utf8");
    if (a > MEMORY_FILE_HARD_KB * KB && a > b) {
      throw new MemoryToolError(`${rel} would be ${kb(a)}, over its ${MEMORY_FILE_HARD_KB} KB limit. Write this to a topic file instead, or shorten ${rel} first.`);
    }
    return undefined;
  }

  private missingDescription(rel: string): MemoryToolError {
    return new MemoryToolError(`${rel} needs frontmatter with a description: line (at most ${DESCRIPTION_MAX_CHARS} characters) saying when to read this file.`);
  }

  /** Write `text` over what this call read as `cur` (null: a new file), unless it changed meanwhile. */
  private write(r: Resolved, access: MemoryAccess, cur: Current | null, text: string): string {
    this.placeOk(r, access);
    mkdirSync(dirname(r.abs), { recursive: true });
    this.placeOk(r, access);
    writeFileAtomicSync(r.abs, text, { fsync: true, beforeRename: () => { this.placeOk(r, access); this.unchanged(r, cur); } });
    return memoryVersion(Buffer.from(text, "utf8"));
  }

  /**
   * The folder a write lands in, by its real path: inside memory/, and not
   * under private/ on a barred turn. Checked again right before the write
   * lands, so a folder swapped for a link after resolve() does not carry a
   * group's write into private/ or out of memory/.
   */
  private placeOk(r: Resolved, access: MemoryAccess): void {
    const root = this.root();
    // The nearest folder that exists, so this can run before mkdir creates the rest.
    let dir = dirname(r.abs);
    const missing: string[] = [basename(r.abs)];
    for (;;) {
      try { lstatSync(dir); break; } catch (err) {
        if (!isEnoent(err) || dir === root || dirname(dir) === dir) throw err;
        missing.unshift(basename(dir));
        dir = dirname(dir);
      }
    }
    const real = join(realpathSync(dir), ...missing);
    if (!isInside(real, root)) throw new MemoryToolError(`${r.rel} leads outside memory/; memory tools don't follow links.`);
    if (access.privateBarred && landsInPrivate(real, { cwd: root, memoryDir: root, privateDir: join(root, PRIVATE_MEMORY_SUBDIR) })) {
      throw new MemoryToolError(PRIVATE_BARRED_REFUSAL);
    }
    // A sub-session's write, by its real place too.
    if (access.subsession !== undefined && !isInsideExact(real, join(root, SUBSESSION_WRITE_FOLDER))) throw new MemoryToolError(SUBSESSION_WRITE_REFUSAL);
    // The real place, not the spelled one, inside the turn's own group folder.
    if (access.privateBarred && access.groupDir === undefined) throw new MemoryToolError(MIXED_WRITE_REFUSAL);
    if (access.privateBarred && access.groupDir !== undefined && !access.outsideGroupAllowed && !isInsideExact(real, join(root, access.groupDir))) {
      throw new MemoryToolError(groupWriteRefusal(access.groupDir), "outside_group");
    }
    // An allowed write outside the group's folder still never lands in another group's.
    if (access.privateBarred && access.outsideGroupAllowed && isOtherGroupMemoryPath(relative(root, real).split(sep).join("/"), access.groupDir)) {
      throw new MemoryToolError(OTHER_GROUP_REFUSAL);
    }
  }

  /**
   * Put a write that landed in the ledger. Never throws: a write the owner
   * asked for is not failed by its bookkeeping (the ledger counts what it
   * could not record; this catch is the last guard).
   */
  private ledgered(access: MemoryAccess, w: Omit<MemoryWriteRecord, "at" | "origin">): void {
    const ledger = this.opts.ledger;
    if (!ledger) return;
    try {
      ledger.record({ ...w, at: this.now(), origin: access.origin ?? "unknown" });
    } catch (err) {
      log.warn({ err, tool: w.tool }, "Memory ledger threw; the write itself landed");
    }
  }

  private saved(rel: string, version: string, ...notes: Array<string | undefined>): string {
    const said = notes.filter((n): n is string => !!n).map((n) => ` ${n}`).join("");
    return `Saved ${rel} (version ${version}).${said}`;
  }

  /**
   * The provenance reminder: a write to a core that added lines without the
   * `- YYYY-MM-DD [source]` prefix. Not asked of headings, index lines
   * (`- [Title](path.md) — …`) or HTML comments: none of them is a fact. Topic files are not
   * held to it: SOPs and tables don't fit one line per fact.
   */
  private provenanceNote(rel: string, before: string | null, after: string): string | undefined {
    if (!isCoreMemoryPath(rel)) return undefined;
    // Each added occurrence by where it is: a subject under `## Don't keep` is a few
    // neutral words, not a fact, so no source is asked of it; the same words
    // added under another heading are a fact like any other.
    // Compared as the check reads them, so a fact uncovered by removing the comment around it is a fact added.
    const had = new Map<string, number>();
    for (const t of factView(before ?? "")) if (t) had.set(t, (had.get(t) ?? 0) + 1);
    let inDontKeep = false;
    let missing = 0;
    for (const t of factView(after)) {
      if (!t) continue;
      const heading = /^#{1,6}\s/.test(t);
      if (heading) inDontKeep = /^##\s+don['’]t keep\s*$/i.test(t);
      const n = had.get(t) ?? 0;
      if (n > 0) { had.set(t, n - 1); continue; }
      if (heading || t.startsWith("#") || inDontKeep || PROVENANCE_LINE_RE.test(t) || INDEX_LINE_RE.test(t)) continue;
      missing++;
    }
    return missing > 0 ? provenanceReminder(rel, missing) : undefined;
  }

  /**
   * The share reminder, on the two writes that decide where something lives:
   * a new file outside private/, and new lines in MEMORY.md. Only on an
   * owner's turn: a group's turn writes in its own folder, where that is
   * the point. Not on every write, or it would be read past.
   */
  private shareNote(access: MemoryAccess, rel: string, before: string | null, after: string): string | undefined {
    if (access.privateBarred || isPrivateMemoryPath(rel)) return undefined;
    if (before === null) return access.subsession !== undefined ? subsessionSharedReminder(rel) : sharedReminder(rel);
    if (isCoreMemoryPath(rel) && addsLines(before, after)) return sharedReminder(rel);
    return undefined;
  }

  /**
   * A sub-session's text with its mark (see {@link subsessionMark}): on top of
   * what it appends; under the frontmatter of a file it writes whole, unless
   * the file already carries the same mark. Other text unchanged.
   */
  private marked(access: MemoryAccess, text: string, whole: boolean): string {
    if (access.subsession === undefined) return text;
    const mark = subsessionMark(access.subsession, localDateTag(new Date(this.now())));
    if (!whole) return `${mark}\n${text}`;
    if (text.split("\n").some((l) => l.trim() === mark)) return text;
    // Frontmatter found the way parseDescription finds it (a BOM, spaces and CRLF allowed), so the description still parses.
    const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
    const lines = text.slice(bom.length).split("\n");
    const close = lines[0]?.trim() === "---" ? lines.findIndex((l, i) => i > 0 && l.trim() === "---") : -1;
    if (close < 0) return `${mark}\n${text}`;
    lines.splice(close + 1, 0, mark);
    return bom + lines.join("\n");
  }

  /**
   * Throws the store's refusal for the first of `paths` that `access` may not
   * write, without writing anything: so a held write is put to the owner only
   * when, allowed, it could run.
   */
  checkWritable(access: MemoryAccess, paths: unknown[]): void {
    for (const path of paths) this.placeOk(this.resolve(path, access, "write"), access);
  }

  /** `content_file`'s text, on a turn allowed to read one. */
  contentFrom(access: MemoryAccess, file: unknown): string {
    if (access.privateBarred || access.contentFiles !== true || !this.opts.contentFileRules) throw new MemoryToolError(CONTENT_FILE_REFUSAL);
    try {
      return readContentFile(file, this.opts.contentFileRules());
    } catch (err) {
      if (err instanceof ContentFileError) throw new MemoryToolError(err.message);
      throw err;
    }
  }

  // ---------------------------------------------------------------- reads

  list(access: MemoryAccess, prefix?: string): { entries: MemoryFileEntry[]; truncated: boolean; unlisted: number } {
    let folder: string | undefined;
    if (prefix !== undefined && prefix.trim() && prefix.trim() !== "/" && prefix.trim() !== ".") {
      folder = prefix.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, "");
      if (folder.startsWith("/") || folder.split("/").some((p) => !p || p === "." || p === "..") || /^memory$/i.test(folder.split("/")[0])) {
        throw new MemoryToolError(`${prefix} is not a folder inside memory/. Give it relative to memory/, e.g. "private/work/".`);
      }
      if (access.privateBarred && isPrivateMemoryPath(folder)) throw new MemoryToolError(PRIVATE_BARRED_REFUSAL);
      if (access.privateBarred && isOtherGroupMemoryPath(folder, access.groupDir, true)) throw new MemoryToolError(OTHER_GROUP_REFUSAL);
      if (access.privateBarred && access.view && !isMemoryPathVisible(folder, access.view, access.groupDir)) {
        // A folder above a visible one (or the group's own) may be listed: only what is visible in it shows.
        const above = (access.view.visible !== "all" && access.view.visible.some((v) => isInsideMemoryFolder(v, folder!)))
          || (access.groupDir !== undefined && isInsideMemoryFolder(access.groupDir, folder));
        if (!above) throw new MemoryToolError(HIDDEN_MEMORY_REFUSAL);
      }
    }
    const root = this.root();
    const collected = collectMemoryFiles({ memoryDir: root, excludePrivate: access.privateBarred, ownGroupDir: access.groupDir, prefix: folder, includeUnlisted: true, now: this.now });
    const all = { ...collected, entries: this.visibleOnly(access, collected.entries) };
    // Without a folder: what the memory files list shows. With one: everything in it.
    const entries = folder ? all.entries : all.entries.filter((e) => e.listed);
    return { entries, truncated: all.truncated, unlisted: all.entries.length - entries.length };
  }

  /** `entries` without what the turn's view leaves out (MemoryAccess.view). */
  private visibleOnly<T extends { path: string }>(access: MemoryAccess, entries: T[]): T[] {
    const view = access.view;
    if (!access.privateBarred || !view) return entries;
    return entries.filter((e) => isMemoryPathVisible(e.path, view, access.groupDir));
  }

  read(access: MemoryAccess, path: unknown, offset?: number, limit?: number): string {
    const r = this.resolve(path, access, "read");
    const cur = this.current(r, access);
    if (!cur) throw new MemoryToolError(`${r.rel} doesn't exist. memory_list shows what does; create it with memory_write and if_version "new".`);
    let lines = cur.text.split("\n");
    let withheld = 0;
    // A group turn sees MEMORY.md the way its prompt shows it: without the lines that point into private/.
    if (access.privateBarred && isCoreMemoryPath(r.rel)) {
      const kept = lines.filter((line) => !isPrivateIndexLine(line));
      withheld = lines.length - kept.length;
      lines = kept;
    }
    const total = lines.length;
    const start = Math.max(1, Math.floor(offset ?? 1));
    const want = Math.max(1, Math.floor(limit ?? READ_DEFAULT_LINES));
    const out: string[] = [];
    let chars = 0;
    let i = start - 1;
    for (; i < total && out.length < want; i++) {
      if (chars + lines[i].length + 1 > READ_MAX_CHARS && out.length > 0) break;
      out.push(lines[i]);
      chars += lines[i].length + 1;
    }
    const end = start - 1 + out.length;
    const whole = start === 1 && end >= total;
    const head = whole
      ? `${r.rel} (version ${cur.version}, ${total} lines)`
      : `${r.rel} (version ${cur.version}), lines ${start}–${end} of ${total}${end < total ? `; continue with offset ${end + 1}` : ""}`;
    const note = withheld ? `\n(${withheld} lines that point into ${PRIVATE_MEMORY_SUBDIR}/ are not shown on this turn)` : "";
    if (start > total) return `${r.rel} (version ${cur.version}) has ${total} lines; offset ${start} is past the end.`;
    return `${head}${note}\n\n${out.join("\n")}`;
  }

  /**
   * Lines matching `query`, scored the way recall_conversation scores messages
   * (`RecallScorer`: words in any order, rarer words weigh more, two-character
   * pieces for Han and kana). A line that holds the query as typed, inside a
   * longer word too, always matches and comes first: this is how every copy of
   * a value is found ("AA00" in "AA00123"). A query without a space is one such
   * value: when lines hold it, only they are returned. Among the lines that
   * hold it, those where it stands as a word of its own come first ("Forma"
   * before "format"), so a short name is not crowded out by longer words. At
   * most `SEARCH_MAX_RESULTS`, each group in file order, cores first.
   * `journal/` folders are left out unless `opts.journal`.
   */
  search(access: MemoryAccess, query: string, opts: { journal?: boolean } = {}): { hits: Array<{ path: string; line: number; text: string }>; truncated: boolean } {
    const phrase = query.trim();
    if (!phrase) throw new MemoryToolError("memory_search needs a query.");
    if (phrase.length > 200) throw new MemoryToolError("The query is too long: search for a few distinctive words.");
    const all = collectMemoryFiles({
      memoryDir: this.root(),
      excludePrivate: access.privateBarred,
      ownGroupDir: access.groupDir,
      includeUnlisted: true,
      includeCores: true,
      // Not read at all, so a big journal doesn't use up the time the other files need.
      skipJournal: !opts.journal,
      withContent: true,
      // Bounded by time, not by a file count, so no part of a large tree is out of reach for good.
      maxFiles: Number.POSITIVE_INFINITY,
      budgetMs: MEMORY_SCAN_BUDGET_MS,
      now: this.now,
    });
    all.entries = this.visibleOnly(access, all.entries);
    // The cores first: they are what every conversation holds.
    const files = [...all.entries.filter((e) => isCoreMemoryPath(e.path)), ...all.entries.filter((e) => !isCoreMemoryPath(e.path))];
    const needle = phrase.toLocaleLowerCase();
    type Line = { order: number; path: string; line: number; text: string };
    const whole: Array<Line & { at: number }> = [];
    const inside: Array<Line & { at: number }> = [];
    const scorer = new RecallScorer<Line>([phrase]);
    let order = 0;
    // The budget bounds the reading (collectMemoryFiles); what was read is always searched.
    for (const file of files) {
      const lines = (file.content ?? Buffer.alloc(0)).toString("utf8").split("\n");
      const barredCore = access.privateBarred && isCoreMemoryPath(file.path);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim() === "" || (barredCore && isPrivateIndexLine(line))) continue;
        const item = { order: order++, path: file.path, line: i + 1, text: line };
        const lower = line.toLocaleLowerCase();
        const at = lower.indexOf(needle);
        if (at >= 0) {
          const word = findIn(lower, needle, true);
          if (word >= 0) whole.push({ ...item, at: word });
          else inside.push({ ...item, at });
        }
        // Literal lines too: the words' weights are counted over every line.
        scorer.observe(item, line);
      }
    }
    const literal = [...whole, ...inside];
    let rest: typeof literal = [];
    let matched = literal.length;
    if (!literal.length || /\s/.test(phrase)) {
      const held = new Set(literal.map((l) => l.order));
      // Enough that dropping the literal lines leaves a full page. An earlier
      // line counts as "newer", so a tie goes to the cores.
      const scored = scorer.results(SEARCH_MAX_RESULTS + literal.length, (a, b) => a.order - b.order);
      const loose = scored.hits.filter((h) => !held.has(h.item.order));
      matched += scored.matched > scored.hits.length ? SEARCH_MAX_RESULTS + 1 : loose.length;
      rest = loose
        .sort((a, b) => b.score - a.score || a.item.order - b.item.order)
        .slice(0, Math.max(0, SEARCH_MAX_RESULTS - literal.length))
        .map((h) => ({ ...h.item, at: h.matchIndex }))
        .sort((a, b) => a.order - b.order);
    }
    const inOrder = [...literal.slice(0, SEARCH_MAX_RESULTS), ...rest];
    return {
      hits: inOrder.map(({ path, line, text, at }) => ({
        path,
        line,
        text: text.length <= 300 ? text : `${at > 80 ? "…" : ""}${text.slice(Math.max(0, at - 80), at + 220)}…`,
      })),
      truncated: all.truncated || matched > inOrder.length,
    };
  }

  // --------------------------------------------------------------- writes

  /**
   * `content` is the new text, or `{ file }` to read it from a content file
   * (checked only once the path itself is allowed, so a refused write reads nothing).
   */
  writeFile(access: MemoryAccess, path: unknown, given: string | { file: unknown }, ifVersion: string): string {
    const r = this.resolve(path, access, "write");
    const content = this.marked(access, typeof given === "string" ? given : this.contentFrom(access, given.file), true);
    const cur = this.current(r, access);
    if (ifVersion === "new") {
      if (cur) throw new MemoryToolError(`${r.rel} already exists (version ${cur.version}). Read it with memory_read, then replace it with that version, or pick another name.`);
    } else if (!cur) {
      throw new MemoryToolError(`${r.rel} doesn't exist. To create it, pass if_version "new".`);
    } else if (cur.version !== ifVersion) {
      throw this.stale(r.rel, cur);
    }
    if (isListedMemoryPath(r.rel) && descriptionProblem(content) !== null) throw this.missingDescription(r.rel);
    const note = this.checkSize(r.rel, cur?.text ?? null, content);
    const kept = cur ? this.keep(r, cur) : undefined;
    const version = this.write(r, access, cur, content);
    this.ledgered(access, { tool: "write", path: r.rel, beforeVersion: cur?.version, afterVersion: version, before: cur?.text ?? null, after: content, kept });
    return this.saved(r.rel, version, note, this.provenanceNote(r.rel, cur?.text ?? null, content), this.shareNote(access, r.rel, cur?.text ?? null, content));
  }

  strReplace(access: MemoryAccess, path: unknown, oldText: string, newText: string): string {
    if (access.subsession !== undefined) throw new MemoryToolError(SUBSESSION_OP_REFUSAL);
    const r = this.resolve(path, access, "write");
    const cur = this.current(r, access);
    if (!cur) throw new MemoryToolError(`${r.rel} doesn't exist. memory_list shows what does.`);
    if (!oldText) throw new MemoryToolError("`old` is empty: give the exact text to change.");
    const at = cur.text.indexOf(oldText);
    if (at < 0) throw new MemoryToolError(`\`old\` does not appear in ${r.rel}. Read the file with memory_read and copy the text exactly.`);
    if (cur.text.indexOf(oldText, at + 1) >= 0) throw new MemoryToolError(`\`old\` appears more than once in ${r.rel}. Widen it with nearby text until it appears exactly once.`);
    const next = cur.text.slice(0, at) + newText + cur.text.slice(at + oldText.length);
    if (isListedMemoryPath(r.rel) && descriptionProblem(cur.text) === null && descriptionProblem(next) !== null) throw this.missingDescription(r.rel);
    const note = this.checkSize(r.rel, cur.text, next);
    // A replacement that shortens the file is the one that loses content worth
    // keeping; so is any rewrite of bytes that weren't valid UTF-8.
    const kept = Buffer.byteLength(next, "utf8") < cur.bytes.length || !cur.lossless ? this.keep(r, cur) : undefined;
    const version = this.write(r, access, cur, next);
    this.ledgered(access, { tool: "str_replace", path: r.rel, beforeVersion: cur.version, afterVersion: version, before: cur.text, after: next, kept });
    return this.saved(r.rel, version, note, this.provenanceNote(r.rel, cur.text, next), this.shareNote(access, r.rel, cur.text, next));
  }

  append(access: MemoryAccess, path: unknown, content: string, create = false): string {
    const r = this.resolve(path, access, "write");
    if (!content.trim()) throw new MemoryToolError("Nothing to append.");
    const cur = this.current(r, access);
    if (!cur && !(create && isJournalMemoryPath(r.rel))) {
      throw new MemoryToolError(create
        ? `Create ${r.rel} with memory_write, with a description in its frontmatter.`
        : `${r.rel} doesn't exist. Create it with memory_write (or, under a journal/ folder, memory_append with create: true).`);
    }
    // Creating the file (a journal's first entry), or filling an empty one: marked as a whole file, under any frontmatter it starts with.
    const marked = this.marked(access, content, cur === null || cur.text.trim() === "");
    const body = marked.endsWith("\n") ? marked : `${marked}\n`;
    const before = cur?.text ?? "";
    const next = before === "" || before.endsWith("\n") ? before + body : `${before}\n${body}`;
    const note = this.checkSize(r.rel, cur?.text ?? null, next);
    // The file is rewritten from its decoded text: bytes that weren't UTF-8 would be lost.
    const kept = cur && !cur.lossless ? this.keep(r, cur) : undefined;
    const version = this.write(r, access, cur, next);
    this.ledgered(access, { tool: "append", path: r.rel, beforeVersion: cur?.version, afterVersion: version, before: cur?.text ?? null, after: next, kept });
    return this.saved(r.rel, version, note, this.provenanceNote(r.rel, cur?.text ?? null, next), this.shareNote(access, r.rel, cur?.text ?? null, next));
  }

  move(access: MemoryAccess, from: unknown, to: unknown): string {
    if (access.subsession !== undefined) throw new MemoryToolError(SUBSESSION_OP_REFUSAL);
    const a = this.resolve(from, access, "write");
    const b = this.resolve(to, access, "write");
    if (isCoreMemoryPath(a.rel) || isCoreMemoryPath(b.rel)) throw new MemoryToolError("MEMORY.md files can't be moved, and nothing can be moved onto them.");
    const cur = this.current(a, access);
    if (!cur) throw new MemoryToolError(`${a.rel} doesn't exist. memory_list shows what does.`);
    const exists = new MemoryToolError(`${b.rel} already exists. Pick another name, or merge the two with memory_read and memory_write.`);
    try { lstatSync(b.abs); throw exists; } catch (err) {
      if (err === exists) throw err;
      if (!isEnoent(err)) throw err;
    }
    if (isListedMemoryPath(b.rel) && !isListedMemoryPath(a.rel) && descriptionProblem(cur.text) !== null) throw this.missingDescription(b.rel);
    this.placeOk(a, access);
    this.placeOk(b, access);
    mkdirSync(dirname(b.abs), { recursive: true });
    this.placeOk(b, access);
    // link + unlink, not rename: link refuses an existing destination
    // atomically, so a file created there meanwhile is never overwritten.
    try { linkSync(a.abs, b.abs); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw exists;
      throw err;
    }
    // Unlink the source only while it is still the file just linked: one an
    // editor saved over it meanwhile stays, and the new name is taken back.
    // The bytes linked must be the ones checked above (an editor may have saved over the source).
    const src = lstatSync(a.abs);
    const dst = lstatSync(b.abs);
    if (src.ino !== dst.ino || src.dev !== dst.dev || memoryVersion(readFileSync(b.abs)) !== cur.version) {
      unlinkSync(b.abs);
      throw new MemoryToolError(`${a.rel} changed while it was being moved, so it was left where it was. Read it again and retry.`);
    }
    try { unlinkSync(a.abs); } catch (err) {
      // Leave one name, not two: a file with two names is refused by every memory tool.
      try { unlinkSync(b.abs); } catch { /* the error below says what failed */ }
      const reason = (err as NodeJS.ErrnoException).code ?? String(err);
      throw new MemoryToolError(`${a.rel} could not be moved (${reason}); it was left where it was.`);
    }
    // The content is unchanged: no lines removed or added, the same version at both ends.
    this.ledgered(access, { tool: "move", path: a.rel, toPath: b.rel, beforeVersion: cur.version, afterVersion: cur.version, before: null, after: null });
    // Out of private/ into a shared place: as much a new shared file as one written there.
    const share = isPrivateMemoryPath(a.rel) ? this.shareNote(access, b.rel, null, cur.text) : undefined;
    return `Moved ${a.rel} to ${b.rel} (version ${cur.version}).${share ? ` ${share}` : ""}`;
  }

  delete(access: MemoryAccess, path: unknown, ifVersion: string): string {
    if (access.subsession !== undefined) throw new MemoryToolError(SUBSESSION_OP_REFUSAL);
    const r = this.resolve(path, access, "write");
    if (isCoreMemoryPath(r.rel)) throw new MemoryToolError("MEMORY.md files can't be deleted. Change what they hold with memory_str_replace or memory_write.");
    const cur = this.current(r, access);
    if (!cur) throw new MemoryToolError(`${r.rel} doesn't exist. memory_list shows what does.`);
    if (cur.version !== ifVersion) throw this.stale(r.rel, cur);
    const kept = this.keep(r, cur);
    this.placeOk(r, access);
    this.unchanged(r, cur);
    unlinkSync(r.abs);
    this.ledgered(access, { tool: "delete", path: r.rel, beforeVersion: cur.version, before: cur.text, after: null, kept });
    return `Deleted ${r.rel}. Its content is kept for ${MEMORY_HISTORY_DAYS} days in Tomo's own data, outside memory.`;
  }
}
