import { afterEach, describe, expect, it, vi } from "vitest";
import { GrammyError } from "grammy";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { TelegramChannel, TELEGRAM_CLIENT_TIMEOUT_S, TELEGRAM_IDENTITY_TIMEOUT_MS, POLLING_RESTART_MIN_MS } = await import("../src/channels/telegram.js");
const { ChannelStartRetrying } = await import("../src/channels/types.js");
const { BOT_INFO } = await import("./helpers/fake-telegram.js");
type ChannelFaultNotice = import("../src/channels/types.js").ChannelFaultNotice;

interface StartBot {
  botInfo: unknown;
  clientConfig?: { timeoutSeconds?: number };
  init: (signal?: AbortSignal) => Promise<void>;
  api: Record<string, unknown>;
  start: (opts?: unknown) => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * A channel whose getMe behaves as `answer` says on each attempt: "hang" is
 * grammY retrying a network error without end (it settles only on the abort),
 * "ok" loads the identity, anything else rejects with that error.
 */
function makeChannel(answer: (attempt: number) => "hang" | "ok" | Error) {
  const channel = new TelegramChannel("000000:test-token");
  const bot = (channel as unknown as { bot: StartBot }).bot;
  let attempts = 0;
  bot.init = (signal) => {
    const a = answer(attempts++);
    if (a === "ok") { bot.botInfo = BOT_INFO; return Promise.resolve(); }
    if (a instanceof Error) return Promise.reject(a);
    return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Aborted delay"))));
  };
  const menu: unknown[] = [];
  bot.api = { setMyCommands: async (commands: unknown) => { menu.push(commands); return true; } };
  const polls = vi.fn(() => new Promise<void>(() => {}));
  bot.start = polls;
  bot.stop = async () => {};
  const notices: ChannelFaultNotice[] = [];
  let deliver = true;
  channel.onOwnerNotice(async (notice) => { notices.push(notice); return deliver; });
  return { channel, bot, polls, menu, notices, attempts: () => attempts, undeliverable: (v: boolean) => { deliver = !v; } };
}

afterEach(() => { vi.useRealTimers(); });

describe("TelegramChannel.start when Telegram does not answer", () => {
  it("gives up waiting after the identity timeout and retries in the background until Telegram answers", async () => {
    vi.useFakeTimers();
    const t = makeChannel((n) => (n < 2 ? "hang" : "ok"));

    const started = t.channel.start().then(() => null, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TELEGRAM_IDENTITY_TIMEOUT_MS);
    const err = await started;
    expect(err).toBeInstanceOf(ChannelStartRetrying);
    expect(t.polls).not.toHaveBeenCalled();
    expect(t.channel.reachable()).toBe(false);

    let recovered = false;
    void (err as InstanceType<typeof ChannelStartRetrying>).recovered.then(() => { recovered = true; });
    // One retry after the first backoff, which also hangs; the next answers.
    await vi.advanceTimersByTimeAsync(POLLING_RESTART_MIN_MS + TELEGRAM_IDENTITY_TIMEOUT_MS);
    expect(t.attempts()).toBe(2);
    expect(recovered).toBe(false);
    await vi.advanceTimersByTimeAsync(POLLING_RESTART_MIN_MS * 2);
    expect(t.attempts()).toBe(3);
    expect(recovered).toBe(true);
    expect(t.channel.reachable()).toBe(true);
    expect(t.polls).toHaveBeenCalledTimes(1);
    expect(t.menu).not.toHaveLength(0);
    await t.channel.stop();
  });

  it("tells the owner once, after a retry also failed, and again only if that was not delivered", async () => {
    vi.useFakeTimers();
    const t = makeChannel(() => "hang");
    t.undeliverable(true);
    const started = t.channel.start().catch(() => {});
    await vi.advanceTimersByTimeAsync(TELEGRAM_IDENTITY_TIMEOUT_MS);
    await started;
    // Not at the failed start itself: the other channels may not be up yet.
    expect(t.notices).toEqual([]);

    await vi.advanceTimersByTimeAsync(POLLING_RESTART_MIN_MS + TELEGRAM_IDENTITY_TIMEOUT_MS);
    expect(t.notices).toEqual([{ kind: "telegramUnreachable" }]);

    t.undeliverable(false);
    await vi.advanceTimersByTimeAsync(POLLING_RESTART_MIN_MS * 2 + TELEGRAM_IDENTITY_TIMEOUT_MS);
    expect(t.notices).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(POLLING_RESTART_MIN_MS * 4 + TELEGRAM_IDENTITY_TIMEOUT_MS);
    expect(t.attempts()).toBe(4);
    expect(t.notices).toHaveLength(2);
    await t.channel.stop();
  });

  it("stops retrying once ingestion closes", async () => {
    vi.useFakeTimers();
    const t = makeChannel(() => "hang");
    const started = t.channel.start().catch(() => {});
    await vi.advanceTimersByTimeAsync(TELEGRAM_IDENTITY_TIMEOUT_MS);
    await started;
    t.channel.closeIngestion();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.attempts()).toBe(1);
  });

  it("rejects with Telegram's own error when it refuses the token", async () => {
    const refused = new GrammyError("Call to 'getMe' failed!", { ok: false, error_code: 401, description: "Unauthorized" }, "getMe", {});
    const t = makeChannel(() => refused);
    await expect(t.channel.start()).rejects.toBe(refused);
    expect(t.polls).not.toHaveBeenCalled();
  });

  // A token revoked while running: the owner has to set a new one, and would never hear of it.
  it("tells the owner once when Telegram refuses the token while polling", async () => {
    vi.useFakeTimers();
    const t = makeChannel(() => "ok");
    const refused = new GrammyError("Call to 'getUpdates' failed!", { ok: false, error_code: 401, description: "Unauthorized" }, "getUpdates", {});
    t.bot.start = vi.fn(() => Promise.reject(refused));
    await t.channel.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.notices).toEqual([{ kind: "telegramTokenRefused" }]);
    await vi.advanceTimersByTimeAsync(POLLING_RESTART_MIN_MS * 7);
    expect(vi.mocked(t.bot.start).mock.calls.length).toBeGreaterThan(2);
    expect(t.notices).toEqual([{ kind: "telegramTokenRefused" }]);
    await t.channel.stop();
  });

  it("starts polling even when the command menu cannot be set", async () => {
    const t = makeChannel(() => "ok");
    t.bot.api.setMyCommands = async () => { throw new GrammyError("Call to 'setMyCommands' failed!", { ok: false, error_code: 429, description: "Too Many Requests: retry after 5" }, "setMyCommands", {}); };
    await expect(t.channel.start()).resolves.toBeUndefined();
    expect(t.polls).toHaveBeenCalledTimes(1);
    await t.channel.stop();
  });

  it("gives each Bot API call a client timeout far below grammY's 500 s", () => {
    const t = makeChannel(() => "ok");
    expect(t.bot.clientConfig?.timeoutSeconds).toBe(TELEGRAM_CLIENT_TIMEOUT_S);
    expect(TELEGRAM_CLIENT_TIMEOUT_S).toBeLessThanOrEqual(120);
  });
});
