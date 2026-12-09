import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { Agent, MockChannel, installAgentTestHooks } = await import("./helpers/agent-harness.js");
const { NoChannelStartedError } = await import("../src/agent/channel-starter.js");
type ChannelHealth = import("../src/startup-report.js").ChannelHealth;

installAgentTestHooks();

class FailingChannel extends MockChannel {
  starts = 0;
  constructor(name: string, private readonly error: unknown) { super(name); }
  override async start(): Promise<void> {
    this.starts++;
    throw this.error;
  }
}

describe("Agent.start with a channel that cannot start", () => {
  it("keeps running on the channels that did start, and reports the broken one with a reason", async () => {
    const agent = new Agent();
    const health: Record<string, ChannelHealth> = {};
    agent.setChannelHealthListener((name, h) => { health[name] = h; });
    const broken = new FailingChannel("imessage", Object.assign(new Error("spawn imsg ENOENT"), { code: "ENOENT", syscall: "spawn imsg" }));
    agent.addChannel(broken);
    agent.addChannel(new MockChannel("telegram"));

    await expect(agent.start()).resolves.toBeUndefined();

    expect(health.telegram).toMatchObject({ state: "up" });
    expect(health.imessage).toMatchObject({ state: "down" });
    const down = health.imessage as Extract<ChannelHealth, { state: "down" }>;
    expect(down.problem.reason).toMatch(/imsg command isn't installed/);
    expect(down.problem.fix).toMatch(/brew install steipete\/tap\/imsg/);
    expect(broken.tornDown).toBe(true);
    await agent.stop();
  });

  it("still fails the start when no channel comes up", async () => {
    const agent = new Agent();
    agent.addChannel(new FailingChannel("telegram", Object.assign(new Error("401"), { name: "GrammyError", error_code: 401 })));
    await expect(agent.start()).rejects.toBeInstanceOf(NoChannelStartedError);
  });

  it("still fails the start, as before, when a channel fails for a reason that is not a setup mistake", async () => {
    const agent = new Agent();
    const network = Object.assign(new Error("Network request for 'getMe' failed!"), { name: "HttpError" });
    agent.addChannel(new FailingChannel("telegram", network));
    agent.addChannel(new MockChannel("imessage"));
    await expect(agent.start()).rejects.toBe(network);
  });
});
