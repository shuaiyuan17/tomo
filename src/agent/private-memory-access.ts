import { extractAttachments } from "./text-utils.js";
import { landsInPrivate, globReachesPrivate, grepReachesPrivate, bashTouchesMemory } from "./private-memory-reach.js";
import { expandTilde } from "./bash-write-targets.js";
import { readdirSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { abs, foldPath, hasTraversalSegment, isInside, realDir, realResolve, withDataVolumeName, isAmbiguousPath } from "./permission-paths.js";
import type { ToolCall } from "../runtime/tool-gate.js";
import { claudeToolCall } from "./claude-tool-call.js";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";

/*
 * The private-memory predicate for one tool call, in a module free of config
 * and logging so the web process can ask it too (it hides the output of a
 * call that reached memory/private). See private-memory-guard.ts for the
 * rationale; it re-exports these.
 *
 * Each predicate judges a runtime-neutral `ToolCall` (runtime/tool-gate.ts) by
 * its `kind` and normalized fields. The functions that take a Claude tool name
 * and input (`isPrivateMemoryAccess`, `barredSearch`, `isHomeWrite`, ...) are
 * the same predicates behind the Claude adapter (`claudeToolCall`), for the
 * callers that hold a Claude call: the web process, the tests.
 *
 * An empty string is a string. The adapter passes `""` through, and each rule
 * here that reads `""` as "not given" (a search's `path`, a pattern) says so
 * with its own truthiness test.
 */

/**
 * The `send_message` tool as a hook sees it.
 *
 * Spelled out rather than imported from `mcp/internal-server.ts`: that module
 * pulls the whole tool surface (the SDK, zod, the cron store, the people
 * registry) into this file's import graph, and this file is loaded by the
 * permission hooks and unit-tested against a stub config.
 * `tests/summon-private-tools.test.ts` asserts this string against the real
 * `TOMO_INTERNAL_MCP_NAME`, so the two cannot drift apart.
 */
export const SEND_MESSAGE_TOOL = "mcp__tomo-internal__send_message";

/** {@link SEND_MESSAGE_TOOL} as a `ToolCall` carries it: the MCP server and its tool. */
const SEND_MESSAGE_SERVER = "tomo-internal";
const SEND_MESSAGE_NAME = "send_message";

/**
 * Is this call `send_message`? By the normalized MCP server and tool, so the
 * rule holds whatever a runtime calls the tool. `name` must be a string: the
 * Claude adapter splits whatever it is handed, and a name that is not a
 * string is never this tool.
 */
export function isSendMessageCall(call: ToolCall): boolean {
  return call.kind === "mcp" && typeof call.name === "string"
    && call.server === SEND_MESSAGE_SERVER && call.tool === SEND_MESSAGE_NAME;
}

/**
 * The text a `send_message` call would send, or undefined. Read from the raw
 * input: no normalized field carries a tool's own arguments.
 */
export function messageOf(call: ToolCall): string | undefined {
  if (!call.input || typeof call.input !== "object") return undefined;
  const message = (call.input as Record<string, unknown>).message;
  return typeof message === "string" ? message : undefined;
}

/** Every value a composed message would hand a channel to open and ship: the
 *  `MEDIA:` paths and the `STICKER:` values, by the same extraction the
 *  delivery paths run, so guard and sender agree on what counts as a tag.
 *
 *  Stickers are files too. On Telegram a sticker value is a `file_id` and names
 *  nothing on disk, but on iMessage it is a local path (`sendSticker` expands a
 *  leading `~` and, when the native sticker RPC is unavailable, falls back to a
 *  plain `send { file }`), so `STICKER:~/.tomo/workspace/memory/private/x.md`
 *  would ship the file from a turn that cannot Read it. A `file_id` judged as
 *  a path resolves under the workspace and lands nowhere near private/, so
 *  checking every sticker value costs Telegram nothing. */
export function attachmentPathsIn(message: string): string[] {
  const { mediaPaths, stickerIds } = extractAttachments(message);
  return [...mediaPaths, ...stickerIds];
}

/**
 * {@link landsInPrivate} for a path a tool was handed, as spelled and with a
 * leading `~` expanded. A file tool expands `~` itself and `path.resolve`
 * does not: unexpanded, `~/.tomo/workspace/memory/private/x` resolves to
 * `<cwd>/~/…` and lands nowhere. Both spellings are judged, so the answer
 * does not depend on which tool expands it, and each goes through the same
 * three rules (lexical, real path, `..` under the tree). This check stands on
 * its own: the group path policy also expands `~`, but an unsandboxed group
 * skips that policy.
 */
function toolPathLandsIn(p: string, ctx: { cwd: string; memoryDir: string; privateDir: string }): boolean {
  if (landsInPrivate(p, ctx)) return true;
  const expanded = expandTilde(p);
  return expanded !== p && landsInPrivate(expanded, ctx);
}

/**
 * Would this file-tool call write at or inside Tomo's home (`<ws>/home/`)?
 *
 * The second barred directory, write-only: a scene is not private, so reading
 * it stays open, but the home is the owner conversation's alone. Judged by
 * {@link landsInPrivate} with the home as both the tree and the barred dir, so
 * the same three rules hold: lexical containment, the symlink-resolved path,
 * and any `..` under the home refused outright. Shell writes are the sandbox
 * profile's job (`./bash-sandbox.ts`), not this predicate's.
 */
export function callIsHomeWrite(call: ToolCall, ctx: { cwd: string; homeDir: string }): boolean {
  if (call.kind !== "write" || typeof call.path !== "string") return false;
  return toolPathLandsIn(call.path, { cwd: ctx.cwd, memoryDir: ctx.homeDir, privateDir: ctx.homeDir });
}

/** {@link callIsHomeWrite} for a Claude tool call. */
export function isHomeWrite(toolName: string, toolInput: unknown, ctx: { cwd: string; homeDir: string }): boolean {
  return callIsHomeWrite(claudeToolCall(toolName, toolInput), ctx);
}

/**
 * Would this tool call reach one of `dataDirs`, Tomo's own state under
 * `~/.tomo/data/` (session transcripts, the inbox, the usage ledger, running
 * agents, …)? Barred for reads and writes on a barred turn, like private
 * memory: those files hold every conversation's content, DMs included, and a
 * group gets what it needs from them through harness tools, never by reading
 * them. Same predicates as private memory, with each data dir as both the
 * tree and the barred dir (so a scan rooted at or above it is refused, and any
 * `..` under it). Bash is the sandbox profile's job and is not decided here.
 */
export function callReachesHarnessData(call: ToolCall, ctx: { cwd: string; dataDirs: readonly string[] }): boolean {
  if (call.kind === "shell") return false;
  return ctx.dataDirs.some((dir) => callReachesPrivateMemory(call, { cwd: ctx.cwd, memoryDir: dir, privateDir: dir }));
}

/** {@link callReachesHarnessData} for a Claude tool call. */
export function isHarnessDataAccess(
  toolName: string,
  toolInput: unknown,
  ctx: { cwd: string; dataDirs: readonly string[] },
): boolean {
  return callReachesHarnessData(claudeToolCall(toolName, toolInput), ctx);
}

/** The Claude tools that search a tree from a root: the `glob`, `grep` and `list` kinds. */
export const SEARCH_TOOLS: ReadonlySet<string> = new Set(["Glob", "Grep", "LS"]);

/** A call that searches a tree from a root. */
export type SearchCall = Extract<ToolCall, { kind: "glob" | "grep" | "list" }>;

export function isSearchCall(call: ToolCall): call is SearchCall {
  return call.kind === "glob" || call.kind === "grep" || call.kind === "list";
}

/**
 * `p` as spelled (made absolute) and as the kernel resolves it, folded; null
 * when it cannot be resolved (a symlink loop), which a deny caller must treat
 * as a refusal.
 */
function spellings(p: string, cwd: string): string[] | null {
  const real = realResolve(p, cwd, true);
  if (real === null) return null;
  return [...new Set([foldPath(abs(p, cwd)), foldPath(real)])];
}

/**
 * The base directory the CLI really searches for an absolute Glob pattern,
 * which replaces the `path` argument: everything before the last `/` that
 * precedes the first glob character (`/`, if that is the only one), or the
 * pattern's parent when it has no glob character at all. Mirrors Claude Code
 * 2.1.325's own split (its `extractGlobBaseDirectory`), so the guard judges
 * the directory the search walks, not the one it was told about.
 */
function absoluteGlobBaseDir(pattern: string): string {
  const firstGlob = pattern.search(/[*?[{]/);
  if (firstGlob === -1) return dirname(pattern);
  const literal = pattern.slice(0, firstGlob);
  const cut = literal.lastIndexOf("/");
  return cut <= 0 ? "/" : literal.slice(0, cut);
}

/**
 * The directory a search really walks, `~`-expanded but not resolved: for a
 * glob with an absolute pattern, the pattern's base directory (which replaces
 * `path`); otherwise `path`, or the cwd. An empty `path` or pattern counts as
 * not given.
 */
export function effectiveSearchRoot(call: SearchCall, cwd: string): string {
  const pattern = call.kind === "glob" ? call.pattern : undefined;
  const spelledPattern = pattern ? expandTilde(pattern) : "";
  const pathArg = call.path ? expandTilde(call.path) : cwd;
  return call.kind === "glob" && isAbsolute(spelledPattern) ? absoluteGlobBaseDir(spelledPattern) : pathArg;
}

/**
 * Would this search walk a barred directory? On a barred turn the test is the
 * search's effective root alone: at, inside, or above a barred directory is
 * refused without asking whether the pattern could reach the barred tree.
 * Deciding that from a pattern leaks (`Grep({ path: "~/.tomo", glob:
 * "data/usage/*.ndjson" })` matches none of the probe paths), so a barred
 * turn searches a specific subdirectory or not at all.
 *
 * The effective root is what the CLI walks: for a Glob with an absolute
 * pattern that is the pattern's base directory (see absoluteGlobBaseDir), not
 * `path`; otherwise `path`, or the cwd. It is `~`-expanded and compared both
 * as spelled and as it really resolves (`Glob({ pattern:
 * "/tmp/ok/link/**\/*.md" })` with `link -> memory/private` searches
 * private/), as is each barred dir. A root that cannot be resolved is
 * refused. A pattern that climbs with `..` is refused, and so is a Grep
 * filter whose absolute literal prefix could reach a barred dir.
 */
export function callIsBarredSearch(call: ToolCall, ctx: { cwd: string; barredDirs: readonly string[] }): boolean {
  if (!isSearchCall(call)) return false;
  // The pattern that selects files: a glob's own, a grep's filter. (A grep's
  // search expression matches file contents and is no part of this.)
  const pattern = call.kind === "glob" ? call.pattern : call.kind === "grep" ? call.glob : undefined;
  const spelledPattern = pattern ? expandTilde(pattern) : "";
  const rootRaw = effectiveSearchRoot(call, ctx.cwd);
  const roots = spellings(rootRaw, ctx.cwd);
  if (roots === null) return true;
  const dirs = ctx.barredDirs.flatMap((dir) => spellings(dir, ctx.cwd) ?? [foldPath(abs(dir, ctx.cwd))])
    .flatMap((dir) => withDataVolumeName(dir).map(foldPath));
  if (roots.some((root) => dirs.some((dir) => isInside(root, dir) || isInside(dir, root)))) return true;
  if (!spelledPattern) return false;
  if (hasTraversalSegment(spelledPattern)) return true;
  if (call.kind !== "grep" || !isAbsolute(spelledPattern)) return false;
  const wildcard = spelledPattern.search(/[*?[{]/);
  const literal = foldPath(wildcard === -1 ? spelledPattern : spelledPattern.slice(0, wildcard));
  return dirs.some((dir) => isInside(literal, dir) || dir.startsWith(literal));
}

/** {@link callIsBarredSearch} for a Claude tool call. */
export function barredSearch(
  toolName: string,
  toolInput: unknown,
  ctx: { cwd: string; barredDirs: readonly string[] },
): boolean {
  return callIsBarredSearch(claudeToolCall(toolName, toolInput), ctx);
}

/** Per-tool predicate for the private-memory guard. The rules are
 *  intentionally conservative:
 *
 *  - File ops (Read/Edit/Write/MultiEdit/NotebookEdit): deny when the file_path
 *    lands at or inside the private dir: lexically, after symlinks are
 *    resolved, or because it steers through a `..` segment anywhere in the
 *    memory tree. See {@link landsInPrivate}.
 *  - Glob: deny when the search root is at or inside MEMORY_DIR, or when the
 *    pattern could match any path at or inside private/. Wildcard segments
 *    like `pri*` are evaluated by minimatch against synthetic probe paths, so
 *    `memory/pri*\/*.md` is denied just like `memory/private/*.md`. The root
 *    is judged both as spelled and as it really resolves (see
 *    {@link searchFrames}). Probes are spelled both relatively and
 *    absolutely, because an absolute pattern anchors itself and is reachable
 *    from a root that is not private/'s ancestor; a pattern containing `..`
 *    under a memory-reachable root is refused outright rather than modelled.
 *  - Grep: same logic against the `glob` filter when present, plus a root
 *    check that mirrors ripgrep's default-recursive behaviour.
 *  - `send_message`: deny when a `MEDIA:` or `STICKER:` tag in the composed
 *    message names a path that lands in private/. The attachment is the read:
 *    the channel opens the file and its contents go to the target chat, so a
 *    tool that never touches `file_path` could otherwise ship
 *    `memory/private/x` into a group from a turn that cannot Read it.
 *    Relative paths resolve against the workspace, the agent's cwd.
 *  - Bash: see {@link bashTouchesMemory}. Not the deciding arm: the hook
 *    sandboxes every Bash call while the bar is up (`./bash-sandbox.ts`), and
 *    withholds the shell only if it cannot (see
 *    {@link PRIVATE_MEMORY_BASH_WITHHELD}). Shell expansion and interpreter
 *    arguments happen after the hook fires, so the tokens here are not the
 *    paths the command will touch; the kernel sees those. Kept as a
 *    described-shape predicate for callers that want the narrower question.
 *
 *  Containment is case-folded throughout (see {@link isInside}). False
 *  positives are tolerable because the agent always has an alternative path
 *  through Read on a named public file. */
export function isPrivateMemoryAccess(
  toolName: string,
  toolInput: unknown,
  ctx: { cwd: string; memoryDir: string; privateDir: string },
): boolean {
  return callReachesPrivateMemory(claudeToolCall(toolName, toolInput), ctx);
}

/**
 * {@link isPrivateMemoryAccess} on a `ToolCall`: the same rules by `kind`
 * (`read` and `write`: the named path; `glob`, `grep`: root and pattern;
 * `shell`: the command; `send_message`: its attachments). A `list` is no part
 * of this predicate: {@link callIsBarredSearch} judges it by its root.
 */
export function callReachesPrivateMemory(
  call: ToolCall,
  ctx: { cwd: string; memoryDir: string; privateDir: string },
): boolean {
  // An input that is not an object names nothing, whatever the tool: read off
  // the raw input, because the normalized fields are undefined both for that
  // and for an object without them, and a search with no fields is not
  // nothing (it searches the cwd).
  if (!call.input || typeof call.input !== "object") return false;

  switch (call.kind) {
    case "read":
    case "write":
      return typeof call.path === "string" && toolPathLandsIn(call.path, ctx);
    case "glob": {
      // `""` is kept here, unlike in the search-root rule: it resolves to the cwd.
      const rootRaw = typeof call.path === "string" ? call.path : ctx.cwd;
      // A search rooted at private/ (or reached through a symlink into it) is
      // denied on the root alone, whatever the pattern says.
      if (toolPathLandsIn(rootRaw, ctx)) return true;
      const pattern = call.pattern ?? "";
      // Root and pattern as spelled, and each with a leading `~` expanded.
      return [...new Set([rootRaw, expandTilde(rootRaw)])].some((root) =>
        [...new Set([pattern, expandTilde(pattern)])].some((spelled) => globReachesPrivate(root, spelled, ctx)));
    }
    case "grep": {
      const rootRaw = typeof call.path === "string" ? call.path : ctx.cwd;
      if (toolPathLandsIn(rootRaw, ctx)) return true;
      const glob = call.glob ?? "";
      return [...new Set([rootRaw, expandTilde(rootRaw)])].some((root) =>
        [...new Set([glob, expandTilde(glob)])].some((spelled) => grepReachesPrivate(root, spelled, ctx)));
    }
    case "shell":
      return typeof call.command === "string" && bashTouchesMemory(call.command, ctx);
    case "mcp": {
      if (!isSendMessageCall(call)) return false;
      const message = messageOf(call);
      if (message === undefined) return false;
      return attachmentPathsIn(message).some((p) => landsInPrivate(expandTilde(p), ctx));
    }
    default:
      return false;
  }
}

/**
 * Does the call name a path, a search root or an attachment that is not the
 * same file to everyone who opens it ({@link isAmbiguousPath})?
 */
export function callNamesAmbiguousPath(call: ToolCall, cwd: string): boolean {
  const pattern = call.kind === "glob" ? call.pattern : call.kind === "grep" ? call.glob : undefined;
  if (pattern !== undefined && pattern.trim() !== pattern) return true;
  const paths = isSearchCall(call) ? [effectiveSearchRoot(call, cwd), call.path ?? ""] : namedPaths(call);
  return paths.some((p) => p !== "" && isAmbiguousPath(expandTilde(p), cwd));
}

/** The file paths a file-tool call or a composed message names (not search roots). */
function namedPaths(call: ToolCall): string[] {
  if (isSendMessageCall(call)) {
    const message = messageOf(call);
    return message === undefined ? [] : attachmentPathsIn(message).map(expandTilde);
  }
  return (call.kind === "read" || call.kind === "write") && typeof call.path === "string" ? [call.path] : [];
}

/**
 * Under `memory/groups/<g>/` (or directly in groups/) for a `g` that is not
 * the turn's own folder spelled exactly: on a case-sensitive disk a case
 * variant is another folder. Judged as spelled and as the kernel would
 * resolve it (a link to groups/ itself, the folder named not existing yet).
 */
function spelledInOtherGroup(p: string, ctx: { cwd: string; memoryDir: string; ownGroupDir?: string }): boolean {
  const own = ctx.ownGroupDir?.split("/")[1];
  const expanded = expandTilde(p);
  const groupsDirs = [join(ctx.memoryDir, "groups"), realDir(join(ctx.memoryDir, "groups"), ctx.cwd, true)]
    .filter((d): d is string => d !== null);
  const paths = [abs(expanded, ctx.cwd), realResolve(expanded, ctx.cwd, true)];
  // An unresolvable path (a link loop) is refused, as everywhere else in the guard.
  if (paths[1] === null) return true;
  return paths.some((path) => groupsDirs.some((groups) => {
    if (!isInside(path!, groups) || foldPath(path!) === foldPath(groups)) return false;
    const segments = path!.split(sep);
    const depth = groups.split(sep).length;
    return segments.length === depth + 1 || segments[depth] !== own;
  }));
}

let warnedUnlistable = false;

/**
 * The folders under `memory/groups/` that belong to some group other than
 * `ownDir` (relative to memory/, `groups/<dir>`; undefined: the turn has no
 * single group, so every one is another's). Absolute. Read per call: a group
 * folder appears the first time that group saves something.
 */
export function otherGroupMemoryDirs(memoryDir: string, ownDir: string | undefined): string[] {
  const groupsDir = join(memoryDir, "groups");
  let names: string[];
  try {
    names = readdirSync(groupsDir);
  } catch (err) {
    if (isEnoent(err)) return [];
    // Which folders are another group's is unknown: all of groups/ is, the
    // turn's own folder included, rather than none.
    if (!warnedUnlistable) log.warn({ err, dir: groupsDir }, "Could not list the group memory folders; file tools reach none of them until it can be");
    warnedUnlistable = true;
    return [groupsDir];
  }
  warnedUnlistable = false;
  const own = ownDir?.split("/")[1];
  return names.filter((name) => name !== own).map((name) => join(groupsDir, name));
}

/**
 * Would this file-tool call (or search, or attachment) reach another group's
 * memory folder? Each such folder is judged exactly as private/ is (lexical,
 * real path, `..` under memory/, a search rooted at, in or above it), so a
 * link or a scan over groups/ does not get round it. Bash is not decided
 * here: its sandbox profile denies every group's folder but the turn's own
 * (`OtherGroupMemoryDeny`, ./group-fs-policy.ts).
 */
export function callReachesOtherGroupMemory(
  call: ToolCall,
  ctx: { cwd: string; memoryDir: string; ownGroupDir?: string; otherGroupDirs: readonly string[] },
): boolean {
  if (call.kind === "shell") return false;
  // As spelled, whether or not the folder exists yet: a path under groups/
  // in a folder not the turn's own (a file the tool would create included).
  if (namedPaths(call).some((p) => spelledInOtherGroup(p, ctx))) return true;
  if (ctx.otherGroupDirs.length === 0) return false;
  if (ctx.otherGroupDirs.some((dir) => callReachesPrivateMemory(call, { cwd: ctx.cwd, memoryDir: ctx.memoryDir, privateDir: dir }))) return true;
  return callIsBarredSearch(call, { cwd: ctx.cwd, barredDirs: ctx.otherGroupDirs });
}

/** {@link callReachesOtherGroupMemory} for a Claude tool call. */
export function isOtherGroupMemoryAccess(
  toolName: string,
  toolInput: unknown,
  ctx: { cwd: string; memoryDir: string; ownGroupDir?: string; otherGroupDirs: readonly string[] },
): boolean {
  return callReachesOtherGroupMemory(claudeToolCall(toolName, toolInput), ctx);
}
