import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { abs, foldPath, hasLookupPrefix, realResolve } from "./permission-paths.js";
import { CLAUDE_FOLDER, CLI_INSTRUCTION_FILES } from "../permissions/policy-config.js";
import { log } from "../logger.js";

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
 * No group can add to the set: none writes an instruction file anywhere (the
 * shell and the file tools by name, writeDenyAnywhere and the `.claude` folder
 * deny; the memory store by name, folded as the disk folds it; a people record
 * never takes a name the disk serves as one), nor a file already imported. A
 * folder a group made can hold one only by the owner's hand, so every folder is
 * still walked; there is no tree of a group's own to set apart (a sandboxed
 * group writes the shared workspace).
 *
 * The cost, which a group can raise by making folders or files in bulk, is
 * held so that it costs freshness, not tools. The policy's callers take
 * {@link ownerInstructionsNow}, kept for {@link MEMO_MS} per workspace; the
 * daemon takes the first at start, before any group turn. A walk runs
 * synchronously up to {@link MAX_FOLDERS} folders and {@link MAX_ENTRIES}
 * entries, read a batch at a time (about 60 ms warm on an M-series Mac; the
 * first after the disk cache was emptied, several times that). Past either the
 * workspace is walked in the background, one folder listing at a time off the
 * event loop, one walk at a time, the next starting {@link MEMO_MS} after the
 * last ended; the set last found stands meanwhile. Only before the first
 * background walk of a run ends is the set untellable, and it stays so past
 * {@link MAX_FOLDERS_IN_BACKGROUND} folders or {@link MAX_BACKGROUND_MS} (a
 * walk kept from ending would keep a stale set standing).
 *
 * Between walks, every call reads the imports of the instruction files the
 * last walk found again, transitively ({@link withImportsNow}): a group can
 * read a `CLAUDE.md` and would see an import the moment it is added, before
 * any walk. That pass lists no folder; it stats each file it reads and reads
 * again only one that changed (about 0.13 ms for 5 instruction files and 60
 * imports, against about 6 ms to read them all).
 *
 * The synchronous walk and every call stay synchronous: the shell profile, the
 * file tools' guard, the memory store and the attachment checks all build the
 * policy where they stand, and could not wait for a walk.
 *
 * The stated trade: an import the owner adds to an instruction file already
 * found counts at the next call. A new instruction file (a `CLAUDE.md` in
 * another folder) counts after up to {@link MEMO_MS}, or in a large workspace
 * after one background walk more (about 2 s for 50,000 folders), and so does an
 * import the owner removed, which only refuses more meanwhile. A shell a group
 * started earlier keeps the profile it began with until it exits.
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
  /** Why, for the owner's notice. */
  cause?: UntellableCause;
}

/** Where a walk listed most: the folders right under the workspace, with what was listed in each (folders and files). */
export interface Largest { path: string; count: number }

/** Why the set cannot be told. `walking`: the walk outgrew one synchronous pass and goes on in the background, none finished yet. */
type UntellableCause =
  | { kind: "walking" }
  | { kind: "folders"; limit: number; largest: Largest[] }
  | { kind: "slow"; seconds: number; largest: Largest[] }
  | { kind: "imports"; limit: number }
  | { kind: "unreadable"; code: string };
/** A cause that lasts until the owner acts: told to the owner. */
export type LastingCause = Exclude<UntellableCause, { kind: "walking" }>;

const INSTRUCTION_NAMES = ["CLAUDE.md", "CLAUDE.local.md"];
const FOLDED_INSTRUCTION_NAMES = INSTRUCTION_NAMES.map(foldPath);
const RULES_FOLDER = "rules";
/** Folders tools fill in bulk, not walked: see the header for what that gives up. */
const NOT_WALKED = [
  ".git", "node_modules", "bower_components", ".venv", "venv", "site-packages", "__pycache__",
  ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".gradle", ".next", ".turbo", ".parcel-cache", ".terraform",
].map(foldPath);
/** Folders listed in one synchronous walk; past it the workspace is walked in the background. See the header for its cost. */
export const MAX_FOLDERS = 4000;
/** Entries (files and folders) read in one synchronous walk, past which the same: one folder can hold a million files. */
export const MAX_ENTRIES = 50_000;
/** Folders listed in one background walk, past which the set is untellable. */
const MAX_FOLDERS_IN_BACKGROUND = 1_000_000;
/** How long one background walk may take, past which the same: a walk that never ends would keep a stale set standing. */
export const MAX_BACKGROUND_MS = 120_000;
/** The CLI follows four; more only refuses more. */
const MAX_HOPS = 10;
/** Past this many files read for imports, the set is not told. Only an owner's instruction files can reach it. */
const MAX_READ_FILES = 2000;
/** How long {@link ownerInstructionsNow} keeps a walk. */
export const MEMO_MS = 10_000;

