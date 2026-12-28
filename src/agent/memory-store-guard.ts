// PreToolUse guard: Markdown under memory/ is written by the memory tools only.
import { statSync } from "node:fs";
import { join, relative } from "node:path";
import { log } from "../logger.js";
import type { ToolCall, ToolGate } from "../runtime/tool-gate.js";
import { ALLOW, deny } from "../runtime/tool-gate.js";
import { asPreToolUseHook } from "./claude-tool-call.js";
import { abs, bothReadings, foldPath, isInside, namesByNumber, pathCandidates, realResolve } from "./permission-paths.js";
import { isSpaceMemoryPath, SPACES_MEMORY_DIR } from "../workspace/memory-index.js";
import { argumentWords, storeCommandSegments, commandWordIndex, expandTilde, writerAt, redirectTargets } from "./bash-write-targets.js";

/**
 * Markdown under memory/ is written only by the memory tools, so their checks
 * hold (version check, old version kept, description, size limits, audience).
 * On every session but a sub-session (whose own guard closes all of memory/),
 * subagents included. Refuses on `memory/**\/*.md` (lexical, symlink-resolved,
 * case-folded; `incoming-*` excepted) the file write tools and Bash writes:
 * redirections, `tee`, `cp`/`mv`/`ln` onto a `.md`, `rm`/`truncate`/`touch`/
 * `sed -i`/`dd of=` on one, and removing a memory folder or memory/ itself.
 * The Bash arm is a text filter: it guards against habit, not an adversary.
 *
 * `memory.storeGuard`: `enforce` (default), `warn` (allow and log, to find
 * direct writers), `off`. A private-memory-barred turn always denies: the
 * shared core it would write goes into the owner's prompt. So does a write
 * into the spaces' memory (`private/spaces/`), which only each space writes:
 * a guard against slips by literal path, not a boundary (a script can still write).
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
  const root = abs(ctx.memoryDir, ctx.cwd);
  const real = realResolve(ctx.memoryDir, ctx.cwd, true);
  return real !== null && foldPath(real) !== foldPath(root) ? [root, real] : [root];
}

/**
 * The paths a write to `p` may land on: as spelled (tidied, as the CLI's file
 * tools read it), resolved in the kernel's order, and the tidied path resolved
 * (`notes/x/../link` opens where `notes/link` leads).
 */
function landingsOf(p: string, ctx: Ctx): string[] {
  const expanded = expandTilde(p);
  return [abs(expanded, ctx.cwd), ...bothReadings(expanded, ctx.cwd, true).filter((real) => real !== null)];
}

/** `landing` relative to memory/ (folded), or undefined when it is not at or under it. */
function relToMemory(landing: string, ctx: Ctx): string | undefined {
  for (const root of memoryRoots(ctx)) {
    if (isInside(landing, root)) return foldPath(relative(foldPath(root), foldPath(landing)));
  }
  return undefined;
}

/** `p` relative to memory/ (folded), or undefined when it is not at or under it, by any landing. */
function underMemory(p: string, ctx: Ctx): string | undefined {
  for (const landing of landingsOf(p, ctx)) {
    const rel = relToMemory(landing, ctx);
    if (rel !== undefined) return rel;
  }
  return undefined;
}

/** Is memory/ at or inside `p` (`rm -rf ~/.tomo/workspace`)? */
function containsMemory(p: string, ctx: Ctx): boolean {
  const targets = landingsOf(p, ctx);
  return memoryRoots(ctx).some((root) => targets.some((t) => isInside(root, t)));
}

const isMarkdown = (p: string): boolean => /\.md$/i.test(p.replace(/\/+$/, ""));
/**
 * An attachment folder (`incoming-files/`) or something inside one. Only a
 * folder counts: a root-level `incoming-x.md` is a note.
 */
