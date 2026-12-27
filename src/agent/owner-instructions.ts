import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { dirname, join } from "node:path";
import { abs, foldPath, hasLookupPrefix, realResolve } from "./permission-paths.js";
import { CLAUDE_FOLDER } from "../permissions/policy-config.js";

/**
 * What the CLI reads into an owner's session as instructions, found on disk:
 * the instruction files themselves and every file they import with `@path`,
 * transitively. No group writes one (group-fs-policy.ts, the memory store,
 * the people registry): its words would reach the owner's prompt as the
 * owner's own.
 *
 * Measured on the bundled CLI (tests/cli-probe-loads.test.ts, docs/cli-contract.md):
 * - Instruction files: `CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules/**.md`
 *   in the session's directory and every one above it, at the start; the same
 *   in a folder below it once a file there is read (`node_modules` included,
 *   a folder reached through a link not).
 * - An import is `@` at the start of a line or after a space, up to the next
 *   space, a `#fragment` dropped; relative to the importing file's folder; any
 *   text file; four hops deep. One outside the session's directory, or through
 *   a link that leads out of it, was not loaded, but an approval kept in the
 *   owner's CLI config loads it.
 *
 * The set found is wider on purpose, since a deny that over-matches only
 * refuses more: `CLAUDE.local.md` too, `@` inside code, a token with its
 * trailing punctuation and without, imports outside the workspace, more hops.
 *
 * Built from the disk on every call, like the rest of the group path policy.
 * What cannot be read here cannot be read by the CLI either (the same user),
 * so an unreadable folder or file adds nothing; any other failure makes the
 * set untellable, and the caller fails closed. Not walked: `.git`, and
 * `node_modules` (too many files to read on every call: an instruction file
 * there is one an owner's install brought, since no group writes one).
 */
export interface OwnerInstructions {
  /** The instruction files there, as spelled. */
  files: string[];
  /** Absolute and normalized: what those import, there yet or not, but for folders. */
  imports: string[];
  /** Imports naming a folder that is there: replaced by a file, it would be loaded. */
  importedDirs: string[];
  /** The set cannot be told: fail closed. */
  unresolvable?: string;
}

const INSTRUCTION_NAMES = ["CLAUDE.md", "CLAUDE.local.md"];
const RULES_FOLDER = "rules";
const NOT_WALKED = [".git", "node_modules"].map(foldPath);
/** The CLI follows four; more only refuses more. */
const MAX_HOPS = 10;
/** Past this many files read for imports, the set is not told. Only an owner's instruction files can reach it. */
const MAX_READ_FILES = 2000;

const IMPORT_RE = /(?:^|\s)@((?:\\ |\S)+)/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"`*_]+$/;
/** What a folder or file the CLI cannot read either gives: nothing. */
const NOTHING_THERE = ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EACCES", "EPERM"];
const nothingThere = (err: unknown) => NOTHING_THERE.includes((err as NodeJS.ErrnoException).code ?? "");

/** The `@` targets written in `text`, as written. */
export function importTokens(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(IMPORT_RE)) {
    const token = match[1]!.replace(/\\ /g, " ").split("#")[0]!;
    for (const t of [token, token.replace(TRAILING_PUNCTUATION, "")]) if (t !== "" && t !== "~") out.add(t);
  }
  return [...out];
}

/** The text of a regular file; null when there is none to read there. */
function readText(path: string): string | null {
  let fd: number;
  try {
    // Non-blocking: a FIFO in place of a file would hang the open.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    if (nothingThere(err)) return null;
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (nothingThere(err)) return [];
    throw err;
  }
}

/** Is there an entry (a link included, dangling or not) at `path`? */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if (nothingThere(err)) return false;
    throw err;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (err) {
    if (nothingThere(err)) return false;
    throw err;
  }
}

/**
 * The instruction files the CLI would look up in `dir`, by name as it does
 * (on a case-insensitive disk that finds any case), so a folder that cannot be
 * listed but can be searched is still looked in.
 */
function instructionFilesAt(dir: string): string[] {
  const claude = join(dir, CLAUDE_FOLDER);
  const named = [...INSTRUCTION_NAMES.map((name) => join(dir, name)), ...INSTRUCTION_NAMES.map((name) => join(claude, name))];
  return [...named.filter(present), ...markdownBelow(join(claude, RULES_FOLDER))];
}

