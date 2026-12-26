import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { McpOAuthManager } from "../src/mcp/oauth.js";
import { startCallbackServer } from "../src/mcp/oauth-callback.js";
import { log } from "../src/logger.js";
import type { ExternalMcpServerConfig } from "../src/mcp/external-config.js";

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-mcp-oauth-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));

async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function resetDir() {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(TEST_DIR, { recursive: true });
}

const TOKEN_ENDPOINT = "https://auth.example/token";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A token endpoint's 200 answer: Bearer, plus the fields the test names. */
function tokenResponse(fields: { access_token: string; refresh_token?: string; expires_in?: number }): Response {
  return jsonResponse({ token_type: "Bearer", ...fields });
}

const METADATA = {
  issuer: "https://auth.example",
  authorization_endpoint: "https://auth.example/authorize",
  token_endpoint: TOKEN_ENDPOINT,
  code_challenge_methods_supported: ["S256"],
};

/** auth.example's authorization-server metadata. */
function metadataResponse(): Response {
  return jsonResponse({ ...METADATA });
}

/** A stored token record, refreshable at auth.example for client-123 unless a field says otherwise. */
function record(fields: { expiresAt: number } & Record<string, unknown>): Record<string, unknown> {
  return {
    accessToken: "old-access",
    refreshToken: "refresh-1",
    tokenType: "Bearer",
    clientId: "client-123",
    tokenEndpoint: TOKEN_ENDPOINT,
    updatedAt: 0,
    ...fields,
  };
}

/** A fresh TEST_DIR whose default store, `secrets/mcp-oauth.json`, holds these records. Returns its path. */
function seedStore(mcpOAuth: Record<string, unknown>): string {
  resetDir();
  const secretsDir = join(TEST_DIR, "secrets");
  mkdirSync(secretsDir, { recursive: true });
  const path = join(secretsDir, "mcp-oauth.json");
  writeFileSync(path, JSON.stringify({ mcpOAuth }));
  return path;
}

function storedRecord(path: string, key: string) {
  return JSON.parse(readFileSync(path, "utf-8")).mcpOAuth[key];
}

