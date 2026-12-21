/**
 * The owner's spaces: `spaces.json` (id, title, pinned) and one
 * `<id>/INSTRUCTIONS.md` each, under `<tomoHome>/data/spaces/`. Tomo's state
 * directory, so a sandboxed group can read none of it. The daemon writes,
 * under one file lock; the web process only reads.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLockSync } from "../file-lock.js";
import { isEnoent, writeFileAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { isWellFormedSpaceId } from "../sessions/keys.js";

export interface Space {
  id: string;
  title: string;
  pinned: boolean;
  createdAt: number;
}

export const MAX_SPACES = 50;
export const MAX_SPACE_TITLE_CHARS = 60;
/** All of it goes into every turn's prompt. */
export const MAX_SPACE_INSTRUCTIONS_BYTES = 32 * 1024;

const INDEX_FILE = "spaces.json";
const INSTRUCTIONS_FILE = "INSTRUCTIONS.md";

export type SpaceErrorCode = "space_not_found" | "space_title_invalid" | "space_limit" | "space_instructions_too_large" | "space_changed" | "space_store_unreadable";

export class SpaceError extends Error {
  constructor(readonly code: SpaceErrorCode) {
    super(code);
    this.name = "SpaceError";
  }
}

interface SpaceIndex {
  nextId: number;
  spaces: Space[];
}

export function spacesDir(tomoHome: string): string {
  return join(tomoHome, "data", "spaces");
}

/** Trimmed, one line, 1–60 characters; throws `space_title_invalid` otherwise. */
export function normalizeSpaceTitle(title: unknown): string {
  if (typeof title !== "string") throw new SpaceError("space_title_invalid");
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean === "" || [...clean].length > MAX_SPACE_TITLE_CHARS) throw new SpaceError("space_title_invalid");
  return clean;
}

/** The instructions' revision, so a save from a stale page is refused rather than lost. */
export function instructionsRevision(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function parseSpace(value: unknown): Space | undefined {
  if (!isRecord(value)) return undefined;
  const { id, title, pinned, createdAt } = value;
  if (typeof id !== "string" || !isWellFormedSpaceId(id) || typeof title !== "string" || typeof createdAt !== "number") return undefined;
  return { id, title, pinned: pinned === true, createdAt };
}

export class SpaceStore {
  private readonly dir: string;

  constructor(tomoHome: string, private readonly now: () => number = Date.now) {
    this.dir = spacesDir(tomoHome);
  }

  list(): Space[] {
    return this.readIndex().spaces;
  }

  get(id: string): Space | undefined {
    return this.list().find((s) => s.id === id);
  }

  create(title: unknown, instructions = ""): Space {
    const clean = normalizeSpaceTitle(title);
    checkInstructionsSize(instructions);
    return this.locked(() => {
      const index = this.readIndex();
      if (index.spaces.length >= MAX_SPACES) throw new SpaceError("space_limit");
      const space: Space = { id: `c${index.nextId}`, title: clean, pinned: false, createdAt: this.now() };
      mkdirSync(join(this.dir, space.id), { recursive: true, mode: 0o700 });
      writeFileAtomicSync(join(this.dir, space.id, INSTRUCTIONS_FILE), instructions, { mode: 0o600 });
      this.writeIndex({ nextId: index.nextId + 1, spaces: [...index.spaces, space] });
      return space;
    });
  }

  update(id: string, change: { title?: unknown; pinned?: boolean }): Space {
    const title = change.title === undefined ? undefined : normalizeSpaceTitle(change.title);
    return this.locked(() => {
      const index = this.readIndex();
      const current = index.spaces.find((s) => s.id === id);
      if (!current) throw new SpaceError("space_not_found");
      const next: Space = { ...current, ...(title !== undefined ? { title } : {}), ...(change.pinned !== undefined ? { pinned: change.pinned } : {}) };
      this.writeIndex({ ...index, spaces: index.spaces.map((s) => (s.id === id ? next : s)) });
      return next;
    });
  }

  /** "" when the file is missing; throws `space_store_unreadable` when it cannot be read. */
  readInstructions(id: string): string {
    if (!isWellFormedSpaceId(id)) throw new SpaceError("space_not_found");
    try {
      return readFileSync(join(this.dir, id, INSTRUCTIONS_FILE), "utf8");
    } catch (err) {
      if (isEnoent(err)) return "";
      throw new SpaceError("space_store_unreadable");
    }
  }

  /** `rev`: the revision the page last read; null to skip the check. */
  writeInstructions(id: string, text: string, rev: string | null): string {
    checkInstructionsSize(text);
    return this.locked(() => {
      if (!this.readIndex().spaces.some((s) => s.id === id)) throw new SpaceError("space_not_found");
      if (rev !== null && instructionsRevision(this.readInstructions(id)) !== rev) throw new SpaceError("space_changed");
      mkdirSync(join(this.dir, id), { recursive: true, mode: 0o700 });
      writeFileAtomicSync(join(this.dir, id, INSTRUCTIONS_FILE), text, { mode: 0o600 });
      return instructionsRevision(text);
    });
  }

  private locked<T>(fn: () => T): T {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return withFileLockSync(join(this.dir, ".lock"), fn);
  }

  /** Unreadable is not empty: only a missing file is "no spaces yet". */
  private readIndex(): SpaceIndex {
    let raw: string;
    try {
      raw = readFileSync(join(this.dir, INDEX_FILE), "utf8");
    } catch (err) {
      if (isEnoent(err)) return { nextId: 1, spaces: [] };
      throw new SpaceError("space_store_unreadable");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new SpaceError("space_store_unreadable");
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.spaces) || typeof parsed.nextId !== "number" || !Number.isInteger(parsed.nextId) || parsed.nextId < 1) {
      throw new SpaceError("space_store_unreadable");
    }
    const spaces = parsed.spaces.map(parseSpace);
    // A rewrite would drop the entry it cannot read.
    if (spaces.some((s) => s === undefined)) throw new SpaceError("space_store_unreadable");
    return { nextId: parsed.nextId, spaces: spaces as Space[] };
  }

  private writeIndex(index: SpaceIndex): void {
    writeFileAtomicSync(join(this.dir, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600, fsync: true });
  }
}

function checkInstructionsSize(text: string): void {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_SPACE_INSTRUCTIONS_BYTES) throw new SpaceError("space_instructions_too_large");
}
