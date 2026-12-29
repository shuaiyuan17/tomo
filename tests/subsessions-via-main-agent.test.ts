import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Agent, MockChannel, installAgentTestHooks, makeMsg, mockConfig, mockSdk, peekPendingNotes, resetConfig, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { MESSAGE_WAKE_RETRY_BASE_MS, MESSAGE_WAKE_RETRY_CAP_MS } from "../src/agent/subsessions/wakes.js";
import { KeyedBackoff, type BackoffTimers } from "../src/agent/keyed-backoff.js";

installAgentTestHooks();

// subsessions.ownerMessages "via-main" (the default) through the real Agent:
// a task's words reach the owning session as a note and a silent turn there;
// none goes to the owner's chat by itself.

async function boot(): Promise<{ agent: Agent; channel: MockChannel }> {
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true },
    tomoHome: mockConfig.tomoHome,
  });
  const channel = new MockChannel("telegram");
  const agent = new Agent();
  agent.addChannel(channel);
  await agent.start();
  return { agent, channel };
}

const prompts = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key).map((p) => p.text);
const messageNotes = (agent: Agent, key: string) => peekPendingNotes(agent, key).filter((n) => n.includes('<tomo-event type="subsession-message"'));

type RetryInternals = {
  backgroundTurns: { runTaskRelay: (...args: unknown[]) => Promise<unknown> };
  subsessions: { deps: { queuePendingNote(k: string, n: string): boolean; messageWake(k: string): void } };
  wakes: { retry: { timerApi: BackoffTimers } };
};
const retryInternals = (agent: Agent) => agentInternals(agent) as unknown as RetryInternals;

/** The message wake's retry timers, held for the test to fire (nothing fires by itself). */
function interceptRetryTimers(agent: Agent): Array<{ fn: () => void; ms: number; cleared: boolean }> {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  retryInternals(agent).wakes.retry.timerApi = {
    set: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clear: (handle) => { (handle as { cleared: boolean }).cleared = true; },
  };
  return timers;
}

