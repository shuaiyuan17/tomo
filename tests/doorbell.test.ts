import { describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { DOORBELL_COOLDOWN_MS, DOORBELL_GATHER_MS, Doorbell } from "../src/agent/doorbell.js";
import type { ProactiveDeliveryMode } from "../src/config/turns.js";
import { MockChannel } from "./helpers/agent-harness.js";

function harness(mode: ProactiveDeliveryMode = "app", ready = true) {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; cleared: boolean }> = [];
  const state = { mode, ready };
  const bell = new Doorbell({
    mode: () => state.mode,
    appReady: () => state.ready,
    pingText: () => "ping",
    now: () => now,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { cleared: boolean }).cleared = true; },
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const t of timers.filter((x) => !x.cleared && x.at <= now)) { t.cleared = true; t.fn(); }
    await Promise.resolve();
  };
  return { bell, state, advance, chat: new MockChannel("imessage") };
}

describe("Doorbell.route", () => {
  it("returns the chat itself in chat mode, when the app is not served, and for the web", () => {
    const { bell, state, chat } = harness("chat");
    const target = { channel: chat, chatId: "+1555" };
    expect(bell.route(target)).toBe(target);
    state.mode = "app";
    state.ready = false;
    expect(bell.route(target)).toBe(target);
    state.ready = true;
    const web = { channel: new MockChannel("web"), chatId: "owner" };
    expect(bell.route(web)).toBe(web);
  });

  it("routes to an outlet named app that keeps text out of the chat and passes pictures on", async () => {
    const { bell, chat, advance } = harness("app");
    const routed = bell.route({ channel: chat, chatId: "+1555" });
    expect(routed.channel.name).toBe("app");
    expect(Doorbell.isRouted(routed.channel)).toBe(true);
    expect(Doorbell.underlying(routed).channel).toBe(chat);

    await routed.channel.send({ chatId: "+1555", text: "secret plans", photo: "/tmp/a.png" });
    expect(chat.sent).toEqual([{ chatId: "+1555", text: "", photo: "/tmp/a.png" }]);

    await advance(DOORBELL_GATHER_MS);
    expect(chat.sent.map((m) => m.text)).toEqual(["", "ping"]);
  });
});

describe("Doorbell.ring", () => {
  it("rings once after the gather delay for a burst, then at most once per cooldown with a trailing ring", async () => {
    const { bell, chat, advance } = harness("app");
    bell.ring(chat, "+1555");
    bell.ring(chat, "+1555");
    await advance(DOORBELL_GATHER_MS - 1);
    expect(chat.sent).toHaveLength(0);
    await advance(1);
    expect(chat.sent.map((m) => m.text)).toEqual(["ping"]);

    // A message ten seconds later waits for the cooldown to end, and rings then.
    await advance(10_000);
    bell.ring(chat, "+1555");
    bell.ring(chat, "+1555");
    await advance(DOORBELL_COOLDOWN_MS - 10_000 - 1);
    expect(chat.sent).toHaveLength(1);
    await advance(1);
    expect(chat.sent).toHaveLength(2);

    // Quiet for longer than the cooldown: the next one rings after the gather delay again.
    await advance(DOORBELL_COOLDOWN_MS * 2);
    bell.ring(chat, "+1555");
    await advance(DOORBELL_GATHER_MS);
    expect(chat.sent).toHaveLength(3);
  });

  it("never rings in app-only or chat mode", async () => {
    for (const mode of ["app-only", "chat"] as const) {
      const { bell, chat, advance } = harness(mode);
      bell.ring(chat, "+1555");
      await advance(DOORBELL_COOLDOWN_MS);
      await bell.flush();
      expect(chat.sent).toEqual([]);
    }
  });

  it("keeps going when a ping cannot be sent", async () => {
    const { bell, chat, advance } = harness("app");
    vi.spyOn(chat, "send").mockRejectedValueOnce(new Error("imsg down"));
    bell.ring(chat, "+1555");
    await advance(DOORBELL_GATHER_MS);
    await advance(DOORBELL_COOLDOWN_MS);
    bell.ring(chat, "+1555");
    await advance(DOORBELL_GATHER_MS);
    expect(chat.sent.map((m) => m.text)).toEqual(["ping"]);
  });

  it("starts the quiet minute only with a ping that went out", async () => {
    const { bell, chat, advance } = harness("app");
    vi.spyOn(chat, "send").mockRejectedValueOnce(new Error("imsg down"));
    bell.ring(chat, "+1555");
    await advance(DOORBELL_GATHER_MS);
    // Failed: the next message rings after the gather delay, not a minute later.
    bell.ring(chat, "+1555");
    await advance(DOORBELL_GATHER_MS);
    expect(chat.sent.map((m) => m.text)).toEqual(["ping"]);
  });

  it("rings for a caption whose picture failed in the chat", async () => {
    const { bell, chat, advance } = harness("app");
    const routed = bell.route({ channel: chat, chatId: "+1555" });
    vi.spyOn(chat, "send").mockRejectedValueOnce(new Error("timed out"));
    await expect(routed.channel.send({ chatId: "+1555", text: "the chart", photo: "/tmp/a.png" })).rejects.toThrow("timed out");
    await advance(DOORBELL_GATHER_MS);
    expect(chat.sent.map((m) => m.text)).toEqual(["ping"]);
  });

  it("takes back a waiting ring", async () => {
    const { bell, chat, advance } = harness("app");
    bell.ring(chat, "+1555");
    bell.cancel(chat, "+1555");
    await advance(DOORBELL_GATHER_MS);
    await bell.flush();
    expect(chat.sent).toEqual([]);
  });

  it("keeps the quiet minute for a message that comes in while a ping is still being sent", async () => {
    const { bell, chat, advance } = harness("app");
    let finish!: () => void;
    const original = chat.send.bind(chat);
    vi.spyOn(chat, "send").mockImplementationOnce(async (m) => { await new Promise<void>((r) => { finish = r; }); return original(m); });
    bell.ring(chat, "+1555");
    await advance(DOORBELL_GATHER_MS);
    // The ping is on its way; another message comes in.
    bell.ring(chat, "+1555");
    finish();
    await advance(0);
    await advance(0);
    await advance(DOORBELL_GATHER_MS);
    expect(chat.sent).toHaveLength(1);
    await advance(DOORBELL_COOLDOWN_MS - DOORBELL_GATHER_MS);
    expect(chat.sent).toHaveLength(2);
  });
});