function quietWarn() {
  return vi.spyOn(log, "warn").mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("McpOAuthManager", () => {

  it("preserves static headers when no OAuth block is configured", async () => {
    resetDir();
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      fetchImpl: async () => {
        throw new Error("fetch should not be called");
      },
    });

    const servers = await manager.buildServersWithAuth({
      docs: {
        server: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { "X-Static": "yes" },
        },
      },
    }, async () => {
      throw new Error("auth should not be requested");
    });

    expect(servers.docs).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: { "X-Static": "yes" },
    });
  });

  it("notifies the host when an authenticated server config becomes ready", async () => {
    const tokenStorePath = seedStore({
      docs: record({ accessToken: "fresh-access", refreshToken: undefined, expiresAt: 4_600_000 }),
    });
    const onServerAuthReady = vi.fn();
    let signalReady!: () => void;
    const ready = new Promise<void>((resolve) => { signalReady = resolve; });
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      tokenStorePath,
      now: () => 1_000_000,
      fetchImpl: async () => { throw new Error("fetch should not be called"); },
      onServerAuthReady: (name, server) => {
        onServerAuthReady(name, server);
        signalReady();
      },
    });

    await expect(manager.buildServersWithAuth({
      docs: {
        server: { type: "http", url: "https://docs.example/mcp" },
        oauth: { clientId: "client-123", scopes: [], tokenStoreKey: "docs" },
      },
    }, async () => {})).resolves.toMatchObject({
      docs: {
        type: "http",
        url: "https://docs.example/mcp",
        headers: { Authorization: "Bearer fresh-access" },
      },
    });
    await ready;
    expect(onServerAuthReady).toHaveBeenCalledWith("docs", expect.objectContaining({
      headers: { Authorization: "Bearer fresh-access" },
    }));
  });

  it("isolates per-server auth failures and returns working servers", async () => {
    resetDir();
    const errors: Array<{ name: string; message: string }> = [];
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      fetchImpl: async () => {
        throw new Error("network down");
      },
      onServerAuthError: (name, err) => {
        errors.push({ name, message: err instanceof Error ? err.message : String(err) });
      },
    });

    const servers = await manager.buildServersWithAuth({
      static: {
        server: {
          type: "http",
          url: "https://static.example/mcp",
          headers: { Authorization: "Bearer long-lived" },
        },
      },
      broken: {
        server: { type: "http", url: "https://broken.example/mcp" },
        oauth: {
          authorizationServer: "https://auth.example",
          clientId: "client-123",
          scopes: [],
          tokenStoreKey: "broken",
        },
      },
      stdio: {
        server: { command: "node", args: ["server.js"] },
      },
    }, async () => {
      throw new Error("auth url should not be forwarded after discovery failure");
    });

    expect(servers).toEqual({
      static: {
        type: "http",
        url: "https://static.example/mcp",
        headers: { Authorization: "Bearer long-lived" },
      },
      stdio: {
        command: "node",
        args: ["server.js"],
      },
    });
    expect(errors).toEqual([{ name: "broken", message: "MCP OAuth: the provider could not be reached or is having trouble" }]);
    expect(manager.getServerStatuses({
      broken: {
        server: { type: "http", url: "https://broken.example/mcp" },
        oauth: {
          authorizationServer: "https://auth.example",
          clientId: "client-123",
          scopes: [],
          tokenStoreKey: "broken",
        },
      },
    })[0]).toMatchObject({
      state: "auth-failed",
      authRequired: true,
      lastError: { kind: "unavailable", server: "broken" },
    });
  });

  it("refreshes near-expiry access tokens into mcp-oauth.json, keeping static headers and leaving keychain.json untouched", async () => {
    const tokenStorePath = seedStore({
      github: record({ refreshToken: "refresh-token", expiresAt: 1_000_000 + 1_000 }),
    });
    // A keychain export beside the store: never read, never written.
    const keychainPath = join(TEST_DIR, "secrets", "keychain.json");
    const keychainContent = JSON.stringify({ _meta: {}, entries: [{ service: "login" }] }, null, 2);
    writeFileSync(keychainPath, keychainContent);

    const seenBodies: string[] = [];
    // No tokenStorePath: the default, secrets/mcp-oauth.json, is the store.
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => 1_000_000,
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe(TOKEN_ENDPOINT);
        seenBodies.push(String(init?.body));
        return tokenResponse({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 });
      },
    });

    const entry: ExternalMcpServerConfig = {
      server: {
        type: "http",
        url: "https://api.githubcopilot.com/mcp/",
        headers: { "X-Static": "yes" },
      },
      oauth: {
        clientId: "client-123",
        scopes: ["repo"],
        tokenStoreKey: "github",
      },
    };

    const server = await manager.withOAuthHeader("github", entry, async () => {
      throw new Error("browser auth should not be requested for refreshable token");
    });

    expect(server).toEqual({
      type: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: {
        "X-Static": "yes",
        Authorization: "Bearer fresh-access",
      },
    });
    expect(seenBodies[0]).toContain("grant_type=refresh_token");
    expect(seenBodies[0]).toContain("refresh_token=refresh-token");

    const stored = storedRecord(tokenStorePath, "github");
    expect(stored.accessToken).toBe("fresh-access");
    expect(stored.refreshToken).toBe("fresh-refresh");
    expect(stored.expiresAt).toBe(1_000_000 + 3_600_000);
    expect((statSync(tokenStorePath).mode & 0o777)).toBe(0o600);
    expect(readFileSync(keychainPath, "utf-8")).toBe(keychainContent);
  });

  it("gives up on a provider that never answers, as unreachable", async () => {
    resetDir();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
    const errors: string[] = [];
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      fetchImpl: (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
      }),
      onServerAuthError: (_name, err) => { errors.push(err.message); },
    });
    const servers = await manager.buildServersWithAuth({
      github: {
        server: { type: "http", url: "https://api.githubcopilot.com/mcp/" },
        oauth: { authorizationServer: "https://auth.example", clientId: "client-123", scopes: [], tokenStoreKey: "github" },
      },
    }, async () => {});
    expect(servers).toEqual({});
    expect(errors).toEqual(["MCP OAuth: the provider could not be reached or is having trouble"]);
    expect(timeout).toHaveBeenCalledWith(30_000);
  }, 5_000);

  it("does not read keychain.json as an OAuth store", async () => {
    resetDir();
    const secretsDir = join(TEST_DIR, "secrets");
    mkdirSync(secretsDir, { recursive: true });
    const keychainPath = join(secretsDir, "keychain.json");
    writeFileSync(keychainPath, JSON.stringify({
      _meta: { source: "keychain-export" },
      entries: [{ service: "example", account: "user" }],
    }));

    const errors: string[] = [];
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      fetchImpl: async () => {
        throw new Error("no OAuth token store exists");
      },
      onServerAuthError: (_name, err) => {
        errors.push(err instanceof Error ? err.message : String(err));
      },
    });

    const servers = await manager.buildServersWithAuth({
      github: {
        server: { type: "http", url: "https://api.githubcopilot.com/mcp/" },
        oauth: { authorizationServer: "https://auth.example", clientId: "client-123", scopes: [], tokenStoreKey: "github" },
      },
    }, async () => {});

    expect(servers).toEqual({});
    expect(errors).toEqual(["MCP OAuth: the provider could not be reached or is having trouble"]);
    expect(existsSync(join(secretsDir, "mcp-oauth.json"))).toBe(false);
    expect(readFileSync(keychainPath, "utf-8")).toContain("\"entries\"");
  });

  it("discovers protected-resource metadata via POST probe and RFC 9728 well-known fallback", async () => {
    resetDir();
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), method: init?.method, body: String(init?.body ?? "") });
        if (String(input) === "https://agent.robinhood.com/mcp/trading") {
          return new Response("", { status: 401 });
        }
        if (String(input) === "https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading") {
          return jsonResponse({
            resource: "https://agent.robinhood.com/mcp/trading",
            authorization_servers: ["https://auth.robinhood.com"],
          });
        }
        if (String(input) === "https://auth.robinhood.com/.well-known/oauth-authorization-server") {
          return jsonResponse({
            issuer: "https://auth.robinhood.com",
            code_challenge_methods_supported: ["S256"],
            authorization_endpoint: "https://auth.robinhood.com/authorize",
            token_endpoint: "https://auth.robinhood.com/token",
          });
        }
        throw new Error(`unexpected fetch ${String(input)}`);
      },
    });

    await expect(manager.withOAuthHeader("robinhood", {
      server: { type: "http", url: "https://agent.robinhood.com/mcp/trading" },
      oauth: { clientId: "client-123", scopes: [], tokenStoreKey: "robinhood" },
    }, async () => {
      throw new Error("stop before waiting for callback");
    })).rejects.toThrow("stop before waiting for callback");

    expect(calls[0]).toEqual({
      url: "https://agent.robinhood.com/mcp/trading",
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "tomo", version: "1.0" },
        },
      }),
    });
    expect(calls.map((c) => c.url)).toContain("https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading");
    expect(calls.some((c) => c.method === "GET" && c.url === "https://agent.robinhood.com/mcp/trading")).toBe(false);
  });

  it("uses an unexpired stored token without refreshing", async () => {
    const tokenStorePath = seedStore({
      robinhood: record({ accessToken: "still-good", expiresAt: 1_000_000 + 600_000 }),
    });

    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      tokenStorePath,
      now: () => 1_000_000,
      fetchImpl: async () => {
        throw new Error("fetch should not be called for unexpired token");
      },
    });

    const server = await manager.withOAuthHeader("robinhood", {
      server: { type: "sse", url: "https://agent.robinhood.com/mcp/trading" },
      oauth: { scopes: [], tokenStoreKey: "robinhood" },
    }, async () => {
      throw new Error("auth should not be requested");
    });

    expect(server).toEqual({
      type: "sse",
      url: "https://agent.robinhood.com/mcp/trading",
      headers: { Authorization: "Bearer still-good" },
    });

    // The non-blocking session-spawn mode must still include servers whose
    // token is already ready; only refresh/browser waits are omitted.
    await expect(manager.buildServersWithAuth({
      robinhood: {
        server: { type: "sse", url: "https://agent.robinhood.com/mcp/trading" },
        oauth: { scopes: [], tokenStoreKey: "robinhood" },
      },
    }, async () => {
      throw new Error("auth should not be requested");
    }, { authorizationWaitMs: 0 })).resolves.toEqual({
      robinhood: {
        type: "sse",
        url: "https://agent.robinhood.com/mcp/trading",
        headers: { Authorization: "Bearer still-good" },
      },
    });
  });

  it("does not block session startup on interactive auth and dedupes the background login", async () => {
    resetDir();
    let authorizeStarted!: () => void;
    const started = new Promise<void>((resolve) => { authorizeStarted = resolve; });
    let rejectAuthorize!: (err: Error) => void;
    const authorizeGate = new Promise<void>((_resolve, reject) => { rejectAuthorize = reject; });
    let authError!: (value: { name: string; message: string }) => void;
    const authFailed = new Promise<{ name: string; message: string }>((resolve) => { authError = resolve; });
    let authorizeCalls = 0;

    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      fetchImpl: async (input) => {
        expect(String(input)).toBe("https://auth.example/.well-known/oauth-authorization-server");
        return metadataResponse();
      },
      onServerAuthError: (name, err) => {
        authError({ name, message: err instanceof Error ? err.message : String(err) });
      },
    });
    const servers: Record<string, ExternalMcpServerConfig> = {
      "cloudflare-api": {
        server: { type: "http", url: "https://api.cloudflare.example/mcp" },
        oauth: {
          authorizationServer: "https://auth.example",
          clientId: "client-123",
          scopes: [],
          tokenStoreKey: "cloudflare-api",
        },
      },
    };
    const sendAuthorizeUrl = async () => {
      authorizeCalls++;
      authorizeStarted();
      await authorizeGate;
    };

    // Both session builds return without waiting for the browser callback.
    // The second one joins the first background flow rather than opening a
    // second callback listener or sending another authorization link.
    await expect(manager.buildServersWithAuth(servers, sendAuthorizeUrl, { authorizationWaitMs: 0 }))
      .resolves.toEqual({});
    await started;
    await expect(manager.buildServersWithAuth(servers, sendAuthorizeUrl, { authorizationWaitMs: 0 }))
      .resolves.toEqual({});
    expect(authorizeCalls).toBe(1);

    rejectAuthorize(new Error("login abandoned"));
    await expect(authFailed).resolves.toEqual({ name: "cloudflare-api", message: "MCP OAuth: the sign-in link could not be sent" });
  });

  it("completes a remote localhost callback pasted into chat and rejects replay", async () => {
    resetDir();
    const tokenStorePath = join(TEST_DIR, "secrets", "mcp-oauth.json");
    const servers: Record<string, ExternalMcpServerConfig> = {
      "cloudflare-api": {
        server: { type: "http", url: "https://api.cloudflare.example/mcp" },
        oauth: {
          authorizationServer: "https://auth.example",
          clientId: "client-123",
          scopes: ["account:read"],
          tokenStoreKey: "cloudflare-api",
        },
      },
    };
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      tokenStorePath,
      now: () => 1_000_000,
      fetchImpl: async (input, init) => {
        if (String(input) === "https://auth.example/.well-known/oauth-authorization-server") {
          return metadataResponse();
        }
        if (String(input) === TOKEN_ENDPOINT) {
          const body = new URLSearchParams(String(init?.body));
          expect(body.get("code_verifier")).toBeTruthy();
          return tokenResponse({ access_token: `access-${body.get("code")}`, refresh_token: "refresh-token", expires_in: 3600 });
        }
        throw new Error(`unexpected fetch ${String(input)}`);
      },
    });

    let resolveAuthorize!: (url: string) => void;
    const authorizeUrl = new Promise<string>((resolve) => { resolveAuthorize = resolve; });
    await manager.buildServersWithAuth(servers, async (_name, url) => resolveAuthorize(url), {
      authorizationWaitMs: 0,
    });
    const url = new URL(await authorizeUrl);
    const state = url.searchParams.get("state");
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    redirect.searchParams.set("code", "remote-code");
    redirect.searchParams.set("state", state!);

    expect(manager.getServerStatuses(servers)[0]).toMatchObject({
      name: "cloudflare-api",
      state: "auth-pending",
      mounted: false,
    });
    const ordinaryUrl = "https://github.com/login/device?code=promo-code";
    await expect(manager.completeAuthorizationFromChat(ordinaryUrl)).resolves.toEqual({
      status: "not-matched",
    });
    expect(manager.getServerStatuses(servers)[0]?.state).toBe("auth-pending");
    const wrongRedirect = new URL(redirect);
    wrongRedirect.searchParams.set("state", "not-the-pending-state");
    await expect(manager.completeAuthorizationFromChat(wrongRedirect.toString())).resolves.toEqual({
      status: "unknown-state",
    });
    expect(manager.getServerStatuses(servers)[0]?.state).toBe("auth-pending");
    await expect(manager.completeAuthorizationFromChat(redirect.toString())).resolves.toEqual({
      status: "completed",
      serverName: "cloudflare-api",
      expiresAt: 4_600_000,
    });
    expect(JSON.parse(readFileSync(tokenStorePath, "utf-8")).mcpOAuth["cloudflare-api"].accessToken)
      .toBe("access-remote-code");
    expect(manager.getServerStatuses(servers, new Set(["cloudflare-api"]))[0]).toMatchObject({
      state: "connected",
      mounted: true,
      authRequired: false,
      expiresAt: 4_600_000,
    });
    await expect(manager.completeAuthorizationFromChat(redirect.toString())).resolves.toEqual({
      status: "already-completed",
      serverName: "cloudflare-api",
    });
  });

  it("forces per-server re-login and accepts a bare code when exactly one flow is pending", async () => {
    const tokenStorePath = seedStore({
      docs: record({ accessToken: "still-valid", refreshToken: undefined, expiresAt: 9_000_000 }),
    });
    const servers: Record<string, ExternalMcpServerConfig> = {
      docs: {
        server: { type: "http", url: "https://docs.example/mcp" },
        oauth: {
          authorizationServer: "https://auth.example",
          clientId: "client-123",
          scopes: [],
          tokenStoreKey: "docs",
        },
      },
    };
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      tokenStorePath,
      now: () => 1_000_000,
      fetchImpl: async (input, init) => {
        if (String(input).includes(".well-known/oauth-authorization-server")) {
          return metadataResponse();
        }
        if (String(input) === TOKEN_ENDPOINT) {
          const body = new URLSearchParams(String(init?.body));
          return tokenResponse({ access_token: `replacement-${body.get("code")}`, expires_in: 7200 });
        }
        throw new Error(`unexpected fetch ${String(input)}`);
      },
    });

    const login = await manager.startLogin("docs", servers);
    expect(login.reused).toBe(false);
    expect(login.url).toContain("https://auth.example/authorize");
    await expect(manager.startLogin("docs", servers)).resolves.toMatchObject({
      url: login.url,
      reused: true,
    });

    await expect(manager.completeAuthorizationFromChat("code=trimmed-code")).resolves.toEqual({
      status: "completed",
      serverName: "docs",
      expiresAt: 8_200_000,
    });
    expect(JSON.parse(readFileSync(tokenStorePath, "utf-8")).mcpOAuth.docs.accessToken)
      .toBe("replacement-trimmed-code");
  });

  it("starts a fresh explicit login immediately after a failed background build", async () => {
    resetDir();
    const servers: Record<string, ExternalMcpServerConfig> = {
      docs: {
        server: { type: "http", url: "https://docs.example/mcp" },
        oauth: {
          authorizationServer: "https://auth.example",
          clientId: "client-123",
          scopes: [],
          tokenStoreKey: "docs",
        },
      },
    };
    let metadataCalls = 0;
    let signalFailure!: () => void;
    const failureSeen = new Promise<void>((resolve) => { signalFailure = resolve; });
    let releaseFailure!: () => void;
    const failureGate = new Promise<void>((resolve) => { releaseFailure = resolve; });
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      fetchImpl: async (input, init) => {
        if (String(input).includes(".well-known/oauth-authorization-server")) {
          metadataCalls++;
          if (metadataCalls === 1) throw new Error("transient discovery failure");
          return metadataResponse();
        }
        if (String(input) === TOKEN_ENDPOINT) {
          const body = new URLSearchParams(String(init?.body));
          return tokenResponse({ access_token: `fresh-${body.get("code")}` });
        }
        throw new Error(`unexpected fetch ${String(input)}`);
      },
      onServerAuthError: async () => {
        signalFailure();
        await failureGate;
      },
    });

    await manager.buildServersWithAuth(servers, async () => {}, { authorizationWaitMs: 0 });
    await failureSeen;

    const retry = manager.startLogin("docs", servers);
    releaseFailure();
    await expect(retry).resolves.toMatchObject({
      reused: false,
      url: expect.stringContaining("https://auth.example/authorize"),
    });
    expect(metadataCalls).toBe(2);

    await expect(manager.completeAuthorizationFromChat("code=retry-code")).resolves.toMatchObject({
      status: "completed",
      serverName: "docs",
    });
  });

  // getFreshToken only runs at session-build time, so a token that expires
  // while a session is live is refreshed by nothing else: the sweep is the only
  // thing that re-reads the store for a running daemon.
  describe("proactive refresh sweep", () => {
    const servers: Record<string, ExternalMcpServerConfig> = {
      "cloudflare-api": {
        server: { type: "http", url: "https://api.example/mcp", headers: { "X-Static": "yes" } },
        oauth: { clientId: "client-123", scopes: [], tokenStoreKey: "cloudflare" },
      },
    };

    /** alpha and beta: two servers sharing the `cloudflare` credential. */
    const shared: Record<string, ExternalMcpServerConfig> = {
      alpha: {
        server: { type: "http", url: "https://alpha.example/mcp" },
        oauth: { clientId: "client-123", scopes: [], tokenStoreKey: "cloudflare" },
      },
      beta: {
        server: { type: "http", url: "https://beta.example/mcp" },
        oauth: { clientId: "client-123", scopes: [], tokenStoreKey: "cloudflare" },
      },
    };

    const NOW = 2_000_000;

    /** A gate the token endpoint waits on, so concurrent callers really overlap. */
    function tokenGate() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return { gate, release };
    }

    const authOf = (server: unknown) => (server as { headers?: Record<string, string> }).headers?.Authorization ?? "";

    it("refreshes a token inside the expiry skew and hot-mounts the new header", async () => {
      const tokenStorePath = seedStore({
        // 60s left: expired for all practical purposes, inside the 5min skew.
        cloudflare: record({ expiresAt: NOW + 60_000 }),
      });
      const ready: Array<{ name: string; server: unknown }> = [];
      const tokenCalls: URLSearchParams[] = [];
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async (input, init) => {
          expect(String(input)).toBe(TOKEN_ENDPOINT);
          tokenCalls.push(new URLSearchParams(String(init?.body)));
          return tokenResponse({ access_token: "fresh-access", refresh_token: "refresh-2", expires_in: 3600 });
        },
        onServerAuthReady: (name, server) => { ready.push({ name, server }); },
      });

      await expect(manager.refreshExpiringTokens(servers)).resolves.toEqual(["cloudflare-api"]);

      expect(tokenCalls).toHaveLength(1);
      expect(tokenCalls[0].get("grant_type")).toBe("refresh_token");
      expect(tokenCalls[0].get("refresh_token")).toBe("refresh-1");
      expect(ready).toEqual([{
        name: "cloudflare-api",
        server: {
          type: "http",
          url: "https://api.example/mcp",
          headers: { "X-Static": "yes", Authorization: "Bearer fresh-access" },
        },
      }]);
      const stored = storedRecord(tokenStorePath, "cloudflare");
      expect(stored.accessToken).toBe("fresh-access");
      expect(stored.refreshToken).toBe("refresh-2");
      expect(stored.expiresAt).toBe(NOW + 3_600_000);
    });

    it("leaves a token with plenty of life alone", async () => {
      seedStore({ cloudflare: record({ expiresAt: NOW + 30 * 60_000 }) });
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async () => { throw new Error("fetch should not be called"); },
        onServerAuthReady: () => { throw new Error("no hot-mount expected"); },
      });

      await expect(manager.refreshExpiringTokens(servers)).resolves.toEqual([]);
    });

    it("refreshes on demand after a 401, even before the skew window opens", async () => {
      const tokenStorePath = seedStore({
        cloudflare: record({ accessToken: "revoked-access", expiresAt: NOW + 30 * 60_000 }),
      });
      const ready: string[] = [];
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async () => tokenResponse({ access_token: "fresh-access", expires_in: 3600 }),
        onServerAuthReady: (name) => { ready.push(name); },
      });

      await expect(manager.refreshServerToken("cloudflare-api", servers)).resolves.toBe("refreshed");
      expect(ready).toEqual(["cloudflare-api"]);
      expect(storedRecord(tokenStorePath, "cloudflare").accessToken).toBe("fresh-access");
    });

    it("never opens a browser flow when the sweep's refresh is rejected", async () => {
      const tokenStorePath = seedStore({
        cloudflare: record({ refreshToken: "revoked", expiresAt: NOW - 1_000 }),
      });
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async (input) => {
          if (String(input) === TOKEN_ENDPOINT) {
            return new Response("invalid_grant", { status: 400 });
          }
          throw new Error(`unexpected fetch ${String(input)}`);
        },
        onServerAuthReady: () => { throw new Error("no hot-mount expected"); },
      });

      await expect(manager.refreshExpiringTokens(servers)).resolves.toEqual([]);
      // The stored record is untouched, and the failure is visible in /mcp.
      expect(storedRecord(tokenStorePath, "cloudflare").accessToken).toBe("old-access");
      expect(manager.getServerStatuses(servers)).toMatchObject([{
        name: "cloudflare-api",
        state: "auth-failed",
        lastError: { kind: "other", status: 400 },
      }]);
    });

    it("does nothing for a server with no stored refresh token", async () => {
      seedStore({ cloudflare: record({ refreshToken: undefined, expiresAt: NOW - 1_000 }) });
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async () => { throw new Error("fetch should not be called"); },
      });

      await expect(manager.refreshExpiringTokens(servers)).resolves.toEqual([]);
      await expect(manager.refreshServerToken("cloudflare-api", servers)).resolves.toBe("skipped");
    });

    // One exchange per tokenStoreKey, however the callers overlap: the
    // credential's refresh token rotates, so a second exchange would spend a
    // token the first already used up. Two code paths sit under this: a 401
    // (refreshServerToken) joins whatever exchange is out for the key, and a
    // session build (refreshStoredToken) keeps its own in-flight map. Each row
    // asserts every caller's OWN outcome, not just the exchange count: a
    // caller that answered "skipped" would also leave one exchange.
    type Via = "sweep" | "401" | "build";
    it.each<{ name: string; calls: Array<[Via, string[]]>; flushBetween?: boolean; remounted?: string[] }>([
      // Keyed by server name instead, two servers sharing one tokenStoreKey
      // would each spend the same rotating refresh token. ONE sweep over both
      // siblings, re-mounting each of them exactly once.
      { name: "one sweep over two servers sharing the key", calls: [["sweep", ["alpha", "beta"]]], remounted: ["alpha", "beta"] },
      { name: "a 401 on each of two sibling servers at once", calls: [["401", ["alpha"]], ["401", ["beta"]]] },
      // The build path (getFreshToken) registers its own exchange, or two
      // sibling session builds would spend the same rotating refresh token.
      { name: "two sibling session builds at once", calls: [["build", ["alpha"]], ["build", ["beta"]]] },
      // A sibling 401 while a build's refresh is out adopts that refresh's
      // outcome, not "skipped". The flush lets the build reach its exchange
      // before the 401 arrives.
      { name: "a sibling 401 while a build's refresh is out", calls: [["build", ["alpha"]], ["401", ["beta"]]], flushBetween: true },
      { name: "a sweep and a 401 on the same server", calls: [["sweep", ["alpha"]], ["401", ["alpha"]]] },
    ])("performs one exchange for $name", async ({ calls, flushBetween, remounted }) => {
      const tokenStorePath = seedStore({ cloudflare: record({ expiresAt: NOW - 1_000 }) });
      const { gate, release } = tokenGate();
      const refreshTokensSent: string[] = [];
      const ready: Array<{ name: string; auth: string }> = [];
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async (_input, init) => {
          refreshTokensSent.push(new URLSearchParams(String(init?.body)).get("refresh_token") ?? "");
          await gate;
          return tokenResponse({ access_token: "fresh-access", refresh_token: "rotated-refresh", expires_in: 3600 });
        },
        onServerAuthReady: (name, server) => { ready.push({ name, auth: authOf(server) }); },
      });

      // Each caller checks its own result, whatever shape its entry point returns.
      const call = async (via: Via, names: string[]): Promise<void> => {
        const scope = Object.fromEntries(names.map((n) => [n, shared[n]!]));
        if (via === "sweep") {
          expect((await manager.refreshExpiringTokens(scope)).sort()).toEqual(names);
          // Every server the sweep refreshed is re-mounted with the new header.
          for (const name of names) expect(ready).toContainEqual({ name, auth: "Bearer fresh-access" });
        } else if (via === "401") {
          expect(await manager.refreshServerToken(names[0]!, shared)).toBe("refreshed");
        } else {
          const built = await manager.buildServersWithAuth(scope, async () => { throw new Error("no browser flow expected"); });
          for (const name of names) expect(built[name]).toMatchObject({ headers: { Authorization: "Bearer fresh-access" } });
        }
      };
      const running: Array<Promise<void>> = [];
      for (const [via, names] of calls) {
        if (flushBetween && running.length > 0) await flushMicrotasks();
        running.push(call(via, names));
      }
      release();
      await Promise.all(running);
      if (remounted) expect(ready.map((r) => r.name).sort()).toEqual(remounted);

      expect(refreshTokensSent).toEqual(["refresh-1"]);
      expect(storedRecord(tokenStorePath, "cloudflare").refreshToken).toBe("rotated-refresh");
    });

    // A slow refresh must not clobber a fresher record written for the same
    // key while it was in flight.
    it("discards a refresh whose store record moved under it", async () => {
      const tokenStorePath = seedStore({ cloudflare: record({ revision: 3, expiresAt: NOW - 1_000 }) });
      const { gate, release } = tokenGate();
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async () => {
          await gate;
          return tokenResponse({ access_token: "stale-refresh-result", expires_in: 3600 });
        },
        onServerAuthReady: () => { throw new Error("a superseded refresh must not re-mount"); },
      });

      const inFlight = manager.refreshServerToken("cloudflare-api", servers);
      // A /mcp login lands while the exchange is out. Any real writer goes
      // through writeToken, so it advances the revision.
      writeFileSync(tokenStorePath, JSON.stringify({
        mcpOAuth: {
          cloudflare: record({
            revision: 4,
            accessToken: "login-access",
            refreshToken: "login-refresh",
            expiresAt: NOW + 3_600_000,
          }),
        },
      }));
      release();

      await expect(inFlight).resolves.toBe("superseded");
      const stored = storedRecord(tokenStorePath, "cloudflare");
      expect(stored.accessToken).toBe("login-access");
      expect(stored.refreshToken).toBe("login-refresh");
    });

    it("hot-mounts every server sharing the key when one of them completes a login", async () => {
      resetDir();
      const login = (server: ExternalMcpServerConfig["server"]): ExternalMcpServerConfig => ({
        server,
        oauth: { authorizationServer: "https://auth.example", clientId: "client-123", scopes: [], tokenStoreKey: "cloudflare" },
      });
      const loginServers: Record<string, ExternalMcpServerConfig> = {
        alpha: login({ type: "http", url: "https://alpha.example/mcp" }),
        beta: login({ type: "http", url: "https://beta.example/mcp", headers: { "X-Static": "yes" } }),
      };
      const ready: Array<{ name: string; auth: string }> = [];
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async (input) => {
          if (String(input).includes(".well-known/oauth-authorization-server")) {
            return metadataResponse();
          }
          if (String(input) === TOKEN_ENDPOINT) {
            // An authorization-code grant need not return a refresh token —
            // which is exactly why beta cannot self-heal from a 401 later.
            return tokenResponse({ access_token: "login-access", expires_in: 3600 });
          }
          throw new Error(`unexpected fetch ${String(input)}`);
        },
        onServerAuthReady: (name, server) => { ready.push({ name, auth: authOf(server) }); },
      });

      await manager.startLogin("alpha", loginServers);
      await expect(manager.completeAuthorizationFromChat("code=login-code")).resolves.toMatchObject({
        status: "completed",
        serverName: "alpha",
      });
      // The notification is detached from the build promise.
      await vi.waitFor(() => expect(ready).toHaveLength(2));

      expect(ready).toEqual([
        { name: "alpha", auth: "Bearer login-access" },
        { name: "beta", auth: "Bearer login-access" },
      ]);
      // Sibling keeps its own static headers alongside the new bearer.
      const betaReady = ready.find((r) => r.name === "beta");
      expect(betaReady).toBeDefined();
    });

    // `updatedAt` is a millisecond clock reading, so a login written in the
    // same millisecond as the refresh's expectation is indistinguishable from
    // no write at all by time: the revision has to tell them apart.
    it("discards a refresh superseded by a login written in the same millisecond", async () => {
      // updatedAt === NOW, and the manager's clock is pinned to NOW, so every
      // write in this test carries the identical timestamp.
      const tokenStorePath = seedStore({
        cloudflare: record({ revision: 1, expiresAt: NOW - 1_000, updatedAt: NOW }),
      });
      const loginServers: Record<string, ExternalMcpServerConfig> = {
        "cloudflare-api": {
          server: { type: "http", url: "https://api.example/mcp" },
          oauth: {
            authorizationServer: "https://auth.example",
            clientId: "client-123",
            scopes: [],
            tokenStoreKey: "cloudflare",
          },
        },
      };
      const { gate: refreshGate, release: releaseRefresh } = tokenGate();
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async (input, init) => {
          if (String(input).includes(".well-known/oauth-authorization-server")) {
            return metadataResponse();
          }
          const grant = new URLSearchParams(String(init?.body)).get("grant_type");
          if (grant === "refresh_token") {
            await refreshGate;
            return tokenResponse({ access_token: "stale-refresh-result", expires_in: 3600 });
          }
          return tokenResponse({ access_token: "login-access", refresh_token: "login-refresh", expires_in: 3600 });
        },
      });

      const refreshing = manager.refreshServerToken("cloudflare-api", loginServers);
      // A real /mcp login completes while the refresh exchange is stalled.
      await manager.startLogin("cloudflare-api", loginServers);
      await expect(manager.completeAuthorizationFromChat("code=login-code")).resolves.toMatchObject({
        status: "completed",
      });
      releaseRefresh();

      await expect(refreshing).resolves.toBe("superseded");
      const stored = storedRecord(tokenStorePath, "cloudflare");
      expect(stored.accessToken).toBe("login-access");
      expect(stored.updatedAt).toBe(NOW);
    });

    it("does not resurrect a token record deleted while its refresh was in flight", async () => {
      const tokenStorePath = seedStore({ cloudflare: record({ revision: 2, expiresAt: NOW - 1_000 }) });
      const { gate, release } = tokenGate();
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => NOW,
        fetchImpl: async () => {
          await gate;
          return tokenResponse({ access_token: "resurrected", expires_in: 3600 });
        },
        onServerAuthReady: () => { throw new Error("a discarded refresh must not re-mount") },
      });

      const inFlight = manager.refreshServerToken("cloudflare-api", servers);
      // The credential is revoked/cleared while the exchange is out.
      writeFileSync(tokenStorePath, JSON.stringify({ mcpOAuth: {} }));
      release();

      await expect(inFlight).resolves.toBe("superseded");
      expect(storedRecord(tokenStorePath, "cloudflare")).toBeUndefined();
    });

    it("does not adopt a superseding record that is itself expiring", async () => {
      let clock = NOW;
      const tokenStorePath = seedStore({ cloudflare: record({ revision: 1, expiresAt: NOW - 1_000 }) });
      const { gate: firstGate, release: releaseFirst } = tokenGate();
      let exchanges = 0;
      const manager = new McpOAuthManager({
        workspaceDir: TEST_DIR,
        now: () => clock,
        fetchImpl: async () => {
          exchanges++;
          if (exchanges === 1) await firstGate;
          return tokenResponse({ access_token: `rescued-${exchanges}`, refresh_token: `rotated-${exchanges}`, expires_in: 3600 });
        },
      });

      // A session build starts a refresh, which stalls.
      const building = manager.buildServersWithAuth(servers, async () => {
        throw new Error("no browser flow expected");
      });
      // Let it read the store and reach the gated exchange before anything
      // else touches the record — otherwise it never races at all.
      await flushMicrotasks(20);
      expect(exchanges).toBe(1);
      // Meanwhile a short-lived record (60 s) wins the store...
      writeFileSync(tokenStorePath, JSON.stringify({
        mcpOAuth: {
          cloudflare: record({
            revision: 9,
            accessToken: "short-lived-winner",
            refreshToken: "winner-refresh",
            expiresAt: NOW + 60_000,
          }),
        },
      }));
      // ...and by the time the stalled exchange returns, it has expired.
      clock = NOW + 120_000;
      releaseFirst();
      const built = await building;

      // The winner is expiring, so it is refreshed rather than mounted.
      expect(built["cloudflare-api"]).toMatchObject({
        headers: { Authorization: "Bearer rescued-2" },
      });
      expect(exchanges).toBe(2);
    });
  });
});

