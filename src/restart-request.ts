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
 * How long a request survives across turns.
 *
 * Not applied to the end-of-turn fallback: a turn ending is evidence that its
 * own request is current, however long the turn ran (a tool loop can spend
 * half an hour between `tomo restart` and the turn's end). Gating on age
 * there would silently break the promise the CLI already printed.
 *
 * The TTL is for a request that outlived its turn (the daemon died, the
 * session was torn down). Those are swept at startup, and a marker surfacing
 * that late, in some later turn, is refused: age is the only signal, and a
 * restart out of nowhere is worse than a missed one.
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
  /**
   * A Bash result carried a valid marker, but its request file was already
   * gone: something else claimed it (another process sharing the request
   * directory), so the promised restart will not come from here. Nothing was
   * removed; reported so that is never silent.
   */
  | { reason: "missing"; requestId: string };

export type RestartRequestDiscard = RestartRequestDiscardDetail & { path: string };

/**
 * Discard notifications. A callback rather than a logger import: `tomo
 * restart` loads this module on the CLI side, and nothing under src/cli/
 * imports the logger (pino and the watch bus). The daemon passes a callback
 * that logs at warn.
 */
export type OnRestartRequestDiscard = (discard: RestartRequestDiscard) => void;

function isExpired(request: RestartRequest, now: number): boolean {
  const requestedAt = Date.parse(request.requestedAt);
  // An unparseable timestamp fails closed: a spurious restart is worse than a
  // missed one.
  if (!Number.isFinite(requestedAt)) return true;
  return now - requestedAt >= RESTART_REQUEST_TTL_MS;
}

/**
 * "unreadable" (gone, a permission, a directory) is left where it is: it may
 * be a request someone is still waiting on, so it is never removed as malformed.
 */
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
 * Drop every request this daemon can never honour.
 *
 * Called once at daemon startup: the only thing between a previous daemon's
 * pending requests and a spurious restart. A request still inside the TTL
 * when its daemon died looks live, so the next daemon's first unrelated turn
 * end would claim it and restart, announcing a reason from before the outage.
 * `daemonPid` tells them apart: anything not filed by this process is gone,
 * whatever its age.
 *
 * Returns the number of files removed, for the startup log.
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

/**
 * Take every request for `sessionKey` off disk, oldest first.
 *
 * Malformed files encountered on the way are discarded and reported; other
 * sessions' requests are left alone (their own session's turn end, or the next
 * startup sweep, deals with them). Reporting the claimed ones is the caller's
 * job, because only the caller knows whether it is about to act on one.
 */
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
 * Claim every request belonging to `sessionKey`, returning the one to act on.
 *
 * The end-of-turn fallback. `consumeRestartRequestFromToolResult` is the happy
 * path and fires mid-turn; this makes the CLI's "Tomo will restart" true even
 * when the marker never reached a tool result. No TTL here (see
 * RESTART_REQUEST_TTL_MS).
 *
 * Every request for the session is claimed, not just the returned one: two
 * `tomo restart` calls in one turn are one restart, and a second file left
 * behind would fire again after the daemon came back. The extras are
 * reported as superseded; the returned one is the caller's to report or act on.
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

/**
 * Claim every request for `sessionKey` and honour none of them.
 *
 * For the two cases where a restart must not happen but the files must not
 * survive either: one is already in flight, or the daemon is deliberately
 * going down. Every claimed request is reported, so a restart the owner was
 * promised never disappears without a line saying so. Returns how many were
 * dropped.
 */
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
  /**
   * The session that can claim this request: always the one whose shell ran
   * the command, the only session whose turn end and tool results the daemon
   * matches it against.
   */
  sessionKey: string;
  /**
   * PID of the daemon whose session filed this. Only that process may act on
   * it: honouring the file on a new daemon would mean a restart out of nowhere
   * at the end of some unrelated turn.
   */
  daemonPid: number;
  reason?: string;
  /**
   * Session the reason is about, when `tomo restart --session <other>` names
   * one explicitly. Kept apart from `sessionKey` so an explicit attribution
   * cannot file the request under a session that will never claim it.
   */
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
  // Written under a name the scanners skip (not ending in `.json`), then
  // renamed into place: other sessions claim or sweep every `.json` here and
  // delete one they cannot parse, so a request must never be visible
  // half-written.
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

/**
 * Env switch that stops the daemon from launching the restart helper:
 * `TOMO_RESTART_HELPER=off`. Set by the test setup (tests/setup/isolate-home.ts),
 * where `process.argv[1]` is the test runner, not the tomo CLI, and a claimed
 * request would otherwise start a real detached `<runner> restart` process.
 * A test that exercises the launch mocks `spawn` and unsets it.
 */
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

/**
 * Consume only the request named by an observed Bash result from the same
 * session. Seeing this marker is the acknowledgement boundary: the SDK has
 * emitted the tool-result event, so restarting can no longer replace it with
 * the CLI's misleading interrupted/rejected fallback.
 */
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
