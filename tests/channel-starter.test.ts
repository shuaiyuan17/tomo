import { describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { startChannels, NoChannelStartedError } = await import("../src/agent/channel-starter.js");
const { ChannelStartRetrying } = await import("../src/channels/types.js");
type Channel = import("../src/channels/types.js").Channel;
type ChannelHealth = import("../src/startup-report.js").ChannelHealth;

function channel(name: string, start: () => Promise<void> | void) {
  const ch = { name, start, closed: 0, tornDown: 0,
    closeIngestion() { ch.closed++; }, async teardown() { ch.tornDown++; } };
  return ch;
}
const asChannels = (...chs: Array<ReturnType<typeof channel>>) => chs as unknown as Channel[];
const setupProblem = (reason: string) => ({ reason, fix: "do this", setup: true });

describe("startChannels", () => {
  it("leaves out a channel broken by a setup mistake, tears it down, and starts the rest", async () => {
    const broken = channel("imessage", async () => { throw new Error("no FDA"); });
    const ok = channel("telegram", async () => {});
    const health: Record<string, ChannelHealth> = {};
    const up = await startChannels(asChannels(broken, ok), {
      explain: (_n, err) => setupProblem((err as Error).message), onHealth: (n, h) => { health[n] = h; },
    });
    expect(up.map((c) => c.name)).toEqual(["telegram"]);
    expect(health.imessage).toMatchObject({ state: "down", problem: { reason: "no FDA", fix: "do this" } });
    expect(health.telegram).toMatchObject({ state: "up" });
    expect(broken.closed).toBe(1);
    expect(broken.tornDown).toBe(1);
    expect(ok.tornDown).toBe(0);
  });

  it("fails the start with the channel's own error when the failure is not a known setup mistake", async () => {
    const network = new Error("ETIMEDOUT");
    await expect(startChannels(asChannels(
      channel("telegram", async () => { throw network; }),
      channel("imessage", async () => {}),
    ), { explain: () => ({ reason: "network" }) })).rejects.toBe(network);
  });

  it("fails the start when no channel comes up", async () => {
    await expect(startChannels(asChannels(channel("telegram", async () => { throw new Error("bad token"); })),
      { explain: () => setupProblem("bad token") })).rejects.toBeInstanceOf(NoChannelStartedError);
  });

  it("treats a start that throws synchronously like a rejected one", async () => {
    const health: Record<string, ChannelHealth> = {};
    await startChannels(asChannels(channel("imessage", () => { throw new Error("sync"); }), channel("web", async () => {})),
      { explain: () => setupProblem("sync"), onHealth: (n, h) => { health[n] = h; } });
    expect(health.imessage).toMatchObject({ state: "down", problem: { reason: "sync" } });
  });
});

describe("startChannels: unexpected failures", () => {
  it("fails at once on an unexpected failure, without waiting for a slow channel", async () => {
    const network = new Error("ETIMEDOUT");
    const slow = channel("imessage", () => new Promise<void>(() => {}));
    await expect(startChannels(asChannels(channel("telegram", async () => { throw network; }), slow),
      { explain: () => ({ reason: "network" }) })).rejects.toBe(network);
  });

  it("closes a failed channel's ingestion as soon as it fails, before the others finish", async () => {
    let finishSlow!: () => void;
    const broken = channel("imessage", async () => { throw new Error("no FDA"); });
    const slow = channel("telegram", () => new Promise<void>((r) => { finishSlow = r; }));
    const done = startChannels(asChannels(broken, slow), { explain: () => setupProblem("no FDA") });
    await new Promise((r) => setTimeout(r, 10));
    expect(broken.closed).toBe(1);
    finishSlow();
    await done;
  });
});

describe("startChannels: a channel that retries by itself", () => {
  const retrying = () => {
    let recover!: () => void;
    const recovered = new Promise<void>((r) => { recover = r; });
    return { error: new ChannelStartRetrying("couldn't reach Telegram", recovered), recover: () => recover() };
  };

  it("keeps it, reports it down, and reports it up when it recovers; the others run meanwhile", async () => {
    const r = retrying();
    const telegram = channel("telegram", async () => { throw r.error; });
    const imessage = channel("imessage", async () => {});
    const health: Record<string, ChannelHealth> = {};
    const up = await startChannels(asChannels(telegram, imessage), {
      explain: (_n, err) => ({ reason: (err as Error).message }), onHealth: (n, h) => { health[n] = h; },
    });
    expect(up.map((c) => c.name)).toEqual(["telegram", "imessage"]);
    expect(health.telegram).toMatchObject({ state: "down", problem: { reason: "couldn't reach Telegram" } });
    expect(health.imessage).toMatchObject({ state: "up" });
    expect(telegram.closed).toBe(0);
    expect(telegram.tornDown).toBe(0);

    r.recover();
    await vi.waitFor(() => expect(health.telegram).toMatchObject({ state: "up" }));
  });

  it("does not fail the start when it is the only channel", async () => {
    const r = retrying();
    const up = await startChannels(asChannels(channel("telegram", async () => { throw r.error; })), { explain: () => ({ reason: "unreachable" }) });
    expect(up.map((c) => c.name)).toEqual(["telegram"]);
  });
});
