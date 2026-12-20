import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isEnoent } from "./fs-utils.js";
import { defaultRuntimePaths } from "./runtime-paths.js";
import { TOMO_SESSION_KEY_ENV } from "./restart-reason.js";
import { childEnv } from "./child-env.js";

const RESTART_REQUEST_MARKER = "TOMO_RESTART_REQUEST:";
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_REQUEST_DIR = join(dirname(defaultRuntimePaths.restartReasonFile), "restart-requests");

/**
 * For a request that outlived its turn: swept at startup, refused when it
 * surfaces later (a restart from nowhere is worse than a missed one). Not
 * applied to the end-of-turn fallback: a turn ending proves its own request
 * current, however long it ran.
 */
export const RESTART_REQUEST_TTL_MS = 10 * 60 * 1000;

/** Why a request file was thrown away, for callers to log. */
type RestartRequestDiscardDetail =
  | { reason: "expired"; request: RestartRequest }
  | { reason: "malformed" }
  /** Filed by a session of a daemon that is no longer this process. */
  | { reason: "foreign-daemon"; request: RestartRequest }
  /** A restart for this session is already in flight. */
  | { reason: "superseded"; request: RestartRequest }
  /** The daemon is going down on purpose; a restart would resurrect it. */
  | { reason: "shutting-down"; request: RestartRequest }
  /** The marker was valid but another process claimed the file first; reported so it is never silent. */
  | { reason: "missing"; requestId: string };

export type RestartRequestDiscard = RestartRequestDiscardDetail & { path: string };

/** A callback, not the logger: `tomo restart` loads this module, and src/cli/ never imports the logger. */
export type OnRestartRequestDiscard = (discard: RestartRequestDiscard) => void;

function isExpired(request: RestartRequest, now: number): boolean {
  const requestedAt = Date.parse(request.requestedAt);
  // An unparseable timestamp fails closed: a spurious restart is worse than a
  // missed one.
  if (!Number.isFinite(requestedAt)) return true;
  return now - requestedAt >= RESTART_REQUEST_TTL_MS;
}

/** "unreadable" is left in place: someone may still be waiting on it. */
function readRequest(path: string): RestartRequest | "malformed" | "unreadable" {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return "unreadable";
  }
  return parseRequest(raw) ?? "malformed";
}

function parseRequest(raw: string): RestartRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const request = parsed as RestartRequest;
  if (typeof request.id !== "string" || !REQUEST_ID_RE.test(request.id)) return null;
  if (typeof request.sessionKey !== "string" || request.sessionKey === "") return null;
  if (typeof request.requestedAt !== "string") return null;
  // Fail closed: a request not attributable to a daemon cannot be shown to
  // belong to this one.
  if (!Number.isInteger(request.daemonPid) || request.daemonPid <= 0) return null;
  return request;
}

/** False when it was already gone. */
function removeFile(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch {
    // Already gone, or not ours to remove.
    return false;
  }
}

function discard(
  path: string,
  detail: RestartRequestDiscardDetail,
  onDiscard?: OnRestartRequestDiscard,
): boolean {
  // Only report what was removed, so the count a caller logs matches the
  // restarts that will not happen.
  if (!removeFile(path)) return false;
  onDiscard?.({ path, ...detail });
  return true;
}

function listRequestFiles(requestDir: string): string[] {
  try {
    return readdirSync(requestDir).filter((name) => name.endsWith(".json"));
  } catch {
    return []; // No directory yet: no requests.
  }
}

/**
 * At startup: anything not filed by this daemon's pid goes, whatever its age,
 * or the first unrelated turn end would restart for a reason from before the
 * outage. Returns how many were removed.
 */
