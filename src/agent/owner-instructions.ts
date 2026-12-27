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
 * - An import is found in the Markdown as rendered: after a space, but also
 *   inside emphasis (`**@x.md**`), a quote (`>@x.md`), after inline HTML
 *   (`<br>@x.md`) or as a link's text (`[@x.md](…)`); not in code. Up to the
 *   next space, a `#fragment` dropped; relative to where the importing file
 *   really lies (a linked `CLAUDE.md` imports from its target's folder); any
 *   text file; four hops deep. One outside the session's directory, or through
 *   a link that leads out of it, was not loaded, but an approval kept in the
 *   owner's CLI config loads it.
 *
 * The set found is wider on purpose, since a deny that over-matches only
 * refuses more: `@` after any character and in code, each token cut at every
 * Markdown punctuation mark as well as whole, both the link's and the target's
 * folder, `CLAUDE.local.md`, imports outside the workspace, more hops.
 *
 * What cannot be read here cannot be read by the CLI either (the same user),
 * so an unreadable folder or file adds nothing; any other failure makes the
 * set untellable, and the caller fails closed. Not walked: `.git`, and folders
 * tools generate in bulk ({@link NOT_WALKED}: `node_modules`, Python virtual
 * environments and caches). An instruction file in one of those is one the
 * owner's install brought, since no group writes one anywhere; what it imports
 * is given up, for the cost of reading tens of thousands of folders.
 *
 * The cost is held two ways. At most {@link MAX_FOLDERS} folders are read, past
 * which the set is untellable (a group can make folders in bulk; failing closed
 * costs groups their tools, never the owner). And the policy's callers take
 * {@link ownerInstructionsNow}, kept for {@link MEMO_MS} per workspace and walked
 * once at a time (it is synchronous): a group
 * cannot change the set (it writes no instruction file and no import), so what
 * the memo can miss is the owner's own edit of the last few seconds, the
 * stated trade. A shell a group started earlier keeps the profile it began with
 * until it exits, the memo or not.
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
const FOLDED_INSTRUCTION_NAMES = INSTRUCTION_NAMES.map(foldPath);
const RULES_FOLDER = "rules";
/** Folders tools fill in bulk, not walked: see the header for what that gives up. */
const NOT_WALKED = [
  ".git", "node_modules", "bower_components", ".venv", "venv", "site-packages", "__pycache__",
  ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".gradle", ".next", ".turbo", ".parcel-cache", ".terraform",
].map(foldPath);
/** Folders read (listed) in one walk, past which the set is untellable. That walk takes about 70 ms on an M-series Mac, disk cache warm. */
export const MAX_FOLDERS = 5000;
/** The CLI follows four; more only refuses more. */
const MAX_HOPS = 10;
/** Past this many files read for imports, the set is not told. Only an owner's instruction files can reach it. */
const MAX_READ_FILES = 2000;
/** How long {@link ownerInstructionsNow} keeps a walk. */
export const MEMO_MS = 3000;

/** Characters that end a token in rendered Markdown, or may: each cut is a token too. */
const MARKDOWN_CUTS = /[*_~[\]()<>`'",;:!?{}|]/;
/** What `open(2)` can name: longer and the CLI cannot open it either. */
const PATH_MAX_BYTES = 1023;
const NAME_MAX_BYTES = 255;
/** What a folder or file the CLI cannot read either gives: nothing. */
const NOTHING_THERE = ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EACCES", "EPERM"];
const nothingThere = (err: unknown) => NOTHING_THERE.includes((err as NodeJS.ErrnoException).code ?? "");

const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"`*_~]+$/;
const TOKEN = /(?:\\ |\S)+/y;

/** The `@` targets written in `text`: after any character, up to the next space, whole and cut at each Markdown mark. */
export function importTokens(text: string): string[] {
  const out = new Set<string>();
  // Every `@`, one inside another's token too (`a@b@c.md`).
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    TOKEN.lastIndex = at + 1;
    const raw = TOKEN.exec(text)?.[0];
    if (raw === undefined) continue;
    const token = raw.replace(/\\ /g, " ").split("#")[0]!;
    const candidates = [token, token.replace(TRAILING_PUNCTUATION, "")];
    for (let i = 0; i < token.length; i++) if (MARKDOWN_CUTS.test(token[i]!)) candidates.push(token.slice(0, i));
    for (const t of candidates) if (t !== "" && t !== "~" && !t.startsWith("@")) out.add(t);
  }
  return [...out];
}

/** Can `path` be opened at all? */
const nameable = (path: string) => Buffer.byteLength(path) <= PATH_MAX_BYTES && path.split("/").every((part) => Buffer.byteLength(part) <= NAME_MAX_BYTES);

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

class TooManyFolders extends Error {}

