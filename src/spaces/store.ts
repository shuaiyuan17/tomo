/**
 * The owner's spaces: `spaces.json` (id, title, icon) and one
 * `<id>/INSTRUCTIONS.md` each, under `<tomoHome>/data/spaces/`. Tomo's state
 * directory, so a sandboxed group can read none of it. The daemon writes,
 * under one file lock; the web process only reads. Deleting marks the
 * entry `archivedAt` and moves nothing; its id is never handed out again.
 *
 * `coordinator` makes a space a project (`isProjectSessionKey`, project.ts):
 * set when the space is made and never after, by any method here. A space
 * that has held pasted text as a sandbox must not later get tools.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLockSync } from "../file-lock.js";
import { isEnoent, writeFileAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { isWellFormedSpaceId } from "../sessions/keys.js";
import { isSpaceIcon, MAX_SPACE_INSTRUCTIONS_BYTES, MAX_SPACE_TITLE_CHARS, MAX_SPACES } from "./limits.js";

export interface Space {
  id: string;
  title: string;
  /** As stored: set only to what `isSpaceIcon` takes, but one a later version wrote is kept too (shown as the default). Absent: the default icon. */
  icon?: string;
  createdAt: number;
  /** A project: its conversation is a coordinator with tools. Only ever set by `create`. */
  coordinator?: true;
  /** Deleted: gone from every list and refused everywhere; nothing of it moved or erased. */
  archivedAt?: number;
}


const INDEX_FILE = "spaces.json";
const INSTRUCTIONS_FILE = "INSTRUCTIONS.md";

export type SpaceErrorCode = "space_not_found" | "space_title_invalid" | "space_icon_invalid" | "space_limit" | "space_instructions_too_large" | "space_changed" | "space_store_unreadable" | "space_has_tasks";