function inIncoming(rel: string, p?: string, cwd?: string): boolean {
  if (!rel.startsWith("incoming-")) return false;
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

/**
 * A memory note this path names: a `.md` under memory/, outside the attachment
 * folders. Judged at each landing, by the name there: `MEMORY.md/.` is
 * `MEMORY.md` once tidied, and a link named `notes.txt` may lead to one.
 */
function isMemoryNote(p: string, ctx: Ctx): string | undefined {
  if (namesByNumber(expandTilde(p), ctx.cwd)) return p;
  // A `.md` spelled under memory/ by any landing, whatever lies there.
  if (isMarkdown(p)) {
    const rel = underMemory(p, ctx);
    if (rel !== undefined && rel !== "" && !inIncoming(rel)) return p;
  }
  for (const landing of landingsOf(p, ctx)) {
    if (!isMarkdown(landing)) continue;
    const rel = relToMemory(landing, ctx);
    if (rel !== undefined && rel !== "" && !inIncoming(rel)) return p;
  }
  return undefined;
}

/** For a destructive verb: memory/ itself, an ancestor of it, or a folder in it (not an attachment folder). */
function isMemoryTree(p: string, ctx: Ctx): string | undefined {
  if (namesByNumber(expandTilde(p), ctx.cwd) || containsMemory(p, ctx)) return p;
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

/**
 * The command without its heredoc bodies: the lines after `<<EOF` up to the
 * closing `EOF` are data handed to the command, not commands. The line that
 * opens the heredoc stays, so `cat >> memory/x.md <<EOF` is still judged.
 */
function withoutHeredocBodies(command: string): string {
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
    const word = m?.[2] ?? m?.[3] ?? m?.[4];
    if (word !== undefined) end = { word, tabs: m?.[1] === "-" };
  }
  return out.join("\n");
}

function bashMemoryWrite(command: string, ctx: Ctx): string | null {
  return bashMemoryWrites(command, ctx, false)[0] ?? null;
}

/** The memory paths a command writes: the first only, or with `all` every one (for the spaces' check). */
function bashMemoryWrites(command: string, ctx: Ctx, all: boolean): string[] {
  const writes = new MemoryWrites(all);
  for (const { segment, cwd } of storeCommandSegments(withoutHeredocBodies(command), ctx.cwd)) {
    addSegmentWrites(segment, { cwd, memoryDir: ctx.memoryDir }, writes);
    if (writes.full) break;
  }
  return writes.found;
}

/** Memory paths found so far, in order. Without `all`, the first fills it: nothing after it is judged. */
class MemoryWrites {
  readonly found: string[] = [];

  constructor(private readonly all: boolean) {}

  /** No more is wanted: one path was found, and not every one is asked for. */
  get full(): boolean {
    return !this.all && this.found.length > 0;
  }

  /** Keep `hit`, if there is one. */
  add(hit: string | undefined): void {
    if (hit) this.found.push(hit);
  }
}

/** Add what one command segment writes to `writes`, stopping once it is full. */
function addSegmentWrites(segment: string, here: Ctx, writes: MemoryWrites): void {
  // Every `>` counts: a segment cut at `$(` can hold half of a quoted run.
  for (const t of redirectTargets(segment, true)) {
    writes.add(isMemoryNote(t, here));
    if (writes.full) return;
  }
  // Words as the shell splits them (a quoted path keeps its spaces), without redirections.
  const words = argumentWords(segment);
  const at = commandWordIndex(words);
  const verb = at === -1 ? null : writerAt(words, at, FILE_WRITERS);
  if (!verb) return;
  const args = words.slice(at + 1);
  const operands = args.flatMap((word) => pathCandidates(word)).filter((w) => !w.startsWith("-"));
  if (verb === "dd") {
    for (const of of args.filter((w) => w.startsWith("of=")).map((w) => w.slice(3))) {
      writes.add(isMemoryNote(of, here));
      if (writes.full) return;
    }
    return;
  }
  if (verb === "cp" || verb === "ln") {
    writes.add(memoryPathCopiedTo(args, operands, here));
    return;
  }
  if (verb === "mv") {
    addMoveWrites(operands, here, writes);
    return;
  }
  for (const o of operands) {
    writes.add(DESTRUCTIVE.has(verb) ? isMemoryTree(o, here) : isMemoryNote(o, here));
    if (writes.full) return;
  }
}

/** The memory path a `cp` or `ln` writes, if any: only its destination is written, the last operand or `-t <dir>`. */
function memoryPathCopiedTo(args: readonly string[], operands: readonly string[], here: Ctx): string | undefined {
  const t = args.indexOf("-t");
  const dest = t !== -1 && args[t + 1] !== undefined ? args[t + 1] : operands[operands.length - 1];
  const sources = t !== -1 ? operands.filter((o) => o !== dest) : operands.slice(0, -1);
  if (dest === undefined) return undefined;
  return memoryPathAt(dest, sources, here);
}

/** `mv` removes its sources and writes its destination: add each memory path it touches, stopping once `writes` is full. */
function addMoveWrites(operands: readonly string[], here: Ctx, writes: MemoryWrites): void {
  const dest = operands[operands.length - 1];
  const sources = operands.slice(0, -1);
  for (const s of sources) {
    writes.add(isMemoryTree(s, here));
    if (writes.full) return;
  }
  if (dest !== undefined) writes.add(memoryPathAt(dest, sources, here));
}

/** The memory path a copy or move of `sources` to `dest` writes, if any: a memory note, or a memory folder a `.md` or a folder goes into. */
function memoryPathAt(dest: string, sources: readonly string[], here: Ctx): string | undefined {
  return isMemoryNote(dest, here) ?? (sources.some((src) => isMarkdown(src) || maybeDir(src, here.cwd)) ? intoMemoryFolder(dest, here) : undefined);
}

/** A folder under memory/ (not an attachment folder) a `.md` is copied or moved into. */
function intoMemoryFolder(dest: string, ctx: Ctx): string | undefined {
  if (isMarkdown(dest)) return undefined;
  const rel = underMemory(dest, ctx);
  if (rel === undefined || inIncoming(rel, dest, ctx.cwd)) return undefined;
  return dest;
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

/** Does any path the call writes (every one in a command, not only the first) reach the spaces' memory? */
function writesSpaceMemory(call: ToolCall, first: string, ctx: Ctx): boolean {
  let targets = [first];
  if (call.kind === "shell" && call.command !== undefined) {
    try { targets = bashMemoryWrites(call.command, ctx, true); } catch { /* judged by the first, which was found */ }
  }
  return targets.some((t) => reachesSpaceMemory(t, ctx));
}

/** The spaces' memory, or a folder holding it: only each space writes there (its memory tools), in every mode. */
function reachesSpaceMemory(target: string, ctx: Ctx): boolean {
  const rel = underMemory(target, ctx);
  if (rel === undefined) return containsMemory(target, ctx);
  return rel === "" || isSpaceMemoryPath(rel) || `${SPACES_MEMORY_DIR}/`.startsWith(`${rel.replace(/\/+$/, "")}/`);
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
    const ctx = { cwd, memoryDir: join(workspaceDir(), "memory") };
    const target = memoryGuardCallTarget(call, ctx);
    if (target === null) return ALLOW;
    const m = barred(call.caller?.agentId) || writesSpaceMemory(call, target, ctx) ? "enforce" : mode();
    if (m === "off") return ALLOW;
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