describe("via-main through the Agent", () => {
  it("task_ask: the main session gets the question in a silent turn, nothing reaches the owner's chat, and its own task_message answers it and resumes the task", async () => {
    const { agent, channel } = await boot();
    let answered = false;
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="subsession-start"')) {
        await agent.subsessions!.ask("task:s1", "Merge PR #12 now? A) yes B) wait");
        return "";
      }
      // The main session decides itself, in the silent turn that reads the question.
      if (!answered && text.includes("Merge PR #12 now?") && text.includes("subsession-message")) {
        answered = agent.subsessions!.relay("s1", "A: merge it.").ok;
        return "NO_REPLY";
      }
      return "NO_REPLY";
    };
    agent.subsessions!.spawn("dm:alex", { title: "Ship it", brief: "b" });
    await waitFor(() => expect(answered).toBe(true));
    await waitFor(() => expect(prompts("task:s1").some((p) => p.includes("The main session answers your question") && p.includes("| A: merge it."))).toBe(true));
    expect(channel.delivered.some((d) => d.text.includes("Merge PR #12"))).toBe(false);
    expect(agent.subsessions!.get("s1")!.askViaMain).toBeUndefined();
    await waitFor(() => expect(messageNotes(agent, "dm:alex")).toEqual([]));
    await agent.stop();
  });

  it("an answer to a web task panel message stays in the panel: no note, nothing to the owner's chat", async () => {
    const { agent, channel } = await boot();
    let answered = false;
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="subsession-owner-message"')) {
        answered = (await agent.subsessions!.reply("task:s1", "PANEL-ANSWER")).ok;
        return "";
      }
      // The start turn says nothing; three such turns park it in waiting(owner).
      return "NO_REPLY";
    };
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" }));
    await waitFor(() => expect(messageNotes(agent, "dm:alex")).toEqual([]));
    expect(agent.webSubsessions()!.message("s1", "how is it going?", randomUUID())).toMatchObject({ ok: true });
    await waitFor(() => expect(answered).toBe(true));
    expect(agent.subsessions!.get("s1")!.conversation.at(-1)).toMatchObject({ from: "task", kind: "reply", text: "PANEL-ANSWER" });
    expect(agent.subsessions!.get("s1")!.sent.at(-1)).toMatchObject({ kind: "reply", via: "panel" });
    await new Promise((r) => setTimeout(r, 50));
    expect(prompts("dm:alex").some((p) => p.includes("PANEL-ANSWER") && p.includes("answers the owner's message to it"))).toBe(false);
    expect(messageNotes(agent, "dm:alex")).toEqual([]);
    expect(channel.delivered.some((d) => d.text.includes("PANEL-ANSWER"))).toBe(false);
    await agent.stop();
  });

  it("a group-owned task's message goes to the group's session only, never to the owner's DM", async () => {
    const { agent, channel } = await boot();
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="subsession-start"')) {
        await agent.subsessions!.notify("task:s1", "GROUP-ONLY news");
        await agent.subsessions!.ask("task:s1", "go?");
        return "";
      }
      return "NO_REPLY";
    };
    agent.subsessions!.spawn("telegram:-100271", { title: "Theirs", brief: "b" });
    await waitFor(() => expect(prompts("telegram:-100271").some((p) => p.includes("GROUP-ONLY news"))).toBe(true));
    expect(prompts("dm:alex").some((p) => p.includes("GROUP-ONLY"))).toBe(false);
    expect(peekPendingNotes(agent, "dm:alex").some((n) => n.includes("GROUP-ONLY"))).toBe(false);
    expect(channel.delivered.some((d) => d.text.includes("GROUP-ONLY"))).toBe(false);
    await agent.stop();
  });

  it("a task whose turns keep failing: the main session is woken with the failure category, nothing reaches the owner's chat", async () => {
    const { agent, channel } = await boot();
    // The main session's turns are the wakes for the notes; every other turn is the task's, and fails.
    mockSdk.responseFn = (text) => text.includes('type="subsession-message"') ? "NO_REPLY"
      : 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"bad"}}';
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" }));
    expect(agent.subsessions!.get("s1")!.lastFailure).toMatchObject({ category: "invalid_request" });
    await waitFor(() => expect(prompts("dm:alex").some((p) => p.includes("Paused: its last turns failed") && p.includes("Failure category: invalid_request"))).toBe(true));
    expect(channel.delivered.some((d) => d.text.includes("Paused"))).toBe(false);
    await agent.stop();
  });

  it("at start, a session holding an unread sub-session note is woken even when the task table names no task there", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const internals = agentInternals(agent) as unknown as {
      sessions: { ensureEntry(k: string): void };
      wakes: { wakeUnread(): void };
      subsessions: { deps: { queuePendingNote(k: string, n: string): boolean } };
    };
    internals.sessions.ensureEntry("telegram:-100555");
    internals.subsessions.deps.queuePendingNote("telegram:-100555", formatTomoEvent("subsession-message", "ORPHAN-NOTICE", { name: "s7:notice:1:abcdef" }));
    internals.wakes.wakeUnread();
    await waitFor(() => expect(prompts("telegram:-100555").some((p) => p.includes("ORPHAN-NOTICE"))).toBe(true));
    expect(prompts("dm:alex").some((p) => p.includes("ORPHAN-NOTICE"))).toBe(false);
    await agent.stop();
  });

  it("withdraws a DM note marked for the owner's audience (a failed write is not left in memory)", async () => {
    const { agent } = await boot();
    const deps = (agent.subsessions as unknown as { deps: { queuePendingNote(k: string, n: string): boolean; withdrawPendingNote(k: string, m: (n: string) => boolean): boolean } }).deps;
    const note = formatTomoEvent("subsession-message", "WITHDRAWN", { name: "s9:1-1" });
    deps.queuePendingNote("dm:alex", note);
    expect(peekPendingNotes(agent, "dm:alex").some((n) => n.includes("WITHDRAWN"))).toBe(true);
    expect(deps.withdrawPendingNote("dm:alex", (n) => n.includes('name="s9:1-1"'))).toBe(true);
    expect(peekPendingNotes(agent, "dm:alex").some((n) => n.includes("WITHDRAWN"))).toBe(false);
    await agent.stop();
  });

  it("a message wake whose turn failed is tried again, so an idle main session still reads the note", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const internals = retryInternals(agent);
    const retries = interceptRetryTimers(agent);
    const turn = vi.spyOn(internals.backgroundTurns, "runTaskRelay").mockRejectedValueOnce(new Error("API down"));
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-message", "RETRY-ME", { name: "s1:notify:x" }));
    internals.subsessions.deps.messageWake("dm:alex");
    await waitFor(() => expect(retries).toHaveLength(1));
    expect(retries[0].ms).toBe(MESSAGE_WAKE_RETRY_BASE_MS);
    expect(prompts("dm:alex").some((p) => p.includes("RETRY-ME"))).toBe(false);
    retries[0].fn();
    await waitFor(() => expect(prompts("dm:alex").some((p) => p.includes("RETRY-ME"))).toBe(true));
    expect(turn).toHaveBeenCalledTimes(2);
    // Read now: no further retry.
    await waitFor(() => expect(messageNotes(agent, "dm:alex")).toEqual([]));
    expect(retries).toHaveLength(1);
    await agent.stop();
  });

  it("keeps retrying past five failed turns, doubling the delay up to the cap", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const internals = retryInternals(agent);
    const retries = interceptRetryTimers(agent);
    const failures = 8;
    const turn = vi.spyOn(internals.backgroundTurns, "runTaskRelay");
    for (let i = 0; i < failures; i++) turn.mockRejectedValueOnce(new Error("API down"));
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-message", "PERSIST", { name: "s1:notify:p" }));
    internals.subsessions.deps.messageWake("dm:alex");
    for (let i = 1; i < failures; i++) {
      await waitFor(() => expect(retries).toHaveLength(i));
      retries[i - 1].fn();
    }
    await waitFor(() => expect(retries).toHaveLength(failures));
    const base = MESSAGE_WAKE_RETRY_BASE_MS;
    const cap = MESSAGE_WAKE_RETRY_CAP_MS;
    expect(retries.map((r) => r.ms)).toEqual([base, 2 * base, 4 * base, 8 * base, 16 * base, cap, 15 * 60_000, 30 * 60_000]);
    // The ninth turn reads it; nothing more is scheduled.
    retries[failures - 1].fn();
    await waitFor(() => expect(messageNotes(agent, "dm:alex")).toEqual([]));
    expect(turn).toHaveBeenCalledTimes(failures + 1);
    expect(prompts("dm:alex").some((p) => p.includes("PERSIST"))).toBe(true);
    expect(retries).toHaveLength(failures);
    await agent.stop();
  });

  it("keeps one retry timer per session when a second wake fails while one is pending", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const internals = retryInternals(agent);
    const retries = interceptRetryTimers(agent);
    const turn = vi.spyOn(internals.backgroundTurns, "runTaskRelay").mockRejectedValueOnce(new Error("API down")).mockRejectedValueOnce(new Error("API down"));
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-message", "ONE", { name: "s1:notify:1" }));
    internals.subsessions.deps.messageWake("dm:alex");
    await waitFor(() => expect(retries).toHaveLength(1));
    // Another note's wake fails too while the retry is pending.
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-message", "TWO", { name: "s1:notify:2" }));
    internals.subsessions.deps.messageWake("dm:alex");
    await waitFor(() => expect(turn).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(retries).toHaveLength(1);
    retries[0].fn();
    await waitFor(() => expect(messageNotes(agent, "dm:alex")).toEqual([]));
    expect(retries).toHaveLength(1);
    await agent.stop();
  });

  it("starts from the base delay again once the note has been read", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const internals = retryInternals(agent);
    const retries = interceptRetryTimers(agent);
    const turn = vi.spyOn(internals.backgroundTurns, "runTaskRelay").mockRejectedValueOnce(new Error("API down")).mockRejectedValueOnce(new Error("API down"));
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-message", "FIRST", { name: "s1:notify:a" }));
    internals.subsessions.deps.messageWake("dm:alex");
    await waitFor(() => expect(retries).toHaveLength(1));
    retries[0].fn();
    await waitFor(() => expect(retries).toHaveLength(2));
    expect(retries[1].ms).toBe(2 * MESSAGE_WAKE_RETRY_BASE_MS);
    retries[1].fn();
    await waitFor(() => expect(messageNotes(agent, "dm:alex")).toEqual([]));
    // A later note whose wake fails waits the base again.
    turn.mockRejectedValueOnce(new Error("API down"));
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-message", "SECOND", { name: "s1:notify:b" }));
    internals.subsessions.deps.messageWake("dm:alex");
    await waitFor(() => expect(retries).toHaveLength(3));
    expect(retries[2].ms).toBe(MESSAGE_WAKE_RETRY_BASE_MS);
    await agent.stop();
  });

  it("stop() drops a pending retry timer", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const internals = retryInternals(agent);
    const retries = interceptRetryTimers(agent);
    vi.spyOn(internals.backgroundTurns, "runTaskRelay").mockRejectedValueOnce(new Error("API down"));
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-message", "STOPPED", { name: "s1:notify:s" }));
    internals.subsessions.deps.messageWake("dm:alex");
    await waitFor(() => expect(retries).toHaveLength(1));
    expect(retries[0].cleared).toBe(false);
    await agent.stop();
    expect(retries[0].cleared).toBe(true);
  });
});

