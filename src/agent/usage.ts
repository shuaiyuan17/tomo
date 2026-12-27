import { spawn } from "node:child_process";
import { formatLocale, ownerT, type Locale, type OwnerT, type OwnerText } from "../i18n/index.js";
import { tmpdir } from "node:os";
import { resolveClaudeExecutable } from "./claude-login.js";
import { credentialFailureText, readClaudeCredentials, UsageCredentialError, type ClaudeCredentials } from "./usage-credentials.js";
import { formatUsageReport, type UsageResponse } from "./usage-format.js";
import { childEnv } from "../child-env.js";
import { withoutCredentialEnv } from "./cli-credential-env.js";
import { CROSS_SESSION_CLI_ARGS } from "./cross-session-guard.js";

export { keychainErrorMessage } from "./usage-credentials.js";
export { formatCountdown, formatReset, formatUsageReport, subscriptionLabel, usageWindows } from "./usage-format.js";
export type { UsageResponse } from "./usage-format.js";

const USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_BETA = "oauth-2025-04-20";
const REQUEST_TIMEOUT_MS = 10_000;
/** Deadline for the delegated `claude -p /usage` token refresh (normally ~1s). */
const REFRESH_TIMEOUT_MS = 30_000;
/** After the deadline's SIGTERM, how long a child gets before SIGKILL. */
const REFRESH_KILL_GRACE_MS = 2_000;

/** "completed": Claude Code had its chance, so a stale token after is a real failure; the others: it never did. */
export type RefreshOutcome = "completed" | "timed_out" | "failed_to_start";

interface UsageDeps {
  fetchImpl?: typeof fetch;
  /** Sees every successfully parsed usage body (e.g. the quota history in usage/limits-log.ts). Must not throw; if it does, it is ignored. */
  onData?: (data: UsageResponse) => void;
  now?: () => number;
  /** Injectable token loader for tests; defaults to the real Keychain reader. */
  loadCredentials?: () => Promise<ClaudeCredentials>;
  /**
   * Ask Claude Code to refresh its stored OAuth token (under its own lock);
   * callers re-read the credentials to see. Tomo never writes them itself.
   */
  refreshCredentials?: () => Promise<RefreshOutcome>;
  /** `config.auth.method`: "api-key" has no cap, so the report is a pointer. Never inferred from the Keychain (a stale token lingers). */
  authMethod?: "subscription" | "api-key";
  /** Language of the `/usage` reply (default: config `locale`). */
  locale?: Locale;
}

/** The Claude subscription usage (5-hour and 7-day) as a chat report; every failure is a one-line message. Never throws. */
export async function buildUsageReport(deps: UsageDeps = {}): Promise<OwnerText> {
  // No locale: English text, and the system default for clock times.
  const locale = deps.locale ?? formatLocale();
  const result = await fetchUsage(deps);
  if (!result.ok) return result.render(locale ?? "en");
  // Malformed endpoint data is guarded per field; this catch is the backstop.
  try {
    return formatUsageReport(result.data, (deps.now ?? Date.now)(), result.subscriptionType, locale);
  } catch {
    return ownerT("usage", locale ?? "en")("failure.badResponse");
  }
}

/** Why usage could not be read, distinct so a UI can say which. */
type UsageFailure =
  | "api_key" | "no_token" | "credentials_unreadable" | "token_expired" | "refresh_pending"
  | "unauthorized" | "network" | "timeout" | "http_error" | "bad_response";
export type UsageResult =
  | { ok: true; data: UsageResponse; subscriptionType?: string }
  /** `message`: English (the web card); `render`: any locale. `rateLimited`: a 429, with its `Retry-After` when given. */
  | { ok: false; reason: UsageFailure; message: string; render: (locale: Locale) => OwnerText; rateLimited?: { retryAfterMs?: number } };
type UsageFailureResult = Extract<UsageResult, { ok: false }>;
const fail = (reason: UsageFailure, text: (t: OwnerT<"usage">) => OwnerText): UsageFailureResult =>
  ({ ok: false, reason, message: text(ownerT("usage", "en")), render: (locale) => text(ownerT("usage", locale)) });
