// Does a path, Glob, Grep or Bash command reach memory/private/?
import { isAbsolute, relative } from "node:path";
import { minimatch } from "minimatch";
import { escapesUpward, abs, foldPath, isInside, hasTraversalSegment, realResolve, realDir, bashTokens } from "./permission-paths.js";

/**
 * Does `p` land at or inside the private memory dir?
 *
 * Three rules, each closing a different escape:
 *
 *  1. Lexical. `path.resolve` collapses `.` and `..`, so `memory/../memory/
 *     private/x` and `./memory/private/x` are the same path as the plain one.
 *  2. Real. A symlink planted anywhere the agent may write (`memory/notes ->
 *     memory/private`) defeats rule 1: the lexical path never spells
 *     `private`. Compared after resolving both sides, since the private dir
 *     itself may sit under a symlinked prefix (`/tmp` -> `/private/tmp` on
 *     macOS), which would otherwise make every comparison fail open.
 *  3. `..` anywhere in the memory tree. `..` is collapsed lexically, before
 *     any symlink is followed, so `memory/link/../x` normalises to `memory/x`
 *     while the kernel walks `<link-target>/../x`. Rather than reconcile the
 *     two, `..` is refused outright once the path is anywhere under
 *     `memory/`. The cost is a false positive on `memory/../memory/public.md`,
 *     which a caller can spell directly.
 */
export function landsInPrivate(p: string, ctx: { cwd: string; memoryDir: string; privateDir: string }): boolean {
  const lexical = abs(p, ctx.cwd);
  if (isInside(lexical, ctx.privateDir)) return true;
  if (hasTraversalSegment(p) && isInside(lexical, ctx.memoryDir)) return true;
  const real = realResolve(p, ctx.cwd, true);
  const realPrivate = realPrivateDir(ctx);
  return real !== null && realPrivate !== null && isInside(real, realPrivate);
}

function realPrivateDir(ctx: { cwd: string; privateDir: string }): string | null {
  return realDir(ctx.privateDir, ctx.cwd, true);
}

function realMemoryDir(ctx: { cwd: string; memoryDir: string }): string | null {
  return realDir(ctx.memoryDir, ctx.cwd, true);
}

/**
 * The (root, memoryDir, privateDir) triples a Glob/Grep call has to be judged
 * in: the paths as spelled, and, when a symlink makes them differ, the paths
 * the kernel will walk.
 *
 * The lexical frame alone fails open on a link that never spells either name.
 * `landsInPrivate` real-resolves, but only against `private/`, so a link
 * pointing at `memory/` itself (`<ws>/notes -> <ws>/memory`) is not at or
 * inside private/ and passes; on the lexical root alone,
 * `relative("<ws>/notes", "<ws>/memory/private")` is `../memory/private`
 * ("not reachable from here"), and a recursive `Grep({ path: "notes" })`
 * would read the whole private tree.
 *
 * The two dirs are resolved alongside the root rather than mixed with it: a
 * real root has to be compared against real dirs, since the private dir may
 * itself sit under a symlinked prefix (`/tmp` -> `/private/tmp` on macOS) and
 * a mixed comparison would fail open in the other direction.
 */
interface SearchFrame {
  root: string;
  memoryDir: string;
  privateDir: string;
}