describe("a usage limit through the Agent", () => {
  const KEY = "dm:alex";
  const HOUR = 3_600_000;
  const SESSION = "mock-sdk-session-123"; // What the mock SDK's results say.
  const transcript = () => join(mockConfig.sdkSessionsDir, `${SESSION}.jsonl`);

  /** Boots with the mock CLI writing its transcript and the account out of quota until `reset`; `limited.on = false` lifts it. */
  async function limitedAgent() {
    const booted = await boot();
    mockSdk.transcriptPath = transcript();
    const limited = { on: true, reset: Date.now() + 5 * HOUR };
    let told = 0;
    mockSdk.responseFn = () => {
      if (!limited.on) return "NO_REPLY";
      const cli = mockSdk.queryControllers.at(-1)!;
      if (told !== limited.reset) cli.pushEvent({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(limited.reset / 1000) } });
      told = limited.reset;
      const text = "You've hit your limit · resets 5pm";
      cli.pushEvent({ type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text }] } });
      mockSdk.nextResult = { is_error: true, api_error_status: 429, result: text };
      return [];
    };
    return { ...booted, limited, internals: retryInternals(booted.agent), timers: interceptRetryTimers(booted.agent) };
  }
  const news = (n: number) => formatTomoEvent("subsession-message", `NEWS-${n}.`, { name: `s1:notify:${n}` });
  const times = (text: string, part: string) => text.split(part).length - 1;

  it("each note is in the conversation once, however many turns of any kind fail; past the reset one wake reads them all", async () => {
    const { agent, channel, limited, internals, timers } = await limitedAgent();
    const cron = () => (agentInternals(agent) as unknown as { backgroundTurns: { handleCronMessage(text: string, key: string): Promise<unknown> } }).backgroundTurns.handleCronMessage("cron job", KEY);
    for (let n = 0; n < 4; n++) {
      internals.subsessions.deps.queuePendingNote(KEY, news(n));
      internals.subsessions.deps.messageWake(KEY);
      // The first wake finds the limit; the later ones wait for the reset.
      if (n === 0) await waitFor(() => expect(prompts(KEY)).toHaveLength(1));
      await cron();
      await channel.simulateMessage(makeMsg({ chatId: "12345", text: `hello ${n}` }));
      await waitFor(() => expect(prompts(KEY)).toHaveLength(1 + 2 * (n + 1)));
    }
    await waitFor(() => expect(messageNotes(agent, KEY)).toHaveLength(4));
    const conversation = () => prompts(KEY).join("\n");
    for (let n = 0; n < 4; n++) expect(times(conversation(), `NEWS-${n}.`)).toBe(1);

    // One timer, and no wake before the reset.
    const failed = prompts(KEY).length;
    expect(timers.filter((t) => !t.cleared)).toHaveLength(1);
    limited.on = false;
    vi.useFakeTimers({ toFake: ["Date"], now: limited.reset - 1000 });
    try {
      timers.at(-1)!.fn();
      await new Promise((r) => setTimeout(r, 20));
      expect(prompts(KEY)).toHaveLength(failed);
      vi.setSystemTime(limited.reset + 5 * 60_000);
      timers.at(-1)!.fn();
      await waitFor(() => expect(messageNotes(agent, KEY)).toEqual([]));
    } finally {
      vi.useRealTimers();
    }
    expect(prompts(KEY)).toHaveLength(failed + 1);
    const last = prompts(KEY).at(-1)!;
    for (let n = 0; n < 4; n++) expect(last).toContain(`s1:notify:${n}`);
    expect(times(conversation(), "NEWS-")).toBe(4);
    await agent.stop();
  });

  // 31 turns, each behind a wait of up to 2 s: 0.6 s on CI and 2.3 s on a busy machine.
  it("API trouble that lasts a day (a 529 on every try): 31 tries, not one every 5 minutes; each note once in the conversation; a turn that works starts the short backoff again", { timeout: 30_000 }, async () => {
    const { agent, channel, internals, timers } = await limitedAgent();
    const busy = "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.";
    let down = true;
    mockSdk.responseFn = () => {
      if (!down) return "NO_REPLY";
      mockSdk.nextResult = { is_error: true, result: busy };
      return [];
    };
    for (let n = 0; n < 43; n++) internals.subsessions.deps.queuePendingNote(KEY, news(n));
    internals.subsessions.deps.messageWake(KEY);
    // The owner is told the wake keeps trying, not that the turn is not run again.
    await waitFor(() => expect(channel.delivered.map((d) => d.text).join("\n")).toContain("Tomo keeps trying while the task's report is unread"));
    expect(channel.delivered.map((d) => d.text).join("\n")).not.toContain("does not run this turn again");
    let elapsed = 0;
    for (let tries = 1; ; tries++) {
      await waitFor(() => expect(timers).toHaveLength(tries));
      const next = timers.at(-1)!;
      if (elapsed + next.ms > 24 * HOUR) break;
      elapsed += next.ms;
      next.fn();
      await waitFor(() => expect(prompts(KEY)).toHaveLength(tries + 1));
    }
    const day = prompts(KEY);
    expect(day).toHaveLength(31);
    // Every note once; each later try names them in one line, so a day of trouble adds about 115 KB (some 3.6 KB a try), where a try every 5 minutes made ten times that.
    for (let n = 0; n < 43; n++) expect(times(day.join("\n"), `NEWS-${n}.`)).toBe(1);
    expect(day.slice(1).every((p) => p.length < 5000)).toBe(true);
    expect(day.join("").length).toBeLessThan(31 * 5000);

    down = false;
    timers.at(-1)!.fn();
    await waitFor(() => expect(messageNotes(agent, KEY)).toEqual([]));
    down = true;
    internals.subsessions.deps.queuePendingNote(KEY, news(99));
    internals.subsessions.deps.messageWake(KEY);
    await waitFor(() => expect(timers.at(-1)!.ms).toBe(MESSAGE_WAKE_RETRY_BASE_MS));
    await agent.stop();
  });

  it.each<[string, string?, string?]>([
    ["no word from the CLI"],
    ["another model's window alone rejected", "seven_day_opus"],
    ["a limit known by the CLI's plan-limit mark, in words not seen before", undefined, "Out of usage"],
  ])("%s: the wake waits for the time the error's words name", async (_name, window, words) => {
    const { agent, internals, timers } = await limitedAgent();
    mockConfig.model = "claude-sonnet-5-6";
    const reset = Date.now() + 5 * HOUR;
    const clock = new Date(reset).toLocaleTimeString("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" });
    mockSdk.responseFn = () => {
      if (window) mockSdk.queryControllers.at(-1)!.pushEvent({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: window, resetsAt: Math.floor((reset + 90 * HOUR) / 1000) } });
      const text = `${words ?? "You've hit your weekly limit"} · resets ${clock} (Asia/Tokyo)`;
      // A bare 429 is transient trouble, not the plan's limit: these words are known only by the CLI's mark.
      if (window ?? words) mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", error: "rate_limit", ...(words ? { api_error: "usage_limit_reached" } : {}), message: { model: "<synthetic>", content: [{ type: "text", text }] } });
      mockSdk.nextResult = { is_error: true, result: text };
      return [];
    };
    const retry = vi.spyOn(KeyedBackoff.prototype, "scheduleAt");
    try {
      internals.subsessions.deps.queuePendingNote(KEY, news(1));
      internals.subsessions.deps.messageWake(KEY);
      await waitFor(() => expect(timers).toHaveLength(1));
      expect(Math.abs(retry.mock.calls[0]![1] - reset)).toBeLessThan(2 * 60_000);
    } finally {
      retry.mockRestore();
      await agent.stop();
    }
  });

  it("a turn that answered on a conversation without the notes it was pointed to: they come back in full, and are woken for at once", async () => {
    const { agent, internals, timers } = await limitedAgent();
    internals.subsessions.deps.queuePendingNote(KEY, news(1));
    internals.subsessions.deps.messageWake(KEY);
    await waitFor(() => expect(timers).toHaveLength(1));
    // The conversation is lost under the next turn: what answers it starts from nothing.
    mockSdk.responseFn = () => {
      rmSync(transcript(), { force: true });
      mockSdk.transcriptPath = null;
      return "NO_REPLY";
    };
    const before = prompts(KEY).length;
    await (agentInternals(agent) as unknown as { backgroundTurns: { handleCronMessage(text: string, key: string): Promise<unknown> } }).backgroundTurns.handleCronMessage("cron job", KEY);
    await waitFor(() => expect(prompts(KEY).length).toBeGreaterThan(before + 1));
    await waitFor(() => expect(messageNotes(agent, KEY)).toEqual([]));
    const [pointed, full, ...rest] = prompts(KEY).slice(before);
    expect(rest).toEqual([]);
    expect(pointed).toContain('type="pending-notes"');
    expect(pointed).not.toContain("NEWS-1.");
    expect(full).toContain("NEWS-1.");
    await agent.stop();
  });
});

