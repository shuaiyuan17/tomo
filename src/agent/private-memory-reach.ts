// Does a path, Glob, Grep or Bash command reach memory/private/?
import { isAbsolute, relative } from "node:path";
import { minimatch } from "minimatch";
import { escapesUpward, abs, foldPath, isInside, hasTraversalSegment, realResolve, realDir, bashTokens } from "./permission-paths.js";

/**
 * Does `p` land at or inside the private memory dir? Four rules:
 *  1. Lexical: `memory/../memory/private/x` is the plain path.
 *  2. Real: a symlink (`memory/notes -> memory/private`) never spells
 *     `private`. Both sides are resolved, since the private dir may itself sit
 *     under a symlinked prefix (`/tmp` -> `/private/tmp`).
 *  3. `..` anywhere under `memory/` is refused: it is folded lexically before
 *     links are followed, while the kernel walks `<link-target>/../x`.
 *  4. With a `..`, the tidied path resolved too: the CLI's file tools tidy
 *     first and then follow links, so `notes/x/../link` (no `x`) opens where
 *     `notes/link` leads, which the kernel's reading never reaches.
 */
export function landsInPrivate(p: string, ctx: { cwd: string; memoryDir: string; privateDir: string }): boolean {
  const lexical = abs(p, ctx.cwd);
  if (isInside(lexical, ctx.privateDir)) return true;
  if (hasTraversalSegment(p) && isInside(lexical, ctx.memoryDir)) return true;
  const realPrivate = realPrivateDir(ctx);
  if (realPrivate === null) return false;
  const readings = hasTraversalSegment(p) ? [p, lexical] : [p];
  return readings.some((reading) => {
    const real = realResolve(reading, ctx.cwd, true);
    return real !== null && isInside(real, realPrivate);
  });
}

function realPrivateDir(ctx: { cwd: string; privateDir: string }): string | null {
  return realDir(ctx.privateDir, ctx.cwd, true);
}

function realMemoryDir(ctx: { cwd: string; memoryDir: string }): string | null {
  return realDir(ctx.memoryDir, ctx.cwd, true);
}

/**
 * The (root, memoryDir, privateDir) frames a Glob/Grep call is judged in: as
 * spelled and, when a symlink makes them differ, as the kernel walks them. A
 * link to `memory/` itself (`<ws>/notes -> <ws>/memory`) never spells either
 * name, so a recursive `Grep({ path: "notes" })` passes the lexical frame alone.
 * A real root is compared only with real dirs (the private dir may sit under a
 * symlinked prefix).
 */
interface SearchFrame {
  root: string;
  memoryDir: string;
  privateDir: string;
}

function searchFrames(rootRaw: string, ctx: { cwd: string; memoryDir: string; privateDir: string }): SearchFrame[] {
  // Folded (see foldPath): `relative()` compares strings, and a root spelled
  // `<ws>/memorſ…` or in another case must not read as "unreachable".
  const lexical: SearchFrame = {
    root: foldPath(abs(rootRaw, ctx.cwd)),
    memoryDir: foldPath(ctx.memoryDir),
    privateDir: foldPath(ctx.privateDir),
  };
  const real = realResolve(rootRaw, ctx.cwd, true);
  if (real === null || foldPath(real) === lexical.root) return [lexical];
  const realMemory = realMemoryDir(ctx);
  const realPrivate = realPrivateDir(ctx);
  if (realMemory === null || realPrivate === null) return [lexical];
  return [lexical, { root: foldPath(real), memoryDir: foldPath(realMemory), privateDir: foldPath(realPrivate) }];
}

/** `rel` is a descendant of the reference dir (non-empty, not escaping upward). */
function isRelativeDescendant(rel: string): boolean {
  return rel !== "" && !escapesUpward(rel) && !isAbsolute(rel);
}

/** Could a Glob call surface anything at or inside the private memory dir?
 *  The pattern is matched against probe paths under private/: a literal prefix
 *  test would miss `memory/pri*\/*.md`. */