export function sweepStaleRestartRequests(
  requestDir: string = DEFAULT_REQUEST_DIR,
  now: number = Date.now(),
  onDiscard?: OnRestartRequestDiscard,
  currentDaemonPid: number = process.pid,
): number {
  let removed = 0;
  for (const name of listRequestFiles(requestDir)) {
    const path = join(requestDir, name);
    const request = readRequest(path);
    if (request === "unreadable") continue;
    if (request === "malformed") {
      if (discard(path, { reason: "malformed" }, onDiscard)) removed += 1;
      continue;
    }
    if (request.daemonPid !== currentDaemonPid) {
      if (discard(path, { reason: "foreign-daemon", request }, onDiscard)) removed += 1;
      continue;
    }
    if (!isExpired(request, now)) continue;
    if (discard(path, { reason: "expired", request }, onDiscard)) removed += 1;
  }
  return removed;
}

/** A request file that has been removed from disk and is now ours to decide on. */
interface ClaimedRequest {
  request: RestartRequest;
  /** The path it was read from, for a log line to name. */
  path: string;
}

/** Oldest first; malformed files discarded and reported, other sessions' left alone. Reporting the claimed ones is the caller's. */
function claimForSession(
  sessionKey: string,
  requestDir: string,
  onDiscard?: OnRestartRequestDiscard,
): ClaimedRequest[] {
  const claimed: ClaimedRequest[] = [];
  for (const name of listRequestFiles(requestDir)) {
    const path = join(requestDir, name);
    const request = readRequest(path);
    if (request === "unreadable") continue;
    if (request === "malformed") {
      discard(path, { reason: "malformed" }, onDiscard);
      continue;
    }
    if (request.sessionKey !== sessionKey) continue;
    if (removeFile(path)) claimed.push({ request, path });
  }
  // Oldest first: it carries the reason the owner is actually waiting on.
  claimed.sort((a, b) => Date.parse(a.request.requestedAt) - Date.parse(b.request.requestedAt));
  return claimed;
}

/**
 * The end-of-turn fallback, so "Tomo will restart" holds when the marker never
 * reached a tool result. No TTL. Claims all the session's requests (two
 * `tomo restart`s are one restart), reporting the extras as superseded.
 */
export function takePendingRestartRequest(
  sessionKey: string,
  requestDir: string = DEFAULT_REQUEST_DIR,
  onDiscard?: OnRestartRequestDiscard,
): RestartRequest | null {
  const [taken, ...extras] = claimForSession(sessionKey, requestDir, onDiscard);
  if (taken === undefined) return null;
  for (const extra of extras) {
    onDiscard?.({ path: extra.path, reason: "superseded", request: extra.request });
  }
  return taken.request;
}

/** When a restart is in flight or the daemon is going down: every claimed request is reported. */
export function drainRestartRequests(
  sessionKey: string,
  reason: "superseded" | "shutting-down",
  requestDir: string = DEFAULT_REQUEST_DIR,
  onDiscard?: OnRestartRequestDiscard,
): number {
  const claimed = claimForSession(sessionKey, requestDir, onDiscard);
  for (const { request, path } of claimed) {
    onDiscard?.({ path, reason, request });
  }
  return claimed.length;
}

export interface RestartRequest {
  id: string;
  /** The session whose shell ran the command: the only one matched against. */
  sessionKey: string;
  /** Only this daemon may act on it. */
  daemonPid: number;
  reason?: string;
  /** `--session <other>`; kept apart so attribution cannot file it under a session that never claims it. */
  attributedSessionKey?: string;
  requestedAt: string;
}

function requestPath(id: string, requestDir: string): string {
  return join(requestDir, `${id}.json`);
}