/** Every `.md` file in `dir` and below it; links to folders not followed. */
function markdownBelow(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const at = stack.pop()!;
    for (const e of entries(at)) {
      const path = join(at, e.name);
      if (e.isDirectory()) stack.push(path);
      else if (foldPath(e.name).endsWith(".md")) out.push(path);
    }
  }
  return out;
}

/** The workspace and every folder above it, as spelled and where it really lies. */
function workspaceAndAbove(workspaceDir: string): string[] {
  const starts = new Set([abs(workspaceDir, "/")]);
  const real = realResolve(workspaceDir, "/", true);
  if (real !== null) starts.add(real);
  const out = new Set<string>();
  for (const start of starts) for (let at = start; ; at = dirname(at)) {
    out.add(at);
    if (dirname(at) === at) break;
  }
  return [...out];
}

/** The folders below the workspace, `.git` and `node_modules` aside; links not followed. */
function foldersBelow(workspaceDir: string): string[] {
  const out: string[] = [];
  const stack = [workspaceDir];
  while (stack.length > 0) {
    const at = stack.pop()!;
    for (const e of entries(at)) {
      if (!e.isDirectory() || NOT_WALKED.includes(foldPath(e.name))) continue;
      const path = join(at, e.name);
      out.push(path);
      stack.push(path);
    }
  }
  return out;
}

/** {@link OwnerInstructions} for an owner's session run in `workspaceDir`, `~` being `home`. */
export function ownerInstructions(workspaceDir: string, home: string): OwnerInstructions {
  const files = new Set<string>();
  const imports = new Set<string>();
  const importedDirs = new Set<string>();
  const result = (unresolvable?: string): OwnerInstructions => ({ files: [...files], imports: [...imports], importedDirs: [...importedDirs], ...(unresolvable ? { unresolvable } : {}) });
  try {
    const above = workspaceAndAbove(workspaceDir);
    // An import naming the workspace or a folder above it would close all of it.
    const tooWide = new Set(above.map(foldPath));
    for (const dir of [...above, ...foldersBelow(workspaceDir)]) for (const file of instructionFilesAt(dir)) files.add(file);
    const read = new Set<string>();
    let frontier = [...files];
    for (let hop = 0; hop <= MAX_HOPS && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const file of frontier) {
        if (read.has(file)) continue;
        read.add(file);
        if (read.size > MAX_READ_FILES) return result(`the owner's instruction files import more than ${MAX_READ_FILES} files`);
        const text = readText(file);
        if (text === null) continue;
        for (const token of importTokens(text)) {
          const target = token.startsWith("~/") ? abs(token.slice(2), home) : abs(token, dirname(file));
          // `/.vol/…` is an instruction to the kernel, no place a deny can name.
          if (tooWide.has(foldPath(target)) || hasLookupPrefix(target)) continue;
          if (isDirectory(target)) {
            importedDirs.add(target);
            continue;
          }
          imports.add(target);
          next.push(target);
        }
      }
      frontier = next;
    }
  } catch (err) {
    return result(`the owner's instruction files cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  return result();
}

/** Is `path` (absolute) one of `found`'s files or imports? Compared as spelled and where each really lies, folded. */
export function isOwnerInstructionPath(path: string, found: OwnerInstructions): boolean {
  const both = (p: string) => {
    const real = realResolve(p, "/", true);
    return real === null ? [foldPath(p)] : [foldPath(p), foldPath(real)];
  };
  const target = new Set(both(path));
  return [...found.files, ...found.imports].some((file) => both(file).some((p) => target.has(p)));
}


/** Words for a write a group may not make because the file is read into the owner's session as instructions. Read by the model. */
export const OWNER_INSTRUCTION_WRITE_REFUSAL = "That file is read into the owner's own conversation as instructions (a CLAUDE.md imports it with @), so a group cannot write it.";

/** Why a group may not write `path` (absolute) as an instruction file or an import, or null. Untellable: refused. */
export function ownerInstructionWriteRefusal(path: string, workspaceDir: string, home: string): string | null {
  const found = ownerInstructions(workspaceDir, home);
  if (found.unresolvable) return `Not available on this turn: ${found.unresolvable}, so what a group may not write cannot be told.`;
  return isOwnerInstructionPath(path, found) ? OWNER_INSTRUCTION_WRITE_REFUSAL : null;
}
