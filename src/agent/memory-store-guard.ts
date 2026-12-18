// PreToolUse guard: Markdown under memory/ is written by the memory tools only.
import { statSync } from "node:fs";
import { isAbsolute, join, relative, resolve as pathResolve } from "node:path";
import { log } from "../logger.js";
import type { ToolCall, ToolGate } from "../runtime/tool-gate.js";
import { ALLOW, deny } from "../runtime/tool-gate.js";
import { asPreToolUseHook, claudeToolCall } from "./claude-tool-call.js";
import { abs, bashTokens, foldPath, isInside, pathCandidates, realResolve } from "./permission-paths.js";
import { argumentWords, commandSegments, commandWordIndex, expandTilde, redirectTargets } from "./bash-write-targets.js";

/**
 * Why memory has a write guard of its own: the memory tools (src/mcp/
 * memory-tools.ts) are the one way memory is written, so that their checks
 * hold — the version check, the old version kept before a loss, the
 * description, the size limits, the audience. A file tool that writes
 * `memory/x.md` directly skips every one of them.
 *
 * Installed on every session except a sub-session (whose own guard keeps it
 * out of all of `memory/`). It applies to the subagents a session starts too:
 * the SDK runs PreToolUse hooks for their tool calls (with `agent_id`).
 *
 * What it refuses, on `memory/**\/*.md` (lexical, symlink-resolved,
 * case-folded; `incoming-*` attachment folders excepted):
 * - Write / Edit / MultiEdit / NotebookEdit;
 * - Bash WRITES: a `>`/`>>` redirection (a heredoc appended with `cat >>`
 *   included), `tee`, `cp`/`mv`/`ln` onto a `.md` (or a `.md` copied into a
 *   memory folder), `rm`/`unlink`/`truncate`/`touch`/`sed -i`/`perl -i`/`dd of=`
 *   on one, and `rm`/`rmdir`/`mv` of a memory folder or of memory/ itself.
 * Reads (Read, Grep, Glob, `cat`) are not judged.
 *
 * Like the todo guard, the Bash arm is a text filter on a shell it does not
 * sandbox: an interpreter can write a path the text never spells. It guards
 * against habit, not against an adversary.
 *
 * `memory.storeGuard` sets the mode: `enforce` (default) denies, `warn`
 * allows and logs who wrote what (to find an install's remaining direct
 * writers before enforcing), `off` does nothing. Not on a private-memory-barred
 * turn (a group's, or a summoned one): there it always denies, because the
 * shared core it would write goes into the owner's own prompt.
 */
export type MemoryStoreGuardMode = "enforce" | "warn" | "off";

export const MEMORY_STORE_WRITE_DENIAL =
  "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation.";

const FILE_WRITERS: ReadonlySet<string> = new Set(["tee", "cp", "mv", "rm", "rmdir", "unlink", "ln", "sed -i", "perl -i", "truncate", "dd", "touch"]);
/** Writers that remove what they name, so a folder (or memory/ itself, or an ancestor) counts. */
const DESTRUCTIVE: ReadonlySet<string> = new Set(["rm", "rmdir", "mv"]);

interface Ctx { cwd: string; memoryDir: string }

/** The spellings of memory/ to compare against: as configured, and its real path. */
function memoryRoots(ctx: Ctx): string[] {
  const roots = [abs(ctx.memoryDir, ctx.cwd)];
  const real = realResolve(ctx.memoryDir, ctx.cwd, true);
  if (real !== null && foldPath(real) !== foldPath(roots[0])) roots.push(real);
  return roots;
}

/** `p` relative to memory/ (folded), or undefined when it is not at or under it, by either spelling. */
function underMemory(p: string, ctx: Ctx): string | undefined {
  const expanded = expandTilde(p);
  const candidates = [abs(expanded, ctx.cwd)];
  const real = realResolve(expanded, ctx.cwd, true);
  if (real !== null) candidates.push(real);
  for (const root of memoryRoots(ctx)) {
    for (const c of candidates) {
      if (isInside(c, root)) return foldPath(relative(foldPath(root), foldPath(c)));
    }
  }
  return undefined;
}

/** Is memory/ at or inside `p` (`rm -rf ~/.tomo/workspace`)? */
function containsMemory(p: string, ctx: Ctx): boolean {
  const expanded = expandTilde(p);
  const targets = [abs(expanded, ctx.cwd)];
  const real = realResolve(expanded, ctx.cwd, true);
  if (real !== null) targets.push(real);
  return memoryRoots(ctx).some((root) => targets.some((t) => isInside(root, t)));
}

const isMarkdown = (p: string): boolean => /\.md$/i.test(p.replace(/\/+$/, ""));
/**
 * An attachment folder (`incoming-files/`) or something inside one. Only a
 * folder counts: a root-level `incoming-x.md` is a note.
 */