/** A failed request (the web card's fallback uses it too). */
export const requestFailure = (kind: "timeout" | "network"): UsageResult =>
  kind === "timeout" ? fail("timeout", (t: OwnerT<"usage">) => t("failure.timeout")) : fail("network", (t: OwnerT<"usage">) => t("failure.network"));

/** The structured half of `/usage`: the parsed body or a classified failure with `/usage`'s text. Never throws. */
export async function fetchUsage(deps: UsageDeps = {}): Promise<UsageResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const loadCredentials = deps.loadCredentials ?? readClaudeCredentials;

  if (deps.authMethod === "api-key") {
    return fail("api_key", (t: OwnerT<"usage">) => t("failure.apiKey"));
  }

  let creds: ClaudeCredentials;
  try {
    creds = await loadCredentials();
  } catch (err) {
    return credentialReadFailure(err);
  }

  // A literal `null` parses fine (typeof "object") and would throw on
  // `.claudeAiOauth` outside any catch.
  if (!creds || typeof creds !== "object") {
    return fail("credentials_unreadable", (t: OwnerT<"usage">) => t("failure.malformed"));
  }

  const oauth = creds.claudeAiOauth;
  if (!hasAccessToken(oauth)) {
    return fail("no_token", (t: OwnerT<"usage">) => t("failure.noToken"));
  }
  return new UsageRead(deps, { fetchImpl, now, loadCredentials }, oauth).read();
}

/** Why the stored credentials could not be read. Only our own fixed messages reach the chat, never an arbitrary err.message. */
function credentialReadFailure(err: unknown): UsageFailureResult {
  if (!(err instanceof UsageCredentialError)) return fail("credentials_unreadable", (t: OwnerT<"usage">) => t("failure.credentialsGeneric"));
  const kind = err.kind;
  return fail(kind === "keychain_not_found" || kind === "file_missing" ? "no_token" : "credentials_unreadable",
    (t: OwnerT<"usage">) => credentialFailureText(t, kind));
}

/** What a usage read calls out to, as `fetchUsage` resolved it on entry. */
interface UsageIo {
  fetchImpl: typeof fetch;
  now: () => number;
  loadCredentials: () => Promise<ClaudeCredentials>;
}

/** Claude Code's stored OAuth credentials. */
type ClaudeOauth = NonNullable<ClaudeCredentials["claudeAiOauth"]>;

/** Stored credentials with an access token to send (any truthy one: the store's word is taken). */
function hasAccessToken(oauth: ClaudeOauth | undefined): oauth is ClaudeOauth & { accessToken: string } {
  return Boolean(oauth?.accessToken);
}

/** What asking the usage endpoint gave: its response, or the failure to report. */
type EndpointAnswer = { res: Response } | { failed: UsageResult };

/**
 * One usage read with a stored token: the credentials it sends, and what
 * refreshing them has done so far. Claude Code gets one refresh per read.
 */
class UsageRead {
  private refreshAttempted = false;
  private lastOutcome: RefreshOutcome | undefined;
  private oauth: ClaudeOauth;
  private token: string;

  constructor(
    private readonly deps: UsageDeps,
    private readonly io: UsageIo,
    oauth: ClaudeOauth & { accessToken: string },
  ) {
    this.oauth = oauth;
    this.token = oauth.accessToken;
  }

  async read(): Promise<UsageResult> {
    const refreshFailure = await this.refreshIfExpired();
    if (refreshFailure) return refreshFailure;
    const got = await this.request();
    if ("failed" in got) return got.failed;
    const refused = statusFailure(got.res, Boolean(this.oauth.refreshToken), this.lastOutcome, this.io.now);
    if (refused) return refused;
    return usageBody(got.res, this.deps, this.oauth.subscriptionType);
  }