export class SpaceError extends Error {
  /** `detail`: what the refusal counts, for the page to say. */
  constructor(readonly code: SpaceErrorCode, readonly detail?: Readonly<Record<string, string>>) {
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
function normalizeSpaceTitle(title: unknown): string {
  if (typeof title !== "string") throw new SpaceError("space_title_invalid");
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean === "" || [...clean].length > MAX_SPACE_TITLE_CHARS) throw new SpaceError("space_title_invalid");
  return clean;
}

/** The instructions' revision, so a save from a stale page is refused rather than lost. */
export function instructionsRevision(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** An icon to set, or null for the default; throws `space_icon_invalid` for anything else. */
function checkSpaceIcon(icon: unknown): string | null {
  if (icon === null || isSpaceIcon(icon)) return icon;
  throw new SpaceError("space_icon_invalid");
}

/** An icon this version does not know never makes the list unreadable. `pinned`, from before every space was in the sidebar, is ignored and not written back. */
function parseSpace(value: unknown): Space | undefined {
  if (!isRecord(value)) return undefined;
  const { id, title, icon, createdAt, archivedAt, coordinator } = value;
  if (typeof id !== "string" || !isWellFormedSpaceId(id) || typeof title !== "string" || typeof createdAt !== "number") return undefined;
  if (archivedAt !== undefined && typeof archivedAt !== "number") return undefined;
  // Only `true` is a project: any other value reads as a sandbox, and is not written back.
  return { id, title, ...(typeof icon === "string" ? { icon } : {}), createdAt, ...(coordinator === true ? { coordinator } : {}), ...(archivedAt !== undefined ? { archivedAt } : {}) };
}

const live = (space: Space): boolean => space.archivedAt === undefined;

export class SpaceStore {
  private readonly dir: string;

  constructor(tomoHome: string, private readonly now: () => number = Date.now) {
    this.dir = spacesDir(tomoHome);
  }

  /** The spaces not deleted. */
  list(): Space[] {
    return this.readIndex().spaces.filter(live);
  }

  /** Every space there ever was: a deleted one keeps its name, for what was recorded while it was there. */
  listWithDeleted(): Space[] {
    return this.readIndex().spaces;
  }

  get(id: string): Space | undefined {
    return this.list().find((s) => s.id === id);
  }

  /** Was this space deleted? Only what the index holds as deleted: an id it does not know is not that. */
  wasDeleted(id: string): boolean {
    return this.readIndex().spaces.some((s) => s.id === id && !live(s));
  }

  /** `coordinator`: make it a project. Only `true` does; this is the one place the mark is set. */
  create(title: unknown, icon?: unknown, instructions = "", coordinator: unknown = false): Space {
    const clean = normalizeSpaceTitle(title);
    const chosen = icon === undefined ? null : checkSpaceIcon(icon);
    checkInstructionsSize(instructions);
    return this.locked(() => {
      const index = this.readIndex();
      if (index.spaces.filter(live).length >= MAX_SPACES) throw new SpaceError("space_limit");
      const space: Space = { id: `c${index.nextId}`, title: clean, ...(chosen !== null ? { icon: chosen } : {}), createdAt: this.now(), ...(coordinator === true ? { coordinator } : {}) };
      mkdirSync(join(this.dir, space.id), { recursive: true, mode: 0o700 });
      writeFileAtomicSync(join(this.dir, space.id, INSTRUCTIONS_FILE), instructions, { mode: 0o600 });
      this.writeIndex({ nextId: index.nextId + 1, spaces: [...index.spaces, space] });
      return space;
    });
  }

  /** `icon`: null puts the default back. */
  update(id: string, change: { title?: unknown; icon?: unknown }): Space {
    const title = change.title === undefined ? undefined : normalizeSpaceTitle(change.title);
    const icon = change.icon === undefined ? undefined : checkSpaceIcon(change.icon);
    return this.locked(() => {
      const index = this.readIndex();
      const current = index.spaces.find((s) => s.id === id && live(s));
      if (!current) throw new SpaceError("space_not_found");
      const { icon: before, ...rest } = current;
      const kept = icon === undefined ? before : icon ?? undefined;
      const next: Space = { ...rest, ...(title !== undefined ? { title } : {}), ...(kept !== undefined ? { icon: kept } : {}) };
      this.writeIndex({ ...index, spaces: index.spaces.map((s) => (s.id === id ? next : s)) });
      return next;
    });
  }

  /** Deleted: marked `archivedAt` in one write, nothing moved. */
  remove(id: string): Space {
    return this.locked(() => {
      const index = this.readIndex();
      const space = index.spaces.find((s) => s.id === id && live(s));
      if (!space) throw new SpaceError("space_not_found");
      const archived: Space = { ...space, archivedAt: this.now() };
      this.writeIndex({ ...index, spaces: index.spaces.map((s) => (s.id === id ? archived : s)) });
      return archived;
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

  /** Throws what `writeInstructions` would refuse now, writing nothing. */
  checkInstructions(id: string, text: string, rev: string | null): void {
    checkInstructionsSize(text);
    this.checkCurrent(id, rev);
  }

  /** `rev`: the revision the page last read; null to skip the check. */
  writeInstructions(id: string, text: string, rev: string | null): string {
    checkInstructionsSize(text);
    return this.locked(() => {
      this.checkCurrent(id, rev);
      mkdirSync(join(this.dir, id), { recursive: true, mode: 0o700 });
      writeFileAtomicSync(join(this.dir, id, INSTRUCTIONS_FILE), text, { mode: 0o600 });
      return instructionsRevision(text);
    });
  }

  private checkCurrent(id: string, rev: string | null): void {
    if (!this.list().some((s) => s.id === id)) throw new SpaceError("space_not_found");
    if (rev !== null && instructionsRevision(this.readInstructions(id)) !== rev) throw new SpaceError("space_changed");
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
    if (!isRecord(parsed) || !Array.isArray(parsed.spaces) || !Number.isSafeInteger(parsed.nextId) || (parsed.nextId as number) < 1) {
      throw new SpaceError("space_store_unreadable");
    }
    const nextId = parsed.nextId as number;
    const spaces = parsed.spaces.map(parseSpace);
    // A rewrite would drop the entry it cannot read.
    if (spaces.some((s) => s === undefined)) throw new SpaceError("space_store_unreadable");
    const ids = (spaces as Space[]).map((s) => Number(s.id.slice(1)));
    // Two entries for one id, or an id still to be handed out, would put two spaces on one conversation.
    if (new Set(ids).size !== ids.length || ids.some((n) => n >= nextId)) throw new SpaceError("space_store_unreadable");
    return { nextId, spaces: spaces as Space[] };
  }

  private writeIndex(index: SpaceIndex): void {
    writeFileAtomicSync(join(this.dir, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600, fsync: true });
  }
}

function checkInstructionsSize(text: string): void {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_SPACE_INSTRUCTIONS_BYTES) throw new SpaceError("space_instructions_too_large");
}