function searchFrames(rootRaw: string, ctx: { cwd: string; memoryDir: string; privateDir: string }): SearchFrame[] {
  // Every frame is folded (see foldPath): `relative()` below compares strings,
  // and a root spelled `<ws>/memorſ…` or in another case must not read as
  // "private/ is not reachable from here".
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

/** True when `rel` points to a descendant of the reference dir (non-empty, not
 *  escaping upward). Short-circuits glob/grep checks when private/ is not
 *  reachable from the search root. */
function isRelativeDescendant(rel: string): boolean {
  return rel !== "" && !escapesUpward(rel) && !isAbsolute(rel);
}

/** Could a Glob call rooted at `root` with pattern `pattern` surface anything
 *  at or inside the private memory dir?
 *
 *  The pattern is tested with minimatch against three synthetic probe paths
 *  anchored under private/. Comparing only the literal prefix before the
 *  first wildcard would miss `memory/pri*\/*.md`, which expands into
 *  `memory/private/...` at match time. */
export function globReachesPrivate(
  rootRaw: string,
  pattern: string,
  ctx: { cwd: string; memoryDir: string; privateDir: string },
): boolean {
  const frames = searchFrames(rootRaw, ctx);
  if (frames.some((frame) => isInside(frame.root, frame.memoryDir))) return true;
  if (!pattern) return false;
  // Absolute patterns are checked first, independently of the root. An
  // absolute pattern anchors itself: `Glob({ path: "/tmp", pattern:
  // "/ws/memory/private/*.md" })` reaches private/ from a root that is not
  // even an ancestor of it, so the root-relative probes below never see it and
  // the `isRelativeDescendant` short-circuit would return "unreachable".
  if (matchesAnyProbe(absolutePrivateProbes(ctx), pattern)) return true;
  for (const frame of frames) {
    const relPrivate = relative(frame.root, frame.privateDir);
    if (!isRelativeDescendant(relPrivate)) continue;
    // A pattern that steers upward out of the root can re-enter the memory tree
    // by a route the probes cannot model (`../ws/memory/private/*.md` matches
    // neither the relative nor the absolute probe). While private/ is reachable
    // from the root at all, refuse rather than model it.
    if (hasTraversalSegment(pattern)) return true;
    if (matchesAnyProbe(relativePrivateProbes(relPrivate), pattern)) return true;
  }
  return false;
}

/** Synthetic paths standing in for "something at or under private/", relative
 *  to a search root. A pattern that matches any of them can surface private
 *  content. */
function relativePrivateProbes(relPrivate: string): string[] {
  return [relPrivate, `${relPrivate}/probe.md`, `${relPrivate}/sub/probe.md`];
}

/** The same probes spelled absolutely, for patterns that anchor themselves.
 *  Includes the symlink-resolved dir, since an absolute pattern may be written
 *  through either spelling. */
function absolutePrivateProbes(ctx: { cwd: string; privateDir: string }): string[] {
  const roots = new Set([ctx.privateDir]);
  const real = realPrivateDir(ctx);
  if (real !== null) roots.add(real);
  return [...roots].flatMap(relativePrivateProbes);
}

/** `nocase: true` covers case-insensitive filesystems (macOS, Windows).
 *  `dot: true` so leading-dot files inside private/ are not given a free pass. */
function matchesAnyProbe(probes: string[], pattern: string): boolean {
  const opts = { dot: true, nocase: true } as const;
  // `nocase` does not fold `ſ` (nor NFD against NFC), and the filesystem
  // opens a literal `memory/priſate/` prefix as `memory/private/`. Fold both
  // sides the way {@link isInside} does.
  const folded = foldPath(pattern);
  return probes.some((probe) => minimatch(foldPath(probe), folded, opts));
}

/** Could a Grep call rooted at `root` with optional `glob` filter surface
 *  anything inside the private memory dir?
 *
 *  ripgrep recurses by default. The `glob` filter narrows the file set, but
 *  its semantics differ from a typical glob library:
 *  - A glob with no `/` is a basename filter that matches files at any depth
 *    (`-g '*.md'` matches `memory/private/x.md`), which path-style matching
 *    would miss: denied outright when the root could reach private/.
 *  - A glob with `/` is a path-style pattern: minimatch probes.
 *  Without a glob filter, the search is fully recursive. */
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
    // No glob filter ⇒ unrestricted recursion ⇒ reaches private/.
    if (!glob) return true;
    // Basename glob (no `/`) is anchored only by file basename; if private/ is
    // reachable from root, ripgrep will scan it and apply the filter there too.
    if (!glob.includes("/")) return true;
    if (hasTraversalSegment(glob)) return true;
    // Path-style glob: probe like Glob does.
    if (matchesAnyProbe(relativePrivateProbes(relPrivate), glob)) return true;
  }
  return false;
}

/**
 * Bash guard: defence in depth, not a parser, and deliberately over-broad.
 *
 * Shell expansion happens after this hook fires, so the tokens here are not
 * the paths the command will touch: `cat memory/pri*\/*.md`,
 * `$(echo memory/private/x)` and `cd memory && cat private/x.md` all reach
 * private/ without spelling it. No version of this is both precise and safe,
 * so it is not precise.
 *
 * It is not what holds the line either. A barred turn's shell runs inside a
 * `sandbox-exec` profile that denies the private dir in the kernel
 * (`./bash-sandbox.ts`), where the check lands on the resolved path at
 * `open(2)`, after every expansion this function cannot model. This is a
 * described-shape predicate for callers asking the narrower "does this
 * command mention the memory tree?", and its over-broad answers decide no
 * tool call.
 *
 * Eight shapes are denied. The first two are the literal ones; the rest close
 * ways around them:
 *
 *  1. Any absolute reference to the memory or private dir.
 *  2. `memory` or `private` as a path segment, however quoted: tested on the
 *     raw command and on each token with its quotes stripped, because
 *     adjacent-string concatenation (`cat "mem""ory"/private/x.md`) spells
 *     neither name at a word boundary until the shell glues the halves.
 *     Quotes include the backslash, which quotes one character rather than
 *     a run: `cat mem\ory/priv\ate/x.md` reads the file in real bash and
 *     spells neither name until the token is dequoted. See {@link bashTokens}.
 *  3. A glob segment that could match the name `memory` or `private`:
 *     `mem*\/priv*`, `memor?/privat?`, `m[e]mory`, and a bare `*`. `ls sk*\/x`
 *     and `grep foo *.md` still work (see globCouldExpandToMemory).
 *  4. `find … -exec/-execdir/-ok`, which reads arbitrary files through a
 *     helper that names no path at all, and `find` handing its results to a
 *     reader some other way: `find … | xargs cat`, `find … | while read`,
 *     `cat $(find …)`. The pipe or the substitution carries the paths.
 *  5. Recursive grep. The Grep tool is guarded precisely above; `grep -r
 *     <phrase> $HOME` is the way around it, and so is `grep -rn` (the flag is
 *     matched inside a bundled cluster, not only on its own). `rg`, `ag` and
 *     `ack` recurse from `.` by default, so every invocation of those three
 *     is refused.
 *  6. Archive and encode commands (tar/zip/base64/xxd/…), which turn "read a
 *     tree" into one command that names only `.`.
 *  7. Brace expansion (see {@link GLOB_META}). Not globbing, and it needs no
 *     matching file to fire: `cat {m,}emory/{p,}rivate/x.md` expands to
 *     `memory/private/x.md` and spells neither name anywhere.
 *  8. `$` and backticks: the shell writes the path, the caller does not.
 *     Command substitution runs arbitrary code to produce a word
 *     (`cat $(echo memory/private/x)`), and parameter expansion assembles one
 *     out of pieces no rule here can see (`d=memory e=private; cat $d/$e/x`).
 *     Both are refused outright rather than modelled; `$HOME`-style
 *     conveniences are the cost.
 *
 * Shapes 3-8 are the accepted false-positive cost: on a barred turn they are
 * not distinguishable from the exfiltration they enable.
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
  // The same segment rule, re-applied to each token once its quotes are gone:
  // `"mem""ory"/private/x.md` is one word to the shell and two quoted runs to
  // the regex above (shape 2).
  if (tokens.some((token) => MEMORY_SEGMENT.test(token))) return true;
  return tokens.some(globCouldExpandToMemory);
}

/** `memory` or `private` as a path segment: bordered by /, quote, whitespace,
 *  shell operator, or string boundary. Catches `memory/x`, `./memory`,
 *  `cd memory`, `ls memory/private`, `cat private/foo`, etc. */