  /**
   * An expired `expiresAt` is normal between turns; Claude Code refreshes on
   * its next call, so the refresh is delegated and the credentials re-read.
   * Writing a rotated refresh token here could break the agent.
   */
  private async refreshIfExpired(): Promise<UsageFailureResult | undefined> {
    if (!isExpired(this.oauth.expiresAt, this.io.now())) return undefined;
    if (!this.oauth.refreshToken) {
      return fail("token_expired", (t: OwnerT<"usage">) => t("failure.expired"));
    }
    this.refreshAttempted = true;
    const { outcome, oauth: fresh, readFailed } = await refreshAndReload(this.deps, this.io.loadCredentials);
    if (readFailed) return fail("credentials_unreadable", (t: OwnerT<"usage">) => t("failure.rereadFailed"));
    if (!fresh?.accessToken || isExpired(fresh.expiresAt, this.io.now())) {
      return outcome === "completed" ? fail("token_expired", (t: OwnerT<"usage">) => t("failure.refreshFailed")) : fail("refresh_pending", (t: OwnerT<"usage">) => t("failure.refreshPending"));
    }
    this.lastOutcome = outcome;
    this.oauth = fresh;
    this.token = fresh.accessToken;
    return undefined;
  }

  /**
   * The endpoint's response, or why there is none. A 401 with a future
   * `expiresAt` usually still means a stale token (another Claude Code process
   * rotated it after the read). Claude Code gets one chance to refresh;
   * retried once, only if the token changed.
   */
  private async request(): Promise<EndpointAnswer> {
    let res = await requestUsage(this.io.fetchImpl, this.token);
    if (typeof res === "string") return { failed: requestFailure(res) };
    if (res.status === 401 && this.oauth.refreshToken && !this.refreshAttempted) {
      const { outcome, oauth: fresh, readFailed } = await refreshAndReload(this.deps, this.io.loadCredentials);
      if (readFailed) return { failed: fail("credentials_unreadable", (t: OwnerT<"usage">) => t("failure.rereadFailed")) };
      this.lastOutcome = outcome;
      if (fresh?.accessToken && fresh.accessToken !== this.token && !isExpired(fresh.expiresAt, this.io.now())) {
        this.oauth = fresh;
        this.token = fresh.accessToken;
        res = await requestUsage(this.io.fetchImpl, this.token);
        if (typeof res === "string") return { failed: requestFailure(res) };
      }
    }
    return { res };
  }
}

/** The failure an endpoint's status means, or undefined for a 2xx. */
function statusFailure(res: Response, hasRefreshToken: boolean, lastOutcome: RefreshOutcome | undefined, now: () => number): UsageResult | undefined {
  if (res.status === 401 && hasRefreshToken) {
    // "It will refresh next turn" only when Claude Code never got to try.
    return lastOutcome === "completed" ? fail("unauthorized", (t: OwnerT<"usage">) => t("failure.rejectedAfterRefresh")) : fail("refresh_pending", (t: OwnerT<"usage">) => t("failure.refreshPending"));
  }
  if (res.status === 401 || res.status === 403) {
    return fail("unauthorized", (t: OwnerT<"usage">) => t("failure.unauthorized"));
  }
  if (res.status === 429) {
    const retryAfterMs = retryAfter(res.headers?.get?.("retry-after") ?? null, now());
    return { ...fail("http_error", (t: OwnerT<"usage">) => t("failure.http", { status: res.status })), rateLimited: retryAfterMs === undefined ? {} : { retryAfterMs } };
  }
  if (!res.ok) {
    return fail("http_error", (t: OwnerT<"usage">) => t("failure.http", { status: res.status }));
  }
  return undefined;
}

/** A 2xx response's body, shown to `deps.onData`. */
async function usageBody(res: Response, deps: UsageDeps, subscriptionType: string | undefined): Promise<UsageResult> {
  let data: unknown;
  try {
    data = await res.json();
  } catch (err) {
    if (isTimeout(err)) return requestFailure("timeout");
    return fail("bad_response", (t: OwnerT<"usage">) => t("failure.badResponse"));
  }
  // A body of literal `null` is not an error here: `/usage` renders it as an
  // empty report, and the web card as "no usage data".
  const body = (data ?? {}) as UsageResponse;
  try { deps.onData?.(body); } catch { /* an observer never breaks the read */ }
  return { ok: true, data: body, subscriptionType };
}

/** A `Retry-After` value (seconds, or an HTTP date) as milliseconds from `nowMs`; undefined when absent or unreadable. */
function retryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

