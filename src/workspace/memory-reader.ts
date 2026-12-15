import { constants } from "node:fs";
import type { Dirent } from "node:fs";
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { landsInPrivate } from "../agent/private-memory-reach.js";
import { isPrivateIndexLine, PRIVATE_MEMORY_SUBDIR } from "./private-memory.js";
import { isJournalMemoryPath, MEMORY_PATH_MAX_CHARS, MEMORY_PATH_MAX_DEPTH } from "./memory-index.js";
import { isEnoent } from "../fs-utils.js";

export class MemoryReadError extends Error {
  constructor(readonly code: "invalid_path" | "not_found" | "unavailable" | "limit") { super(code); }
}
export interface MemoryEntry { path: string; kind: "directory" | "file" }
export interface MemoryFile { path: string; content: string; modifiedAt: number; /** Lines linking into memory/private/, withheld. */ hiddenLines: number }
export interface MemoryScan { files: Array<{ path: string; modifiedAt: number; bytes: number }>; dirs: string[]; truncated: boolean; missing: boolean }
const MAX_FILE = 256 * 1024;
/** What {@link MemoryReader.head} reads by default: room for a frontmatter block. */
export const HEAD_BYTES = 8 * 1024;

/**
 * Read-only, bounded access to the workspace memory tree for the web Study.
 * Never writes memory or follows links.
 *
 * `memory/private/` is NEVER served, listed or searched — not even to the
 * owner's browser. The containment test is the one the agent's PreToolUse
 * guard uses (`landsInPrivate`: lexical, real-path and case-folded), not a
 * second copy of the rule. A private path reads as "not found", so the
 * browser cannot even learn whether a private file exists. Index lines that
 * link into `private/` are withheld the same way group prompts withhold them.
 */