describe("McpOAuthManager: a sign-in refused before its link is out", () => {
  it("fails the sign-in without an unhandled rejection", async () => {
    resetDir();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const failed = vi.fn();
      const manager = new McpOAuthManager({ workspaceDir: TEST_DIR, fetchImpl: async () => metadataResponse(), onServerAuthError: failed });
      const servers: Record<string, ExternalMcpServerConfig> = {
        docs: { server: { type: "http", url: "https://docs.example/mcp" }, oauth: { authorizationServer: "https://auth.example", clientId: "client-123", scopes: [], tokenStoreKey: "docs" } },
      };
      await manager.buildServersWithAuth(servers, async (_name, url) => {
        const back = new URL(new URL(url).searchParams.get("redirect_uri")!);
        back.searchParams.set("error", "access_denied");
        // The provider sends the request's state back with an error, too.
        back.searchParams.set("state", new URL(url).searchParams.get("state")!);
        await fetch(back);
        // Longer than it takes Node to report one.
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(failed).toHaveBeenCalledWith("docs", expect.objectContaining({ kind: "access_denied" }));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("McpOAuthManager: a token store it cannot read", () => {
  type Write = { writeToken(key: string, token: unknown): void; writeTokenIfUnchanged(key: string, token: unknown, revision: number): boolean };
  const manager = () => new McpOAuthManager({ workspaceDir: TEST_DIR, now: () => 1_000 }) as unknown as Write;
  const token = record({ expiresAt: 9_000, accessToken: "new-access" });

  it("sets a damaged file aside before writing a new one", () => {
    for (const text of ['{"mcpOAuth": {"other": {"refreshToken": "keep-me"', "null", '{"mcpOAuth":[]}']) {
      const path = seedStore({});
      writeFileSync(path, text);
      vi.spyOn(log, "error").mockImplementation(() => {});
      manager().writeToken("docs", token);
      expect(storedRecord(path, "docs").accessToken).toBe("new-access");
      const aside = () => readdirSync(dirname(path)).filter((n) => n.includes(".corrupt-")).map((n) => readFileSync(join(dirname(path), n), "utf-8"));
      expect(aside()).toEqual([text]);
      // A second one in the same millisecond keeps the first.
      writeFileSync(path, "again");
      manager().writeToken("docs", token);
      expect(aside().sort()).toEqual([text, "again"].sort());
    }
  });

  it("writes nothing when the file is there but can't be read", () => {
    const path = seedStore({});
    rmSync(path);
    mkdirSync(path);
    expect(() => manager().writeToken("docs", token)).toThrow(/EISDIR/);
    expect(() => manager().writeTokenIfUnchanged("docs", token, 0)).toThrow(/EISDIR/);
    expect(statSync(path).isDirectory()).toBe(true);
  });

  it("does not ask for a new login when the file is there but can't be read", async () => {
    const path = seedStore({});
    rmSync(path);
    mkdirSync(path);
    const fetchImpl = vi.fn();
    const login = vi.fn();
    const oauth = { authorizationServer: "https://auth.example", clientId: "client-123", scopes: [], tokenStoreKey: "docs" };
    await expect(new McpOAuthManager({ workspaceDir: TEST_DIR, fetchImpl }).getFreshToken("docs", { type: "http", url: "https://example.com/mcp" }, oauth, login)).rejects.toThrow(/EISDIR/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
  });

  it("starts a new one when there is no file", () => {
    const path = seedStore({});
    rmSync(path);
    manager().writeToken("docs", token);
    expect(storedRecord(path, "docs").accessToken).toBe("new-access");
  });
});

// The loopback callback listener. `req.headers.host` is whatever the client
// sent, and `new URL(path, `http://${host}`)` throws on a malformed one —
// inside a 'request' listener, which makes it an uncaughtException and takes
// the daemon with it.
describe("OAuth callback listener", () => {
  /** Speak raw HTTP so the Host header can be malformed on purpose — no
   *  client library will send these. Resolves with the status line. */
  function rawRequest(port: number, lines: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.write(lines));
      let seen = "";
      socket.setTimeout(5_000, () => {
        socket.destroy();
        reject(new Error("callback listener never answered"));
      });
      socket.on("data", (chunk: Buffer) => {
        seen += chunk.toString();
        socket.end();
      });
      socket.on("close", () => resolve(seen.split("\r\n")[0] ?? ""));
      socket.on("error", reject);
    });
  }

  function portOf(redirectUri: string): number {
    return Number(new URL(redirectUri).port);
  }

  it("answers a request whose Host header cannot be parsed", async () => {
    const callback = await startCallbackServer("xyz");
    const port = portOf(callback.redirectUri);
    try {
      // Every one of these makes `new URL(url, `http://${host}`)` throw
      // "Invalid URL" — including the empty value, which a
      // `?? "127.0.0.1"` fallback would not cover because "" is not nullish.
      for (const host of ["]", "a b", "%%%", "", "x:99999999"]) {
        const status = await rawRequest(
          port,
          `GET /oauth/callback?code=abc&state=xyz HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
        );
        expect(status, host).toMatch(/^HTTP\/1\.1 200/);
      }
      // ...and the callback still resolved with the code, from the first one.
      await expect(callback.waitForCallback("xyz")).resolves.toEqual({ code: "abc", state: "xyz" });
    } finally {
      await callback.close();
    }
  });

  it("answers 400 for a request target it will not parse", async () => {
    const callback = await startCallbackServer("st");
    const port = portOf(callback.redirectUri);
    try {
      // Protocol-relative: `new URL("//evil/oauth/callback", base)` moves the
      // authority onto `evil` and keeps the pathname, so it would otherwise
      // route as a genuine callback.
      const status = await rawRequest(
        port,
        "GET //evil/oauth/callback?code=abc HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
      expect(status).toMatch(/^HTTP\/1\.1 400/);
    } finally {
      await callback.close();
    }
  });

  it("answers 400 to a callback with another state, or with neither a state nor an error, and keeps waiting for its own", async () => {
    const callback = await startCallbackServer("st");
    const port = portOf(callback.redirectUri);
    try {
      for (const query of ["code=evil&state=other", "code=evil", "error=access_denied&state=other", "state=other", ""]) {
        const status = await rawRequest(port, `GET /oauth/callback?${query} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
        expect(status, query).toMatch(/^HTTP\/1\.1 400/);
      }
      const status = await rawRequest(port, "GET /oauth/callback?code=good&state=st HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      expect(status).toMatch(/^HTTP\/1\.1 200/);
      await expect(callback.waitForCallback("st")).resolves.toEqual({ code: "good", state: "st" });
    } finally {
      await callback.close();
    }
  });

  it("fails at once on a provider's error redirect that carries no state, with the provider's error", async () => {
    const callback = await startCallbackServer("st");
    const port = portOf(callback.redirectUri);
    try {
      // Settled while the request is still answered: caught from the start.
      const outcome = callback.waitForCallback("st").then(() => "settled", (err: unknown) => err);
      const status = await rawRequest(port, "GET /oauth/callback?error=access_denied HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      expect(status).toMatch(/^HTTP\/1\.1 400/);
      expect(await outcome).toMatchObject({ name: "McpOAuthError", kind: "access_denied" });
    } finally {
      await callback.close();
    }
  });

  it("still routes a well-formed callback", async () => {
    const callback = await startCallbackServer("st");
    const port = portOf(callback.redirectUri);
    try {
      const status = await rawRequest(
        port,
        "GET /oauth/callback?code=good&state=st HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
      expect(status).toMatch(/^HTTP\/1\.1 200/);
      await expect(callback.waitForCallback("st")).resolves.toEqual({ code: "good", state: "st" });
      const notFound = await rawRequest(
        port,
        "GET /nope HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
      expect(notFound).toMatch(/^HTTP\/1\.1 404/);
    } finally {
      await callback.close();
    }
  });
});

// A refresh the issuer REJECTS. The sweep runs every minute: without a backoff
// and a log line, a revoked refresh token is posted 1,440 times a day in total
// silence.

describe("McpOAuthManager — rejected refreshes", () => {
  const servers = (): Record<string, ExternalMcpServerConfig> => ({
    github: {
      server: { type: "http", url: "https://api.githubcopilot.com/mcp/" },
      oauth: { clientId: "client-123", scopes: [], tokenStoreKey: "github" },
    },
  });

  function seedExpiringToken(now: number): string {
    return seedStore({ github: record({ refreshToken: "revoked-refresh-token", expiresAt: now + 1_000 }) });
  }

  it("logs the failure and rests the key instead of posting every minute", async () => {
    let clock = 1_000_000;
    seedExpiringToken(clock);

    let exchanges = 0;
    const warn = quietWarn();
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => clock,
      fetchImpl: async () => {
        exchanges++;
        return new Response("revoked", { status: 400 });
      },
    });

    // Twenty minutes of the real sweep interval.
    for (let tick = 0; tick < 20; tick++) {
      await manager.refreshExpiringTokens(servers());
      clock += 60_000;
    }

    // Unbounded, this is one POST per tick.
    expect(exchanges).toBeGreaterThan(0);
    expect(exchanges).toBeLessThanOrEqual(6);
    // ...and every one of them said so.
    const refreshWarnings = warn.mock.calls.filter((c) => c[1] === "MCP OAuth token refresh failed");
    expect(refreshWarnings).toHaveLength(exchanges);
    expect(refreshWarnings[0][0]).toMatchObject({ storeKey: "github", server: "github", failures: 1 });
    expect((refreshWarnings[0][0] as { retryInMs: number }).retryInMs).toBe(60_000);
    // Exponential, capped at an hour.
    const delays = refreshWarnings.map((c) => (c[0] as { retryInMs: number }).retryInMs);
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 960_000].slice(0, delays.length));
  });

  it("still refreshes on a 401 backstop while the sweep is resting", async () => {
    let clock = 1_000_000;
    const oauthPath = seedExpiringToken(clock);

    let exchanges = 0;
    let reject = true;
    quietWarn();
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => clock,
      fetchImpl: async () => {
        exchanges++;
        if (reject) return new Response("revoked", { status: 400 });
        return tokenResponse({ access_token: "fresh", expires_in: 3600 });
      },
    });

    await manager.refreshExpiringTokens(servers());
    expect(exchanges).toBe(1);
    // The sweep is resting...
    clock += 1_000;
    await manager.refreshExpiringTokens(servers());
    expect(exchanges).toBe(1);
    // ...but the 401 backstop is a user-visible event and always tries.
    reject = false;
    await expect(manager.refreshServerToken("github", servers())).resolves.toBe("refreshed");
    expect(exchanges).toBe(2);
    // A success clears the rest period: the very next sweep tries again
    // rather than sitting out the remainder of the old backoff.
    clock += 1_000;
    reject = true;
    const store = JSON.parse(readFileSync(oauthPath, "utf-8"));
    store.mcpOAuth.github.expiresAt = clock + 1_000;
    writeFileSync(oauthPath, JSON.stringify(store));
    await manager.refreshExpiringTokens(servers());
    expect(exchanges).toBe(3);
  });

  // A refresh response without expires_in is legal. Spreading `undefined`
  // over the stored value would make `isExpiring` read the record as "never
  // expires": the sweep would stop looking at it and the access token die in
  // silence. Every row checks the record it wrote is not one the sweep wants
  // to refresh again at once.
  const CLOCK = 1_000_000;
  it.each([
    {
      name: "keeps the stored expiry when it is still usefully in the future",
      // Comfortably outside the 5-minute refresh skew, so a record that keeps
      // it is not "expiring" and a record that loses it is not either — the
      // assertion has to read the stored value, not just isExpiring().
      seeded: CLOCK + 10 * 60 * 1000,
      stored: CLOCK + 10 * 60 * 1000,
    },
    {
      // Keeping the stale reading would leave it permanently inside the skew
      // window; erasing it would make it immortal. Neither.
      name: "replaces an already-past expiry rather than keeping it",
      seeded: CLOCK - 60_000,
      stored: CLOCK + 60 * 60 * 1000,
    },
    {
      // In the future, so a `previous > now` test would keep it — and inside
      // the 5-minute skew, so `isExpiring` would say "refresh me" the moment it
      // was written back: each sweep would re-post the refresh token and store
      // the same near-expiry reading again, for as many sweeps as the skew holds.
      name: "replaces an expiry that is in the future but inside the refresh skew",
      seeded: CLOCK + 60_000,
      stored: CLOCK + 60 * 60 * 1000,
    },
  ])("a refresh response that omits expires_in $name", async ({ seeded, stored: expected }) => {
    let clock = CLOCK;
    const oauthPath = seedStore({ github: record({ refreshToken: "refresh-token", expiresAt: seeded }) });
    let exchanges = 0;
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => clock,
      fetchImpl: async () => {
        exchanges++;
        return tokenResponse({ access_token: "fresh-access" });
      },
    });

    await expect(manager.refreshServerToken("github", servers())).resolves.toBe("refreshed");

    const stored = storedRecord(oauthPath, "github");
    expect(stored.accessToken).toBe("fresh-access");
    expect(stored.expiresAt).toBe(expected);
    // The point of the rule: the record the sweep reads back is not one it
    // immediately wants to refresh again.
    expect(manager.isExpiring(stored)).toBe(false);
    clock += 60_000;
    await manager.refreshExpiringTokens(servers());
    expect(exchanges).toBe(1);
  });
});

describe("McpOAuthManager — issuer-rejected client", () => {
  const servers = (): Record<string, ExternalMcpServerConfig> => ({
    "cloudflare-api": {
      server: { type: "http", url: "https://api.cf.example/mcp" },
      // No configured clientId: the client was dynamically registered.
      oauth: { authorizationServer: "https://auth.example", scopes: [], tokenStoreKey: "cloudflare" },
    },
  });

  const clock = 1_000_000;

  /** A dynamically registered client's record, about to expire. */
  function seed(fields: Record<string, unknown> = {}): string {
    return seedStore({
      cloudflare: record({
        refreshToken: "old-refresh",
        expiresAt: clock + 1_000,
        clientId: "old-client",
        authorizationServer: "https://auth.example",
        registrationEndpoint: "https://auth.example/register",
        resource: "https://api.cf.example/mcp",
        ...fields,
      }),
    });
  }

  function issuer(tokenAnswer: () => Response, registrations: string[]) {
    return async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === TOKEN_ENDPOINT) return tokenAnswer();
      if (url === "https://auth.example/.well-known/oauth-authorization-server") {
        return jsonResponse({
          ...METADATA,
          registration_endpoint: "https://auth.example/register",
        });
      }
      if (url === "https://auth.example/register") {
        registrations.push(String(init?.body ?? ""));
        return jsonResponse({ client_id: "new-client" }, 201);
      }
      throw new Error(`unexpected fetch ${url}`);
    };
  }

  /** Run the browser flow just far enough to see which client_id the authorize link carries. */
  async function authorizeClientId(manager: McpOAuthManager, entry = servers()["cloudflare-api"]): Promise<string | null> {
    let seen: string | null = null;
    await expect(manager.withOAuthHeader("cloudflare-api", entry, async (_name, url) => {
      seen = new URL(url).searchParams.get("client_id");
      throw new Error("stop at authorize link");
    }, true)).rejects.toThrow("stop at authorize link");
    return seen;
  }

  // A flagged client is registered anew at the next login; an unflagged one
  // is reused.
  it.each([
    { name: "flags the client on invalid_client", status: 401, body: JSON.stringify({ error: "invalid_client" }), flagged: true },
    { name: "treats a bare 401 from the token endpoint as a client rejection", status: 401, body: "unauthorized", flagged: true },
    { name: "keeps the client when only the grant died (invalid_grant)", status: 400, body: JSON.stringify({ error: "invalid_grant" }), flagged: false },
    { name: "flags invalid_client sent as a 400 too", status: 400, body: JSON.stringify({ error: "invalid_client" }), flagged: true },
    { name: "does not flag a 401 that names a different error", status: 401, body: JSON.stringify({ error: "invalid_grant" }), flagged: false },
  ])("$name", async ({ status, body, flagged }) => {
    const oauthPath = seed();
    const registrations: string[] = [];
    quietWarn();
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => clock,
      fetchImpl: issuer(() => new Response(body, { status }), registrations),
    });

    await expect(manager.refreshServerToken("cloudflare-api", servers())).resolves.toBe("failed");
    const stored = storedRecord(oauthPath, "cloudflare");
    expect(stored.clientRejectedAt).toBe(flagged ? clock : undefined);
    expect(stored.clientId).toBe("old-client");

    expect(await authorizeClientId(manager)).toBe(flagged ? "new-client" : "old-client");
    expect(registrations).toHaveLength(flagged ? 1 : 0);
  });

  it("registers a new client when the configured client_id is the one that was rejected", async () => {
    seed({ clientRejectedAt: clock });
    const registrations: string[] = [];
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => clock,
      fetchImpl: issuer(() => new Response("unused", { status: 500 }), registrations),
    });
    const entry = { ...servers()["cloudflare-api"], oauth: { ...servers()["cloudflare-api"].oauth!, clientId: "old-client" } };
    expect(await authorizeClientId(manager, entry)).toBe("new-client");
    expect(registrations).toHaveLength(1);
  });

  it("stops the sweep from refreshing with a rejected client", async () => {
    seed({ clientRejectedAt: clock - 5_000 });
    let exchanges = 0;
    // A fresh manager: no in-memory backoff, as after a restart.
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => clock,
      fetchImpl: issuer(() => { exchanges++; return new Response("x", { status: 401 }); }, []),
    });
    await manager.refreshExpiringTokens(servers());
    expect(exchanges).toBe(0);
  });

  it("does not flag a record that a login replaced while the refresh was in flight", async () => {
    const oauthPath = seed();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const atToken = new Promise<void>((resolve) => { reached = resolve; });
    quietWarn();
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => clock,
      fetchImpl: async (input) => {
        if (String(input) !== TOKEN_ENDPOINT) throw new Error(`unexpected fetch ${String(input)}`);
        reached();
        await gate;
        return new Response("unauthorized", { status: 401 });
      },
    });
    const refresh = manager.refreshServerToken("cloudflare-api", servers());
    await atToken;
    // A login lands first: same client id, new grant, next revision.
    const store = JSON.parse(readFileSync(oauthPath, "utf-8"));
    store.mcpOAuth.cloudflare = { ...store.mcpOAuth.cloudflare, accessToken: "login-access", revision: 1 };
    writeFileSync(oauthPath, JSON.stringify(store));
    release();
    await expect(refresh).resolves.toBe("failed");
    const stored = storedRecord(oauthPath, "cloudflare");
    expect(stored.accessToken).toBe("login-access");
    expect(stored.clientRejectedAt).toBeUndefined();
  });
});