/** True when a recorded `expiresAt` (ms epoch) is at or before `nowMs`. */
function isExpired(expiresAt: number | undefined, nowMs: number): boolean {
  return typeof expiresAt === "number" && expiresAt <= nowMs;
}

/** GET the usage endpoint, or "timeout"/"network". The signal covers the body too, so a stalled body aborts. */
async function requestUsage(fetchImpl: typeof fetch, token: string): Promise<Response | "timeout" | "network"> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(USAGE_ENDPOINT, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": OAUTH_BETA,
        Accept: "application/json",
      },
      signal,
    });
  } catch (err) {
    if (isTimeout(err)) return "timeout";
    // Never interpolate the raw error: a future fetch wrapper that echoed
    // request headers could leak the bearer token through err.message.
    return "network";
  }
}

/** Have Claude Code refresh, then re-read the credentials; `readFailed`: the re-read failed. Never throws. */
async function refreshAndReload(
  deps: UsageDeps,
  loadCredentials: () => Promise<ClaudeCredentials>,
): Promise<{ outcome: RefreshOutcome; oauth: NonNullable<ClaudeCredentials["claudeAiOauth"]> | null; readFailed: boolean }> {
  let outcome: RefreshOutcome;
  try {
    outcome = await (deps.refreshCredentials ?? (() => runClaudeRefresh(resolveClaudeExecutable())))();
  } catch {
    outcome = "failed_to_start";
  }
  try {
    const creds = await loadCredentials();
    if (!creds || typeof creds !== "object") return { outcome, oauth: null, readFailed: true };
    return { outcome, oauth: creds.claudeAiOauth ?? null, readFailed: false };
  } catch {
    return { outcome, oauth: null, readFailed: true };
  }
}

/** Arguments for the delegated refresh; exported for tests. */
export const CLAUDE_REFRESH_ARGS = ["-p", "/usage", "--safe-mode", "--no-session-persistence", ...CROSS_SESSION_CLI_ARGS] as const;

/**
 * Delegate the OAuth refresh to Claude Code: `claude -p /usage` refreshes an
 * expiring token at startup under its own lock, with no model call
 * (`--safe-mode`: no user hooks, plugins or MCP). Resolves by `timeoutMs`
 * (SIGTERM, then SIGKILL after `killGraceMs`); never throws; output discarded.
 */
export function runClaudeRefresh(
  binary: string,
  opts: {
    timeoutMs?: number;
    killGraceMs?: number;
    cwd?: string;
    /** Injectable for tests (a fake child gives deterministic signal handling). */
    spawnImpl?: typeof spawn;
  } = {},
): Promise<RefreshOutcome> {
  const timeoutMs = opts.timeoutMs ?? REFRESH_TIMEOUT_MS;
  const killGraceMs = opts.killGraceMs ?? REFRESH_KILL_GRACE_MS;
  return new Promise((resolve) => {
    let settled = false;
    const settle = (outcome: RefreshOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = (opts.spawnImpl ?? spawn)(binary, [...CLAUDE_REFRESH_ARGS], {
        cwd: opts.cwd ?? tmpdir(),
        // stdin ignored: `-p` would otherwise wait on an open stdin pipe.
        stdio: ["ignore", "ignore", "ignore"],
        // The default login's: without what no Claude CLI child inherits (cli-credential-env.ts).
        env: withoutCredentialEnv(childEnv(), "any"),
      });
    } catch {
      settle("failed_to_start");
      return;
    }

    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => {
      // Resolve now, independent of the child; then make sure it dies.
      settle("timed_out");
      if (exited) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, killGraceMs);
    }, timeoutMs);

    child.once("error", () => {
      exited = true;
      clearTimeout(deadline);
      clearTimeout(killTimer);
      settle("failed_to_start");
    });
    child.once("exit", () => {
      exited = true;
      clearTimeout(deadline);
      clearTimeout(killTimer);
      settle("completed");
    });
  });
}

/** AbortSignal.timeout aborts with a "TimeoutError" DOMException; a manually
 *  aborted request surfaces as "AbortError". Treat both as a timeout. */
function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}
