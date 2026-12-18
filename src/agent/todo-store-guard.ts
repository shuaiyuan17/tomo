// PreToolUse guard: the todo store is written by the todo tools only.
import { isAbsolute, resolve as pathResolve } from "node:path";
import { log } from "../logger.js";
import { ALLOW, deny, type ToolCall, type ToolGate } from "../runtime/tool-gate.js";
import { asPreToolUseHook, claudeToolCall } from "./claude-tool-call.js";
import { bashTokens, pathCandidates } from "./permission-paths.js";
import { landsInPrivate } from "./private-memory-reach.js";
import { commandSegments, commandWordIndex, expandTilde, landsIn, redirectTargets } from "./bash-write-targets.js";

export { commandWordIndex };

/**
 * Why the todo store has a guard of its own, on EVERY session (the owner's
 * DM included): the todo rules — required fields, length limits, the open
 * cap, the snooze cap, four actions and no annotations — are only worth
 * anything if nothing else writes the file. An agent with Edit will fix a
 * JSON file by hand the moment a tool says no, and that is the failure the
 * primitive exists to stop (see `src/todos/store.ts`).
 *
 * Groups and summoned turns are already kept out of all of `data/` by the
 * private-memory guard (file tools denied, Bash in a kernel sandbox that
 * denies `data/` to reads and writes). This guard adds the owner's own,
 * unsandboxed turns, for writes:
 *
 * - Write / Edit / MultiEdit / NotebookEdit at or inside the store directory
 *   (lexical, symlink-resolved, and any `..` under it — the same
 *   `landsInPrivate` rules as the home guard);
 * - Bash WRITES only: a redirection, `tee`, `cp`/`mv`/`rm`/`ln`, `sed -i`,
 *   `perl -i`, `truncate` or `dd of=` whose target is in the store (or, for
 *   `rm`/`mv`, an ancestor of it: `rm -rf ~/.tomo/data`). Reads and quoted
 *   text are not judged. `cd` between segments is followed.
 *
 * The Bash arm is a text filter on an unsandboxed shell and cannot be complete
 * (an interpreter can assemble a path the text never spells). It is a guard
 * against habit, not against an adversary: the owner's DM is trusted, and the
 * adversarial case (a group steering the model) is the kernel sandbox's.
 * When the check itself throws, only a call whose input names the store is
 * denied (see {@link todoGateDecision}); the hook is also registered with
 * `onFailure: "block"` for anything that escapes.
 *
 * The guard judges a `ToolCall` (runtime/tool-gate.ts), so any runtime's
 * write or shell call is held to it: {@link writesTodoStore} reads only the
 * call's kind, `path` and `command`. The `(toolName, toolInput)` functions
 * are the same judgement for a Claude call.
 */

export const TODO_STORE_WRITE_DENIAL =
  "Tomo's todo store (`~/.tomo/data/todos/`) is written only through the todo tools, so their rules hold. Use todo_add, todo_list and todo_resolve (done, drop, snooze, handoff). Reading it (cat, `tomo todo list`) is fine.";

/** Shell writers judged by their targets. Anything else is let through. */
const WRITE_VERBS: ReadonlySet<string> = new Set(["tee", "cp", "mv", "rm", "rmdir", "unlink", "ln", "sed -i", "perl -i", "truncate", "dd"]);
/** Writers that destroy what they name, so an ancestor of the store counts (`rm -rf ~/.tomo/data`). */
const DESTRUCTIVE: ReadonlySet<string> = new Set(["rm", "rmdir", "mv"]);

/**
 * Would this call write the todo store directly? A call without a path or a
 * command (an input the adapter could not read: it never coerces) is not a
 * store write, and the tool will reject it on its own; only a call that hits
 * the store is denied. The db guard and the sub-session memory guard use this
 * with their own directory as `todosDir`.
 */
export function writesTodoStore(call: ToolCall, ctx: { cwd: string; todosDir: string }): boolean {
  if (call.kind === "write") {
    if (call.path === undefined) return false;
    return landsInPrivate(expandTilde(call.path), { cwd: ctx.cwd, memoryDir: ctx.todosDir, privateDir: ctx.todosDir });
  }
  if (call.kind !== "shell" || call.command === undefined) return false;
  return bashWritesInto(call.command, ctx);
}

/** {@link writesTodoStore} for a Claude tool call. Exported for tests. */
export function isTodoStoreWrite(toolName: string, toolInput: unknown, ctx: { cwd: string; todosDir: string }): boolean {
  return writesTodoStore(claudeToolCall(toolName, toolInput), ctx);
}

/**
 * Only WRITES: a `>`/`>>` redirection, or one of {@link WRITE_VERBS}, whose
 * target lands in the store. Quoted text (a grep pattern, a commit message)
 * and read-only commands pass. `cd` between segments is followed.
 */