export class MemoryReader {
  root: string;
  private canonical = false;
  constructor(private readonly workspaceDir: string) { this.root = resolve(workspaceDir, "memory"); }
  private async canonicalize(): Promise<void> {
    if (!this.canonical) { this.root = join(await realpath(this.workspaceDir), "memory"); this.canonical = true; }
  }
  /** The shared private-memory fence, rooted at this reader's memory dir. */
  isPrivate(relativePath: string): boolean {
    const memoryDir = this.root;
    return landsInPrivate(join(memoryDir, relativePath), { cwd: memoryDir, memoryDir, privateDir: join(memoryDir, PRIVATE_MEMORY_SUBDIR) });
  }
  private parts(path: string): string[] {
    if (isAbsolute(path) || path.includes("\\") || path.includes("\0") || path.length > MEMORY_PATH_MAX_CHARS) throw new MemoryReadError("invalid_path");
    const parts = path.split("/");
    if (parts.some((p) => !p || p === "." || p === "..") || parts.length > MEMORY_PATH_MAX_DEPTH) throw new MemoryReadError("invalid_path");
    return parts;
  }
  private async ancestors(parts: string[]) {
    const paths = [this.root, ...parts.slice(0, -1).map((_, i) => join(this.root, ...parts.slice(0, i + 1)))];
    return Promise.all(paths.map(async (path) => {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path) throw new MemoryReadError("invalid_path");
      return { path, dev: stat.dev, ino: stat.ino };
    }));
  }
  async file(path: string): Promise<MemoryFile> {
    const read = await this.read(path, MAX_FILE, false);
    return { path, content: read.content, modifiedAt: read.modifiedAt, hiddenLines: read.hiddenLines };
  }
  /**
   * The first `bytes` of a file (index lines into private/ withheld), with
   * its size and time: enough for a frontmatter description, under the same
   * checks as {@link file}. A longer file is cut, never refused.
   */
  async head(path: string, bytes = HEAD_BYTES): Promise<MemoryFile & { cut: boolean; read: number }> {
    const read = await this.read(path, bytes, true);
    return { path, content: read.content, modifiedAt: read.modifiedAt, hiddenLines: read.hiddenLines, cut: read.size > bytes, read: Math.min(read.size, bytes) };
  }
  private async read(path: string, max: number, cut: boolean): Promise<{ content: string; modifiedAt: number; hiddenLines: number; size: number }> {
    const parts = this.parts(path);
    if (!/\.md$/i.test(path)) throw new MemoryReadError("invalid_path");
    try {
      await this.canonicalize();
      if (this.isPrivate(path)) throw new MemoryReadError("not_found");
      const before = await this.ancestors(parts);
      const candidate = join(this.root, ...parts);
      const file = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        // nlink: a hard link would let a public name read a private file's bytes.
        if (!stat.isFile() || stat.nlink !== 1) throw new MemoryReadError("invalid_path");
        if (!cut && stat.size > max) throw new MemoryReadError("limit");
        const after = await this.ancestors(parts);
        const current = await lstat(candidate);
        if (before.some((item, i) => item.dev !== after[i].dev || item.ino !== after[i].ino)
          || current.dev !== stat.dev || current.ino !== stat.ino || current.isSymbolicLink()) throw new MemoryReadError("invalid_path");
        // Checked again after open: the real path of what was opened, too.
        if (this.isPrivate(path)) throw new MemoryReadError("not_found");
        // A bounded read even if an agent grows the file after stat().
        const bytes = Buffer.alloc(max + 1);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        if (bytesRead > max && !cut) throw new MemoryReadError("limit");
        let lines = bytes.subarray(0, Math.min(bytesRead, max)).toString("utf8").split("\n");
        // A cut read drops its last, possibly partial, line.
        if (cut && bytesRead > max) lines = lines.slice(0, -1);
        const shown = lines.filter((line) => !isPrivateIndexLine(line));
        return { content: shown.join("\n"), modifiedAt: stat.mtimeMs, hiddenLines: lines.length - shown.length, size: stat.size };
      } finally { await file.close(); }
    } catch (error) {
      if (error instanceof MemoryReadError) throw error;
      throw new MemoryReadError(isEnoent(error) ? "not_found" : "unavailable");
    }
  }
  /**
   * Every public Markdown file under `dir` ("" for memory/ itself) with its
   * size and time, and every folder, bounded in entries, time and depth like
   * {@link tree} but wider (a count needs the whole folder; `depth` 0 lists
   * `dir` alone). Never reads a file. `dir` must be a real folder: a link, a
   * file or a private path reads as {@link MemoryReadError}.
   *
   * As strict as {@link file} about what it names: a file with a second hard
   * link is left out (it may be a private file's other name), each entry is
   * judged by where it really is after it was looked at, and a folder whose
   * chain of folders changed while it was being listed fails the scan, so a
   * folder swapped for a link into private/ cannot lend its listing.
   */
  async scan(dir = "", limits: { entries?: number; ms?: number; depth?: number } = {}): Promise<MemoryScan> {
    const files: MemoryScan["files"] = []; const dirs: string[] = []; let truncated = false;
    const max = limits.entries ?? 5000; const deadline = Date.now() + (limits.ms ?? 800); const maxDepth = limits.depth ?? 8;
    const base = dir ? this.parts(dir) : [];
    try {
      await this.canonicalize();
      if (dir && this.isPrivate(dir)) throw new MemoryReadError("not_found");
      const walk = async (relative: string, depth: number): Promise<void> => {
        if (files.length + dirs.length >= max || Date.now() > deadline) { truncated = true; return; }
        const chain = [...relative.split("/").filter(Boolean), "index.md"];
        let before: Awaited<ReturnType<typeof this.ancestors>>;
        let directory: Dirent[];
        try {
          before = await this.ancestors(chain);
          // Read entry by entry, never more than the scan may still take: a folder of a million entries is not listed whole.
          directory = [];
          const handle = await opendir(join(this.root, relative));
          for await (const item of handle) {
            // private/ by its spelled name is not even counted: the scan's limits must not tell it is there.
            if (!relative && item.name.toLowerCase() === PRIVATE_MEMORY_SUBDIR) continue;
            directory.push(item);
            if (files.length + dirs.length + directory.length > max || Date.now() > deadline) { truncated = true; break; }
          }
        } catch (error) {
          // A subfolder gone between its parent's listing and its own: left out, the answer partial.
          if (depth > 0 && isEnoent(error)) { truncated = true; return; }
          throw error;
        }
        const found: { files: MemoryScan["files"]; dirs: string[] } = { files: [], dirs: [] };
        // What was listed is judged whole (it is already bounded by the entry limit), so a listing that ran
        // out of time still yields what it saw.
        for (const item of directory) {
          if (files.length + dirs.length + found.files.length + found.dirs.length >= max) { truncated = true; break; }
          const path = relative ? `${relative}/${item.name}` : item.name;
          if (item.isSymbolicLink()) continue;
          if (item.isDirectory()) { if (!this.isPrivate(path)) found.dirs.push(path); continue; }
          if (!item.isFile() || !/\.md$/i.test(item.name)) continue;
          let stat;
          try { stat = await lstat(join(this.root, path)); } catch (error) { if (isEnoent(error)) continue; throw error; }
          // nlink: a second name for a private file's bytes. Judged after lstat, by where the entry really is.
          if (!stat.isFile() || stat.nlink !== 1 || this.isPrivate(path)) continue;
          found.files.push({ path, modifiedAt: stat.mtimeMs, bytes: stat.size });
        }
        const after = await this.ancestors(chain);
        if (before.some((item, i) => item.dev !== after[i].dev || item.ino !== after[i].ino)) throw new MemoryReadError("invalid_path");
        files.push(...found.files.sort((x, y) => x.path.localeCompare(y.path)));
        // Every subfolder listed is named, even when there is no time left to go into it.
        const subs = found.dirs.sort((x, y) => x.localeCompare(y));
        dirs.push(...subs);
        for (const sub of subs) {
          if (depth >= maxDepth) { if (limits.depth === undefined) truncated = true; continue; }
          if (files.length + dirs.length >= max || Date.now() > deadline) { truncated = true; return; }
          await walk(sub, depth + 1);
        }
      };
      await walk(base.join("/"), 0);
      return { files, dirs, truncated, missing: false };
    } catch (error) {
      if (isEnoent(error)) {
        if (!dir) return { files: [], dirs: [], truncated: false, missing: true };
        throw new MemoryReadError("not_found");
      }
      if (error instanceof MemoryReadError) throw error;
      throw new MemoryReadError("unavailable");
    }
  }
  async tree(): Promise<{ entries: MemoryEntry[]; truncated: boolean; missing: boolean }> {
    const entries: MemoryEntry[] = []; let truncated = false; const deadline = Date.now() + 500;
    try {
      await this.canonicalize();
      await this.ancestors(["index.md"]);
      const walk = async (relative: string, depth: number): Promise<void> => {
        if (depth > 8 || entries.length >= 1000 || Date.now() > deadline) { truncated = true; return; }
        await this.ancestors([...relative.split("/").filter(Boolean), "index.md"]);
        const directory = await readdir(join(this.root, relative), { withFileTypes: true });
        directory.sort((a, b) => a.name === "MEMORY.md" ? -1 : b.name === "MEMORY.md" ? 1 : a.name.localeCompare(b.name));
        for (const item of directory) {
          if (entries.length >= 1000 || Date.now() > deadline) { truncated = true; return; }
          const path = relative ? `${relative}/${item.name}` : item.name;
          if (item.isSymbolicLink() || this.isPrivate(path)) continue;
          if (item.isDirectory()) { entries.push({ path, kind: "directory" }); await walk(path, depth + 1); }
          else if (item.isFile() && /\.md$/i.test(item.name)) entries.push({ path, kind: "file" });
        }
      };
      await walk("", 0);
      return { entries, truncated, missing: false };
    } catch (error) {
      if (isEnoent(error)) return { entries: [], truncated: false, missing: true };
      if (error instanceof MemoryReadError) throw error;
      throw new MemoryReadError("unavailable");
    }
  }
  /** Literal, case-insensitive search over the public tree, bounded in bytes, time and hits. */
  async search(query: string) {
    if (!query.trim() || query.length > 200) throw new MemoryReadError("invalid_path");
    const tree = await this.tree(); const results: Array<{ path: string; line: number; text: string }> = [];
    const needle = query.toLocaleLowerCase(); const deadline = Date.now() + 500; let bytes = 0; let truncated = tree.truncated; let unreadable = 0;
    for (const entry of tree.entries) {
      if (entry.kind !== "file") continue;
      // Dated notes are not searched: a journal is free writing, the likeliest place for something private.
      if (isJournalMemoryPath(entry.path)) continue;
      if (bytes > 4 * 1024 * 1024 || Date.now() > deadline || results.length >= 100) { truncated = true; break; }
      try {
        const file = await this.file(entry.path); bytes += Buffer.byteLength(file.content);
        for (const [i, line] of file.content.split("\n").entries()) {
          const at = line.toLocaleLowerCase().indexOf(needle);
          if (at >= 0) results.push({ path: entry.path, line: i + 1, text: line.slice(Math.max(0, at - 80), at + 240) });
          if (results.length >= 100) { truncated = true; break; }
        }
      } catch { unreadable++; }
    }
    return { results, truncated, unreadable, missing: tree.missing };
  }
}