const MEMORY_SEGMENT = /(^|[\s'"`=()|&;></])(memory|private)(\/|$|[\s'"`=()|&;><])/i;

/** Command substitution, backticks and parameter expansion: the word the shell
 *  ends up with is not the word this hook was handed. Shape 8 above. */
const SHELL_EXPANSION = /[$`]/;

/** Archive/encode commands: one invocation reads a whole tree while naming
 *  only `.`, so no path-shaped rule sees it. */
const BULK_READ_COMMAND = /(^|[\s'"`=()|&;></])(tar|zip|unzip|gzip|bzip2|xz|base64|uuencode|xxd|od|cpio|shar)(\s|$)/i;

/** `find … -exec cat {} +`: the path is named by the helper, not the find. */
const FIND_EXEC = /(^|[\s'"`=()|&;></])find(\s|$)[\s\S]*?\s-(exec|execdir|ok|okdir)\b/i;

/** `find … | xargs cat`, `find … | while read f; do cat "$f"; done`,
 *  `cat $(find …)`, `` cat `find …` ``: the same shape as FIND_EXEC with the
 *  helper on the other side of a pipe or a substitution. A `find` that only
 *  prints (no pipe, no substitution) is left alone. */
const FIND_FED_TO_READER = /(^|[\s'"`=()|&;></])find(\s|$)[^|;&]*\||(\$\(|`)\s*find(\s|$)/i;

/** Recursive grep of anything. The Grep tool arm is the precise one; this is
 *  the shell route around it. The `r`/`R` is matched anywhere inside a short
 *  flag cluster (`-rn`, `-ri`, `-rl`, `-inR`), and GNU grep's `-d recurse` /
 *  `--directories=recurse` spellings are the same thing. */
const RECURSIVE_GREP = /(^|[\s'"`=()|&;></])(grep|egrep|fgrep)(?=\s)[^|;&]*?\s(-[a-z]*r[a-z]*|--(dereference-)?recursive|-d\s*recurse|--directories=recurse)(\s|=|$)/i;

/** `rg`, `ag` and `ack` recurse from the current directory by default, so a
 *  bare `rg <term>` is the recursive grep: any invocation is refused, flag or
 *  no flag. */
const RECURSIVE_BY_DEFAULT_GREP = /(^|[\s'"`=()|&;></])(rg|ag|ack)(\s|$)/i;

/**
 * Where a token stops being the path the shell will use.
 *
 * `{` is in here because brace expansion is not globbing: it fires whether or
 * not anything matches on disk, so `cat {m,}emory/{p,}rivate/x.md` reaches the
 * file having spelled neither `memory` nor `private` anywhere in the command.
 * Any segment with a brace is denied.
 */
const GLOB_META = /[*?[{]/;

/**
 * Could this token's glob expand into `memory` or `private`?
 *
 * Per segment, by where the expansion can land: a glob segment only expands
 * to directory entries whose name it matches, so it reaches the memory tree
 * only if it can match the name `memory` or `private` itself. `mem*`, `*`,
 * `m?mory` and `priv[a]te` can (deny); `sk*`, `*.md` and `*.d.ts` cannot
 * (allow). A `{` is always denied: brace expansion fires whatever is on disk.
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
