import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { ContextNudger } = await import("../src/agent/context-nudger.js");
const { WebChannel } = await import("../src/channels/web.js");
const { WatchBus } = await import("../src/watch/bus.js");

const channels: InstanceType<typeof WebChannel>[] = [];
afterEach(async () => { for (const c of channels.splice(0)) await c.stop(); });

describe("owner-requested compact", () => {
  it("queues the compact housekeeping event into the given session, silently, at most one at a time", async () => {
    let finish!: (ok: boolean) => void;
    const calls: Array<[string, string, unknown]> = [];
    const sessions = { getEntry: () => ({ stats: { contextUsed: 150_000, contextMax: 200_000 } }) };
    const nudger = new ContextNudger(sessions as never, (message, key, options) => {
      calls.push([message, key, options]);
      return new Promise<boolean>((r) => { finish = r; });
    });
    const settled = vi.fn();
    expect(nudger.requestCompact("dm:owner", settled)).toBe("queued");
    expect(nudger.requestCompact("dm:owner")).toBe("already_requested");
    expect(calls).toHaveLength(1);
    const [text, key, options] = calls[0];
    expect(key).toBe("dm:owner");
    // The owner asked: it runs even where automated turns are held for a full context.
    expect(options).toEqual({ showTyping: false, suppressDelivery: true, whenContextFull: "run" });
    expect(text).toContain('type="context-nudge"');
    expect(text).toContain('name="compact"');
    expect(text).toContain("The owner requested a compact from the web UI.");
    expect(text).toContain("75% (150000/200000 tokens)");
    expect(text).toContain("lcm compact skill");
    expect(text).toContain("Before compacting, check that no subagent or background task is running; if any is, do not compact");
    expect(text).toContain("NO_REPLY");
    finish(true);
    await new Promise((r) => setTimeout(r, 0));
    // The turn finished but no context drop was recorded: not reported as done.
    expect(settled).toHaveBeenCalledWith("unverified");
    expect(nudger.requestCompact("dm:owner")).toBe("queued");
  });

  it("the web channel targets the owner conversation the browser shows, refuses while tasks run, and publishes each request's state", async () => {
    const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
    const bus = new WatchBus();
    const settle: Array<(outcome: "done" | "unverified" | "failed") => void> = [];
    const compact = vi.fn((_key: string, onSettled: (outcome: "done" | "unverified" | "failed") => void) => { settle.push(onSettled); return "queued" as const; });
    // A legacy owner key, as the catalog rule picks it before the canonical one exists.
    const channel = new WebChannel(owner, bus, { compact, ownerKey: () => "telegram:test-owner" });
    channels.push(channel);
    const states: string[] = [];
    channel.events.subscribe(({ event }) => { if (event.type === "compact") states.push(event.request.state); });
    const task = (taskId: string, extra = {}) => ({ taskId, taskType: "local_agent", description: "x", ambient: false, background: true, startedAt: 1, ...extra });
    bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [task("w", { ambient: true })] });
    bus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [task("g")] });
    const first = channel.requestCompact();
    expect(first.status).toBe("queued");
    expect(compact.mock.calls[0][0]).toBe("telegram:test-owner");
    expect(channel.snapshot().compact).toMatchObject({ requestId: first.requestId, state: "accepted" });
    settle[0]("done");
    expect(channel.snapshot().compact).toMatchObject({ requestId: first.requestId, state: "done" });
    bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [task("w", { ambient: true }), task("a")] });
    expect(() => channel.requestCompact()).toThrow(expect.objectContaining({ status: 409, code: "tasks_running" }));
    expect(channel.snapshot().compact!.state).toBe("declined");
    expect(states).toEqual(["accepted", "done", "declined"]);
    expect(compact).toHaveBeenCalledTimes(1);
  });
});

describe("compact outcome", () => {
  it("done only when the recorded context clearly dropped", async () => {
    const { compactOutcome } = await import("../src/agent/context-nudger.js");
    expect(compactOutcome(150_000, 40_000)).toBe("done");
    expect(compactOutcome(150_000, 149_000)).toBe("unverified");
    expect(compactOutcome(0, 0)).toBe("unverified");
  });
});