// A finished task's report: its note says how to check it, and it is woken
// for with the message wake (and its backoff) until a turn reads it.

/** How a report note's check reads (reportCheck): counted in what a turn saw. */
const CHECK = "Before you pass it on, check it";
const count = (text: string, part: string) => text.split(part).length - 1;
const reportNotes = (agent: Agent, key: string) => peekPendingNotes(agent, key).filter((n) => n.includes('<tomo-event type="subsession-report"'));

/** Spawns a task on dm:alex whose first turn finishes it; the owning session's turns fail `fails` times first. */
function finishOnFirstTurn(agent: Agent, fails: number): ReturnType<typeof vi.spyOn> {
  const internals = retryInternals(agent);
  const original = internals.backgroundTurns.runTaskRelay.bind(internals.backgroundTurns);
  let left = fails;
  const turn = vi.spyOn(internals.backgroundTurns, "runTaskRelay").mockImplementation((...args: unknown[]) =>
    args[1] === "dm:alex" && left-- > 0 ? Promise.reject(new Error("API down")) : original(...args));
  mockSdk.responseFn = (text) => {
    if (text.includes("subsession-start")) agent.subsessions!.finish("task:s1", "REPORT-BODY");
    return "NO_REPLY";
  };
  agent.subsessions!.spawn("dm:alex", { title: "Fix it", brief: "b" });
  return turn;
}