/** Persist a session-originated restart until its Bash result is observed. */
export function createRestartRequest(
  opts: {
    /** Session whose shell ran the command: the only one that can claim it. */
    sessionKey: string;
    /** Daemon that owns that session, from TOMO_DAEMON_PID. */
    daemonPid: number;
    reason?: string;
    /** Explicit `--session` attribution, when it names a different session. */
    attributedSessionKey?: string;
  },
  requestDir: string = DEFAULT_REQUEST_DIR,
): RestartRequest {
  mkdirSync(requestDir, { recursive: true });
  const request: RestartRequest = {
    id: randomUUID(),
    sessionKey: opts.sessionKey,
    daemonPid: opts.daemonPid,
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(opts.attributedSessionKey && opts.attributedSessionKey !== opts.sessionKey
      ? { attributedSessionKey: opts.attributedSessionKey }
      : {}),
    requestedAt: new Date().toISOString(),
  };
  // Written under a non-`.json` name, then renamed: others delete a `.json` they cannot parse.
  const path = requestPath(request.id, requestDir);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(request)}\n`, {
    encoding: "utf-8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw error;
  }
  return request;
}

export function formatRestartRequestResult(request: RestartRequest): string {
  return [
    "Restart scheduled. Tomo restarts as soon as this Bash result is recorded, or at the end of this turn if it is not.",
    `${RESTART_REQUEST_MARKER}${request.id}`,
  ].join("\n");
}

/** Set by tests/setup/isolate-home.ts: there argv[1] is the runner, and a launch would start a real `<runner> restart`. */
const RESTART_HELPER_ENV = "TOMO_RESTART_HELPER";

export function restartHelperDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[RESTART_HELPER_ENV]?.trim().toLowerCase() === "off";
}

export function restartWorkerInvocation(
  request: RestartRequest,
  cliPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const workerEnv = childEnv(env);
  delete workerEnv[TOMO_SESSION_KEY_ENV];
  return {
    command: process.execPath,
    args: [
      cliPath,
      "restart",
      ...(request.reason ? ["--reason", request.reason] : []),
      // Attribution, not the claim key: an explicit `--session` names where the
      // reason should be delivered, which need not be the session that ran the
      // command. Defaults to the filing session.
      "--session",
      request.attributedSessionKey ?? request.sessionKey,
    ],
    env: workerEnv,
  };
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => {
      if (!block || typeof block !== "object") return [];
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" ? [text] : [];
    })
    .join("\n");
}

/** Only the request named by an observed Bash result: once the SDK emitted it, restarting cannot replace it with an "interrupted" fallback. */
export function consumeRestartRequestFromToolResult(
  content: unknown,
  sessionKey: string,
  requestDir: string = DEFAULT_REQUEST_DIR,
  now: number = Date.now(),
  onDiscard?: OnRestartRequestDiscard,
): RestartRequest | null {
  const text = toolResultText(content);
  const markerIndex = text.indexOf(RESTART_REQUEST_MARKER);
  if (markerIndex === -1) return null;
  const id = text
    .slice(markerIndex + RESTART_REQUEST_MARKER.length)
    .split(/\s/, 1)[0];
  if (id === undefined || !REQUEST_ID_RE.test(id)) return null;

  const path = requestPath(id, requestDir);
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    // The marker proves the CLI filed this request and promised a restart. A
    // file gone by now was claimed by someone else: say so.
    if (isEnoent(err)) onDiscard?.({ path, reason: "missing", requestId: id });
    return null;
  }
  const request = parseRequest(raw);
  if (!request) return null;
  if (request.id !== id || request.sessionKey !== sessionKey) return null;
  // A marker this late acknowledges nothing the owner is still waiting on.
  if (isExpired(request, now)) {
    try {
      unlinkSync(path);
      onDiscard?.({ path, reason: "expired", request });
    } catch (err) {
      // Gone already: claimed elsewhere, which is the news. Any other failure
      // leaves the file for the startup sweep.
      if (isEnoent(err)) onDiscard?.({ path, reason: "missing", requestId: id });
    }
    return null;
  }
  try {
    unlinkSync(path);
  } catch (err) {
    // Claimed by someone else between the read and the unlink: as missing.
    if (isEnoent(err)) onDiscard?.({ path, reason: "missing", requestId: id });
    return null;
  }
  return request;
}
