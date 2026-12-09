/**
 * Read-only probes of what a channel needs, shared by `tomo doctor` and the
 * `tomo init` wizard. None of them writes anything or sends a message.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { DEFAULT_CHAT_DB_PATH } from "../channels/imsg-rpc.js";
import { loadNodeSqlite } from "../db/sqlite.js";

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
 * Read the Messages database once, read-only, from this process: null when
 * it works. "no-access" is what a missing Full Disk Access looks like.
 */
export function chatDbReadError(path = DEFAULT_CHAT_DB_PATH): "missing" | "no-access" | null {
  if (!existsSync(path)) return "missing";
  let db: { prepare(sql: string): { get(): unknown }; close(): void } | undefined;
  try {
    const { DatabaseSync } = loadNodeSqlite() as unknown as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => NonNullable<typeof db> };
    db = new DatabaseSync(path, { readOnly: true });
    db.prepare("SELECT 1 FROM message LIMIT 1").get();
    return null;
  } catch {
    return "no-access";
  } finally {
    try { db?.close(); } catch { /* read-only */ }
  }
}
