import { describe, expect, it, vi, afterEach } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { ChannelStarter, NoChannelStartedError } = await import("../src/agent/channel-starter.js");
type Channel = import("../src/channels/types.js").Channel;
type ChannelHealth = import("../src/startup-report.js").ChannelHealth;

function channel(name: string, start: () => Promise<void>): Channel {
  return { name, start } as unknown as Channel;
}

afterEach(() => { vi.useRealTimers(); });

describe("ChannelStarter", () => {
  it("retries a failed channel with backoff and reports it up once it starts", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const flaky = channel("telegram", async () => { if (++attempts < 3) throw new Error("network down"); });
    const events: Array<[string, ChannelHealth["state"]]> = [];
    const starter = new ChannelStarter({ retryDelaysMs: [1_000, 5_000], onHealth: (n, h) => events.push([n, h.state]) });

    await starter.startAll([flaky, channel("web", async () => {})]);
    expect(starter.isUp("telegram")).toBe(false);
    expect(starter.isUp("web")).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toBe(2);
    expect(starter.isUp("telegram")).toBe(false);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(3);
    expect(starter.isUp("telegram")).toBe(true);
    expect(events.filter(([n]) => n === "telegram").map(([, s]) => s)).toEqual(["starting", "down", "down", "up"]);
    await starter.stop();
  });

  it("rejects with every channel's reason when none starts, and leaves no retry armed", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const health: Record<string, ChannelHealth> = {};
    const starter = new ChannelStarter({ retryDelaysMs: [1_000], onHealth: (n, h) => { health[n] = h; } });
    const err = await starter.startAll([
      channel("telegram", async () => { attempts++; throw new Error("bad token"); }),
      channel("imessage", async () => { throw new Error("no imsg"); }),
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoChannelStartedError);
    expect((err as Error).message).toMatch(/telegram: bad token.*imessage: no imsg/);
    // Nothing is said to be retried either: the process is on its way out.
    expect(health.telegram).toMatchObject({ state: "down", retryAt: null });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempts).toBe(1);
  });

  it("treats a start that throws synchronously like a rejected one", async () => {
    const starter = new ChannelStarter({ retryDelaysMs: [60_000] });
    const sync = { name: "imessage", start: () => { throw new Error("sync"); } } as unknown as Channel;
    await starter.startAll([sync, channel("telegram", async () => {})]);
    expect(starter.snapshot().imessage).toMatchObject({ state: "down", problem: { reason: "sync" } });
    await starter.stop();
  });
});

describe("ChannelStarter: deciding whether anything came up", () => {
  it("does not fail the start when a quick failure was retried into up while a slow channel was still failing", async () => {
    let slowReject!: (err: Error) => void;
    let quickAttempts = 0;
    const starter = new ChannelStarter({ retryDelaysMs: [5] });
    const done = starter.startAll([
      channel("telegram", async () => { if (++quickAttempts === 1) throw new Error("blip"); }),
      channel("imessage", () => new Promise<void>((_, reject) => { slowReject = reject; })),
    ]);
    await new Promise((r) => setTimeout(r, 40));
    expect(starter.isUp("telegram")).toBe(true);
    slowReject(new Error("no FDA"));
    await expect(done).resolves.toBeUndefined();
    await starter.stop();
  });
});