function inIncoming(rel: string, p?: string, cwd?: string): boolean {
  if (!rel.split("/")[0].startsWith("incoming-")) return false;
  return rel.includes("/") || (p !== undefined && cwd !== undefined && isDir(p, cwd));
}
/** Is `p` an existing folder (following links)? */
function isDir(p: string, cwd: string): boolean {
  try { return statSync(abs(expandTilde(p), cwd)).isDirectory(); } catch { return false; }
}
/** Could `p` be a folder: one that exists, or a name with no extension. */
function maybeDir(p: string, cwd: string): boolean {
  try { return statSync(abs(expandTilde(p), cwd)).isDirectory(); } catch { /* doesn't exist: judge the name */ }
  const last = p.replace(/\/+$/, "").split("/").pop() ?? "";
  return !last.includes(".");
}

/** A memory note this path names: a `.md` under memory/, outside the attachment folders. */
function isMemoryNote(p: string, ctx: Ctx): string | undefined {
  if (!isMarkdown(p)) return undefined;
  const rel = underMemory(p, ctx);
  if (rel === undefined || rel === "" || inIncoming(rel)) return undefined;
  return p;
}

/** For a destructive verb: memory/ itself, an ancestor of it, or a folder in it (not an attachment folder). */
function isMemoryTree(p: string, ctx: Ctx): string | undefined {
  if (containsMemory(p, ctx)) return p;
  const rel = underMemory(p, ctx);
  if (rel === undefined || inIncoming(rel, p, ctx.cwd)) return undefined;
  return isMarkdown(p) || maybeDir(p, ctx.cwd) ? p : undefined;
}

/**
 * The memory path this call would write directly, or null: a write tool's
 * `path`, or a shell `command` that writes one. A call with neither (another
 * kind, or a field the runtime did not send as a string) is not a write.
 */
export function memoryStoreCallTarget(call: ToolCall, ctx: Ctx): string | null {
  if (call.kind === "write") return call.path === undefined ? null : (isMemoryNote(call.path, ctx) ?? null);
  if (call.kind === "shell" && call.command !== undefined) return bashMemoryWrite(call.command, ctx);
  return null;
}

/** {@link memoryStoreCallTarget} for a Claude tool name and input. Exported for tests. */
export function memoryStoreWriteTarget(toolName: string, toolInput: unknown, ctx: Ctx): string | null {
  return memoryStoreCallTarget(claudeToolCall(toolName, toolInput), ctx);
}

/**
 * The command without its heredoc bodies: the lines after `<<EOF` up to the
 * closing `EOF` are data handed to the command, not commands. The line that
 * opens the heredoc stays, so `cat >> memory/x.md <<EOF` is still judged.
 */
export function withoutHeredocBodies(command: string): string {
  const out: string[] = [];
  let end: { word: string; tabs: boolean } | null = null;
  for (const line of command.split("\n")) {
    if (end) {
      const probe = end.tabs ? line.replace(/^\t+/, "") : line;
      if (probe === end.word) end = null;
      continue;
    }
    out.push(line);
    // `<<<` is a here-string (one word of input), not a heredoc.
    const m = /(?<!<)<<(?!<)(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][\w-]*))/.exec(line);
    if (m) end = { word: m[2] ?? m[3] ?? m[4], tabs: m[1] === "-" };
  }
  return out.join("\n");
}

