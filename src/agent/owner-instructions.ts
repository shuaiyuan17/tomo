import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { abs, foldPath, hasLookupPrefix, realResolve } from "./permission-paths.js";
import { CLAUDE_FOLDER, CLI_INSTRUCTION_FILES } from "../permissions/policy-config.js";
import { formatNumber, ownerT, type OwnerText } from "../i18n/index.js";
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
 * deny; the memory store by name; a people record is never so named), nor a
 * file already imported. A folder a group made can hold one only by the owner's
 * hand, so every folder is still walked; there is no tree of a group's own to
 * set apart (a sandboxed group writes the shared workspace).
 *
 * The cost, which a group can raise by making folders in bulk, is held so that
 * it costs freshness, not tools. The policy's callers take
 * {@link ownerInstructionsNow}, kept for {@link MEMO_MS} per workspace. A walk
 * runs synchronously up to {@link MAX_FOLDERS} folders (about 60 ms warm on an
 * M-series Mac; the first after the disk cache was emptied, several times
 * that). Past it the workspace is walked in the background, one folder listing
 * at a time off the event loop, one walk at a time, the next starting
 * {@link MEMO_MS} after the last ended; the set last found stands meanwhile.
 * Only before the first background walk of a run ends is the set untellable,
 * and only past {@link MAX_FOLDERS_IN_BACKGROUND} folders does it stay so.
 *
 * The stated trade: an edit of the owner's counts after up to {@link MEMO_MS},
 * or in a large workspace after one background walk more (about 2 s for 50,000
 * folders). A shell a group started earlier keeps the profile it began with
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
  /** Why, for the owner's notice. */
  cause?: UntellableCause;
}

/** Why the set cannot be told. `walking`: the walk outgrew one synchronous pass and goes on in the background, none finished yet. */
export type UntellableCause =
  | { kind: "walking" }
  | { kind: "folders"; limit: number }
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
/** Folders listed in one background walk, past which the set is untellable. */
export const MAX_FOLDERS_IN_BACKGROUND = 1_000_000;
/** The CLI follows four; more only refuses more. */
const MAX_HOPS = 10;
/** Past this many files read for imports, the set is not told. Only an owner's instruction files can reach it. */
const MAX_READ_FILES = 2000;
/** How long {@link ownerInstructionsNow} keeps a walk. */
export const MEMO_MS = 10_000;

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

/** A folder's entries; null when it cannot be listed (nothing there, or not ours to list). */
type Listing = Dirent[] | null;
/**
 * A walk yields each folder it needs listed and is handed the listing back, so
 * one walk runs synchronously ({@link driveSync}) or in the background
 * ({@link driveAsync}).
 */
type Steps<T> = Generator<string, T, Listing>;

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

function driveSync<T>(steps: Steps<T>, maxFolders: number): T {
  let read = 0;
  for (let step = steps.next(); ; ) {
    if (step.done) return step.value;
    if (++read > maxFolders) throw new TooManyFolders();
    let list: Listing;
    try {
      list = readdirSync(step.value, { withFileTypes: true });
    } catch (err) {
      list = listed(err);
    }
    step = steps.next(list);
  }
}

