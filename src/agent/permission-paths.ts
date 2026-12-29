// Path resolution and containment shared by the permission guards.
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve as pathResolve } from "node:path";

/**
 * Does a `path.relative` result climb out of its base? Only a `..` segment
 * does: `rel.startsWith("..")` would put `private/..notes.md` outside private/.
 */
export function escapesUpward(rel: string): boolean {
  // `/` only: on macOS `\` is an ordinary filename character.
  return rel === ".." || rel.startsWith("../");
}

/**
 * Containment, case-sensitive, unlike {@link isInside}: this side allows, so
 * over-matching would grant a write (`.claude/SKILLS/` is another directory on
 * a case-sensitive volume), while missing only denies.
 */
export function isInsideExact(child: string, parent: string): boolean {
  if (child === parent) return true;
  const rel = relative(parent, child);
  return rel !== "" && !escapesUpward(rel) && !isAbsolute(rel);
}

/**
 * The path-ish parts of one shell word: the word, and for `--flag=value` or
 * `NAME=path` the right-hand side of the first `=` (a `--directory=/ws/.claude`
 * would otherwise go unjudged). Extra candidates only make an allow stricter.
 */
export function pathCandidates(word: string): string[] {
  if (word === "#") return [];
  const eq = word.indexOf("=");
  const afterEq = eq === -1 ? [] : [word.slice(eq + 1)].filter((v) => v.length > 0);
  if (word.startsWith("-")) return afterEq;
  return [word, ...afterEq];
}

/** Resolve `p` to an absolute, normalized path against `cwd` if relative. */
export function abs(p: string, cwd: string): string {
  return isAbsolute(p) ? pathResolve(p) : pathResolve(cwd, p);
}

/**
 * The spelling a deny comparison is made in: NFKC, lower-cased, NFKC again.
 * `toLowerCase()` alone is no fold: APFS opens `memory/priſate/` as
 * `memory/private/`, and `ſ` is already lower case; NFKC maps it (and composes
 * NFD input). Over-matching (a full-width `／` becomes `/`) is the safe
 * direction for a deny. This covers segments that do not exist yet; the
 * real-path arm reads the filesystem's own answer.
 */
export function foldPath(p: string): string {
  return p.normalize("NFKC").toLowerCase().normalize("NFKC");
}

/**
 * True when `child` equals `parent` or sits inside it (both absolute). Folded
 * unconditionally, as a deny predicate must be: APFS is case-insensitive by
 * default and `realpathSync` keeps the caller's spelling, so an exact compare
 * would let `memory/PRIVATE/secret.md` through.
 */
export function isInside(child: string, parent: string): boolean {
  const c = foldPath(child);
  const p = foldPath(parent);
  if (c === p) return true;
  const rel = relative(p, c);
  return rel !== "" && !escapesUpward(rel) && !isAbsolute(rel);
}

/** `paths` (absolute, normalized) folded once, to be asked about many times: {@link isInside} for thousands of places. */
export class FoldedPaths {
  private readonly folded: string[];
  constructor(paths: readonly string[]) {
    this.folded = paths.map(foldedPath);
  }
  /** Is `path` one of them, or inside one? */
  holds(path: string): boolean {
    const p = foldedPath(path);
    return this.folded.some((dir) => under(p, dir));
  }
  /** Is one of them `path`, or inside it? */
  below(path: string): boolean {
    const p = foldedPath(path);
    return this.folded.some((at) => under(at, p));
  }
}

/** Normalized again where folding can bring a `/` or a `..` (a full-width one). */
const foldedPath = (path: string): string => /^[\x20-\x7e]*$/.test(path) ? path.toLowerCase() : pathResolve(foldPath(path));
const under = (child: string, parent: string): boolean => child.startsWith(parent) && (child.length === parent.length || parent === "/" || child[parent.length] === "/");

/** The data volume under its own mount point: macOS firmlinks it into `/`, so
 *  `/Users` and `/System/Volumes/Data/Users` are one directory. */
const DATA_VOLUME = /^\/System\/Volumes\/Data(?=\/.)/i;

/**
 * `real` (from `realpath(3)`) by the name the kernel gives it. A firmlink is
 * not a symlink, so `/System/Volumes/Data/Users/x` comes back as typed and
 * would match no deny on `/Users/x`. Only when both names are the same file.
 */