/** Characters that end a token in rendered Markdown, or may: each cut is a token too. */
const MARKDOWN_CUTS = /[*_~[\]()<>`'",;:!?{}|\\]/;
/** What `open(2)` can name: longer and the CLI cannot open it either. */
const PATH_MAX_BYTES = 1023;
const NAME_MAX_BYTES = 255;
/** What a folder or file the CLI cannot read either gives: nothing. */
const NOTHING_THERE = ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EACCES", "EPERM"];
const nothingThere = (err: unknown) => NOTHING_THERE.includes((err as NodeJS.ErrnoException).code ?? "");

const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"`*_~\\]+$/;
const TOKEN = /(?:\\ |\S)+/y;

/** The `@` targets written in `text`: after any character, up to the next space, whole and cut at each Markdown mark. */
export function importTokens(text: string): string[] {
  const out = new Set<string>();
  // Every `@`, one inside another's token too (`a@b@c.md`).
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    TOKEN.lastIndex = at + 1;
    const raw = TOKEN.exec(text)?.[0];
    if (raw === undefined) continue;
    // The CLI cuts at the first backslash; an escaped space is kept whole too, which only refuses more.
    const spelled = raw.split("#")[0]!;
    const token = spelled.replace(/\\ /g, " ");
    const candidates = [token, token.replace(TRAILING_PUNCTUATION, ""), spelled.replace(TRAILING_PUNCTUATION, "")];
    for (const whole of [token, spelled]) for (let i = 0; i < whole.length; i++) if (MARKDOWN_CUTS.test(whole[i]!)) candidates.push(whole.slice(0, i));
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
class TooSlow extends Error {}

/** A folder's entries; null when it cannot be listed (nothing there, or not ours to list). */
type Listing = Dirent[] | null;
/**
 * A walk yields each folder it needs listed and is handed the listing back, so
 * one walk runs synchronously ({@link driveSync}) or in the background
 * ({@link driveAsync}).
 */
type Steps<T> = Generator<string, T, Listing>;

/** What one walk may list before it stops, and where it listed most. */
class Budget {
  folders = 0;
  entries = 0;
  private readonly sizes = new Map<string, number>();
  constructor(
    private readonly workspaceDir: string,
    private readonly limits: { folders: number; entries: number; until: number },
  ) {}

  folder(): void {
    if (++this.folders > this.limits.folders) throw new TooManyFolders();
    if (Date.now() > this.limits.until) throw new TooSlow();
  }

  /** `count` more entries read in `dir`. */
  read(dir: string, count: number): void {
    this.entries += count;
    const rel = dir.startsWith(`${this.workspaceDir}/`) ? dir.slice(this.workspaceDir.length + 1).split("/")[0]! : null;
    if (rel !== null) this.sizes.set(rel, (this.sizes.get(rel) ?? 0) + count);
    if (this.entries > this.limits.entries) throw new TooManyFolders();
  }

  largest(): Largest[] {
    return [...this.sizes].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => ({ path: join(this.workspaceDir, name), count }));
  }
}

/** Every `.md` file in `dir` and below it; links to folders not followed. */
function* markdownBelow(dir: string): Steps<string[]> {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const at = stack.pop()!;
    for (const e of (yield at) ?? []) {
      const path = join(at, e.name);
      if (e.isDirectory()) stack.push(path);
      else if (foldPath(e.name).endsWith(".md")) out.push(path);
    }
  }
  return out;
}

/** The instruction files in a `.claude` folder: by name, and its rules. */
function* inClaudeFolder(claude: string): Steps<string[]> {
  return [...INSTRUCTION_NAMES.map((name) => join(claude, name)).filter(present), ...(yield* markdownBelow(join(claude, RULES_FOLDER)))];
}

/**
 * The instruction files the CLI would look up in `dir`, by name as it does
 * (on a case-insensitive disk that finds any case): for the folders above the
 * workspace, and one below it that cannot be listed but can be searched.
 */
function* lookedUpAt(dir: string): Steps<string[]> {
  return [...INSTRUCTION_NAMES.map((name) => join(dir, name)).filter(present), ...(yield* inClaudeFolder(join(dir, CLAUDE_FOLDER)))];
}

