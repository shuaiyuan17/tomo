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
 * The private-memory predicates for one tool call, kept free of config so the
 * web process can ask them too (it hides the output of a call that reached
 * memory/private); private-memory-guard.ts re-exports them. Each judges a
 * runtime-neutral `ToolCall`; the Claude-name variants (`isPrivateMemoryAccess`,
 * `barredSearch`, …) go through `claudeToolCall`. `""` is a string: a rule that
 * reads it as "not given" says so with its own truthiness test.
 */

/**
 * Spelled out, not imported from `mcp/internal-server.ts`, to keep the whole
 * tool surface out of the hooks' import graph;
 * `tests/summon-private-tools.test.ts` pins it to `TOMO_INTERNAL_MCP_NAME`.
 */
export const SEND_MESSAGE_TOOL = "mcp__tomo-internal__send_message";

/** {@link SEND_MESSAGE_TOOL} as a `ToolCall` carries it: the MCP server and its tool. */
const SEND_MESSAGE_SERVER = "tomo-internal";
const SEND_MESSAGE_NAME = "send_message";

/**
 * Is this call `send_message`? By the normalized server and tool, whatever a
 * runtime calls it; a `name` that is not a string is never this tool.
 */
export function isSendMessageCall(call: ToolCall): boolean {
  return call.kind === "mcp" && typeof call.name === "string"
    && call.server === SEND_MESSAGE_SERVER && call.tool === SEND_MESSAGE_NAME;
}

/** The text a `send_message` call would send, read from the raw input. */
export function messageOf(call: ToolCall): string | undefined {
  if (!call.input || typeof call.input !== "object") return undefined;
  const message = (call.input as Record<string, unknown>).message;
  return typeof message === "string" ? message : undefined;
}

/** Every value a composed message would hand a channel to open: the `MEDIA:`
 *  paths and the `STICKER:` values, by the delivery paths' own extraction. On
 *  iMessage a sticker is a local path (`~` expanded, with a plain file send as
 *  fallback); a Telegram `file_id` judged as a path lands nowhere, so checking
 *  every sticker costs nothing. */
export function attachmentPathsIn(message: string): string[] {
  const { mediaPaths, stickerIds } = extractAttachments(message);
  return [...mediaPaths, ...stickerIds];
}

/**
 * {@link landsInPrivate} for a tool's path, as spelled and with `~` expanded: a
 * file tool expands `~` and `path.resolve` does not. Stands on its own, since
 * an unsandboxed group skips the path policy that also expands `~`.
 */
function toolPathLandsIn(p: string, ctx: { cwd: string; memoryDir: string; privateDir: string }): boolean {
  if (landsInPrivate(p, ctx)) return true;
  const expanded = expandTilde(p);
  return expanded !== p && landsInPrivate(expanded, ctx);
}

/**
 * Would this file-tool call write at or inside Tomo's home? Reading a scene
 * stays open; the home is the owner conversation's alone. Same three rules as
 * {@link landsInPrivate}; shell writes are the sandbox profile's job.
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
 * Would this call reach one of `dataDirs` (Tomo's state: transcripts, the
 * inbox, the usage ledger)? Barred for reads and writes, judged like private
 * memory with each dir as both tree and barred dir. Bash is the profile's job.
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
 * `p` as spelled (absolute) and as the kernel resolves it, folded; null when it
 * cannot be resolved (a link loop), which a deny caller treats as a refusal.
 */
function spellings(p: string, cwd: string): string[] | null {
  const real = realResolve(p, cwd, true);
  if (real === null) return null;
  return [...new Set([foldPath(abs(p, cwd)), foldPath(real)])];
}

/**
 * The base directory the CLI searches for an absolute Glob pattern (which
 * replaces `path`): up to the last `/` before the first glob character, or the
 * parent when there is none. Mirrors Claude Code 2.1.325's `extractGlobBaseDirectory`.
 */
