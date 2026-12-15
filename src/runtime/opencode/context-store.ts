/**
 * Tomo's record of how it manages an OpenCode conversation's context: the
 * summary blocks that stand in for older stretches of it, and how far back
 * tool results are pruned. OpenCode's own history is never changed; the
 * plugin's context hook renders a view from it and this record before every
 * model call (context-view.ts).
 *
 * One small JSON file per Tomo session key and OpenCode conversation, under
 * the OpenCode data dir (`data/opencode/context/`). Nothing is created until
 * the first block or prune is written, so a machine that never runs a
 * session on OpenCode has none of it. Each write replaces the file whole
 * (write a temp file, then rename), from one synchronous call, so a reader
 * sees the old record or the new one and two writes in this process cannot
 * interleave.
 *
 * A record that cannot be read is an error, never an empty record: only a
 * missing file (ENOENT, from the read itself) means "no record". Two kinds,
 * told apart by `ContextStoreError.unreadable`:
 * - UNREADABLE: the file could not be opened or read (EMFILE, EIO, EACCES,
 *   ...). Its content was never seen, so nothing is known to be wrong with
 *   it: the caller keeps it where it is and writes nothing over it, and the
 *   last good state read or written in this process stays available
 *   (`lastGood`).
 * - DAMAGED: it was read and is not a record of this conversation (not JSON,
 *   an unknown format, another conversation's, invalid). The record holds
 *   summaries of the owner's own conversation and guards nothing, so the
 *   conversation goes on without it, the owner is told, and the file is set
 *   aside (`setAside`) rather than read as empty or left to fail every call
 *   (context.ts).
 *
 * The cache serves a record only while the file is the one it was read
 * from or written as (same inode, size and mtime, checked on the opened
 * file); a damaged file drops it, an unreadable one keeps it as `lastGood`.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomicSync } from "../../fs-utils.js";
import type { BlockLevel } from "../../lcm/blocks.js";

/**
 * A summary block: one stretch of the conversation, from the stored message
 * `firstId` through `lastId` (and the tool results that answer `lastId`'s
 * calls), shown to the model as `text` instead. Ranges are by OpenCode's
 * message ids, which a tool result does not have: it goes with the assistant
 * message that made the call, so no range can split a call from its result.
 */
export interface ContextBlock {
  /** `daily 2026-12-14`; absent for a forced block written untagged. */
  tag?: string;
  level?: BlockLevel;
  period?: string;
  firstId: string;
  lastId: string;
  text: string;
  /** Estimated tokens of `text`. */
  tokens: number;
  /** User and assistant messages the block stands for, those of the blocks it replaced included. */
  messages: number;
  /** ISO time the block was written. */
  createdAt: string;
  /** Written by the harness on an overflow, not by the model. */
  forced?: boolean;
}

/** Tool results at or before the stored message `through` (and the results answering its calls) are shown as a placeholder. */
export interface PruneMark {
  through: string;
  /** Only results of at least this many characters. */
  minChars: number;
  /** Results that are not plain text (an image) too. */
  images: boolean;
}

export interface ContextState {
  /** In conversation order, ranges not overlapping. */
  readonly blocks: readonly ContextBlock[];
  /**
   * Every prune made, oldest first. A result any of them covers stays a
   * placeholder: a later prune with other settings never brings one back.
   */
  readonly pruned?: readonly PruneMark[];
}

export const EMPTY_CONTEXT: ContextState = Object.freeze({ blocks: Object.freeze([]) as readonly ContextBlock[] });

/** The end of the newest stretch a block covers: the "covered through" mark. Undefined with no block. */
export function coveredThrough(state: ContextState): string | undefined {
  return state.blocks.at(-1)?.lastId;
}

const FORMAT = 1;

export class ContextStoreError extends Error {
  /** What is wrong, without the path: what the owner is told (the path is told beside it once). */
  readonly reason: string;
  /** The file is there but could not be opened or read: its content is unknown, not damaged (see the module header). */
  readonly unreadable: boolean;

  constructor(message: string, options?: { cause?: unknown; reason?: string; unreadable?: boolean }) {
    super(message, options);
    this.name = "ContextStoreError";
    this.reason = options?.reason ?? message;
    this.unreadable = options?.unreadable === true;
  }
}

/** A record error naming its file in the message and not in the reason. */
function recordError(path: string, reason: string, cause?: unknown, unreadable = false): ContextStoreError {
  return new ContextStoreError(`Tomo's context record ${path} ${reason}`, { reason: `the record ${reason}`, ...(cause !== undefined ? { cause } : {}), ...(unreadable ? { unreadable } : {}) });
}

const codeOf = (err: unknown): string => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? ` (${code})` : "";
};

/** The records of every conversation, in `dir` (`data/opencode/context`). */
export class OpencodeContextStore {
  /** What was last read or written, by file, with the file's identity then. */
  private readonly cache = new Map<string, { state: ContextState; stamp: string }>();

  constructor(readonly dir: string) {}

  path(key: string, sessionID: string): string {
    return contextFilePath(this.dir, key, sessionID);
  }

  /** The record, or the empty one when there is no file. Throws `ContextStoreError` (naming the file) for anything else. */
  read(key: string, sessionID: string): ContextState {
    const path = this.path(key, sessionID);
    try {
      const read = readContextFile(path, key, sessionID, this.cache.get(path));
      if (read.stamp === undefined) this.cache.delete(path);
      else this.cache.set(path, { state: read.state, stamp: read.stamp });
      return read.state;
    } catch (err) {
      // A file that could not be read is not known to be damaged: what was last read or written of it is kept.
      if (!(err instanceof ContextStoreError && err.unreadable)) this.cache.delete(path);
      throw err;
    }
  }

