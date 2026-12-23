/**
 * Tomo's record of an OpenCode conversation's context: the summary blocks that
 * stand in for older stretches and how far tool results are pruned. OpenCode's
 * history is never changed; context-view.ts renders from both. One JSON file
 * per session key and conversation under `data/opencode/context/`, created on
 * the first write and replaced whole (temp file, rename) in one synchronous
 * call.
 *
 * Only ENOENT is "no record". `ContextStoreError.unreadable` tells the two
 * failures apart: unreadable (EMFILE, EIO, EACCES: content never seen, so it is
 * left alone and `lastGood` stays available) or damaged (read, and not a
 * record of this conversation: set aside, context.ts). The cache serves a
 * record only while the opened file has the same inode, size and mtime.
 */
import { isRecord, isUnknownArray } from "../../is-record.js";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomicSync, isEnoent } from "../../fs-utils.js";
import type { BlockLevel } from "../../lcm/blocks.js";

/**
 * Stored messages `firstId` through `lastId`, plus the tool results answering
 * `lastId`'s calls (they have no id of their own), shown as `text`.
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
  /** Oldest first. A result any mark covers stays a placeholder whatever a later prune's settings. */
  readonly pruned?: readonly PruneMark[];
}

export const EMPTY_CONTEXT: ContextState = Object.freeze({ blocks: Object.freeze([]) as readonly ContextBlock[] });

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

  /** The state last read or written in this process, while the file is unreadable. Undefined after a damaged or missing read. */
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

  /** To `<name>.broken-<ms>`, kept for a look. The new path, or undefined when it could not be moved or is not there. */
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

/** A file per key and conversation. The key is hashed: it holds a chat's id, which has no place in a file name. */
function contextFilePath(dir: string, key: string, sessionID: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(sessionID)) throw new ContextStoreError(`Not an OpenCode session id: ${sessionID}`);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return join(dir, `${hash}-${sessionID}.json`);
}

const stampOf = (stats: Stats): string => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;

/** Empty when the open finds no file (`stamp` undefined), `cached` when the opened file is the one it was read from. */
function readContextFile(path: string, key: string, sessionID: string, cached?: { state: ContextState; stamp: string }): { state: ContextState; stamp?: string } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if (isEnoent(err)) return { state: EMPTY_CONTEXT };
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
    if (!isUnknownArray(pruned)) bad("the prune marks are not a list");
    for (const mark of pruned) {
      if (!isRecord(mark) || typeof mark.through !== "string" || !mark.through || typeof mark.minChars !== "number" || typeof mark.images !== "boolean") bad("a prune mark");
    }
  }
}

function freeze(state: ContextState): ContextState {
  return Object.freeze({
    blocks: Object.freeze(state.blocks.map((block) => Object.freeze({ ...block }))),
    ...(state.pruned && state.pruned.length > 0 ? { pruned: Object.freeze(state.pruned.map((mark) => Object.freeze({ ...mark }))) } : {}),
  });
}
