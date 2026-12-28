import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { Agent, MockChannel, installAgentTestHooks, resetConfig } = await import("./helpers/agent-harness.js");
const { NoChannelStartedError } = await import("../src/agent/channel-starter.js");
const { ChannelStartRetrying, markNothingSent } = await import("../src/channels/types.js");
type OwnerNotify = import("../src/channels/types.js").OwnerNotify;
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

describe("owner notices when a channel could not start", () => {
  it("reach the owner on a channel that is running", async () => {
    resetConfig({ owner: { name: "alex", telegram: ["111"], imessage: ["alex@example.com"] } });
    const agent = new Agent();
    agent.addChannel(new FailingChannel("telegram", Object.assign(new Error("401"), { name: "GrammyError", error_code: 401 })));
    const imessage = new MockChannel("imessage");
    agent.addChannel(imessage);
    await agent.start();
    await expect(agent.notifyOwner("hello" as never)).resolves.toBe(true);
    await agent.sendNotification("again" as never);
    expect(imessage.sent.map((m) => m.chatId)).toEqual(["alex@example.com", "alex@example.com"]);
    await agent.stop();
  });
});

describe("an owner notice its first chat refuses", () => {
  class RefusingChannel extends MockChannel {
    constructor(name: string, private readonly error: Error) { super(name); }
    override async send(): Promise<undefined> { throw this.error; }
  }

  it("goes to the owner's next chat when the refusal proves nothing was sent", async () => {
    resetConfig({ owner: { name: "alex", telegram: ["111"], imessage: ["alex@example.com"] } });
    const agent = new Agent();
    agent.addChannel(new RefusingChannel("telegram", markNothingSent(new Error("401: Unauthorized"))));
    const imessage = new MockChannel("imessage");
    agent.addChannel(imessage);
    await agent.start();
    await expect(agent.notifyOwner("hello" as never)).resolves.toBe(true);
    expect(imessage.sent.map((m) => m.chatId)).toEqual(["alex@example.com"]);
    await agent.stop();
  });

  // A notice twice is cheaper than none: one that may have arrived goes to the next chat too.
  it("goes to the owner's next chat also when the failure leaves it unknown whether it arrived", async () => {
    resetConfig({ owner: { name: "alex", telegram: ["111"], imessage: ["alex@example.com"] } });
    const agent = new Agent();
    agent.addChannel(new RefusingChannel("telegram", new Error("socket hang up")));
    const imessage = new MockChannel("imessage");
    agent.addChannel(imessage);
    await agent.start();
    await expect(agent.notifyOwner("hello" as never)).resolves.toBe(true);
    expect(imessage.sent.map((m) => m.chatId)).toEqual(["alex@example.com"]);
    await agent.stop();
  });

  it("throws the last chat's failure when every chat's send failed", async () => {
    resetConfig({ owner: { name: "alex", telegram: ["111"], imessage: ["alex@example.com"] } });
    const agent = new Agent();
    agent.addChannel(new RefusingChannel("telegram", new Error("socket hang up")));
    agent.addChannel(new RefusingChannel("imessage", new Error("imsg child died")));
    await agent.start();
    await expect(agent.notifyOwner("hello" as never)).rejects.toThrow("imsg child died");
    await agent.stop();
  });
});

describe("Agent.start with a channel that is retrying by itself", () => {
  class UnreachableChannel extends MockChannel {
    recover!: () => void;
    notify: OwnerNotify | undefined;
    up = false;
    onOwnerNotice(notify: OwnerNotify): void { this.notify = notify; }
    reachable(): boolean { return this.up; }
    override async start(): Promise<void> {
      throw new ChannelStartRetrying("Tomo couldn't reach Telegram, and keeps trying in the background.", new Promise((r) => { this.recover = r; }));
    }
  }

  it("runs on the other channels, tells the owner there, and reports the channel up once it recovers", async () => {
    resetConfig({ owner: { name: "alex", telegram: ["111"], imessage: ["alex@example.com"] } });
    const agent = new Agent();
    const health: Record<string, ChannelHealth> = {};
    agent.setChannelHealthListener((name, h) => { health[name] = h; });
    const telegram = new UnreachableChannel("telegram");
    const imessage = new MockChannel("imessage");
    agent.addChannel(telegram);
    agent.addChannel(imessage);

    await expect(agent.start()).resolves.toBeUndefined();
    expect(health.telegram).toMatchObject({ state: "down", problem: { reason: expect.stringMatching(/couldn't reach Telegram/) } });
    expect(health.imessage).toMatchObject({ state: "up" });

    await expect(telegram.notify!({ kind: "telegramUnreachable" })).resolves.toBe(true);
    expect(imessage.sent.map((m) => m.chatId)).toEqual(["alex@example.com"]);
    expect(imessage.sent[0].text).toMatch(/can't reach Telegram/);

    telegram.up = true;
    telegram.recover();
    await vi.waitFor(() => expect(health.telegram).toMatchObject({ state: "up" }));
    await agent.stop();
  });
});