export function globReachesPrivate(
  rootRaw: string,
  pattern: string,
  ctx: { cwd: string; memoryDir: string; privateDir: string },
): boolean {
  const frames = searchFrames(rootRaw, ctx);
  if (frames.some((frame) => isInside(frame.root, frame.memoryDir))) return true;
  if (!pattern) return false;
  // An absolute pattern anchors itself, from a root that need not be an
  // ancestor of private/: the root-relative probes below never see it.
  if (matchesAnyProbe(absolutePrivateProbes(ctx), pattern)) return true;
  for (const frame of frames) {
    const relPrivate = relative(frame.root, frame.privateDir);
    if (!isRelativeDescendant(relPrivate)) continue;
    // A pattern that steers upward can re-enter the memory tree by a route the
    // probes cannot model (`../ws/memory/private/*.md`): refuse it.
    if (hasTraversalSegment(pattern)) return true;
    if (matchesAnyProbe(relativePrivateProbes(relPrivate), pattern)) return true;
  }
  return false;
}

/** Paths standing for "something at or under private/", relative to a search root. */
function relativePrivateProbes(relPrivate: string): string[] {
  return [relPrivate, `${relPrivate}/probe.md`, `${relPrivate}/sub/probe.md`];
}

/** The same probes spelled absolutely, through both the given and the
 *  symlink-resolved dir. */
function absolutePrivateProbes(ctx: { cwd: string; privateDir: string }): string[] {
  const roots = new Set([ctx.privateDir]);
  const real = realPrivateDir(ctx);
  if (real !== null) roots.add(real);
  return [...roots].flatMap(relativePrivateProbes);
}

/** `nocase` for case-insensitive filesystems; `dot` so dotfiles get no free pass. */
function matchesAnyProbe(probes: string[], pattern: string): boolean {
  const opts = { dot: true, nocase: true } as const;
  // `nocase` folds neither `ſ` nor NFD/NFC, and the filesystem opens
  // `memory/priſate/` as `memory/private/`: fold both sides like isInside.
  const folded = foldPath(pattern);
  return probes.some((probe) => minimatch(foldPath(probe), folded, opts));
}

/** Could a Grep call surface anything inside the private memory dir? ripgrep
 *  recurses by default, and a `glob` with no `/` is a basename filter at any
 *  depth (`-g '*.md'` matches `memory/private/x.md`): with private/ reachable
 *  from the root, only a path-style glob that misses the probes passes. */
export function grepReachesPrivate(
  rootRaw: string,
  glob: string,
  ctx: { cwd: string; memoryDir: string; privateDir: string },
): boolean {
  const frames = searchFrames(rootRaw, ctx);
  if (frames.some((frame) => isInside(frame.root, frame.memoryDir))) return true;
  // Absolute filters anchor themselves; see globReachesPrivate.
  if (glob && matchesAnyProbe(absolutePrivateProbes(ctx), glob)) return true;
  for (const frame of frames) {
    const relPrivate = relative(frame.root, frame.privateDir);
    if (!isRelativeDescendant(relPrivate)) continue;
    if (!glob) return true;
    if (!glob.includes("/")) return true;
    if (hasTraversalSegment(glob)) return true;
    if (matchesAnyProbe(relativePrivateProbes(relPrivate), glob)) return true;
  }
  return false;
}

/**
 * Does a Bash command mention the memory tree? Over-broad by design, and not
 * the boundary: expansion happens after this runs (`cat memory/pri*\/*.md`,
 * `cd memory && cat private/x.md`), and a barred shell is held by the
 * `sandbox-exec` profile (`bash-sandbox.ts`) at `open(2)`. Denied shapes:
 *  1. an absolute reference to the memory or private dir;
 *  2. `memory`/`private` as a path segment, on the raw command and on each
 *     dequoted token (`"mem""ory"/private`, `mem\ory`; see {@link bashTokens});
 *  3. a glob segment that could match either name (`mem*`, `m[e]mory`, `*`);
 *  4. `find -exec/-ok`, or find's output piped or substituted into a reader;
 *  5. recursive grep (`-r` inside a flag cluster too), and any `rg`/`ag`/`ack`;
 *  6. archive and encode commands, which read a tree naming only `.`;
 *  7. brace expansion, which fires with no matching file;
 *  8. `$` and backticks: the shell, not the caller, writes the path.
 * Shapes 3-8 are accepted false positives.
 */