export function kernelName(real: string): string {
  const short = real.replace(DATA_VOLUME, "");
  if (short === real) return real;
  try {
    const a = statSync(short, { bigint: true });
    const b = statSync(real, { bigint: true });
    return a.ino === b.ino && a.dev === b.dev ? short : real;
  } catch {
    return real;
  }
}

/** Path prefixes the kernel takes as instructions, not names (`/.nofollow/Users/x`
 *  opens `/Users/x`), and `realpath(3)` hands back as typed. */
const LOOKUP_PREFIX = /^\/+(?:\.\/+)*\.(?:nofollow|resolve|vol)(?:\/|$)/i;

/** Does `p` start with one, or name a file by number (`/.vol/<volume>/<inode>`)? */
export function hasLookupPrefix(p: string): boolean {
  return LOOKUP_PREFIX.test(p);
}

const BY_NUMBER = /^\/+\.vol(?:\/|$)/i;

/**
 * Does `p`, as spelled or tidied, name a file by its volume and inode
 * (`/.vol/<volume>/<inode>/…`)? The kernel opens it; no realpath names where,
 * so no gate can say whether it lands in a place it guards. A deny takes it as
 * landing there; an allow never takes it.
 */
export function namesByNumber(p: string, cwd: string): boolean {
  return BY_NUMBER.test(p) || BY_NUMBER.test(abs(p, cwd));
}

function withoutLookupPrefix(segs: string[]): string[] {
  let at = 0;
  for (;;) {
    const seg = segs[at]?.toLowerCase();
    if (seg === ".nofollow") at += 1;
    else if (seg === ".resolve") at += 2;
    else return segs.slice(at);
  }
}

/**
 * May two programs open two different files for `p`? Refused on a barred turn:
 * a `..` after a symlink (the kernel steps up from the link's target, the CLI's
 * file tools tidy the text first), a lookup prefix, or surrounding white space
 * (the CLI trims a search's `path` after the hook saw it).
 */
export function isAmbiguousPath(p: string, cwd: string): boolean {
  if (p.trim() !== p) return true;
  const tidy = abs(p, cwd);
  if (hasLookupPrefix(p) || hasLookupPrefix(tidy)) return true;
  return bothReadings(p, cwd, true).length > 1;
}

/** `dir` by the data volume's own path too: a search at or above that mount point walks into it. */
export function withDataVolumeName(dir: string): string[] {
  return DATA_VOLUME.test(dir) ? [dir] : [dir, `/System/Volumes/Data${dir}`];
}

/**
 * Every place the way to `path` goes through: each link on it and where it
 * ends. Whoever may write at any of them decides what is opened.
 */
export function placesOnTheWay(path: string): string[] {
  if (noLinkOnTheWay(path)) return [kernelName(path)];
  const out: string[] = [];
  let rest = path.split("/").filter((s) => s !== "" && s !== ".");
  let at = "";
  for (let hops = 0; rest.length > 0;) {
    const name = rest.shift()!;
    if (name === "..") { at = dirname(at || "/").replace(/^\/$/, ""); continue; }
    const next = `${at}/${name}`;
    let link: string | undefined;
    try { link = readlinkSync(next); } catch { /* no link, or not there */ }
    if (link === undefined) { at = next; continue; }
    out.push(next);
    if (++hops > MAX_SYMLINK_HOPS) return out; // a loop opens nothing
    if (isAbsolute(link)) at = "";
    rest = [...link.split("/").filter((s) => s !== "" && s !== "."), ...rest];
  }
  return [...out, at || "/"].map((p) => kernelName(p));
}

/**
 * Is `path` (absolute, normalized) free of links all the way, its last name
 * there or not? Read as the walk below reads each name, with one realpath(3)
 * for the folders: the guards ask this for every file they protect, on every
 * call.
 */
function noLinkOnTheWay(path: string): boolean {
  if (path === "/" || abs(path, "/") !== path || !linkFree(dirname(path))) return false;
  try {
    readlinkSync(path);
    return false;
  } catch {
    return true;
  }
}

/** Under `/System`, where {@link kernelName} may give a step another name. */
const UNDER_SYSTEM = /^\/System(?:\/|$)/i;

