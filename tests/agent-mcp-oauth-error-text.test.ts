import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What an OAuth provider writes about a failure stays out of the
// log, the owner's chat and the web responses. The real OAuth manager and the
// real logger, writing to a file: the err serializer prints more of an error
// than its message.
const logFile = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { join } = process.getBuiltinModule("node:path");
  const { tmpdir } = process.getBuiltinModule("node:os");
  return (process.env.TOMO_LOG_FILE = join(mkdtempSync(join(tmpdir(), "tomo-mcp-oauth-text-")), "tomo.log"));
});

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, ownerIdentity, resetConfig, seedSession, waitFor } from "./helpers/agent-harness.js";
import { errorDetail, mcpOAuthNextStep } from "../src/i18n/error-detail.js";
import { failureFromProviderCode, McpOAuthError, toMcpOAuthError } from "../src/mcp/oauth-errors.js";

installAgentTestHooks();
afterAll(() => rmSync(dirname(logFile), { recursive: true, force: true }));

/** Deliberately not credential-shaped: the log's own scrubbing must not be what removes it. */
const MARK = "fake-secret-7731";
const RAW = `invalid_request: bad client_secret ${MARK} for code ${MARK}`;
const TOKEN_ENDPOINT = "https://auth.example/token";
const realFetch = globalThis.fetch;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** The provider's answers; a test replaces the ones it is about. */
let provider: { token: () => Response; resource: () => Response; metadata: () => Response; register: () => Response };

let agent: InstanceType<typeof Agent>;
let tg: MockChannel;

beforeEach(async () => {
  writeFileSync(logFile, "");
  provider = {
    token: () => json({ access_token: "a", token_type: "Bearer", expires_in: 3600 }),
    resource: () => json({ authorization_servers: ["https://auth.example"] }),
    metadata: () => json({ issuer: "https://auth.example", code_challenge_methods_supported: ["S256"], authorization_endpoint: "https://auth.example/authorize", token_endpoint: TOKEN_ENDPOINT, registration_endpoint: "https://auth.example/register" }),
    register: () => json({ client_id: "registered" }),
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://docs.example/mcp") return new Response("", { status: 401 });
    if (url.includes("oauth-protected-resource")) return provider.resource();
    if (url.startsWith("https://auth.example/.well-known/")) return provider.metadata();
    if (url === TOKEN_ENDPOINT) return provider.token();
    if (url === "https://auth.example/register") return provider.register();
    throw new Error(`unexpected fetch ${url}`);
  }));
  resetConfig({ identities: [ownerIdentity("Owner", { telegram: "12345" })] });
  agent = new Agent();
  tg = new MockChannel("telegram");
  agent.addChannel(tg);
  await seedSession(agent, tg);
  // Only now, so that the seeding turn does not start a sign-in of its own.
  mockConfig.mcpServers = {
    docs: { server: { type: "http", url: "https://docs.example/mcp" }, oauth: { clientId: "client-123", scopes: [], tokenStoreKey: "docs" } },
  };
});
afterEach(async () => {
  await agent.stop();
  vi.unstubAllGlobals();
});

const mcp = (args?: string) => tg.simulateCommand("mcp", "12345", "Owner", args, "12345");
const logText = () => readFileSync(logFile, "utf-8");
const chatText = () => tg.sent.map((message) => message.text).join("\n");

/** `/mcp login docs`, up to the link: the address the provider sends the browser back to. */
async function startLogin(): Promise<URL> {
  await mcp("login docs");
  const link = new URL(/https:\/\/auth\.example\/authorize\S*/.exec(chatText())![0]);
  const back = new URL(link.searchParams.get("redirect_uri")!);
  back.searchParams.set("state", link.searchParams.get("state")!);
  tg.clearDelivered();
  return back;
}

const AGAIN = "To sign in again, send /mcp login docs.";
const LATER = "Wait a little, then send /mcp login docs.";
const SETTINGS = "Check this server's oauth settings in config.json, restart Tomo, then send /mcp login docs.";
const CLIENT = "check this server's oauth.clientId in config.json";

/** Nothing of the provider's anywhere, and the owner is told what it was and what to do. */
function expectClassified(reason: string, next: string): void {
  expect(logText()).not.toContain(MARK);
  expect(chatText()).not.toContain(MARK);
  expect(chatText()).toContain(reason);
  expect(chatText()).toContain(next);
}