function bashMemoryWrite(command: string, ctx: Ctx): string | null {
  let cwd = ctx.cwd;
  for (const segment of commandSegments(withoutHeredocBodies(command).replace(/\$\(|`/g, "\n"))) {
    const tokens = bashTokens(segment);
    if (tokens[0] === "cd") {
      const target = tokens[1];
      if (target === undefined || target === "~") cwd = expandTilde("~");
      else if (target !== "-") cwd = isAbsolute(expandTilde(target)) ? expandTilde(target) : pathResolve(cwd, target);
      continue;
    }
    const here = { cwd, memoryDir: ctx.memoryDir };
    // Every `>` counts: a segment cut at `$(` can hold half of a quoted run.
    for (const t of redirectTargets(segment, true)) {
      const hit = isMemoryNote(t, here);
      if (hit) return hit;
    }
    // Words as the shell splits them (a quoted path keeps its spaces), without redirections.
    const words = argumentWords(segment);
    const at = commandWordIndex(words);
    const verb = at === -1 ? null : writerAt(words, at);
    if (!verb) continue;
    const args = words.slice(at + 1);
    const operands = args.flatMap((word) => pathCandidates(word)).filter((w) => !w.startsWith("-"));
    if (verb === "dd") {
      for (const of of args.filter((w) => w.startsWith("of=")).map((w) => w.slice(3))) {
        const hit = isMemoryNote(of, here);
        if (hit) return hit;
      }
      continue;
    }
    if (verb === "cp" || verb === "ln") {
      // Only the destination is written: the last operand, or `-t <dir>`.
      const t = args.indexOf("-t");
      const dest = t !== -1 && args[t + 1] !== undefined ? args[t + 1] : operands[operands.length - 1];
      const sources = t !== -1 ? operands.filter((o) => o !== dest) : operands.slice(0, -1);
      if (dest === undefined) continue;
      const hit = isMemoryNote(dest, here) ?? (sources.some((src) => isMarkdown(src) || maybeDir(src, cwd)) ? intoMemoryFolder(dest, here) : undefined);
      if (hit) return hit;
      continue;
    }
    if (verb === "mv") {
      // mv removes its sources and writes its destination.
      const dest = operands[operands.length - 1];
      const sources = operands.slice(0, -1);
      for (const s of sources) {
        const hit = isMemoryTree(s, here);
        if (hit) return hit;
      }
      if (dest !== undefined) {
        const hit = isMemoryNote(dest, here) ?? (sources.some((src) => isMarkdown(src) || maybeDir(src, cwd)) ? intoMemoryFolder(dest, here) : undefined);
        if (hit) return hit;
      }
      continue;
    }
    for (const o of operands) {
      const hit = DESTRUCTIVE.has(verb) ? isMemoryTree(o, here) : isMemoryNote(o, here);
      if (hit) return hit;
    }
  }
  return null;
}

/** A folder under memory/ (not an attachment folder) a `.md` is copied or moved into. */
function intoMemoryFolder(dest: string, ctx: Ctx): string | undefined {
  if (isMarkdown(dest)) return undefined;
  const rel = underMemory(dest, ctx);
  if (rel === undefined || inIncoming(rel, dest, ctx.cwd)) return undefined;
  return dest;
}

function writerAt(tokens: string[], at: number): string | null {
  const word = tokens[at].split("/").pop() ?? "";
  if (word === "sed" || word === "perl") return tokens.slice(at + 1).some((t) => /^-[a-zA-Z]*i/.test(t)) ? `${word} -i` : null;
  return FILE_WRITERS.has(word) ? word : null;
}

/**
 * Decide one call: the target when it is a direct memory write, else null.
 * When the judgement itself throws, a call whose input names a memory `.md`
 * counts as one, everything else goes through.
 */
export function memoryGuardCallTarget(call: ToolCall, ctx: Ctx, judge: (call: ToolCall, ctx: Ctx) => string | null = memoryStoreCallTarget): string | null {
  try {
    return judge(call, ctx);
  } catch (err) {
    // The raw input, not the normalized fields: whatever made the judgement
    // throw may be in a field no kind carries, and the search is over all of it.
    let text: string;
    try { text = JSON.stringify(call.input) ?? ""; } catch { text = String(call.input); }
    const hits = (text.includes(ctx.memoryDir) || /(^|[^\w-])memory\//.test(text)) && /\.md\b/i.test(text);
    log.warn({ err, tool: call.name, denied: hits }, "Memory-store guard failed to judge a tool call");
    return hits ? "(unreadable call naming memory/)" : null;
  }
}

/** {@link memoryGuardCallTarget} for a Claude tool name and input, with a judge of the same shape. */
export function memoryGuardTarget(toolName: string, toolInput: unknown, ctx: Ctx, judge = memoryStoreWriteTarget): string | null {
  return memoryGuardCallTarget(claudeToolCall(toolName, toolInput), ctx, (call, c) => judge(call.name, call.input, c));
}

/**
 * The gate. `mode`, `memoryDir` and `barred` are read per call; `barred` (the
 * turn is private-memory-barred) makes it `enforce` whatever the mode.
 */
export function memoryStoreGate(
  sessionKey: string | undefined,
  cwd: string,
  workspaceDir: () => string,
  mode: () => MemoryStoreGuardMode,
  barred: (agentId?: string) => boolean = () => false,
): ToolGate {
  return (call) => {
    const m = barred(call.caller?.agentId) ? "enforce" : mode();
    if (m === "off") return ALLOW;
    const target = memoryGuardCallTarget(call, { cwd, memoryDir: join(workspaceDir(), "memory") });
    if (target === null) return ALLOW;
    // The type can be there without an id: the session's own thread in a session that runs as an agent.
    const { agentType, agentId } = call.caller ?? {};
    const who = { key: sessionKey, tool: call.name, path: target, ...(agentType ? { agentType } : {}), ...(agentId ? { agentId } : {}) };
    if (m === "warn") {
      log.warn(who, "Direct write to memory (memory.storeGuard: warn, allowed)");
      return ALLOW;
    }
    log.warn(who, "Blocked a direct write to memory");
    return deny(MEMORY_STORE_WRITE_DENIAL);
  };
}

/** {@link memoryStoreGate} as the Claude PreToolUse hook: one entry that fails closed. */
export function memoryStoreGuardHooks(
  sessionKey: string | undefined,
  cwd: string,
  workspaceDir: () => string,
  mode: () => MemoryStoreGuardMode,
  barred: (agentId?: string) => boolean = () => false,
) {
  return asPreToolUseHook(memoryStoreGate(sessionKey, cwd, workspaceDir, mode, barred));
}