/**
 * Is `path` there, with no link on the way, every name spelled as stored, no
 * `.` or `..`, and not under `/System`? realpath(3) gives back a path of no
 * links in stored names, so one that comes back exactly as asked is one; and so
 * is every folder on the way, each its own real path. Then a walk one name at a
 * time ({@link walkReal}, {@link placesOnTheWay}) steps through `path` itself
 * and ends where it began.
 */
function linkFree(path: string): boolean {
  if (abs(path, "/") !== path || UNDER_SYSTEM.test(path)) return false;
  try {
    return realpathSync.native(path) === path;
  } catch {
    return false;
  }
}

/** The deepest folder there on the way to a path, and what of the path lies below it, not there (empty: all of it is). */
export interface FolderPlace { real: string; missing: string }

/**
 * Where folders lie, each looked at once: for the thousands of files, most not
 * there, that the instruction files in a few hundred folders may import. Only
 * what one look at each folder settles; anything else is null, for
 * {@link realResolve} and {@link placesOnTheWay} to walk. Good for one
 * decision: a folder can be made before the next.
 */
export class FolderPlaces {
  private readonly seen = new Map<string, FolderPlace | null>();

  /** `dir` (absolute, normalized) when no link is on its way and what is there is spelled as stored; so its real path is its own. */
  of(dir: string): FolderPlace | null {
    let place = this.seen.get(dir);
    if (place === undefined) this.seen.set(dir, place = this.look(dir));
    return place;
  }

  /** Is nothing at `path`, a dangling link included, on such a way? Then it lies where it is spelled, and is no link. */
  absent(path: string): boolean {
    const place = this.of(dirname(path));
    return place !== null && (place.missing !== "" || nothingAt(path));
  }

  private look(dir: string): FolderPlace | null {
    if (abs(dir, "/") !== dir || hasLookupPrefix(dir)) return null;
    const parent = dirname(dir);
    if (parent === dir) return { real: dir, missing: "" };
    const above = this.of(parent);
    if (above === null) return null;
    if (above.missing !== "") return { real: above.real, missing: `${above.missing}/${basename(dir)}` };
    if (nothingAt(dir)) return { real: parent, missing: basename(dir) };
    return linkFree(dir) ? { real: dir, missing: "" } : null;
  }
}