/** One listing at a time, each off the event loop: the loop only ever runs one folder's worth of the walk. With the folders listed. */
async function driveAsync<T>(steps: Steps<T>, maxFolders: number): Promise<{ value: T; folders: number }> {
  let read = 0;
  for (let step = steps.next(); ; ) {
    if (step.done) return { value: step.value, folders: read };
    if (++read > maxFolders) throw new TooManyFolders();
    const list = await readdir(step.value, { withFileTypes: true }).catch(listed);
    step = steps.next(list);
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

/** {@link OwnerInstructions} from the instruction files found, `~` being `home`: what they import, read now. */
function withImports(found: string[], workspaceDir: string, home: string): OwnerInstructions {
  const files = new Set(found);
  const imports = new Set<string>();
  const importedDirs = new Set<string>();
  const result = (cause?: UntellableCause): OwnerInstructions => ({ files: [...files], imports: [...imports], importedDirs: [...importedDirs], ...(cause ? untellable(cause) : {}) });
  try {
    // An import naming the workspace or a folder above it would close all of it.
    const tooWide = new Set(workspaceAndAbove(workspaceDir).map(foldPath));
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
        if (read.size > MAX_READ_FILES) return result({ kind: "imports", limit: MAX_READ_FILES });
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
    return result(unreadable(err));
  }
  return result();
}

const unreadable = (err: unknown): UntellableCause => ({ kind: "unreadable", code: (err as NodeJS.ErrnoException).code ?? String(err) });

/** The words the model and the log get for a cause. Not translated. */
function untellable(cause: UntellableCause): Pick<OwnerInstructions, "unresolvable" | "cause"> {
  const words = {
    walking: () => `the workspace has more than ${MAX_FOLDERS} folders, and the look through them for the owner's instruction files has not finished yet`,
    folders: () => `the workspace has more than ${MAX_FOLDERS_IN_BACKGROUND} folders to look through for the owner's instruction files`,
    imports: () => `the owner's instruction files import more than ${MAX_READ_FILES} files`,
    unreadable: () => `the owner's instruction files cannot be read (${(cause as { code: string }).code})`,
  }[cause.kind];
  return { unresolvable: words(), cause };
}

const nothingFound = (cause: UntellableCause): OwnerInstructions => ({ files: [], imports: [], importedDirs: [], ...untellable(cause) });

/** {@link OwnerInstructions} for an owner's session run in `workspaceDir`, `~` being `home`, walked now, in at most {@link MAX_FOLDERS} folders. */
export function ownerInstructions(workspaceDir: string, home: string): OwnerInstructions {
  try {
    return withImports(driveSync(instructionFiles(workspaceDir), MAX_FOLDERS), workspaceDir, home);
  } catch (err) {
    return nothingFound(err instanceof TooManyFolders ? { kind: "walking" } : unreadable(err));
  }
}

/** The same, walked in the background, in at most {@link MAX_FOLDERS_IN_BACKGROUND} folders; `large` when past {@link MAX_FOLDERS}. */
async function ownerInstructionsInBackground(workspaceDir: string, home: string): Promise<{ found: OwnerInstructions; large: boolean }> {
  try {
    const { value, folders } = await driveAsync(instructionFiles(workspaceDir), MAX_FOLDERS_IN_BACKGROUND);
    return { found: withImports(value, workspaceDir, home), large: folders > MAX_FOLDERS };
  } catch (err) {
    if (err instanceof TooManyFolders) return { found: nothingFound({ kind: "folders", limit: MAX_FOLDERS_IN_BACKGROUND }), large: true };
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
 * found stands while the next is walked.
 */
export function ownerInstructionsNow(workspaceDir: string, home: string, now = Date.now()): OwnerInstructions {
  const key = `${workspaceDir}\0${home}`;
  const kept = memo.get(key);
  if (kept && now >= kept.at && now - kept.at < MEMO_MS) return kept.found;
  if (kept?.large) {
    walkInBackground(key, kept, workspaceDir, home);
    return kept.found;
  }
  const found = ownerInstructions(workspaceDir, home);
  if (found.cause?.kind !== "walking") return keep(key, { at: now, found, large: false }, workspaceDir);
  // Too large to walk here: the set last found stands while the background walk runs.
  const large: Kept = { at: kept?.at ?? now, found: kept && !kept.found.cause ? kept.found : found, large: true };
  memo.set(key, large);
  walkInBackground(key, large, workspaceDir, home);
  return large.found;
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
  told.clear();
}

/** Who is told that the set cannot be told, once per cause per process: the daemon tells the owner ({@link ownerInstructionsNotice}). */
let listener: ((cause: LastingCause, workspaceDir: string) => void) | null = null;
const told = new Set<string>();

export function onOwnerInstructionsUntellable(hear: (cause: LastingCause, workspaceDir: string) => void): void {
  listener = hear;
}

function tellOnce(cause: LastingCause, words: string, workspaceDir: string): void {
  const id = cause.kind === "unreadable" ? `${cause.kind}:${cause.code}` : cause.kind;
  if (told.has(id)) return;
  told.add(id);
  log.warn({ cause, workspaceDir }, `Groups have no shell and no file tools: ${words}`);
  listener?.(cause, workspaceDir);
}

/** What the owner is told for `cause`: which limit, and what brings the groups' tools back. */
export function ownerInstructionsNotice(cause: LastingCause, workspaceDir: string): OwnerText {
  const t = ownerT("notices");
  switch (cause.kind) {
    case "folders": return t("groupTools.tooManyFolders", { workspace: workspaceDir, limit: formatNumber(cause.limit) });
    case "imports": return t("groupTools.tooManyImports", { limit: formatNumber(cause.limit) });
    case "unreadable": return t("groupTools.unreadable", { workspace: workspaceDir, code: cause.code });
  }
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