function absoluteGlobBaseDir(pattern: string): string {
  const firstGlob = pattern.search(/[*?[{]/);
  if (firstGlob === -1) return dirname(pattern);
  const literal = pattern.slice(0, firstGlob);
  const cut = literal.lastIndexOf("/");
  return cut <= 0 ? "/" : literal.slice(0, cut);
}

/**
 * The directory a search really walks, `~`-expanded, not resolved: an absolute
 * glob pattern's base directory, else `path`, else the cwd.
 */
export function effectiveSearchRoot(call: SearchCall, cwd: string): string {
  const pattern = call.kind === "glob" ? call.pattern : undefined;
  const spelledPattern = pattern ? expandTilde(pattern) : "";
  const pathArg = call.path ? expandTilde(call.path) : cwd;
  return call.kind === "glob" && isAbsolute(spelledPattern) ? absoluteGlobBaseDir(spelledPattern) : pathArg;
}

/**
 * Would this search walk a barred directory? On a barred turn the root alone
 * decides: at, inside or above a barred dir is refused, since judging the
 * pattern leaks (`Grep({ path: "~/.tomo", glob: "data/usage/*.ndjson" })`).
 * Roots and dirs are compared as spelled and as resolved; an unresolvable root,
 * a pattern climbing with `..`, and a Grep filter whose absolute literal
 * prefix could reach a barred dir are refused.
 */
export function callIsBarredSearch(call: ToolCall, ctx: { cwd: string; barredDirs: readonly string[] }): boolean {
  if (!isSearchCall(call)) return false;
  // The pattern that selects files; a grep's expression matches contents.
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

/** Does this call reach private memory? Conservative; false positives are
 *  tolerable, since Read on a named public file is always open. File tools: the
 *  path ({@link landsInPrivate}). Glob and Grep: the root, then the pattern or
 *  filter against probe paths (ripgrep recurses by default). `send_message`: a
 *  `MEDIA:`/`STICKER:` path, since the attachment is the read. Bash: the
 *  over-broad {@link bashTouchesMemory}, never the deciding arm (the gate
 *  sandboxes the shell). Containment is case-folded throughout. */
export function isPrivateMemoryAccess(
  toolName: string,
  toolInput: unknown,
  ctx: { cwd: string; memoryDir: string; privateDir: string },
): boolean {
  return callReachesPrivateMemory(claudeToolCall(toolName, toolInput), ctx);
}

/**
 * {@link isPrivateMemoryAccess} on a `ToolCall`. A `list` is not judged here:
 * {@link callIsBarredSearch} judges it by its root.
 */
export function callReachesPrivateMemory(
  call: ToolCall,
  ctx: { cwd: string; memoryDir: string; privateDir: string },
): boolean {
  // Checked on the raw input: an absent field and a non-object input look
  // alike normalized, and a search with no fields still searches the cwd.
  if (!call.input || typeof call.input !== "object") return false;

  switch (call.kind) {
    case "read":
    case "write":
      return typeof call.path === "string" && toolPathLandsIn(call.path, ctx);
    case "glob": {
      // `""` is kept here, unlike in the search-root rule: it resolves to the cwd.
      const rootRaw = typeof call.path === "string" ? call.path : ctx.cwd;
      if (toolPathLandsIn(rootRaw, ctx)) return true;
      const pattern = call.pattern ?? "";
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

/** Does the call name a path, search root or attachment that is not one file to everyone ({@link isAmbiguousPath})? */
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
 * Under `memory/groups/<g>/` for a `g` that is not the turn's own folder
 * spelled exactly (a case variant is another folder on a case-sensitive disk),
 * as spelled and as resolved, whether or not it exists yet.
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
 * The absolute folders under `memory/groups/` of groups other than `ownDir`
 * (`groups/<dir>`; undefined: every one). Read per call: a folder appears the
 * first time its group saves something.
 */
export function otherGroupMemoryDirs(memoryDir: string, ownDir: string | undefined): string[] {
  const groupsDir = join(memoryDir, "groups");
  let names: string[];
  try {
    names = readdirSync(groupsDir);
  } catch (err) {
    if (isEnoent(err)) return [];
    // Unknown which are another's: all of groups/ is, the own folder included.
    if (!warnedUnlistable) log.warn({ err, dir: groupsDir }, "Could not list the group memory folders; file tools reach none of them until it can be");
    warnedUnlistable = true;
    return [groupsDir];
  }
  warnedUnlistable = false;
  const own = ownDir?.split("/")[1];
  return names.filter((name) => name !== own).map((name) => join(groupsDir, name));
}

/**
 * Would this call reach another group's memory folder? Each is judged as
 * private/ is, so a link or a scan over groups/ does not get round it. Bash:
 * the profile denies every group's folder but the turn's own (group-fs-policy.ts).
 */
export function callReachesOtherGroupMemory(
  call: ToolCall,
  ctx: { cwd: string; memoryDir: string; ownGroupDir?: string; otherGroupDirs: readonly string[] },
): boolean {
  if (call.kind === "shell") return false;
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
