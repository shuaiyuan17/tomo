/**
 * Read-only probes of what a channel needs, shared by `tomo doctor` and the
 * `tomo init` wizard. None of them writes anything or sends a message.
 */
import { execFile } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { DEFAULT_CHAT_DB_PATH } from "../channels/imsg-rpc.js";
import { isEnoent } from "../fs-utils.js";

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
    return isEnoent(err) ? "missing" : "no-access";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* read-only */ }
  }
}

export type TelegramSenders =
  | { kind: "ok"; senders: Array<{ id: string; name: string }> }
  /** Another program reads this bot's updates (a webhook, or a running Tomo). */
  | { kind: "busy" }
  /** A full page of older updates hides any new message (getUpdates returns 100 at most). */
  | { kind: "backlog" }
  | { kind: "unreachable"; detail: string };

/**
 * Who sent the bot exactly `code` in a private chat, from getUpdates.
 * Read-only: without an `offset` Telegram confirms nothing (the running Tomo
 * still gets every message later), and without `allowed_updates` the bot's
 * update subscription is left as it was. Matching a one-time code means a
 * stranger who happened to message the bot first is never offered as owner.
 */
export async function telegramPrivateSenders(
  token: string,
  code: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<TelegramSenders> {
  let res: Response;
  try {
    res = await fetchFn(`https://api.telegram.org/bot${token}/getUpdates`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return { kind: "unreachable", detail: (err as { name?: string })?.name === "TimeoutError" ? "timed out" : "network error" };
  }
  if (res.status === 409) return { kind: "busy" };
  try {
    const body = await res.json() as { ok?: boolean; result?: Array<{ message?: { text?: unknown; chat?: { type?: unknown }; from?: { id?: unknown; is_bot?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown } } }> };
    if (!res.ok || !body.ok || !Array.isArray(body.result)) return { kind: "unreachable", detail: `HTTP ${res.status}` };
    const seen = new Map<string, string>();
    for (const update of body.result) {
      const from = update.message?.from;
      if (update.message?.chat?.type !== "private" || !from || from.is_bot === true || typeof from.id !== "number") continue;
      if (typeof update.message.text !== "string" || update.message.text.trim() !== code) continue;
      const name = [from.first_name, from.last_name].filter((p): p is string => typeof p === "string" && p !== "").join(" ")
        + (typeof from.username === "string" ? ` (@${from.username})` : "");
      seen.set(String(from.id), name.trim() || String(from.id));
    }
    if (seen.size === 0 && body.result.length >= 100) return { kind: "backlog" };
    return { kind: "ok", senders: [...seen].map(([id, name]) => ({ id, name })) };
  } catch {
    return { kind: "unreachable", detail: `HTTP ${res.status}` };
  }
}