/** The instruction files in the workspace's folders, read off each folder's listing; links to folders not followed. */
function* below(workspaceDir: string): Steps<string[]> {
  const out: string[] = [];
  const stack = [workspaceDir];
  while (stack.length > 0) {
    const at = stack.pop()!;
    const list = yield at;
    if (list === null) {
      if (at !== workspaceDir) out.push(...yield* lookedUpAt(at));
      continue;
    }
    for (const e of list) {
      // Most entries are files no instruction name folds from, told so without folding: in a folder of a million files that is the cost.
      if (e.isFile() && plainNonInstruction(e.name)) continue;
      const name = foldPath(e.name);
      const path = join(at, e.name);
      if (at !== workspaceDir && FOLDED_INSTRUCTION_NAMES.includes(name) && !e.isDirectory()) out.push(path);
      // The workspace's own `.claude` is looked up with the folders above.
      if (name === CLAUDE_FOLDER && at !== workspaceDir && (e.isDirectory() || e.isSymbolicLink())) out.push(...yield* inClaudeFolder(path));
      if (e.isDirectory() && !NOT_WALKED.includes(name)) stack.push(path);
    }
  }
  return out;
}

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const SHORTEST_INSTRUCTION_NAME = Math.min(...INSTRUCTION_NAMES.map((name) => name.length));
/** An ASCII name folds to itself lowercased, so one too short or not ending in `.md` is no instruction file's. */
const plainNonInstruction = (name: string): boolean =>
  PRINTABLE_ASCII.test(name) && (name.length < SHORTEST_INSTRUCTION_NAME || !name.toLowerCase().endsWith(".md"));

/** Every instruction file: looked up in the workspace and the folders above it, and read off the listings below it. */
function* instructionFiles(workspaceDir: string): Steps<string[]> {
  const files: string[] = [];
  for (const dir of workspaceAndAbove(workspaceDir)) files.push(...yield* lookedUpAt(dir));
  files.push(...yield* below(workspaceDir));
  return files;
}

const listed = (err: unknown): Listing => {
  if (nothingThere(err)) return null;
  throw err;
};

/** `dir`'s entries, read a batch at a time, so a folder of a million files stops at the budget rather than after it was read whole. */
function listSync(dir: string, budget: Budget): Listing {
  let handle;
  try {
    handle = opendirSync(dir, { bufferSize: 256 });
  } catch (err) {
    return listed(err);
  }
  try {
    const out: Dirent[] = [];
    for (let e = handle.readSync(); e !== null; e = handle.readSync()) {
      out.push(e);
      if (out.length % 256 === 0) budget.read(dir, 256);
    }
    budget.read(dir, out.length % 256);
    return out;
  } catch (err) {
    if (err instanceof TooManyFolders) throw err;
    return listed(err);
  } finally {
    handle.closeSync();
  }
}

function driveSync<T>(steps: Steps<T>, budget: Budget): T {
  for (let step = steps.next(); ; ) {
    if (step.done) return step.value;
    budget.folder();
    step = steps.next(listSync(step.value, budget));
  }
}

