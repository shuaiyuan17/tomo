import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { startChannels } = await import("../src/agent/channel-starter.js");
const { ChannelStartRetrying } = await import("../src/channels/types.js");
const { WebChannel, WebNotServing } = await import("../src/channels/web.js");
const { WEB_ASSETS_MISSING, WEB_PORT_IN_USE } = await import("../src/startup-errors.js");
type ChannelHealth = import("../src/startup-report.js").ChannelHealth;
type WebLifecycle = import("../src/channels/web.js").WebLifecycle;

const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };

/** The supervisor as the channel sees it: serving or not after its start, and the last failure. */
function fakeSupervisor(start: { serving: boolean; lastError: string | null }) {
  let serving = false;
  const waiters: Array<() => void> = [];
  const lifecycle: WebLifecycle & { comeUp(): void } = {
    async start() { serving = start.serving; },
    async stop() { serving = false; },
    isServing: () => serving,
    status: () => ({ lastError: serving ? null : start.lastError, targetPort: 9465 }),
    whenServing: () => (serving ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push(resolve); })),
    comeUp() { serving = true; for (const resolve of waiters.splice(0)) resolve(); },
  };
  return lifecycle;
}

const channels: Array<InstanceType<typeof WebChannel>> = [];
afterEach(async () => { for (const channel of channels.splice(0)) await channel.stop(); });

function webWith(lifecycle: WebLifecycle) {
  const web = new WebChannel(owner);
  channels.push(web);
  web.onMessage(async () => true);
  web.attach(lifecycle);
  return web;
}

/** The daemon's own channel start (agent/channel-starter.ts) with its real wording, recording each health report. */
async function startAlone(lifecycle: WebLifecycle) {
  const web = webWith(lifecycle);
  const health: ChannelHealth[] = [];
  const started = await startChannels([web], { onHealth: (_name, h) => { health.push(h); } });
  return { started, health };
}

describe("the web channel's reported health follows its web process", () => {
  it("is up when the web process serves at the end of its start", async () => {
    const { started, health } = await startAlone(fakeSupervisor({ serving: true, lastError: null }));
    expect(started).toHaveLength(1);
    expect(health.at(-1)).toMatchObject({ state: "up" });
  });

  it("is down, never up, when the port is taken, keeps the daemon starting, and turns up once the process serves", async () => {
    const supervisor = fakeSupervisor({ serving: false, lastError: WEB_PORT_IN_USE });
    const { started, health } = await startAlone(supervisor);
    // The only channel, and still not a failed start: like a Telegram that cannot be reached, it keeps trying.
    expect(started).toHaveLength(1);
    expect(health.map((h) => h.state)).toEqual(["starting", "down"]);
    const down = health.at(-1) as Extract<ChannelHealth, { state: "down" }>;
    expect(down.problem.reason).toContain("Another program is using the web UI's port (9465)");
    expect(down.problem.fix).toContain("web.port");
    expect(down.problem.setup).toBeUndefined();
    supervisor.comeUp();
    await vi.waitFor(() => expect(health.at(-1)).toMatchObject({ state: "up" }));
  });

  it("says the install has no web UI files, as something only the owner can fix", async () => {
    const { health } = await startAlone(fakeSupervisor({ serving: false, lastError: WEB_ASSETS_MISSING }));
    expect(health.at(-1)).toMatchObject({ state: "down", problem: {
      setup: true, reason: expect.stringContaining("no web UI files") as unknown, fix: expect.stringContaining("npm install -g tomo-ai") as unknown,
    } });
  });

  it("rejects its start with a retrying error that names the failure and the port", async () => {
    const supervisor = fakeSupervisor({ serving: false, lastError: WEB_PORT_IN_USE });
    const web = webWith(supervisor);
    const err = await web.start().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(WebNotServing);
    expect(err).toBeInstanceOf(ChannelStartRetrying);
    expect(err).toMatchObject({ lastError: WEB_PORT_IN_USE, port: 9465, message: "The web UI is not serving (port in use)." });
    const recovered = (err as InstanceType<typeof ChannelStartRetrying>).recovered;
    supervisor.comeUp();
    await expect(recovered).resolves.toBeUndefined();
  });

  it("says only that it is not serving when its start named no failure", async () => {
    const err = await webWith(fakeSupervisor({ serving: false, lastError: null })).start().then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ name: "WebNotServing", lastError: null, message: "The web UI is not serving." });
  });
});
