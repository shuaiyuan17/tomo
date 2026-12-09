/**
 * Read-only probes of what a channel needs, shared by `tomo doctor` and the
 * `tomo init` wizard. None of them writes anything or sends a message.
 */
import { execFile } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { DEFAULT_CHAT_DB_PATH } from "../channels/imsg-rpc.js";

export type TelegramTokenCheck =
  | { kind: "ok"; username: string; id: number }
  | { kind: "rejected" }
  | { kind: "unreachable"; detail: string };

/** Telegram's getMe: who the token belongs to. Read-only. */
export async function checkTelegramToken(
  token: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<TelegramTokenCheck> {
  let res: Response;
  try {
    res = await fetchFn(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    return { kind: "unreachable", detail: e?.name === "TimeoutError" ? "timed out" : "network error" };
  }
  // 401: a revoked or mistyped token; 404: not a token at all.
  if (res.status === 401 || res.status === 404) return { kind: "rejected" };
  try {
    const body = await res.json() as { ok?: boolean; result?: { username?: unknown; id?: unknown } };
    if (res.ok && body.ok && typeof body.result?.username === "string" && typeof body.result.id === "number") {
      return { kind: "ok", username: body.result.username, id: body.result.id };
    }
  } catch { /* not JSON */ }
  return { kind: "unreachable", detail: `HTTP ${res.status}` };
}

/** `<cliPath> --version`, or null when it does not run. */
export function imsgVersion(cliPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cliPath, ["--version"], { timeout: 5_000 }, (err, stdout) => resolve(err ? null : String(stdout).trim().split("\n")[0] || "installed"));
  });
}

/**
 * Read the first bytes of the Messages database from this process: null when
 * that works. "no-access" is what a missing Full Disk Access looks like.
 * A plain file read, not SQLite: even a read-only SQLite connection may
 * create or touch the database's -wal / -shm files.
 */
export function chatDbReadError(path = DEFAULT_CHAT_DB_PATH): "missing" | "no-access" | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    readSync(fd, Buffer.alloc(16), 0, 16, 0);
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "no-access";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* read-only */ }
  }
}