  /**
   * The state last read from or written to the record in this process, while
   * the file cannot be read (UNREADABLE in the header). Undefined when there
   * is none, or the last read found the file damaged or gone.
   */
  lastGood(key: string, sessionID: string): ContextState | undefined {
    return this.cache.get(this.path(key, sessionID))?.state;
  }

  /** Replace the record. Creates the directory on first use. */
  write(key: string, sessionID: string, state: ContextState): void {
    const path = this.path(key, sessionID);
    // A write that fails leaves the cache as it is: it is served only for the file it was read from, or as `lastGood`.
    validState(state, path);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const frozen = freeze(state);
    writeJsonAtomicSync(path, { v: FORMAT, key, sessionID, blocks: frozen.blocks, ...(frozen.pruned ? { pruned: frozen.pruned } : {}), updatedAt: new Date().toISOString() }, { mode: 0o600, fsync: true });
    this.cache.set(path, { state: frozen, stamp: stampOf(statSync(path)) });
  }

  /**
   * Move a record that cannot be used out of the way, to `<name>.broken-<ms>`:
   * kept for a look, no longer read. The new path, or undefined when it could
   * not be moved (or is not there).
   */
  setAside(key: string, sessionID: string): string | undefined {
    const path = this.path(key, sessionID);
    this.cache.delete(path);
    const moved = `${path}.broken-${Date.now()}`;
    try {
      renameSync(path, moved);
      return moved;
    } catch {
      return undefined;
    }
  }
}

/**
 * The summary blocks of a conversation, oldest first: what a hand-off to
 * another runtime can carry over (PR 3.6). Empty when there is no record.
 * Throws `ContextStoreError` for a record that cannot be read.
 */
export function readOpencodeSummaryBlocks(dir: string, key: string, sessionID: string): ContextBlock[] {
  return readContextFile(contextFilePath(dir, key, sessionID), key, sessionID).state.blocks.map((block) => ({ ...block }));
}

/** A file per key and conversation. The key is hashed: it holds a chat's id, which has no place in a file name. */
function contextFilePath(dir: string, key: string, sessionID: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(sessionID)) throw new ContextStoreError(`Not an OpenCode session id: ${sessionID}`);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return join(dir, `${hash}-${sessionID}.json`);
}

const stampOf = (stats: Stats): string => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === "ENOENT";

/**
 * The record in `path`: empty when the open finds no file, `cached` when the
 * opened file is the one it was read from. `stamp` is undefined for no file.
 */
function readContextFile(path: string, key: string, sessionID: string, cached?: { state: ContextState; stamp: string }): { state: ContextState; stamp?: string } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if (isMissing(err)) return { state: EMPTY_CONTEXT };
    throw recordError(path, `cannot be read${codeOf(err)}`, err, true);
  }
  let text: string;
  let stamp: string;
  try {
    stamp = stampOf(fstatSync(fd));
    if (cached && cached.stamp === stamp) return cached;
    text = readFileSync(fd, "utf-8");
  } catch (err) {
    throw recordError(path, `cannot be read${codeOf(err)}`, err, true);
  } finally {
    closeSync(fd);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw recordError(path, "is not valid JSON", err);
  }
  const record = raw as { v?: unknown; key?: unknown; sessionID?: unknown; blocks?: unknown; pruned?: unknown } | null;
  if (record === null || typeof record !== "object" || record.v !== FORMAT) throw recordError(path, "is not in a format this Tomo knows");
  if (record.key !== key || record.sessionID !== sessionID) throw recordError(path, "belongs to another conversation");
  const state = { blocks: record.blocks, ...(record.pruned !== undefined ? { pruned: record.pruned } : {}) } as ContextState;
  validState(state, path);
  return { state: freeze(state), stamp };
}

function validState(state: ContextState, path: string): void {
  const bad = (what: string): never => { throw recordError(path, `is not valid: ${what}`); };
  if (!Array.isArray(state.blocks)) bad("no block list");
  for (const block of state.blocks) {
    if (block === null || typeof block !== "object") bad("a block is not an object");
    if (typeof block.firstId !== "string" || typeof block.lastId !== "string" || !block.firstId || !block.lastId) bad("a block has no range");
    if (typeof block.text !== "string") bad("a block has no text");
    if (typeof block.messages !== "number" || typeof block.tokens !== "number") bad("a block has no counts");
    if (block.tag !== undefined && typeof block.tag !== "string") bad("a block's tag is not text");
  }
  const pruned = state.pruned;
  if (pruned !== undefined) {
    if (!Array.isArray(pruned)) bad("the prune marks are not a list");
    for (const mark of pruned) {
      if (mark === null || typeof mark !== "object" || typeof mark.through !== "string" || !mark.through || typeof mark.minChars !== "number" || typeof mark.images !== "boolean") bad("a prune mark");
    }
  }
}

function freeze(state: ContextState): ContextState {
  return Object.freeze({
    blocks: Object.freeze(state.blocks.map((block) => Object.freeze({ ...block }))),
    ...(state.pruned && state.pruned.length > 0 ? { pruned: Object.freeze(state.pruned.map((mark) => Object.freeze({ ...mark }))) } : {}),
  });
}