/** `dir`'s entries, a batch at a time off the event loop: a folder of a million files never holds the loop for long. */
async function listAsync(dir: string, budget: Budget): Promise<Listing> {
  let handle;
  try {
    handle = await opendir(dir, { bufferSize: 256 });
  } catch (err) {
    return listed(err);
  }
  try {
    const out: Dirent[] = [];
    for (let e = await handle.read(); e !== null; e = await handle.read()) out.push(e);
    budget.read(dir, out.length);
    return out;
  } catch (err) {
    return listed(err);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** One folder at a time, each listed off the event loop. */
async function driveAsync<T>(steps: Steps<T>, budget: Budget): Promise<T> {
  for (let step = steps.next(); ; ) {
    if (step.done) return step.value;
    budget.folder();
    step = steps.next(await listAsync(step.value, budget));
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

/** What one file imports, as read when it had signature `sig`. */
interface FileImports {
  sig: string;
  real: string | null;
  /** Files, followed in turn. */
  targets: string[];
  dirs: string[];
}
/** By path as spelled: `was` read from, `now` filled with what this pass read, so a file read no more is forgotten. */
interface ImportCache { was: Map<string, FileImports>; now: Map<string, FileImports> }

/**
 * Which file is at `path`, and as written when: any write changes the ctime,
 * which no call can set back; a save by rename changes the inode. Taken before
 * the file is read, so a write after it shows at the next look.
 */
function signature(path: string): string {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (err) {
    if (nothingThere(err)) return `none:${(err as NodeJS.ErrnoException).code}`;
    throw err;
  }
}

/** What `file` (really at `real`) imports, read now. */
function importsIn(file: string, real: string | null, home: string, tooWide: () => Set<string>): Pick<FileImports, "targets" | "dirs"> {
  const targets: string[] = [];
  const dirs: string[] = [];
  const text = readText(file);
  if (text === null) return { targets, dirs };
  // The CLI resolves from where the file really lies; from the link's folder too, which only refuses more.
  const bases = [...new Set([dirname(file), ...(real === null ? [] : [dirname(real)])])];
  for (const token of importTokens(text)) {
    for (const base of bases) {
      const target = token.startsWith("~/") ? abs(token.slice(2), home) : abs(token, base);
      // `/.vol/…` is an instruction to the kernel, and an unnameable path opens nothing: no place a deny can name.
      if (tooWide().has(foldPath(target)) || hasLookupPrefix(target) || !nameable(target)) continue;
      (isDirectory(target) ? dirs : targets).push(target);
    }
  }
  return { targets, dirs };
}

/**
 * {@link OwnerInstructions} from the instruction files found, `~` being `home`:
 * what they import, read now. With `cache`, a file whose {@link signature} is
 * the one it was read at is not read again, nor its imports resolved again.
 */
function withImports(found: string[], workspaceDir: string, home: string, cache?: ImportCache): OwnerInstructions {
  const files = new Set(found);
  const imports = new Set<string>();
  const importedDirs = new Set<string>();
  const result = (cause?: UntellableCause): OwnerInstructions => ({ files: [...files], imports: [...imports], importedDirs: [...importedDirs], ...(cause ? untellable(cause) : {}) });
  try {
    // An import naming the workspace or a folder above it would close all of it. Found when a file is read: a pass that reads none costs no realpath.
    let wide: Set<string> | undefined;
    const tooWide = () => wide ??= new Set(workspaceAndAbove(workspaceDir).map(foldPath));
    // By where each really lies: one file under two spellings of a linked workspace is read once.
    const read = new Set<string>();
    let frontier = [...files];
    for (let hop = 0; hop <= MAX_HOPS && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const file of frontier) {
        const sig = cache ? signature(file) : "";
        const kept = cache?.was.get(file);
        const same = kept?.sig === sig ? kept : undefined;
        const real = same ? same.real : realResolve(file, "/", true);
        const key = real ?? file;
        if (read.has(key)) continue;
        read.add(key);
        if (read.size > MAX_READ_FILES) return result({ kind: "imports", limit: MAX_READ_FILES });
        const got = same ?? { sig, real, ...importsIn(file, real, home, tooWide) };
        cache?.now.set(file, got);
        for (const dir of got.dirs) importedDirs.add(dir);
        for (const target of got.targets) {
          if (!imports.has(target)) next.push(target);
          imports.add(target);
        }
      }
      frontier = next;
    }
  } catch (err) {
    return result(unreadable(err));
  }
  return result();
}

const unreadable = (err: unknown): UntellableCause => ({ kind: "unreadable", code: (err as NodeJS.ErrnoException).code ?? String(err) });

/** The words the model and the log get for a cause. Not translated. */
function untellable(cause: UntellableCause): Pick<OwnerInstructions, "unresolvable" | "cause"> {
  const words = {
    walking: () => `the workspace has more than ${MAX_FOLDERS} folders or ${MAX_ENTRIES} entries, and the look through them for the owner's instruction files has not finished yet`,
    folders: () => `the workspace has more than ${MAX_FOLDERS_IN_BACKGROUND} folders to look through for the owner's instruction files`,
    slow: () => `the look through the workspace for the owner's instruction files took longer than ${MAX_BACKGROUND_MS / 1000} s`,
    imports: () => `the owner's instruction files import more than ${MAX_READ_FILES} files`,
    unreadable: () => `the owner's instruction files cannot be read (${(cause as { code: string }).code})`,
  }[cause.kind];
  return { unresolvable: words(), cause };
}

const nothingFound = (cause: UntellableCause): OwnerInstructions => ({ files: [], imports: [], importedDirs: [], ...untellable(cause) });

/** {@link OwnerInstructions} for an owner's session run in `workspaceDir`, `~` being `home`, walked now, in at most {@link MAX_FOLDERS} folders and {@link MAX_ENTRIES} entries. */
export function ownerInstructions(workspaceDir: string, home: string): OwnerInstructions {
  try {
    const budget = new Budget(workspaceDir, { folders: MAX_FOLDERS, entries: MAX_ENTRIES, until: Infinity });
    return withImports(driveSync(instructionFiles(workspaceDir), budget), workspaceDir, home);
  } catch (err) {
    return nothingFound(err instanceof TooManyFolders ? { kind: "walking" } : unreadable(err));
  }
}

/** The same, walked in the background, in at most {@link MAX_FOLDERS_IN_BACKGROUND} folders and {@link MAX_BACKGROUND_MS}; `large` when past what a synchronous walk may read. */
async function ownerInstructionsInBackground(workspaceDir: string, home: string): Promise<{ found: OwnerInstructions; large: boolean }> {
  const budget = new Budget(workspaceDir, { folders: MAX_FOLDERS_IN_BACKGROUND, entries: Infinity, until: Date.now() + MAX_BACKGROUND_MS });
  try {
    const files = await driveAsync(instructionFiles(workspaceDir), budget);
    // Small again (folders or files removed): walked synchronously from the next call.
    return { found: withImports(files, workspaceDir, home), large: budget.folders > MAX_FOLDERS || budget.entries > MAX_ENTRIES };
  } catch (err) {
    if (err instanceof TooManyFolders) return { found: nothingFound({ kind: "folders", limit: MAX_FOLDERS_IN_BACKGROUND, largest: budget.largest() }), large: true };
    if (err instanceof TooSlow) return { found: nothingFound({ kind: "slow", seconds: MAX_BACKGROUND_MS / 1000, largest: budget.largest() }), large: true };
    // Never the files found so far as if they were all: an error midway is untellable.
    return { found: nothingFound(unreadable(err)), large: true };
  }
}

interface Kept {
  /** When the walk that found it started; for a background walk, when it ended. */
  at: number;
  found: OwnerInstructions;
  /** The workspace outgrew a synchronous walk: refreshed in the background. */
  large: boolean;
  walking?: Promise<void>;
}
const memo = new Map<string, Kept>();

/**
 * {@link ownerInstructions}, kept for {@link MEMO_MS} per workspace and home
 * (the header says why that is safe). A workspace past {@link MAX_FOLDERS}
 * is walked in the background instead, one walk at a time, and the last set
 * found stands while the next is walked. Either way, what its instruction
 * files import is read again at each call.
 */
export function ownerInstructionsNow(workspaceDir: string, home: string, now = Date.now()): OwnerInstructions {
  const key = `${workspaceDir}\0${home}`;
  const kept = memo.get(key);
  if (kept && now >= kept.at && now - kept.at < MEMO_MS) return withImportsNow(key, kept, workspaceDir, home);
  if (kept?.large) {
    walkInBackground(key, kept, workspaceDir, home);
    return withImportsNow(key, kept, workspaceDir, home);
  }
  const found = ownerInstructions(workspaceDir, home);
  if (found.cause?.kind !== "walking") return keep(key, { at: now, found, large: false }, workspaceDir);
  // Too large to walk here: the set last found stands while the background walk runs.
  const large: Kept = { at: kept?.at ?? now, found: kept && !kept.found.cause ? kept.found : found, large: true };
  memo.set(key, large);
  walkInBackground(key, large, workspaceDir, home);
  return withImportsNow(key, large, workspaceDir, home);
}

/** Per workspace and home: what each file read for imports gave, for {@link withImportsNow}. */
const importCaches = new Map<string, Map<string, FileImports>>();

/**
 * A kept set with what its instruction files import read again now: an import
 * the owner adds to a file already found counts at once, and only a new
 * instruction file waits for a walk. Never fewer than was found since the last
 * walk, which it keeps: an import removed, or a file that cannot be read now,
 * is dropped by the next walk, as the CLI's own reading decides then. A read
 * that fails otherwise is untellable, and the set kept stays as it was.
 *
 * On every call that asks what a group may not write, so it is one stat per
 * file a pass reads (those files and what they import, at most
 * {@link MAX_READ_FILES}), and a read only of a file that changed. Never a walk:
 * a new instruction file waits for one.
 */
function withImportsNow(key: string, kept: Kept, workspaceDir: string, home: string): OwnerInstructions {
  const found = kept.found;
  if (found.unresolvable) return found;
  const cache: ImportCache = { was: importCaches.get(key) ?? new Map(), now: new Map() };
  const now = withImports(found.files, workspaceDir, home, cache);
  importCaches.set(key, cache.now);
  if (now.cause) {
    tellOnce(now.cause as LastingCause, now.unresolvable!, workspaceDir);
    return now;
  }
  const imports = new Set([...found.imports, ...now.imports]);
  const importedDirs = new Set([...found.importedDirs, ...now.importedDirs]);
  if (imports.size > found.imports.length || importedDirs.size > found.importedDirs.length) {
    kept.found = { files: found.files, imports: [...imports], importedDirs: [...importedDirs] };
  }
  return kept.found;
}

function walkInBackground(key: string, kept: Kept, workspaceDir: string, home: string): void {
  if (kept.walking) return;
  kept.walking = ownerInstructionsInBackground(workspaceDir, home).then(({ found, large }) => {
    // Forgotten meanwhile (a test): not brought back.
    if (memo.get(key) !== kept) return;
    // Dated when it ended, so that the next one starts MEMO_MS later: walks of a huge workspace do not run back to back.
    keep(key, { at: Date.now(), found, large }, workspaceDir);
  }).catch((err: unknown) => {
    log.warn({ err }, "The background look for the owner's instruction files failed");
    if (memo.get(key) === kept) delete kept.walking;
  });
}

function keep(key: string, kept: Kept, workspaceDir: string): OwnerInstructions {
  memo.set(key, kept);
  const cause = kept.found.cause;
  if (cause && cause.kind !== "walking") tellOnce(cause, kept.found.unresolvable!, workspaceDir);
  return kept.found;
}

/** Every background walk in flight has ended: for a test. */
export async function ownerInstructionsWalked(): Promise<void> {
  await Promise.all([...memo.values()].flatMap((kept) => kept.walking ? [kept.walking] : []));
}

/** Forget every kept walk, and which causes were told: for a test that changes instruction files between calls. */
export function forgetOwnerInstructions(): void {
  memo.clear();
  importCaches.clear();
  told.clear();
}

/** Who is told that the set cannot be told, once per cause per process: the daemon tells the owner (group-tools-notice.ts). */
let listener: ((cause: LastingCause, workspaceDir: string) => Promise<boolean>) | null = null;
const told = new Set<string>();

/** `hear` resolves false when the owner could not be told: told again at the next walk that finds the same cause. */
export function onOwnerInstructionsUntellable(hear: (cause: LastingCause, workspaceDir: string) => Promise<boolean>): void {
  listener = hear;
}

function tellOnce(cause: LastingCause, words: string, workspaceDir: string): void {
  const id = cause.kind === "unreadable" ? `${cause.kind}:${cause.code}` : cause.kind;
  if (told.has(id)) return;
  told.add(id);
  log.warn({ cause, workspaceDir }, `Groups have no shell and no file tools: ${words}`);
  void listener?.(cause, workspaceDir).then((sent) => {
    if (!sent) told.delete(id);
  });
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

const FOLDED_CLI_INSTRUCTION_FILES = CLI_INSTRUCTION_FILES.map(foldPath);
/** Is `name` one the CLI loads as an instruction file from a folder, in any case? No group writes one anywhere. */
export const isInstructionFileName = (name: string): boolean => FOLDED_CLI_INSTRUCTION_FILES.includes(foldPath(name));

/** Words for a group's write of a file so named. Read by the model. */
export const INSTRUCTION_NAME_REFUSAL = `A group cannot write a file named ${CLI_INSTRUCTION_FILES.join(", ")} (in any case), anywhere: the CLI reads one into the owner's own conversation as instructions. Pick another name.`;

/** Words for a write a group may not make because the file is read into the owner's session as instructions. Read by the model. */
export const OWNER_INSTRUCTION_WRITE_REFUSAL = "That file is read into the owner's own conversation as instructions (a CLAUDE.md imports it with @), so a group cannot write it.";

/** Why a group may not write `path` (absolute) as an instruction file or an import, or null. Untellable: refused. */
export function ownerInstructionWriteRefusal(path: string, workspaceDir: string, home: string): string | null {
  const found = ownerInstructionsNow(workspaceDir, home);
  if (found.unresolvable) return `Not available on this turn: ${found.unresolvable}, so what a group may not write cannot be told.`;
  return isOwnerInstructionPath(path, found) ? OWNER_INSTRUCTION_WRITE_REFUSAL : null;
}
