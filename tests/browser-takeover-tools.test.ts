import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TakeoverService } from "../src/browser-takeover/service.js";

// Who gets browser_takeover on the tomo-internal server, and who is refused at call time.
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-takeover-tools-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const WS = join(ROOT, "workspace");
mkdirSync(join(WS, "memory", "private"), { recursive: true });

vi.mock("../src/config.js", () => ({
  config: {
    workspaceDir: WS, tomoHome: ROOT, dbPath: join(ROOT, "data", "tomo.db"), sessionsDir: join(ROOT, "data", "sessions"), sdkSessionsDir: join(ROOT, "sdk"),
    subsessions: {}, acp: { enabled: false }, runtimes: { opencode: { enabled: false } }, owner: { name: "owner", telegram: [], imessage: [] },
  },
  TOMO_HOME: ROOT,
}));
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());

const { createTomoInternalMcpServer } = await import("../src/mcp/internal-server.js");
const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
const { fakeToolPorts } = await import("./helpers/tool-ports.js");
const { TAKEOVER_NOT_OWN } = await import("../src/mcp/takeover-tools.js");

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type ToolHandle = { name: string; handler: (args: Record<string, unknown>) => Promise<ToolResult> };

const ARGS = { space: "shop", tab: "p1", reason: "solve the CAPTCHA" };

/** `barred`: the turn has a group in it (a group session, a summoned turn, a group-scoped task). */
function server(key: string, barred: () => boolean, opts: { parentKey?: string; withService?: boolean } = {}) {
  const requests: Array<Parameters<TakeoverService["request"]>[0]> = [];
  const takeover: Partial<TakeoverService> = {
    request: async (input) => { requests.push(input); return { status: "pending", id: "11111111-1111-4111-8111-111111111111", site: "example.com", expiresAt: 0 }; },
  };
  const ports = fakeToolPorts({
    access: {
      isPrivateMemoryBarred: barred,
      fullAccessGroup: () => undefined,
      barredGroupAccess: () => resolveGroupPolicy("telegram:-100555", {}).barred,
      taskToolsDenied: () => [],
      mayAskOwner: () => true,
    },
    turns: { isOwnAudienceTurn: () => !barred(), ownToolRefusal: () => null, scopedCallerKey: (k: string) => k, turnOwnerMessages: () => [] },
    memoryOriginFor: () => undefined,
    sessions: { getSdkSessionId: () => undefined },
    subsessions: { parentKeyOf: () => opts.parentKey, byKey: () => ({ id: "s7", title: "Book a table" }) as never },
    ...(opts.withService === false ? {} : { takeover }),
  });
  const tools = (createTomoInternalMcpServer(ports, key) as unknown as { tools: ToolHandle[] }).tools;
  const tool = tools.find((t) => t.name === "browser_takeover");
  return { has: !!tool, call: () => tool!.handler(ARGS), requests };
}

describe("browser_takeover registration and gate", () => {
  it("the owner's DM gets it and asks as the owner", async () => {
    const s = server("dm:owner", () => false);
    expect(s.has).toBe(true);
    const result = await s.call();
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ status: "pending", site: "example.com" });
    expect(s.requests).toEqual([{ sessionKey: "dm:owner", requester: { kind: "owner" }, ...ARGS }]);
  });

  it("a summoned group's turn on the owner's DM is refused, before any request", async () => {
    const s = server("dm:owner", () => true);
    const result = await s.call();
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(TAKEOVER_NOT_OWN);
    expect(s.requests).toEqual([]);
  });

  it("group sessions and visitors' DMs never get it", () => {
    expect(server("telegram:-100123", () => true).has).toBe(false);
    expect(server("imessage:any;+;chat1", () => true).has).toBe(false);
    expect(server("dm:someone-else", () => false).has).toBe(false);
  });

  it("the owner's task gets it and asks as that task; a task a group started does not", async () => {
    const own = server("task:s7", () => false, { parentKey: "dm:owner" });
    expect(own.has).toBe(true);
    await own.call();
    expect(own.requests).toEqual([{ sessionKey: "task:s7", requester: { kind: "task", taskId: "s7", title: "Book a table" }, ...ARGS }]);
    expect(server("task:s8", () => true, { parentKey: "telegram:-100555" }).has).toBe(false);
  });

  it("a task whose scope turns out to be a group's at call time is refused", async () => {
    let barred = false;
    const s = server("task:s7", () => barred, { parentKey: "dm:owner" });
    expect(s.has).toBe(true);
    barred = true;
    expect((await s.call()).isError).toBe(true);
    expect(s.requests).toEqual([]);
  });

  it("not listed at all without the takeover service (web UI off)", () => {
    expect(server("dm:owner", () => false, { withService: false }).has).toBe(false);
    expect(server("task:s7", () => false, { parentKey: "dm:owner", withService: false }).has).toBe(false);
  });
});