function bashWritesInto(command: string, ctx: { cwd: string; todosDir: string }): boolean {
  let cwd = ctx.cwd;
  // `$(…)` and backticks start a command too.
  for (const segment of commandSegments(command.replace(/\$\(|`/g, "\n"))) {
    const tokens = bashTokens(segment);
    if (tokens[0] === "cd") {
      const target = tokens[1];
      if (target === undefined || target === "~") cwd = expandTilde("~");
      else if (target !== "-") cwd = isAbsolute(expandTilde(target)) ? expandTilde(target) : pathResolve(cwd, target);
      continue;
    }
    const redirects = redirectTargets(segment);
    if (redirects.some((t) => landsIn(t, [ctx.todosDir], cwd, false))) return true;
    const at = commandWordIndex(tokens);
    const verb = at === -1 ? null : writerAt(tokens, at);
    if (!verb) continue;
    const args = tokens.slice(at + 1);
    const paths = destinationsOf(verb, args) ?? args.flatMap((word) => pathCandidates(word));
    if (paths.some((p) => landsIn(p, [ctx.todosDir], cwd, DESTRUCTIVE.has(verb)))) return true;
  }
  return false;
}

/** The writer this command is, or null. `sed`/`perl` only with `-i`. */
function writerAt(tokens: string[], at: number): string | null {
  const word = tokens[at].split("/").pop() ?? "";
  if (word === "sed" || word === "perl") return tokens.slice(at + 1).some((t) => /^-[a-zA-Z]*i/.test(t)) ? `${word} -i` : null;
  return WRITE_VERBS.has(word) ? word : null;
}

/**
 * For writers whose SOURCE is only read, just the destination: `cp`/`ln`
 * write their last operand (or `-t <dir>`), `dd` its `of=`. Undefined for the
 * rest, whose every operand is written (`rm`, `tee`, `sed -i`, ... and `mv`,
 * which also removes its source).
 */
function destinationsOf(verb: string, args: string[]): string[] | undefined {
  if (verb === "dd") return args.filter((t) => t.startsWith("of=")).map((t) => t.slice(3));
  if (verb !== "cp" && verb !== "ln") return undefined;
  const t = args.indexOf("-t");
  if (t !== -1 && args[t + 1] !== undefined) return [args[t + 1]];
  const operands = args.filter((a) => !a.startsWith("-"));
  return operands.length ? [operands[operands.length - 1]] : [];
}

/**
 * Decide one call. When the judgement itself throws, the call is denied only
 * if its input names the store; everything else goes through, so a bug here
 * cannot shut down every tool.
 */
export function todoGateDecision(
  call: ToolCall,
  ctx: { cwd: string; todosDir: string },
  judge: typeof writesTodoStore = writesTodoStore,
): "deny" | "allow" {
  try {
    return judge(call, ctx) ? "deny" : "allow";
  } catch (err) {
    // The raw input, not the normalized fields: whatever went wrong, a call
    // that spells the store anywhere in what the runtime sent is refused.
    let text: string;
    try { text = JSON.stringify(call.input) ?? ""; } catch { text = String(call.input); }
    const hits = text.includes(ctx.todosDir) || /data\/todos(?![\w-])/.test(text);
    log.warn({ err, tool: call.name, denied: hits }, "Todo-store guard failed to judge a tool call");
    return hits ? "deny" : "allow";
  }
}

/** {@link todoGateDecision} for a Claude tool call. Exported for tests. */
export function todoGuardDecision(
  toolName: string,
  toolInput: unknown,
  ctx: { cwd: string; todosDir: string },
  judge: typeof isTodoStoreWrite = isTodoStoreWrite,
): "deny" | "allow" {
  return todoGateDecision(claudeToolCall(toolName, toolInput), ctx, (call, at) => judge(call.name, call.input, at));
}

/**
 * The guard. `todosDir` is resolved per call. Errors inside the decision are
 * handled there; anything that still escapes (`todosDir()` throwing) refuses
 * the call rather than lets it through (a gate that throws is a refusal).
 */
export function todoStoreGate(sessionKey: string | undefined, cwd: string, todosDir: () => string): ToolGate {
  return (call) => {
    if (todoGateDecision(call, { cwd, todosDir: todosDir() }) === "allow") return ALLOW;
    log.warn({ key: sessionKey, tool: call.name }, "Blocked a direct write to the todo store");
    return deny(TODO_STORE_WRITE_DENIAL);
  };
}

/** {@link todoStoreGate} as the PreToolUse hook. */
export function todoStoreGuardHooks(sessionKey: string | undefined, cwd: string, todosDir: () => string) {
  return asPreToolUseHook(todoStoreGate(sessionKey, cwd, todosDir));
}
