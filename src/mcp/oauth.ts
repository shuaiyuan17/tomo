import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { isEnoent, writeFileAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { ExternalMcpServerConfig, McpOAuthConfig } from "./external-config.js";
import { isRecord } from "../is-record.js";
import { McpOAuthError, systemErrorCode, toMcpOAuthError } from "./oauth-errors.js";
import { addressOf, AUTH_TIMEOUT_MS, parsePastedCallback, startCallbackServer } from "./oauth-callback.js";
import { OAuthProviderClient, providerUrl, supportsHeaders } from "./oauth-provider.js";

const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
/** A session's header is minted once, so without the sweep a token expiring mid-session is never replaced. */
export const TOKEN_REFRESH_SWEEP_INTERVAL_MS = 60 * 1000;
/**
 * Doubles from one sweep interval to an hour after an issuer rejection, so a
 * revoked token is not posted every minute but still recovers after an
 * outage. Only the sweep backs off.
 */
const REFRESH_BACKOFF_BASE_MS = TOKEN_REFRESH_SWEEP_INTERVAL_MS;
const REFRESH_BACKOFF_MAX_MS = 60 * 60 * 1000;
/** When `expires_in` is omitted: keeps the token within the sweep's reach. */
const DEFAULT_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;

/** Where the MCP OAuth tokens are stored (`McpOAuthManager`'s default). */
export function mcpOAuthTokenStorePath(workspaceDir: string): string {
  return join(workspaceDir, "secrets", "mcp-oauth.json");
}

export interface OAuthTokenRecord {
  /** The compare-and-set token (`updatedAt` can collide). Missing reads as 0. */
  revision?: number;
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: number;
  scope?: string;
  clientId?: string;
  clientSecret?: string;
  /** The provider's issuer identifier, which `clientId` belongs to. */
  authorizationServer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  resource?: string;
  /** The issuer dropped this client; the next browser flow registers a new one. */
  clientRejectedAt?: number;
  /** The configured id this provider rejected, once a registered client has replaced it: still this provider's, never sent to another. */
  replacedClientId?: string;
  updatedAt: number;
}

/** Why `/mcp login` could not start, a fixed kind of ours (what goes wrong once it has: McpOAuthError). */
export type McpLoginFailure = "unknown_server" | "no_oauth" | "no_headers" | "not_interactive";
const MCP_LOGIN_MESSAGES: Record<McpLoginFailure, (server: string) => string> = {
  unknown_server: (server) => `Unknown external MCP server "${server}"`,
  no_oauth: (server) => `MCP server "${server}" does not use OAuth`,
  no_headers: (server) => `MCP server "${server}" cannot use OAuth headers`,
  not_interactive: (server) => `MCP server "${server}" did not start an interactive OAuth flow`,
};

export class McpLoginError extends Error {
  constructor(readonly kind: McpLoginFailure, readonly server: string) {
    super(MCP_LOGIN_MESSAGES[kind](server));
    this.name = "McpLoginError";
  }
}

interface TokenStoreFile {
  mcpOAuth?: Record<string, OAuthTokenRecord>;
}

export interface McpOAuthManagerOptions {
  workspaceDir: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  tokenStorePath?: string;
  onServerAuthError?: (serverName: string, err: McpOAuthError) => void | Promise<void>;
  /** Best-effort notification after a fresh authenticated server config is ready. */
  onServerAuthReady?: (serverName: string, server: McpServerConfig) => void | Promise<void>;
}

export interface BuildServersWithAuthOptions {
  /** When it wins, authorization continues in the background and the server is left out of this session. */
  authorizationWaitMs?: number;
}

export interface ExternalMcpServerStatus {
  name: string;
  state: "connected" | "auth-pending" | "auth-failed" | "not-mounted";
  oauth: boolean;
  mounted: boolean;
  authRequired?: boolean;
  expiresAt?: number;
  updatedAt?: number;
  startedAt?: number;
  lastError?: McpOAuthError;
  lastErrorAt?: number;
}

/** `superseded`: a newer record was written meanwhile, so ours was discarded. */
export type TokenRefreshOutcome = "refreshed" | "failed" | "skipped" | "superseded";

/** Internal result of one refresh-token exchange (see refreshStoredToken). */
type TokenRefreshResult =
  | { outcome: "refreshed"; token: OAuthTokenRecord }
  | { outcome: "superseded"; token: OAuthTokenRecord | undefined }
  | { outcome: "failed"; error: unknown };

export interface McpLoginStart {
  url: string;
  reused: boolean;
  startedAt: number;
}

export type McpCallbackCompletion =
  | { status: "not-matched" }
  | { status: "unknown-state" }
  | { status: "ambiguous" }
  | { status: "already-completed"; serverName: string }
  | { status: "completed"; serverName: string; expiresAt?: number }
  | { status: "failed"; serverName: string; error: McpOAuthError };

type AuthBuildOutcome =
  | { status: "ready"; server: McpServerConfig }
  | { status: "failed" }
  | { status: "pending" };

interface ServerAuthBuild {
  promise: Promise<McpServerConfig>;
  startedAt: number;
  forceInteractive: boolean;
  authorizeUrl?: string;
  authorizeUrlReady: Promise<string | undefined>;
  resolveAuthorizeUrl: (url: string | undefined) => void;
}

interface PendingCallback {
  serverName: string;
  tokenStoreKey: string;
  startedAt: number;
  redirectUri: string;
  complete(code: string, state: string, iss: string | undefined): boolean;
  /** The provider sent the browser back with an error instead of a code. */
  fail(error: string, iss: string | undefined): boolean;
}

export class McpOAuthManager {
  private provider: OAuthProviderClient;
  private now: () => number;
  private tokenStorePath: string;
  private onServerAuthError?: (serverName: string, err: McpOAuthError) => void | Promise<void>;
  private onServerAuthReady?: (serverName: string, server: McpServerConfig) => void | Promise<void>;
  /** One interactive or refresh flow per configured server, so session churn
   * opens no duplicate callback listeners and sends no duplicate login links. */
  private serverAuthBuilds = new Map<string, ServerAuthBuild>();
  private pendingCallbacks = new Map<string, PendingCallback>();
  private completedCallbackStates = new Map<string, { serverName: string; completedAt: number }>();
  private serverFailures = new Map<string, { error: McpOAuthError; at: number }>();
  private chatCallbackCompletions = new Set<string>();
  /**
   * One exchange per store key on every path: several servers may share a
   * key, and a rotating issuer invalidates a refresh token on first use.
   */
  private tokenRefreshes = new Map<string, Promise<TokenRefreshResult>>();
  /** Per store key: how many refreshes in a row the issuer has rejected, and
   *  when the sweep may next spend the refresh token. Cleared by any
   *  successful write to the key (writeToken). */
  private refreshBackoff = new Map<string, { failures: number; nextAttemptAt: number }>();

  constructor(options: McpOAuthManagerOptions) {
    this.provider = new OAuthProviderClient(options.fetchImpl ?? fetch);
    this.now = options.now ?? Date.now;
    this.tokenStorePath = options.tokenStorePath ?? mcpOAuthTokenStorePath(options.workspaceDir);
    this.onServerAuthError = options.onServerAuthError;
    this.onServerAuthReady = options.onServerAuthReady;
  }

  async buildServersWithAuth(
    servers: Record<string, ExternalMcpServerConfig>,
    sendAuthorizeUrl: (serverName: string, url: string) => Promise<void>,
    options: BuildServersWithAuthOptions = {},
  ): Promise<Record<string, McpServerConfig>> {
    const result: Record<string, McpServerConfig> = {};
    for (const [name, entry] of Object.entries(servers)) {
      if (!entry.oauth) {
        result[name] = entry.server;
        continue;
      }

      const build = this.getOrStartServerAuthBuild(name, entry, servers, sendAuthorizeUrl);
      const outcome = options.authorizationWaitMs === undefined
        ? await this.waitForAuthBuild(build.promise)
        : await this.waitForAuthBuild(build.promise, options.authorizationWaitMs);
      if (outcome.status === "ready") result[name] = outcome.server;
    }
    return result;
  }

  getServerStatuses(
    servers: Record<string, ExternalMcpServerConfig>,
    mountedServerNames: ReadonlySet<string> = new Set(),
  ): ExternalMcpServerStatus[] {
    const store = this.readStore();
    return Object.entries(servers).map(([name, entry]) => {
      const mounted = mountedServerNames.has(name);
      const failure = this.serverFailures.get(name);
      if (!entry.oauth) {
        return {
          name,
          state: mounted ? "connected" : "not-mounted",
          oauth: false,
          mounted,
        };
      }

      const build = this.serverAuthBuilds.get(name);
      const token = store.mcpOAuth?.[entry.oauth.tokenStoreKey];
      const authRequired = !token || this.isExpiring(token);
      const shared = {
        name,
        oauth: true,
        mounted,
        authRequired,
        ...(token?.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
        ...(token?.updatedAt !== undefined ? { updatedAt: token.updatedAt } : {}),
        ...(failure ? { lastError: failure.error, lastErrorAt: failure.at } : {}),
      };
      if (build) return { ...shared, state: "auth-pending" as const, startedAt: build.startedAt };
      if (failure && authRequired) return { ...shared, state: "auth-failed" as const };
      return { ...shared, state: mounted ? "connected" as const : "not-mounted" as const };
    });
  }

  async startLogin(
    serverName: string,
    servers: Record<string, ExternalMcpServerConfig>,
  ): Promise<McpLoginStart> {
    const entry = servers[serverName];
    if (!entry) throw new McpLoginError("unknown_server", serverName);
    if (!entry.oauth) throw new McpLoginError("no_oauth", serverName);
    if (!supportsHeaders(entry.server)) throw new McpLoginError("no_headers", serverName);

    const existing = this.serverAuthBuilds.get(serverName);
    if (existing) {
      const url = existing.authorizeUrl ?? await existing.authorizeUrlReady;
      if (url) return { url, reused: true, startedAt: existing.startedAt };
      // The running build only refreshed. `/mcp login` still means "start
      // browser auth": once that build has settled and removed itself, start
      // a forced interactive one.
      try {
        await existing.promise;
      } catch {
        // A failed background build does not block the explicit retry below.
      }
    }

    const build = this.getOrStartServerAuthBuild(serverName, entry, servers, async () => {}, true);
    const url = build.authorizeUrl ?? await build.authorizeUrlReady;
    if (!url) {
      await build.promise;
      throw new McpLoginError("not_interactive", serverName);
    }
    return { url, reused: false, startedAt: build.startedAt };
  }

  async completeAuthorizationFromChat(text: string): Promise<McpCallbackCompletion> {
    this.pruneCompletedCallbackStates();
    const parsed = parsePastedCallback(text);
    if (!parsed) return { status: "not-matched" };

    let state = parsed.state;
    if (!state && "error" in parsed) {
      // Nothing but the address says whose it is: some other local app's is an ordinary link.
      state = [...this.pendingCallbacks].find(([, pending]) => addressOf(new URL(pending.redirectUri)) === parsed.address)?.[0];
      if (!state) return { status: "not-matched" };
    }
    if (!state) {
      if (this.pendingCallbacks.size !== 1) {
        return this.pendingCallbacks.size > 1 ? { status: "ambiguous" } : { status: "unknown-state" };
      }
      state = this.pendingCallbacks.keys().next().value as string;
    }

    const completed = this.completedCallbackStates.get(state);
    if (completed) return { status: "already-completed", serverName: completed.serverName };

    const pending = this.pendingCallbacks.get(state);
    if (!pending) return { status: "unknown-state" };
    const taken = "error" in parsed ? pending.fail(parsed.error, parsed.iss) : pending.complete(parsed.code, state, parsed.iss);
    if (!taken) {
      return { status: "already-completed", serverName: pending.serverName };
    }
    this.completedCallbackStates.set(state, { serverName: pending.serverName, completedAt: this.now() });

    const build = this.serverAuthBuilds.get(pending.serverName);
    if (!build) return { status: "failed", serverName: pending.serverName, error: new McpOAuthError("incomplete", { server: pending.serverName }) };
    this.chatCallbackCompletions.add(pending.serverName);
    try {
      await build.promise;
      const token = this.readStore().mcpOAuth?.[pending.tokenStoreKey];
      return {
        status: "completed",
        serverName: pending.serverName,
        ...(token?.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
      };
    } catch (err) {
      return {
        status: "failed",
        serverName: pending.serverName,
        error: toMcpOAuthError(err, pending.serverName),
      };
    } finally {
      this.chatCallbackCompletions.delete(pending.serverName);
    }
  }

  private getOrStartServerAuthBuild(
    serverName: string,
    entry: ExternalMcpServerConfig,
    servers: Record<string, ExternalMcpServerConfig>,
    sendAuthorizeUrl: (serverName: string, url: string) => Promise<void>,
    forceInteractive = false,
  ): ServerAuthBuild {
    const existing = this.serverAuthBuilds.get(serverName);
    if (existing) return existing;

    let resolveAuthorizeUrl!: (url: string | undefined) => void;
    const authorizeUrlReady = new Promise<string | undefined>((resolve) => { resolveAuthorizeUrl = resolve; });
    const build: ServerAuthBuild = {
      promise: Promise.resolve(entry.server),
      startedAt: this.now(),
      forceInteractive,
      authorizeUrlReady,
      resolveAuthorizeUrl,
    };
    const raw = Promise.resolve().then(() => this.withOAuthHeader(
      serverName,
      entry,
      async (name, url) => {
        build.authorizeUrl = url;
        build.resolveAuthorizeUrl(url);
        try {
          await sendAuthorizeUrl(name, url);
        } catch (err) {
          // Not the channel's own error: it may quote the message, and so the link.
          throw new McpOAuthError("link_not_sent", { code: systemErrorCode(err) });
        }
      },
      forceInteractive,
    ));
    const tracked = raw
      .then((server) => {
        this.serverFailures.delete(serverName);
        // Detached: a mount failure must not turn a stored token into an
        // OAuth failure.
        void Promise.resolve()
          .then(() => this.notifyAuthReady(serverName, server, entry, servers))
          .catch(() => {});
        return server;
      })
      .catch(async (err) => {
        const failure = toMcpOAuthError(err, serverName);
        this.serverFailures.set(serverName, { error: failure, at: this.now() });
        if (!this.chatCallbackCompletions.has(serverName)) {
          await this.onServerAuthError?.(serverName, failure);
        }
        throw failure;
      })
      .finally(() => {
        if (this.serverAuthBuilds.get(serverName) === build) this.serverAuthBuilds.delete(serverName);
        build.resolveAuthorizeUrl(undefined);
      });
    // A zero-wait session leaves this promise running: observe its rejection so
    // an unattended login timeout is not an unhandled rejection. The callback
    // above still reports it once.
    void tracked.catch(() => {});
    build.promise = tracked;
    this.serverAuthBuilds.set(serverName, build);
    return build;
  }

  private async waitForAuthBuild(
    build: Promise<McpServerConfig>,
    waitMs?: number,
  ): Promise<AuthBuildOutcome> {
    const settled = build.then<AuthBuildOutcome, AuthBuildOutcome>(
      (server) => ({ status: "ready", server }),
      () => ({ status: "failed" }),
    );
    if (waitMs === undefined) return settled;

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        settled,
        new Promise<AuthBuildOutcome>((resolve) => {
          timer = setTimeout(() => resolve({ status: "pending" }), Math.max(0, waitMs));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async withOAuthHeader(
    serverName: string,
    entry: ExternalMcpServerConfig,
    sendAuthorizeUrl: (serverName: string, url: string) => Promise<void>,
    forceInteractive = false,
  ): Promise<McpServerConfig> {
    if (!entry.oauth || !supportsHeaders(entry.server)) return entry.server;

    const token = await this.getFreshToken(serverName, entry.server, entry.oauth, sendAuthorizeUrl, forceInteractive);
    return withBearer(entry.server, token.accessToken);
  }

  /**
   * The only way a new token reaches running sessions. Never opens the
   * browser flow (no unprompted login links); a rejected refresh waits for the
   * next build or `/mcp login`. Returns the names refreshed.
   */
  async refreshExpiringTokens(servers: Record<string, ExternalMcpServerConfig>): Promise<string[]> {
    const refreshed: string[] = [];
    const visitedStoreKeys = new Set<string>();
    for (const [name, entry] of Object.entries(servers)) {
      const storeKey = entry.oauth?.tokenStoreKey;
      // One exchange per store key, however many servers share it.
      if (!storeKey || visitedStoreKeys.has(storeKey)) continue;
      visitedStoreKeys.add(storeKey);
      const outcome = await this.refreshServerToken(name, servers, { onlyIfExpiring: true });
      if (outcome === "refreshed") {
        for (const target of serversSharingStoreKey(servers, storeKey)) refreshed.push(target.name);
      }
    }
    return refreshed;
  }

  /**
   * The 401 path passes `onlyIfExpiring` false, so an early revocation is
   * retried. Only `refreshed` and `failed` spend a retry.
   */
  async refreshServerToken(
    serverName: string,
    servers: Record<string, ExternalMcpServerConfig>,
    options: { onlyIfExpiring?: boolean } = {},
  ): Promise<TokenRefreshOutcome> {
    const entry = servers[serverName];
    const oauth = entry?.oauth;
    if (!entry || !oauth || !supportsHeaders(entry.server)) return "skipped";
    const storeKey = oauth.tokenStoreKey;

    // Join an exchange in flight, before the build guard: a refreshing build is one.
    const joined = this.tokenRefreshes.get(storeKey);
    let result: TokenRefreshResult;
    if (joined) {
      result = await joined;
    } else {
      // An interactive flow owns the credential: its authorization-code grant
      // overwrites the key outright, so a refresh alongside it is wasted.
      if (this.hasInteractiveAuthBuildForStoreKey(servers, storeKey)) return "skipped";
      const existing = this.readStore().mcpOAuth?.[storeKey];
      if (!existing?.refreshToken) return "skipped";
      if (options.onlyIfExpiring && !this.isExpiring(existing)) return "skipped";
      // Only the sweep rests after a rejection (REFRESH_BACKOFF_BASE_MS); the
      // 401 path passes onlyIfExpiring false.
      if (options.onlyIfExpiring && this.isBackingOff(storeKey)) return "skipped";
      // A rejected client cannot refresh anything; the sweep waits for the
      // login that replaces it. Unlike the in-memory backoff, this flag
      // survives a restart.
      if (options.onlyIfExpiring && existing.clientRejectedAt) return "skipped";
      result = await this.refreshStoredToken(storeKey, existing, oauth);
    }

    // Every server bound to this key gets the new header, not just the one
    // whose 401 (or sweep slot) triggered the exchange.
    const targets = serversSharingStoreKey(servers, storeKey);
    if (result.outcome === "refreshed") {
      for (const target of targets) {
        this.serverFailures.delete(target.name);
        await this.onServerAuthReady?.(target.name, withBearer(target.server, result.token.accessToken));
      }
      return "refreshed";
    }
    if (result.outcome === "failed") {
      for (const target of targets) this.serverFailures.set(target.name, { error: toMcpOAuthError(result.error, target.name), at: this.now() });
      // Counted only by the caller that ran the exchange, or siblings that
      // joined it would multiply one rejection.
      if (!joined) this.noteRefreshFailure(storeKey, serverName, toMcpOAuthError(result.error, serverName));
      return "failed";
    }
    return "superseded";
  }

  private isBackingOff(storeKey: string): boolean {
    const state = this.refreshBackoff.get(storeKey);
    return state !== undefined && this.now() < state.nextAttemptAt;
  }

  /** Record and log a rejected refresh. The log line is the only sign a stored
   *  refresh token has died until a session build or a 401 surfaces it. */
  private noteRefreshFailure(storeKey: string, serverName: string, failure: McpOAuthError): void {
    const failures = (this.refreshBackoff.get(storeKey)?.failures ?? 0) + 1;
    const retryInMs = Math.min(REFRESH_BACKOFF_BASE_MS * 2 ** (failures - 1), REFRESH_BACKOFF_MAX_MS);
    this.refreshBackoff.set(storeKey, { failures, nextAttemptAt: this.now() + retryInMs });
    log.warn(
      { server: serverName, storeKey, failures, retryInMs, reason: failure.message },
      "MCP OAuth token refresh failed",
    );
  }

  /** The only place a refresh token is spent: single-flighted and written compare-and-set. */
  private refreshStoredToken(
    storeKey: string,
    existing: OAuthTokenRecord,
    oauth: McpOAuthConfig,
  ): Promise<TokenRefreshResult> {
    const inFlight = this.tokenRefreshes.get(storeKey);
    if (inFlight) return inFlight;

    const run = (async (): Promise<TokenRefreshResult> => {
      try {
        const refreshed = await this.refreshToken(existing, oauth);
        // A login stored a newer record meanwhile: ours derives from a likely
        // rotated token, so it is discarded.
        if (!this.writeTokenIfUnchanged(storeKey, refreshed, revisionOf(existing))) {
          return { outcome: "superseded", token: this.readStore().mcpOAuth?.[storeKey] };
        }
        return { outcome: "refreshed", token: refreshed };
      } catch (error) {
        if (error instanceof McpOAuthError && error.kind === "invalid_client" && existing.clientId) {
          this.markClientRejected(storeKey, existing.clientId, revisionOf(existing));
        }
        return { outcome: "failed", error };
      } finally {
        this.tokenRefreshes.delete(storeKey);
      }
    })();
    this.tokenRefreshes.set(storeKey, run);
    return run;
  }

  /** Siblings on the same store key too: they cannot heal themselves (the sweep sees a fresh record). */
  private async notifyAuthReady(
    serverName: string,
    server: McpServerConfig,
    entry: ExternalMcpServerConfig,
    servers: Record<string, ExternalMcpServerConfig>,
  ): Promise<void> {
    await this.onServerAuthReady?.(serverName, server);

    const storeKey = entry.oauth?.tokenStoreKey;
    if (!storeKey || !this.onServerAuthReady) return;
    const token = this.readStore().mcpOAuth?.[storeKey];
    if (!token) return;
    for (const target of serversSharingStoreKey(servers, storeKey)) {
      if (target.name === serverName) continue;
      await this.onServerAuthReady(target.name, withBearer(target.server, token.accessToken));
    }
  }

  /** A refreshing build does not count: it is joined, not skipped. */
  private hasInteractiveAuthBuildForStoreKey(
    servers: Record<string, ExternalMcpServerConfig>,
    storeKey: string,
  ): boolean {
    for (const [name, build] of this.serverAuthBuilds) {
      if (servers[name]?.oauth?.tokenStoreKey !== storeKey) continue;
      // `forceInteractive` is an explicit /mcp login; `authorizeUrl` means an
      // ordinary build has already fallen through to the browser flow.
      if (build.forceInteractive || build.authorizeUrl !== undefined) return true;
    }
    return false;
  }

  async getFreshToken(
    serverName: string,
    server: McpServerConfig,
    oauth: McpOAuthConfig,
    sendAuthorizeUrl: (serverName: string, url: string) => Promise<void>,
    forceInteractive = false,
  ): Promise<OAuthTokenRecord> {
    const storeKey = oauth.tokenStoreKey;
    // Not for `/mcp login`, whose grant supersedes the refresh anyway.
    const inFlight = forceInteractive ? undefined : this.tokenRefreshes.get(storeKey);
    if (inFlight) await inFlight;

    // A file that is there but can't be read says nothing about the token: fail
    // this build rather than ask the owner to log in again.
    let store: TokenStoreFile = {};
    try {
      store = this.loadStore();
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
    const existing = store.mcpOAuth?.[storeKey];
    if (!forceInteractive && existing && !this.isExpiring(existing)) return existing;

    if (!forceInteractive && existing?.refreshToken) {
      const usable = await this.refreshOrAdopt(storeKey, existing, oauth);
      if (usable) return usable;
      // Nothing usable: fall through to the browser flow.
    }

    const authorized = await this.runAuthorizationCodeFlow(serverName, server, oauth, existing, sendAuthorizeUrl);
    // A new grant is a new credential, so it overwrites unconditionally. A
    // refresh still in flight for this key then fails its compare-and-set.
    this.writeToken(storeKey, authorized);
    return authorized;
  }

  /** The winning record may have expired during a stalled exchange; after two failures, the browser flow. */
  private async refreshOrAdopt(
    storeKey: string,
    existing: OAuthTokenRecord,
    oauth: McpOAuthConfig,
    allowRetry = true,
  ): Promise<OAuthTokenRecord | undefined> {
    const result = await this.refreshStoredToken(storeKey, existing, oauth);
    if (result.outcome === "refreshed") return result.token;
    if (result.outcome !== "superseded" || !result.token) return undefined;

    const winner = result.token;
    if (!this.isExpiring(winner)) return winner;
    if (!allowRetry || !winner.refreshToken) return undefined;
    return this.refreshOrAdopt(storeKey, winner, oauth, false);
  }

  isExpiring(token: Pick<OAuthTokenRecord, "expiresAt">): boolean {
    return typeof token.expiresAt === "number" && token.expiresAt <= this.now() + TOKEN_REFRESH_SKEW_MS;
  }

  private async runAuthorizationCodeFlow(
    serverName: string,
    server: McpServerConfig,
    oauth: McpOAuthConfig,
    existing: OAuthTokenRecord | undefined,
    sendAuthorizeUrl: (serverName: string, url: string) => Promise<void>,
  ): Promise<OAuthTokenRecord> {
    const state = base64Url(randomBytes(24));
    const callback = await startCallbackServer(state, oauth.redirectUri);
    try {
      const discovery = await this.provider.discover(server, oauth, existing);
      const client = await this.provider.resolveClient(discovery, oauth, callback.redirectUri, existing);
      const verifier = base64Url(randomBytes(32));
      const challenge = base64Url(createHash("sha256").update(verifier).digest());
      const scope = oauth.scopes.length > 0
        ? oauth.scopes.join(" ")
        : (discovery.resource.scopes_supported ?? discovery.auth.scopes_supported ?? []).join(" ");

      const authUrl = providerUrl(discovery.auth.authorization_endpoint);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", client.clientId);
      authUrl.searchParams.set("redirect_uri", callback.redirectUri);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("state", state);
      if (scope) authUrl.searchParams.set("scope", scope);
      if (discovery.resource.resource) authUrl.searchParams.set("resource", discovery.resource.resource);

      callback.expectIssuer({
        issuer: discovery.auth.issuer,
        required: discovery.auth.authorization_response_iss_parameter_supported === true,
      });
      this.pendingCallbacks.set(state, {
        serverName,
        tokenStoreKey: oauth.tokenStoreKey,
        startedAt: this.now(),
        redirectUri: callback.redirectUri,
        complete: callback.complete,
        fail: callback.fail,
      });
      await sendAuthorizeUrl(serverName, authUrl.toString());
      const callbackResult = await callback.waitForCallback(state);

      const token = await this.provider.exchangeToken(discovery.auth.token_endpoint, {
        grant_type: "authorization_code",
        code: callbackResult.code,
        redirect_uri: callback.redirectUri,
        client_id: client.clientId,
        code_verifier: verifier,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
        ...(discovery.resource.resource ? { resource: discovery.resource.resource } : {}),
      });

      const before = existing?.authorizationServer === discovery.auth.issuer ? existing : undefined;
      const replacedClientId = before?.clientId === oauth.clientId && client.clientId !== oauth.clientId ? oauth.clientId : before?.replacedClientId;
      return normalizeToken(token, this.now(), {
        ...(replacedClientId ? { replacedClientId } : {}),
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        authorizationServer: discovery.auth.issuer,
        authorizationEndpoint: discovery.auth.authorization_endpoint,
        tokenEndpoint: discovery.auth.token_endpoint,
        registrationEndpoint: discovery.auth.registration_endpoint,
        resource: discovery.resource.resource,
      });
    } finally {
      for (const [state, pending] of this.pendingCallbacks) {
        if (pending.serverName === serverName) this.pendingCallbacks.delete(state);
      }
      await callback.close();
    }
  }

  private pruneCompletedCallbackStates(): void {
    const cutoff = this.now() - AUTH_TIMEOUT_MS;
    for (const [state, completed] of this.completedCallbackStates) {
      if (completed.completedAt < cutoff) this.completedCallbackStates.delete(state);
    }
  }

  private async refreshToken(existing: OAuthTokenRecord, oauth: McpOAuthConfig): Promise<OAuthTokenRecord> {
    if (!existing.refreshToken) throw new McpOAuthError("incomplete");
    const tokenEndpoint = existing.tokenEndpoint;
    const clientId = existing.clientId ?? oauth.clientId;
    if (!tokenEndpoint || !clientId) throw new McpOAuthError("incomplete");

    const token = await this.provider.exchangeToken(tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: existing.refreshToken,
      client_id: clientId,
      ...(existing.clientSecret ? { client_secret: existing.clientSecret } : {}),
      ...(existing.resource ? { resource: existing.resource } : {}),
      ...(oauth.scopes.length > 0 ? { scope: oauth.scopes.join(" ") } : {}),
    });

    const refreshed = normalizeToken(token, this.now(), {
      clientId,
      clientSecret: existing.clientSecret,
      authorizationServer: existing.authorizationServer,
      authorizationEndpoint: existing.authorizationEndpoint,
      tokenEndpoint: existing.tokenEndpoint,
      registrationEndpoint: existing.registrationEndpoint,
      resource: existing.resource,
    });
    return {
      ...existing,
      ...refreshed,
      // An `undefined` expiry would read as "never expires" and leave the sweep.
      expiresAt: carryForwardExpiry(refreshed.expiresAt, existing.expiresAt, this.now()),
      refreshToken: String(token.refresh_token ?? existing.refreshToken),
    };
  }

  /** The stored tokens, or none while the file cannot be read. Only to look: what is written back comes from loadStore. */
  private readStore(): TokenStoreFile {
    try {
      return this.loadStore();
    } catch {
      return {};
    }
  }

  /** The stored tokens; empty only when there is no file. Throws when it cannot be read, a SyntaxError when it is damaged. */
  private loadStore(): TokenStoreFile {
    let text: string;
    try {
      text = readFileSync(this.tokenStorePath, "utf-8");
    } catch (err) {
      if (isEnoent(err)) return {};
      throw err;
    }
    const store = JSON.parse(text) as unknown;
    if (!isRecord(store) || (store.mcpOAuth !== undefined && !isRecord(store.mcpOAuth))) {
      throw new SyntaxError("the MCP OAuth token store does not hold the expected JSON object");
    }
    return store as TokenStoreFile;
  }

  /** loadStore for a write. A damaged file is set aside, not written over: it may still hold other servers' tokens. */
  private loadStoreForWrite(): TokenStoreFile {
    try {
      return this.loadStore();
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      const aside = `${this.tokenStorePath}.corrupt-${this.now()}-${randomBytes(4).toString("hex")}`;
      renameSync(this.tokenStorePath, aside);
      log.error({ aside }, "The MCP OAuth token store was damaged; it was set aside and a new one started");
      return {};
    }
  }

  /** Read and write in one synchronous block. False when another writer won; throws when unreadable. */
  private writeTokenIfUnchanged(key: string, token: OAuthTokenRecord, expectedRevision: number): boolean {
    const current = this.loadStore().mcpOAuth?.[key];
    // A record that vanished (revoked, cleared, edited out) is not resurrected
    // by an exchange that started while it existed.
    if (!current) return false;
    if (revisionOf(current) !== expectedRevision) return false;
    this.writeToken(key, token);
    return true;
  }

  /** Not `writeToken` (it clears the backoff); compare-and-set, as a new login may reuse the client id. */
  private markClientRejected(key: string, clientId: string, expectedRevision: number): void {
    const store = this.readStore();
    const current = store.mcpOAuth?.[key];
    if (!current || revisionOf(current) !== expectedRevision) return;
    if (current.clientId !== clientId || current.clientRejectedAt) return;
    store.mcpOAuth![key] = { ...current, clientRejectedAt: this.now(), revision: revisionOf(current) + 1 };
    writeFileAtomicSync(this.tokenStorePath, JSON.stringify(store, null, 2) + "\n", { mode: 0o600, fsync: true });
    log.warn({ storeKey: key }, "MCP OAuth client rejected by issuer; next login registers a new client");
  }

  private writeToken(key: string, token: OAuthTokenRecord): void {
    // Read-merge-write on the freshest copy, written atomically: a crash
    // mid-write must not truncate a file holding every server's refresh token.
    const store = this.loadStoreForWrite();
    // Any successful write (a refresh, or a login that replaced the rejected
    // credential) clears the sweep's rest period.
    this.refreshBackoff.delete(key);
    store.mcpOAuth = store.mcpOAuth ?? {};
    // Stamped here, not by callers, so every path advances it exactly once.
    store.mcpOAuth[key] = { ...token, revision: revisionOf(store.mcpOAuth[key]) + 1 };

    mkdirSync(dirname(this.tokenStorePath), { recursive: true, mode: 0o700 });
    writeFileAtomicSync(this.tokenStorePath, JSON.stringify(store, null, 2) + "\n", { mode: 0o600, fsync: true });
  }
}

function normalizeToken(
  token: Record<string, unknown>,
  now: number,
  extra: Omit<Partial<OAuthTokenRecord>, "accessToken" | "refreshToken" | "tokenType" | "expiresAt" | "updatedAt">,
): OAuthTokenRecord {
  const accessToken = token.access_token;
  if (typeof accessToken !== "string" || !accessToken) throw new McpOAuthError("bad_response");
  const expiresIn = Number(token.expires_in);
  return {
    accessToken,
    refreshToken: typeof token.refresh_token === "string" ? token.refresh_token : undefined,
    tokenType: typeof token.token_type === "string" ? token.token_type : "Bearer",
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : undefined,
    scope: typeof token.scope === "string" ? token.scope : undefined,
    ...extra,
    updatedAt: now,
  };
}

/**
 * An omitted `expires_in` is "not said", not immortal. A stored expiry past
 * the skew window is kept; one inside it gets the default TTL (matching
 * `isExpiring`, or the sweep would refresh every minute). Undefined stays.
 */
function carryForwardExpiry(fresh: number | undefined, previous: number | undefined, now: number): number | undefined {
  if (fresh !== undefined) return fresh;
  if (previous === undefined) return undefined;
  return previous > now + TOKEN_REFRESH_SKEW_MS ? previous : now + DEFAULT_ACCESS_TOKEN_TTL_MS;
}

/** Stored revision; a missing field is 0. */
function revisionOf(record: OAuthTokenRecord | undefined): number {
  return typeof record?.revision === "number" ? record.revision : 0;
}

/** One token can serve several entries, and all need the new header. */
function serversSharingStoreKey(
  servers: Record<string, ExternalMcpServerConfig>,
  storeKey: string,
): Array<{ name: string; server: Extract<McpServerConfig, { type: "http" | "sse" }> }> {
  const targets: Array<{ name: string; server: Extract<McpServerConfig, { type: "http" | "sse" }> }> = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (entry.oauth?.tokenStoreKey !== storeKey) continue;
    if (!supportsHeaders(entry.server)) continue;
    targets.push({ name, server: entry.server });
  }
  return targets;
}

function withBearer(
  server: Extract<McpServerConfig, { type: "http" | "sse" }>,
  accessToken: string,
): McpServerConfig {
  return {
    ...server,
    headers: { ...(server.headers ?? {}), Authorization: `Bearer ${accessToken}` },
  };
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