/** False when that cannot be told. */
function nothingAt(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** Symlink hops to follow before giving up on a cycle. */
const MAX_SYMLINK_HOPS = 32;

/** Does `p` contain a `..` segment as spelled, before any normalisation? */
export function hasTraversalSegment(p: string): boolean {
  // `/` only; see escapesUpward.
  return p.split("/").includes("..");
}

/**
 * Resolve `p` to a real path, tolerating a target that does not exist yet
 * (Write names files about to exist); null when nothing resolves, never read
 * as "allowed". A dangling symlink is followed through its target: judging the
 * link's own path would allow a write that lands in private/.
 */
export function realResolve(p: string, cwd: string, canonical = false): string | null {
  // `canonical` (every deny caller) uses realpath(3), which returns names as
  // stored; the JS one keeps the caller's spelling (`/Uſers/…`). Allow callers
  // keep the JS form: there a failed comparison only denies.
  const rp = canonical ? (path: string) => kernelName(realpathSync.native(path)) : realpathSync;
  // Not `abs()`: `path.resolve` folds `..` before following links, the kernel
  // after (`link/../x` with `link -> memory/private/sub`).
  const raw = isAbsolute(p) ? p : `${cwd}/${p}`;
  const real = walkReal(canonical ? `/${withoutLookupPrefix(raw.split(/\/+/).filter((s) => s !== "" && s !== ".")).join("/")}` : raw, rp, { hops: 0, whole: canonical });
  // Again for a part that does not exist yet: whatever it becomes is not system content under that name.
  return canonical && real !== null ? real.replace(DATA_VOLUME, "") : real;
}

/**
 * Where `p` lands, read both ways a path is read: in the kernel's order (each
 * link followed, then `..` walked from its target) and tidied first, as the
 * CLI's file tools read it (`..` folded away, then links followed). One entry
 * when the two agree, which they do without a `..`; null for a reading that
 * resolves nowhere. A deny judges every entry; an allow needs every entry
 * non-null and allowed, so the opener cannot take the reading it skipped.
 */
export function bothReadings(p: string, cwd: string, canonical = false): Array<string | null> {
  const kernel = realResolve(p, cwd, canonical);
  if (!hasTraversalSegment(p)) return [kernel];
  const tidy = realResolve(abs(p, cwd), cwd, canonical);
  return tidy === kernel ? [kernel] : [kernel, tidy];
}

/**
 * Is `p` inside one of `roots` however it is read? The test every allow takes.
 * Each of {@link bothReadings}, resolved by both realpaths: Node's JS one tidies
 * a link's own stored target (`s/../x`) before following the links in it,
 * where the kernel (realpath(3), `canonical`) walks `..` from the target of
 * `s`. Each root is resolved under the same flag, so a root in one spelling is
 * compared with a path in the same. A reading that resolves nowhere is not
 * inside, and neither is a path that names a file by number ({@link namesByNumber}).
 */
export function insideOnEveryReading(p: string, cwd: string, roots: readonly string[]): boolean {
  if (roots.length === 0 || namesByNumber(p, cwd)) return false;
  return [false, true].every((canonical) => {
    const spellings = roots.flatMap((root) => {
      const real = realDir(root, cwd, canonical);
      return real !== null && real !== root ? [root, real] : [root];
    });
    return bothReadings(p, cwd, canonical).every((real) => real !== null && spellings.some((r) => isInsideExact(real, r)));
  });
}

/**
 * Resolve `raw` (absolute, not normalised) segment by segment as the kernel
 * does: a `..` steps to the parent of where a link landed. Once a prefix does
 * not exist the rest is attached lexically; a dangling link is followed.
 */
function walkReal(
  raw: string,
  rp: (p: string) => string,
  state: { hops: number; whole: boolean },
): string | null {
  // `/` only: on POSIX `\` is part of a name, never a separator.
  const segs = raw.split(/\/+/).filter((s) => s !== "" && s !== ".");
  let current = "/";
  let exists = true;
  let from = 0;
  // Where the walk would come to by itself, found in one call: the whole path,
  // or (a file not there yet) its folder.
  if (state.whole) {
    const path = `/${segs.join("/")}`;
    if (linkFree(path)) return path;
    if (segs.length > 1 && linkFree(dirname(path))) {
      current = dirname(path);
      from = segs.length - 1;
    }
  }
  for (let i = from; i < segs.length; i++) {
    const seg = segs[i]!;
    if (seg === "..") {
      // `current` is real, so this is the kernel's `..`.
      current = dirname(current);
      continue;
    }
    const next = current === "/" ? `/${seg}` : `${current}/${seg}`;
    if (!exists) {
      current = next;
      continue;
    }
    try {
      current = rp(next);
      continue;
    } catch {
      // Absent, not a directory, or a dangling link: see below.
    }
    let link: string | null = null;
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next);
    } catch {
      // Genuinely absent.
    }
    if (link !== null) {
      if (++state.hops > MAX_SYMLINK_HOPS) return null;
      const target = isAbsolute(link) ? link : `${current}/${link}`;
      const rest = segs.slice(i + 1).join("/");
      return walkReal(rest ? `${target}/${rest}` : target, rp, state);
    }
    exists = false;
    current = next;
  }
  return current;
}

/**
 * Real paths of guard-relevant directories, cached only once the directory
 * exists: before that the answer can change when `start.ts` creates the workspace.
 */
const realDirCache = new Map<string, string>();
export function realDir(dir: string, cwd: string, canonical = false): string | null {
  const cacheKey = `${canonical ? "native" : "js"}\u0000${dir}`;
  const cached = realDirCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const real = realResolve(dir, cwd, canonical);
  if (real !== null && existsSync(dir)) realDirCache.set(cacheKey, real);
  return real;
}

/** Split a command into path-ish tokens: operators and whitespace separate, and
 *  quotes and backslashes are stripped so the rules run on the word the shell
 *  builds (`mem\ory/priv\ate`). A quoted glob is still a glob here. */
export function bashTokens(cmd: string): string[] {
  return cmd
    .split(/[\s;|&()<>]+/)
    .map((t) => t.replace(/["'`\\]/g, ""))
    .filter((t) => t.length > 0);
}

/** The file tools that write one named path; every guard asks this one set. */
export const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** `notebook_path` for NotebookEdit, `file_path` otherwise; the caller checks it is a string. */
export function filePathOf(toolName: string, input: Record<string, unknown>): unknown {
  return toolName === "NotebookEdit" ? input.notebook_path : input.file_path;
}