export function bashTouchesMemory(cmd: string, ctx: { cwd: string; memoryDir: string; privateDir: string }): boolean {
  if (cmd.includes(ctx.memoryDir) || cmd.includes(ctx.privateDir)) return true;
  if (MEMORY_SEGMENT.test(cmd)) return true;
  if (SHELL_EXPANSION.test(cmd)) return true;
  if (BULK_READ_COMMAND.test(cmd)) return true;
  if (FIND_EXEC.test(cmd)) return true;
  if (FIND_FED_TO_READER.test(cmd)) return true;
  if (RECURSIVE_GREP.test(cmd)) return true;
  if (RECURSIVE_BY_DEFAULT_GREP.test(cmd)) return true;
  const tokens = bashTokens(cmd);
  // Shape 2 again on dequoted tokens: `"mem""ory"/private/x.md` is one word to
  // the shell and two quoted runs to the regex above.
  if (tokens.some((token) => MEMORY_SEGMENT.test(token))) return true;
  return tokens.some(globCouldExpandToMemory);
}

/** `memory` or `private` as a path segment: bordered by /, quote, whitespace,
 *  a shell operator or the string's ends. */
const MEMORY_SEGMENT = /(^|[\s'"`=()|&;></])(memory|private)(\/|$|[\s'"`=()|&;><])/i;

/** Shape 8: the word the shell ends up with is not the word this hook saw. */
const SHELL_EXPANSION = /[$`]/;

const BULK_READ_COMMAND = /(^|[\s'"`=()|&;></])(tar|zip|unzip|gzip|bzip2|xz|base64|uuencode|xxd|od|cpio|shar)(\s|$)/i;

const FIND_EXEC = /(^|[\s'"`=()|&;></])find(\s|$)[\s\S]*?\s-(exec|execdir|ok|okdir)\b/i;

/** FIND_EXEC with the reader across a pipe or a substitution; a `find` that
 *  only prints is left alone. */
const FIND_FED_TO_READER = /(^|[\s'"`=()|&;></])find(\s|$)[^|;&]*\||(\$\(|`)\s*find(\s|$)/i;

/** `r`/`R` anywhere in a short flag cluster, and GNU's `-d recurse` spellings. */
const RECURSIVE_GREP = /(^|[\s'"`=()|&;></])(grep|egrep|fgrep)(?=\s)[^|;&]*?\s(-[a-z]*r[a-z]*|--(dereference-)?recursive|-d\s*recurse|--directories=recurse)(\s|=|$)/i;

/** These recurse from `.` by default: any invocation is refused. */
const RECURSIVE_BY_DEFAULT_GREP = /(^|[\s'"`=()|&;></])(rg|ag|ack)(\s|$)/i;

/** Where a token stops being the path the shell will use. `{` because brace
 *  expansion fires whatever is on disk. */
const GLOB_META = /[*?[{]/;

/**
 * Could this token's glob expand into `memory` or `private`? Per segment: a
 * glob segment reaches the tree only if it can match one of those names
 * (`mem*`, `*`, `priv[a]te`: yes; `sk*`, `*.md`: no). A `{` always can.
 */
function globCouldExpandToMemory(token: string): boolean {
  if (!GLOB_META.test(token)) return false;
  return token.split(/[/\\]/).some((segment) => {
    if (!GLOB_META.test(segment)) return false;
    if (segment.includes("{")) return true;
    const name = segmentGlobRegExp(segment);
    return !name || name.test("memory") || name.test("private");
  });
}

/** One path segment's glob (`*`, `?`, `[…]`) as an anchored, case-insensitive
 *  name matcher; undefined when it cannot be read (judged as reaching). */
function segmentGlobRegExp(segment: string): RegExp | undefined {
  let out = "";
  for (let i = 0; i < segment.length; i++) {
    const c = segment.charAt(i);
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const close = segment.indexOf("]", i + 2);
      if (close < 0) { out += "\\["; continue; }
      let body = segment.slice(i + 1, close);
      const negated = body[0] === "!" || body[0] === "^";
      if (negated) body = body.slice(1);
      out += `[${negated ? "^" : ""}${body.replace(/[\\\]^]/g, "\\$&")}]`;
      i = close;
    } else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try { return new RegExp(`^${out}$`, "i"); } catch { return undefined; }
}
