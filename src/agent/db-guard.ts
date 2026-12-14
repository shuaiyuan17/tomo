// PreToolUse guard: Tomo's database is written by Tomo only.
import { dirname, isAbsolute, resolve as pathResolve } from "node:path";
import { dbFamily } from "../db/index.js";
import { maintenanceLockPath } from "../db/lock.js";
import { log } from "../logger.js";
import { ALLOW, deny, type ToolCall, type ToolGate } from "../runtime/tool-gate.js";
import { asPreToolUseHook, claudeToolCall } from "./claude-tool-call.js";
import { bashTokens, pathCandidates } from "./permission-paths.js";
import { commandSegments, expandTilde, landsIn } from "./bash-write-targets.js";
import { commandWordIndex, writesTodoStore } from "./todo-store-guard.js";

/**
 * The same guard as the todo store's (todo-store-guard.ts), for
 * `~/.tomo/data/tomo.db` and its `-wal`/`-shm`/`-journal` files, on every
 * session: file tools and Bash writers (redirections, `cp`/`mv`/`rm`/...,
 * `sed -i`) aimed at them are denied, and so is `sqlite3` opening the database
 * without `-readonly` — `sqlite3 tomo.db 'delete from …'` is the habit this
 * exists to stop. Deleting the -wal of a live database loses committed data.
 *
 * Groups and summoned turns never reach the file anyway: their Bash runs in
 * the kernel sandbox, which denies all of `data/` (group-fs-policy.ts), the
 * sidecars included. Like the todo guard this is a text filter on an
 * unsandboxed shell, a guard against habit rather than an adversary.
 */
export const DB_WRITE_DENIAL =
  "Tomo's database (`~/.tomo/data/tomo.db`, with its -wal/-shm files) is written only by Tomo itself. Read it with `tomo db dump <table>`, `tomo db check` or `sqlite3 -readonly`; change state through Tomo's tools.";

/** Would this call write the database (or open it writable with sqlite3)? */
export function writesDb(call: ToolCall, ctx: { cwd: string; dbPath: string }): boolean {
  // And the maintenance lock (~/.tomo/tomo.lock, src/db/lock.ts): deleting it
  // while the daemon holds it would let `tomo db repair` lock a new file and
  // run beside the daemon. The database is always <tomoHome>/data/tomo.db.
  const family = [...dbFamily(ctx.dbPath), ...dbFamily(maintenanceLockPath(dirname(dirname(ctx.dbPath))))];
  if (family.some((file) => writesTodoStore(call, { cwd: ctx.cwd, todosDir: file }))) return true;
  return call.kind === "shell" && call.command !== undefined && sqliteOpensWritable(call.command, family, ctx.cwd);
}

/** {@link writesDb} for a Claude tool call. Exported for tests. */
export function isDbWrite(toolName: string, toolInput: unknown, ctx: { cwd: string; dbPath: string }): boolean {
  return writesDb(claudeToolCall(toolName, toolInput), ctx);
}

/** A `sqlite3` (or `sqlite3`-like CLI) whose arguments name the database, without `-readonly`. */
function sqliteOpensWritable(command: string, family: string[], startCwd: string): boolean {
  let cwd = startCwd;
  for (const segment of commandSegments(command.replace(/\$\(|`/g, "\n"))) {
    const tokens = bashTokens(segment);
    if (tokens[0] === "cd") {
      const target = tokens[1];
      if (target === undefined || target === "~") cwd = expandTilde("~");
      else if (target !== "-") cwd = isAbsolute(expandTilde(target)) ? expandTilde(target) : pathResolve(cwd, target);
      continue;
    }
    const at = commandWordIndex(tokens);
    if (at === -1) continue;
    const word = tokens[at].split("/").pop() ?? "";
    if (!/^sqlite3?$|^litecli$|^sqlite-utils$/.test(word)) continue;
    const args = tokens.slice(at + 1);
    if (args.some((a) => a === "-readonly" || a === "--readonly")) continue;
    if (args.flatMap((a) => pathCandidates(a)).some((p) => landsIn(p, family, cwd, false))) return true;
  }
  return false;
}

/** The guard. `dbPath` is resolved per call; if that throws, the call is refused (a gate that throws is a refusal). */
export function dbGate(sessionKey: string | undefined, cwd: string, dbPath: () => string): ToolGate {
  return (call) => {
    let denied: boolean;
    const path = dbPath();
    try {
      denied = writesDb(call, { cwd, dbPath: path });
    } catch (err) {
      // Same fallback as the todo guard, over the raw input: deny only a call that names the database.
      let text: string;
      try { text = JSON.stringify(call.input) ?? ""; } catch { text = String(call.input); }
      denied = text.includes(path) || /tomo\.db/.test(text);
      log.warn({ err, tool: call.name, denied }, "Database guard failed to judge a tool call");
    }
    if (!denied) return ALLOW;
    log.warn({ key: sessionKey, tool: call.name }, "Blocked a direct write to Tomo's database");
    return deny(DB_WRITE_DENIAL);
  };
}

/** {@link dbGate} as the PreToolUse hook. */
export function dbGuardHooks(sessionKey: string | undefined, cwd: string, dbPath: () => string) {
  return asPreToolUseHook(dbGate(sessionKey, cwd, dbPath));
}