describe("an OAuth provider's error text", () => {
  it.each([
    { error: RAW, reason: "another error" },
    { error: "access_denied", reason: "access denied at the provider" },
  ])("from the localhost callback is classified ($reason)", async ({ error, reason }) => {
    const back = await startLogin();
    back.searchParams.set("error", error);
    back.searchParams.set("error_description", RAW);
    const page = await realFetch(back);
    expect(page.status).toBe(400);
    expect(await page.text()).not.toContain(MARK);
    await waitFor(() => expect(tg.sent).toHaveLength(1));
    expectClassified(reason, AGAIN);
    expect(logText()).toContain("External MCP server omitted after OAuth failure");
    expect(logText()).toContain(reason);

    tg.clearDelivered();
    await mcp();
    expectClassified(`auth failed: ${reason}`, AGAIN);
  });

  // A refused sign-in on another device: the address the owner pastes holds the error instead of a code.
  it("in a pasted address is classified, and never becomes a message to the agent", async () => {
    const paste = (text: string) => tg.simulateMessage({ id: `m-${text.length}`, chatId: "12345", senderName: "Owner", senderId: "12345", text, timestamp: Date.now() });
    const back = await startLogin();
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("error_description", RAW);
    await paste(String(back));
    expect(tg.sent).toHaveLength(1);
    expectClassified("access denied at the provider", AGAIN);
    tg.clearDelivered();
    await paste(String(back));
    expect(chatText()).toContain("already completed");

    const web = await startLogin();
    web.searchParams.set("error", RAW);
    expect(await agent.mcpWeb.completeLogin(String(web))).toEqual({ status: "failed", server: "docs" });
    // A provider that leaves the state out, while one sign-in is waiting.
    const stateless = await startLogin();
    stateless.searchParams.set("error", RAW);
    stateless.searchParams.delete("state");
    // Another local app's address is not it.
    expect(await agent.mcpWeb.completeLogin("http://localhost:3000/?error=x")).toEqual({ status: "not-matched" });
    expect(await agent.mcpWeb.completeLogin(String(stateless))).toEqual({ status: "failed", server: "docs" });
    // On another site: an ordinary link.
    expect(await agent.mcpWeb.completeLogin("https://example.com/?error=x&state=y")).toEqual({ status: "not-matched" });
    expect(logText()).not.toContain(MARK);
  });

  it.each([
    { name: "an error code of its own", token: () => json({ error: RAW, error_description: RAW }, 400), reason: "another error", next: AGAIN },
    { name: "an unknown code during an outage", token: () => json({ error: RAW }, 429), reason: "having trouble", next: LATER },
    { name: "a known code with a description", token: () => json({ error: "invalid_client", error_description: RAW }, 401), reason: "invalid client", next: CLIENT },
    { name: "an answer that is not JSON", token: () => new Response(MARK), reason: "an answer Tomo could not use", next: AGAIN },
    { name: "a failed request", token: () => { throw new TypeError(`Failed to parse ${MARK}`, { cause: new Error(RAW) }); }, reason: "could not be reached", next: LATER },
  ])("from the token exchange is classified: $name", async ({ token, reason, next }) => {
    provider.token = token;
    // The localhost callback.
    const back = await startLogin();
    back.searchParams.set("code", "the-code");
    expect(await (await realFetch(back)).text()).not.toContain(MARK);
    await waitFor(() => expect(tg.sent).toHaveLength(1));
    expectClassified(reason, next);

    // The address pasted into the chat.
    const pasted = await startLogin();
    pasted.searchParams.set("code", "the-code");
    await tg.simulateMessage({ id: "m1", chatId: "12345", senderName: "Owner", senderId: "12345", text: String(pasted), timestamp: Date.now() });
    await waitFor(() => expect(tg.sent).toHaveLength(1));
    expectClassified(reason, next);
    expect(logText()).toContain("MCP sign-in pasted in chat failed");

    // The address pasted on the web page: its log line is what the page points to.
    const web = await startLogin();
    web.searchParams.set("code", "the-code");
    expect(await agent.mcpWeb.completeLogin(String(web))).toEqual({ status: "failed", server: "docs" });
    expect(logText()).not.toContain(MARK);
    expect(logText()).toMatch(/"reason":"MCP OAuth: .*MCP sign-in pasted on the web failed/);
  });

  it.each([
    { name: "an issuer that is no address", set: () => { provider.resource = () => json({ authorization_servers: [MARK] }); }, reason: "OAuth settings could not be found", next: SETTINGS },
    { name: "an issuer without metadata", set: () => { provider.resource = () => json({ authorization_servers: [`https://auth.example/${MARK}`] }); provider.metadata = () => json({}, 404); }, reason: "OAuth settings could not be found", next: SETTINGS },
    { name: "an authorize address that is none", set: () => { provider.metadata = () => json({ issuer: "https://auth.example", code_challenge_methods_supported: ["S256"], authorization_endpoint: MARK, token_endpoint: TOKEN_ENDPOINT }); }, reason: "OAuth settings could not be found", next: SETTINGS },
    { name: "metadata that is not JSON", set: () => { provider.metadata = () => new Response(MARK); }, reason: "an answer Tomo could not use", next: AGAIN },
    { name: "metadata behind an outage", set: () => { provider.metadata = () => new Response(MARK, { status: 503 }); }, reason: "having trouble", next: LATER },
    { name: "a refused client registration", set: () => { delete mockConfig.mcpServers!.docs.oauth!.clientId; provider.register = () => json({ error: RAW }, 400); }, reason: "could not register", next: SETTINGS },
    { name: "a registration answer that is not JSON", set: () => { delete mockConfig.mcpServers!.docs.oauth!.clientId; provider.register = () => new Response(MARK); }, reason: "an answer Tomo could not use", next: AGAIN },
  ])("from discovery is classified: $name", async ({ set, reason, next }) => {
    set();
    await mcp("login docs");
    expectClassified(reason, next);
    expect(await agent.mcpWeb.startLogin("docs")).toEqual({ error: "failed" });
    expect(logText()).not.toContain(MARK);
  });

  it("from a token refresh is classified", async () => {
    provider.token = () => json({ error: RAW }, 400);
    const store = join(mockConfig.workspaceDir, "secrets", "mcp-oauth.json");
    mkdirSync(dirname(store), { recursive: true });
    writeFileSync(store, JSON.stringify({ mcpOAuth: { docs: { accessToken: "a", refreshToken: "r", tokenType: "Bearer", clientId: "client-123", tokenEndpoint: TOKEN_ENDPOINT, expiresAt: 1, updatedAt: 0 } } }));
    await agent.start();
    await waitFor(() => expect(logText()).toContain("MCP OAuth token refresh failed"));
    await mcp();
    expectClassified("auth failed: another error", AGAIN);
    expect(logText()).toContain("HTTP 400");
  });
});

describe("McpOAuthError", () => {
  it("takes a provider's code only when it is exactly a known one", () => {
    expect(failureFromProviderCode("access_denied")).toBe("access_denied");
    expect(failureFromProviderCode("temporarily_unavailable")).toBe("unavailable");
    expect(failureFromProviderCode(`access_denied ${MARK}`)).toBe("other");
    expect(failureFromProviderCode("toString")).toBe("other");
  });

  it("keeps of an unclassified error only its system code", () => {
    const file = toMcpOAuthError(Object.assign(new Error(`EACCES: ${MARK}`), { code: "EACCES", path: "/x", syscall: "open" }), "docs");
    expect(file).toMatchObject({ kind: "token_store", code: "EACCES", server: "docs" });
    const port = toMcpOAuthError(Object.assign(new Error(MARK), { code: "EADDRINUSE", syscall: "listen" }), "docs");
    expect(port).toMatchObject({ kind: "callback_listener", code: "EADDRINUSE" });
    const unknown = toMcpOAuthError(Object.assign(new Error(MARK), { code: MARK, cause: new Error(MARK) }), "docs");
    expect(unknown).toMatchObject({ kind: "other", code: undefined });
    expect(unknown.cause).toBeUndefined();
    for (const err of [file, port, unknown]) expect(`${err.message}${err.stack}`).not.toContain(MARK);
  });

  it("tells the owner the reason and the next step in their language", () => {
    const denied = new McpOAuthError("access_denied");
    expect(errorDetail(denied, "zh-Hans")).toBe("授权被拒绝（access denied）");
    expect(mcpOAuthNextStep(denied, "docs", "zh-Hans")).toBe("要重新登录，请发送 /mcp login docs。");
    expect(mcpOAuthNextStep(new McpOAuthError("invalid_scope"), "docs", "en")).toContain("config.json");
  });
});