/** One walk's folder budget. */
class Walk {
  private read = 0;
  /** `dir`'s entries; null when it cannot be listed (nothing there, or not ours to list). */
  list(dir: string): Dirent[] | null {
    if (++this.read > MAX_FOLDERS) throw new TooManyFolders();
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (nothingThere(err)) return null;
      throw err;
    }
  }

  /** Every `.md` file in `dir` and below it; links to folders not followed. */
  markdownBelow(dir: string): string[] {
    const out: string[] = [];
    const stack = [dir];
    while (stack.length > 0) {
      const at = stack.pop()!;
      for (const e of this.list(at) ?? []) {
        const path = join(at, e.name);
        if (e.isDirectory()) stack.push(path);
        else if (foldPath(e.name).endsWith(".md")) out.push(path);
      }
    }
    return out;
  }

  /** The instruction files in a `.claude` folder: by name, and its rules. */
  inClaudeFolder(claude: string): string[] {
    return [...INSTRUCTION_NAMES.map((name) => join(claude, name)).filter(present), ...this.markdownBelow(join(claude, RULES_FOLDER))];
  }

  /**
   * The instruction files the CLI would look up in `dir`, by name as it does
   * (on a case-insensitive disk that finds any case): for the folders above the
   * workspace, and one below it that cannot be listed but can be searched.
   */
  lookedUpAt(dir: string): string[] {
    return [...INSTRUCTION_NAMES.map((name) => join(dir, name)).filter(present), ...this.inClaudeFolder(join(dir, CLAUDE_FOLDER))];
  }

  /** The instruction files in the workspace's folders, read off each folder's listing; links to folders not followed. */
  below(workspaceDir: string): string[] {
    const out: string[] = [];
    const stack = [workspaceDir];
    while (stack.length > 0) {
      const at = stack.pop()!;
      const list = this.list(at);
      if (list === null) {
        if (at !== workspaceDir) out.push(...this.lookedUpAt(at));
        continue;
      }
      for (const e of list) {
        const name = foldPath(e.name);
        const path = join(at, e.name);
        if (at !== workspaceDir && FOLDED_INSTRUCTION_NAMES.includes(name) && !e.isDirectory()) out.push(path);
        // The workspace's own `.claude` is looked up with the folders above.
        if (name === CLAUDE_FOLDER && at !== workspaceDir && (e.isDirectory() || e.isSymbolicLink())) out.push(...this.inClaudeFolder(path));
        if (e.isDirectory() && !NOT_WALKED.includes(name)) stack.push(path);
      }
    }
    return out;
  }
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

/** {@link OwnerInstructions} for an owner's session run in `workspaceDir`, `~` being `home`, walked now. */
export function ownerInstructions(workspaceDir: string, home: string): OwnerInstructions {
  const files = new Set<string>();
  const imports = new Set<string>();
  const importedDirs = new Set<string>();
  const result = (unresolvable?: string): OwnerInstructions => ({ files: [...files], imports: [...imports], importedDirs: [...importedDirs], ...(unresolvable ? { unresolvable } : {}) });
  try {
    const walk = new Walk();
    const above = workspaceAndAbove(workspaceDir);
    // An import naming the workspace or a folder above it would close all of it.
    const tooWide = new Set(above.map(foldPath));
    for (const dir of above) for (const file of walk.lookedUpAt(dir)) files.add(file);
    for (const file of walk.below(workspaceDir)) files.add(file);
    // By where each really lies: one file under two spellings of a linked workspace is read once.
    const read = new Set<string>();
    let frontier = [...files];
    for (let hop = 0; hop <= MAX_HOPS && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const file of frontier) {
        const real = realResolve(file, "/", true);
        const key = real ?? file;
        if (read.has(key)) continue;
        read.add(key);
        if (read.size > MAX_READ_FILES) return result(`the owner's instruction files import more than ${MAX_READ_FILES} files`);
        const text = readText(file);
        if (text === null) continue;
        // The CLI resolves from where the file really lies; from the link's folder too, which only refuses more.
        const bases = [...new Set([dirname(file), ...(real === null ? [] : [dirname(real)])])];
        for (const token of importTokens(text)) {
          for (const base of bases) {
            const target = token.startsWith("~/") ? abs(token.slice(2), home) : abs(token, base);
            // `/.vol/…` is an instruction to the kernel, and an unnameable path opens nothing: no place a deny can name.
            if (tooWide.has(foldPath(target)) || hasLookupPrefix(target) || !nameable(target)) continue;
            if (isDirectory(target)) {
              importedDirs.add(target);
              continue;
            }
            if (!imports.has(target)) next.push(target);
            imports.add(target);
          }
        }
      }
      frontier = next;
    }
  } catch (err) {
    if (err instanceof TooManyFolders) return result(`the workspace has more than ${MAX_FOLDERS} folders to look through for the owner's instruction files`);
    return result(`the owner's instruction files cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  return result();
}

const memo = new Map<string, { at: number; found: OwnerInstructions }>();

/** {@link ownerInstructions}, kept for {@link MEMO_MS} per workspace and home (the header says why that is safe). */
export function ownerInstructionsNow(workspaceDir: string, home: string, now = Date.now()): OwnerInstructions {
  const key = `${workspaceDir}\0${home}`;
  const kept = memo.get(key);
  if (kept && now - kept.at < MEMO_MS && now >= kept.at) return kept.found;
  const found = ownerInstructions(workspaceDir, home);
  memo.set(key, { at: now, found });
  return found;
}

/** Forget every kept walk: for a test that changes instruction files between calls. */
export function forgetOwnerInstructions(): void {
  memo.clear();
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
  const found = ownerInstructionsNow(workspaceDir, home);
  if (found.unresolvable) return `Not available on this turn: ${found.unresolvable}, so what a group may not write cannot be told.`;
  return isOwnerInstructionPath(path, found) ? OWNER_INSTRUCTION_WRITE_REFUSAL : null;
}
