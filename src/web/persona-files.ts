import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { isEnoent } from "../fs-utils.js";
import { PROMPT_FILES } from "../permissions/policy-config.js";
import type { WebPersonaFile, WebPersonaList, WebPersonaName } from "./protocol.js";
import { WebError } from "./protocol.js";

/**
 * The workspace's persona files (SOUL.md, AGENT.md, IDENTITY.md,
 * CONTINUITY.md: `PROMPT_FILES`), read and written by the web process for the
 * Memory page's Core self section (`docs/web-ui.md`). Only these four names,
 * only at the workspace root, never through a link. A write is a whole file:
 * written beside it and renamed over it, and only when the file is still the
 * version the page loaded (`rev`), so an edit the agent made meanwhile is never
 * overwritten. The daemon notices the change itself (the system-prompt hash,
 * `live-session-manager.ts`); nothing here talks to it.
 */

export const PERSONA_NAMES = PROMPT_FILES as readonly WebPersonaName[];
/** The largest persona file the page reads or writes (each is loaded whole into a prompt). */
export const PERSONA_MAX_BYTES = 256 * 1024;

export const isPersonaName = (name: string): name is WebPersonaName => (PERSONA_NAMES as readonly string[]).includes(name);

/** A file's version: the first 16 hex characters of the sha256 of its bytes. */
export const personaRev = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex").slice(0, 16);

type Read = { kind: "missing" } | { kind: "unreadable" } | { kind: "tooLarge"; modifiedAt: number } | { kind: "file"; bytes: Buffer; modifiedAt: number; mode: number };

function readPersona(path: string): Read {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    return isEnoent(error) ? { kind: "missing" } : { kind: "unreadable" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) return { kind: "unreadable" };
    if (stat.size > PERSONA_MAX_BYTES) return { kind: "tooLarge", modifiedAt: stat.mtimeMs };
    const buffer = Buffer.alloc(PERSONA_MAX_BYTES + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
      if (length > PERSONA_MAX_BYTES) return { kind: "tooLarge", modifiedAt: stat.mtimeMs };
    }
    return { kind: "file", bytes: buffer.subarray(0, length), modifiedAt: stat.mtimeMs, mode: stat.mode & 0o777 };
  } catch { return { kind: "unreadable" }; } finally { closeSync(fd); }
}

function view(name: WebPersonaName, read: Read): WebPersonaFile {
  switch (read.kind) {
    case "missing": return { name, missing: true };
    case "unreadable": return { name, unreadable: true };
    case "tooLarge": return { name, tooLarge: true, modifiedAt: read.modifiedAt };
    case "file": return { name, content: read.bytes.toString("utf8"), rev: personaRev(read.bytes), modifiedAt: read.modifiedAt };
  }
}

export class PersonaFiles {
  constructor(private readonly workspaceDir: string) {}

  list(): WebPersonaList {
    return { files: PERSONA_NAMES.map((name) => view(name, readPersona(join(this.workspaceDir, name)))) };
  }

  /**
   * Replace `name` with `content`. `rev`: the version the page loaded, or null
   * for a file that was missing (created only if it still is). Synchronous from
   * the read to the rename, so two saves from this process cannot interleave.
   */
  write(name: string, content: string, rev: string | null): WebPersonaFile {
    if (!isPersonaName(name)) throw new WebError(404, "persona_not_found");
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > PERSONA_MAX_BYTES) throw new WebError(413, "persona_too_large");
    const path = join(this.workspaceDir, name);
    const current = readPersona(path);
    if (current.kind === "unreadable" || current.kind === "tooLarge") throw new WebError(409, "persona_unreadable");
    const currentRev = current.kind === "file" ? personaRev(current.bytes) : null;
    if (currentRev !== rev) throw new WebError(409, "persona_changed");
    try { if (!lstatSync(this.workspaceDir).isDirectory()) throw new WebError(503, "workspace_unavailable"); } catch (error) {
      if (error instanceof WebError) throw error;
      throw new WebError(503, "workspace_unavailable");
    }
    const temp = join(this.workspaceDir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, current.kind === "file" ? current.mode : 0o644);
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written);
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
      renameSync(temp, path);
    } catch {
      if (fd !== undefined) try { closeSync(fd); } catch { /* already failing */ }
      try { unlinkSync(temp); } catch { /* not created, or already renamed */ }
      throw new WebError(503, "persona_write_failed");
    }
    return view(name, readPersona(path));
  }
}