describe("report notes through the Agent", () => {
  it("a report wake whose turn fails is retried with backoff until a turn reads the note, which carries the check once; then retries stop", async () => {
    const { agent } = await boot();
    const retries = interceptRetryTimers(agent);
    finishOnFirstTurn(agent, 2);
    await waitFor(() => expect(retries).toHaveLength(1));
    expect(retries[0].ms).toBe(MESSAGE_WAKE_RETRY_BASE_MS);
    retries[0].fn();
    await waitFor(() => expect(retries).toHaveLength(2));
    expect(retries[1].ms).toBe(2 * MESSAGE_WAKE_RETRY_BASE_MS);
    expect(reportNotes(agent, "dm:alex")).toHaveLength(1);
    retries[1].fn();
    await waitFor(() => expect(reportNotes(agent, "dm:alex")).toEqual([]));
    const read = prompts("dm:alex").filter((p) => p.includes("REPORT-BODY"));
    expect(read).toHaveLength(1);
    // The check is in the note, once; the wake's own words do not repeat it.
    expect(count(read[0], CHECK)).toBe(1);
    expect(count(read[0], "task_message s1 saying what is missing")).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(retries).toHaveLength(2);
    await agent.stop();
  });

  it("a report note read by the owner's own turn gets no further wake, and that turn read the check", async () => {
    const { agent, channel } = await boot();
    const retries = interceptRetryTimers(agent);
    const turn = finishOnFirstTurn(agent, 1);
    await waitFor(() => expect(retries).toHaveLength(1));
    await channel.simulateMessage(makeMsg({ chatId: "12345", text: "how did it go?" }));
    await waitFor(() => expect(prompts("dm:alex").some((p) => p.includes("how did it go?"))).toBe(true));
    expect(reportNotes(agent, "dm:alex")).toEqual([]);
    const ownerTurn = prompts("dm:alex").find((p) => p.includes("how did it go?"))!;
    expect(ownerTurn).toContain("REPORT-BODY");
    expect(count(ownerTurn, CHECK)).toBe(1);
    // The pending retry fires: nothing is unread, so no turn runs and nothing more is scheduled.
    const calls = turn.mock.calls.length;
    retries[0].fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(turn.mock.calls.length).toBe(calls);
    expect(retries).toHaveLength(1);
    expect(prompts("dm:alex").filter((p) => p.includes("REPORT-BODY"))).toHaveLength(1);
    await agent.stop();
  });

  it("at start, a session holding an unread report note is woken", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const internals = agentInternals(agent) as unknown as { sessions: { ensureEntry(k: string): void }; wakes: { wakeUnread(): void }; subsessions: { deps: { queuePendingNote(k: string, n: string): boolean } } };
    internals.sessions.ensureEntry("dm:alex");
    internals.subsessions.deps.queuePendingNote("dm:alex", formatTomoEvent("subsession-report", "REPORT-AT-START", { name: "s7#1" }));
    internals.wakes.wakeUnread();
    await waitFor(() => expect(prompts("dm:alex").some((p) => p.includes("REPORT-AT-START"))).toBe(true));
    expect(reportNotes(agent, "dm:alex")).toEqual([]);
    await agent.stop();
  });

  it("a report and a message pending together are read in one merged wake", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = (text) => {
      if (text.includes("subsession-start")) {
        void agent.subsessions!.notify("task:s1", "NEWS-FIRST");
        agent.subsessions!.finish("task:s1", "REPORT-BODY");
      }
      return "NO_REPLY";
    };
    agent.subsessions!.spawn("dm:alex", { title: "Fix it", brief: "b" });
    await waitFor(() => expect(prompts("dm:alex").some((p) => p.includes("REPORT-BODY"))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(reportNotes(agent, "dm:alex")).toEqual([]);
    expect(messageNotes(agent, "dm:alex")).toEqual([]);
    const wakes = prompts("dm:alex");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain("NEWS-FIRST");
    expect(wakes[0]).toContain("REPORT-BODY");
    await agent.stop();
  });
});
