import { describe, expect, it, vi } from "vitest";

const login = vi.hoisted(() => ({
  start: vi.fn<(server: string) => Promise<{ url: string; reused: boolean; startedAt: number }>>(),
  complete: vi.fn<(text: string) => Promise<unknown>>(),
}));

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/mcp/oauth.js", () => {
  class McpLoginError extends Error {
    constructor(readonly kind: string, readonly server: string) { super(`${kind} ${server}`); }
  }
  return {
    McpLoginError,
    McpOAuthManager: class {
      startLogin(server: string) { return login.start(server); }
      completeAuthorizationFromChat(text: string) { return login.complete(text); }
      buildServersWithAuth() { return Promise.resolve({}); }
      refreshExpiringTokens() { return Promise.resolve([]); }
      getServerStatuses() { return []; }
    },
    TOKEN_REFRESH_SWEEP_INTERVAL_MS: 60_000,
  };
});

const { Agent, installAgentTestHooks } = await import("./helpers/agent-harness.js");
const { McpLoginError } = await import("../src/mcp/oauth.js");
const { log } = await import("../src/logger.js");

installAgentTestHooks();

/** The web page's Sign in runs the same OAuth flow as `/mcp login`, and says why it could not in a fixed word, never error text. */
describe("MCP sign-in from the web page", () => {
  it("hands back the authorize URL", async () => {
    login.start.mockResolvedValueOnce({ url: "https://auth.example/authorize?state=s", reused: false, startedAt: 1 });
    expect(await new Agent().startMcpLoginFromWeb("docs")).toEqual({ url: "https://auth.example/authorize?state=s", reused: false });
    expect(login.start).toHaveBeenLastCalledWith("docs");
  });

  it("names a refusal by its kind, and anything else as failed", async () => {
    login.start.mockRejectedValueOnce(new McpLoginError("no_oauth", "docs"));
    expect(await new Agent().startMcpLoginFromWeb("docs")).toEqual({ error: "no_oauth" });
    login.start.mockRejectedValueOnce(new Error("discovery failed: secret detail"));
    expect(await new Agent().startMcpLoginFromWeb("docs")).toEqual({ error: "failed" });
  });

  it("finishes a sign-in from a pasted address without echoing the protocol's error", async () => {
    login.complete.mockResolvedValueOnce({ status: "completed", serverName: "docs", expiresAt: 5 });
    expect(await new Agent().completeMcpLoginFromWeb("http://127.0.0.1:1/cb?code=c&state=s")).toEqual({ status: "completed", server: "docs" });
    login.complete.mockResolvedValueOnce({ status: "failed", serverName: "docs", error: "invalid_grant: secret detail" });
    expect(await new Agent().completeMcpLoginFromWeb("http://127.0.0.1:1/cb?code=c&state=s")).toEqual({ status: "failed", server: "docs" });
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("secret detail");
  });
});