describe("the provider checks of an MCP sign-in", () => {
  const RESOURCE = "https://docs.example/mcp";
  const OTHER = "https://other.example";
  const docs = (oauth: Partial<NonNullable<ExternalMcpServerConfig["oauth"]>> = {}): Record<string, ExternalMcpServerConfig> => ({
    docs: { server: { type: "http", url: RESOURCE }, oauth: { scopes: [], tokenStoreKey: "docs", ...oauth } },
  });

  /** docs.example, whose sign-in is `provider`'s; its metadata has `metadata` over the good one. */
  function setup({ provider = "https://auth.example", metadata = {}, stored }: { provider?: string; metadata?: Record<string, unknown>; stored?: Record<string, unknown> } = {}) {
    if (stored) seedStore({ docs: stored }); else resetDir();
    const registrations: Array<Record<string, unknown>> = [];
    const exchanged: URLSearchParams[] = [];
    const manager = new McpOAuthManager({
      workspaceDir: TEST_DIR,
      now: () => 1_000_000,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url === RESOURCE) return new Response("", { status: 401 });
        if (url.includes("oauth-protected-resource")) return jsonResponse({ resource: RESOURCE, authorization_servers: [provider] });
        if (url === `${provider}/.well-known/oauth-authorization-server`) {
          return jsonResponse({ ...METADATA, issuer: provider, registration_endpoint: `${provider}/register`, ...metadata });
        }
        if (url === `${provider}/register`) {
          registrations.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse({ client_id: "registered" }, 201);
        }
        if (url === TOKEN_ENDPOINT) {
          exchanged.push(new URLSearchParams(String(init?.body)));
          return tokenResponse({ access_token: "access", refresh_token: "refresh-2", expires_in: 3600 });
        }
        return new Response("", { status: 404 });
      },
    });
    return { manager, registrations, exchanged };
  }

  /** Where the browser is sent back to, with these parameters beside the state. */
  function redirectOf(link: string, params: Record<string, string>): string {
    const url = new URL(link);
    const back = new URL(url.searchParams.get("redirect_uri")!);
    for (const [name, value] of Object.entries({ state: url.searchParams.get("state")!, ...params })) back.searchParams.set(name, value);
    return back.toString();
  }

  it.each([
    ["another issuer", { issuer: "https://honest.example" }, "issuer_mismatch"],
    ["an issuer that differs by a slash", { issuer: "https://auth.example/" }, "issuer_mismatch"],
    ["no issuer", { issuer: undefined }, "issuer_mismatch"],
    ["no PKCE methods", { code_challenge_methods_supported: undefined }, "pkce_unsupported"],
    ["only plain PKCE", { code_challenge_methods_supported: ["plain"] }, "pkce_unsupported"],
  ])("refuses metadata with %s before anything is registered", async (_name, metadata, kind) => {
    const { manager, registrations } = setup({ metadata });
    await expect(manager.startLogin("docs", docs())).rejects.toMatchObject({ kind });
    expect(registrations).toEqual([]);
  });

  const SAYS_ISS = { authorization_response_iss_parameter_supported: true };
  it.each([
    ["its own iss", {}, { code: "c", iss: "https://auth.example" }, undefined],
    ["its own iss, promised", SAYS_ISS, { code: "c", iss: "https://auth.example" }, undefined],
    ["no iss, never promised", {}, { code: "c" }, undefined],
    ["no iss, though promised", SAYS_ISS, { code: "c" }, "callback_issuer_missing"],
    ["another iss, never promised", {}, { code: "c", iss: "https://evil.example" }, "callback_issuer_mismatch"],
    ["an iss that differs by a slash", {}, { code: "c", iss: "https://auth.example/" }, "callback_issuer_mismatch"],
    ["an error from another iss", {}, { error: "access_denied", iss: "https://evil.example" }, "callback_issuer_mismatch"],
  ] as Array<[string, Record<string, unknown>, Record<string, string>, string | undefined]>)("judges an answer with %s, in the browser and pasted", async (_name, metadata, answer, kind) => {
    for (const way of ["browser", "pasted"]) {
      const { manager, exchanged } = setup({ metadata });
      const { url } = await manager.startLogin("docs", docs());
      const back = redirectOf(url, answer);
      if (way === "pasted") {
        await expect(manager.completeAuthorizationFromChat(back)).resolves.toMatchObject(kind ? { status: "failed", error: { kind } } : { status: "completed" });
      } else {
        expect((await fetch(back)).status).toBe(kind ? 400 : 200);
        await vi.waitFor(() => expect(manager.getServerStatuses(docs())[0]).toMatchObject(kind ? { state: "auth-failed", lastError: { kind } } : { authRequired: false }));
      }
      // A code that failed the check never reaches a token endpoint.
      expect(exchanged).toHaveLength(kind ? 0 : 1);
    }
  });

  it("registers as a native app, and signs in again with the same client", async () => {
    const { manager, registrations } = setup();
    for (let i = 0; i < 2; i++) {
      const { url } = await manager.startLogin("docs", docs());
      expect(new URL(url).searchParams.get("client_id")).toBe("registered");
      await expect(manager.completeAuthorizationFromChat(redirectOf(url, { code: "c" }))).resolves.toMatchObject({ status: "completed" });
    }
    expect(registrations).toEqual([expect.objectContaining({ application_type: "native" })]);
  });

  it("registers anew when the server changed provider; the stored sign-in refreshes until then", async () => {
    const stored = record({ expiresAt: 1_000_000, authorizationServer: "https://auth.example", resource: RESOURCE, clientSecret: "old-secret" });
    const { manager, registrations, exchanged } = setup({ provider: OTHER, stored });
    await expect(manager.refreshServerToken("docs", docs())).resolves.toBe("refreshed");
    expect(exchanged[0]?.get("client_id")).toBe("client-123");
    const { url } = await manager.startLogin("docs", docs());
    expect(new URL(url).searchParams.get("client_id")).toBe("registered");
    await manager.completeAuthorizationFromChat(redirectOf(url, { code: "c" }));
    expect(registrations).toHaveLength(1);
    expect(exchanged[1]?.get("client_secret")).toBeNull();
    expect(storedRecord(join(TEST_DIR, "secrets", "mcp-oauth.json"), "docs")).toMatchObject({ clientId: "registered", authorizationServer: OTHER });
  });

  it("says so when the configured client id was the former provider's", async () => {
    const stored = record({ expiresAt: 1_000_000, authorizationServer: "https://auth.example" });
    const { manager } = setup({ provider: OTHER, stored });
    await expect(manager.startLogin("docs", docs({ clientId: "client-123" }))).rejects.toMatchObject({ kind: "provider_changed" });
    await expect(manager.startLogin("docs", docs({ clientId: "client-new" }))).resolves.toMatchObject({ url: expect.stringContaining("client_id=client-new") });
    await expect(setup({ provider: OTHER, stored }).manager.startLogin("docs", docs({ clientId: "client-123", authorizationServer: OTHER }))).resolves.toMatchObject({ url: expect.stringContaining("client_id=client-123") });
  });

  it("still knows whose the configured client id was after a registered client replaced it", async () => {
    const config = docs({ clientId: "client-123" });
    const first = setup({ stored: record({ expiresAt: 1_000_000, authorizationServer: "https://auth.example", clientRejectedAt: 1 }) });
    const { url } = await first.manager.startLogin("docs", config);
    await first.manager.completeAuthorizationFromChat(redirectOf(url, { code: "c" }));
    await first.manager.refreshServerToken("docs", config);
    const stored = storedRecord(join(TEST_DIR, "secrets", "mcp-oauth.json"), "docs");
    expect(stored).toMatchObject({ clientId: "registered", refreshToken: "refresh-2" });
    await expect(setup({ provider: OTHER, stored }).manager.startLogin("docs", config)).rejects.toMatchObject({ kind: "provider_changed" });
  });
});
