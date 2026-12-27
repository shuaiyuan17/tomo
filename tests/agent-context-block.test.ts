import { mkdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/lcm/force-compact.js", async (original) => ({
  ...await original<typeof import("../src/lcm/force-compact.js")>(),
  forceCompactSession: vi.fn(),
}));
// /rewind's disk step: the fork it would write. The command and the wiring after it are real.
const prepareRewind = vi.hoisted(() => vi.fn());
vi.mock("../src/agent/session-rewind.js", async (original) => ({
  ...await original<typeof import("../src/agent/session-rewind.js")>(),
  prepareSessionRewind: prepareRewind,
}));

import { HEARTBEAT_CARRY_MAX_CHARS } from "../src/agent/background-turns.js";
import { FORCE_COMPACT_MAX_PER_HOUR } from "../src/agent/force-compactor.js";
import type { SubsessionWakesDeps } from "../src/agent/subsessions/wakes.js";
import { CronScheduler } from "../src/cron/scheduler.js";
import { CronStore } from "../src/cron/store.js";
import { ownerT } from "../src/i18n/index.js";
import { appendCompactTrigger } from "../src/lcm/compact.js";
import { forceCompactSession, type ForceCompactReport } from "../src/lcm/force-compact.js";
import { log } from "../src/logger.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import {
  Agent, MockChannel, agentInternals, drainQueue, expectNoChangeFor, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig,
  seedSession, waitFor,
} from "./helpers/agent-harness.js";
import { editJobs, tick } from "./helpers/cron.js";

installAgentTestHooks();

// context-block.test.ts covers the gate and force-compactor.test.ts what closes
// and opens it; this is the real Agent around them: a session the CLI refuses
// for size, and every kind of automated turn sent into it.

const KEY = "dm:owner";

/** A compaction that rewrote something and says it fits: the next turn is refused all the same. */
const compacted = (): ForceCompactReport => ({
  beforeTokens: 199_000, afterTokens: 80_000, contextMax: 200_000, pruned: { entries: 3, chars: 9000 },
  summarized: [], archived: [], usageCapped: 1, usageCurrent: true, reachedSafe: true, ok: true, errors: [],
});

async function ownerSession() {
  resetConfig({
    identities: [ownerIdentity("owner", { telegram: "12345" })],
    lcm: { ...mockConfig.lcm, forceCompactAtPct: 95 } as typeof mockConfig.lcm,
  });
  vi.mocked(forceCompactSession).mockReset().mockImplementation(async () => compacted());
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  await seedSession(agent, tg);
  return { agent, tg };
}

/** From now on the CLI refuses every turn for size, as it does on an over-full session. */
function refuseEveryTurnForSize(): void {
  mockSdk.responseFn = () => {
    mockSdk.nextResult = { subtype: "success", is_error: true, result: "Prompt is too long" };
    return [];
  };
}

/** The prompts that reached the model. */
const modelCalls = (): string[] => mockSdk.promptsBySession.map((p) => p.text);

/** One message of the owner's, its turn, and the forced compaction that turn starts (if it starts one). */
async function ownerWrites(agent: Agent, tg: MockChannel, text: string): Promise<void> {
  await tg.simulateMessage(makeMsg({ text }));
  await drainQueue(agent);
  await agentInternals(agent).forceCompactor.running(KEY);
  await drainQueue(agent);
}

/** The owner's turns are refused until the compactor has run its hourly limit and gives up. */
async function untilCompactionGivesUp(agent: Agent, tg: MockChannel): Promise<void> {
  refuseEveryTurnForSize();
  for (let i = 0; i < FORCE_COMPACT_MAX_PER_HOUR; i++) await ownerWrites(agent, tg, `still there? ${i}`);
  expect(forceCompactSession).toHaveBeenCalledTimes(FORCE_COMPACT_MAX_PER_HOUR);
  await ownerWrites(agent, tg, "anyone?");
  await waitFor(() => expect(vi.mocked(log.error).mock.calls.some((c) => c[1] === "Forced compaction keeps refilling; not trying again for now")).toBe(true));
  expect(forceCompactSession).toHaveBeenCalledTimes(FORCE_COMPACT_MAX_PER_HOUR);
}

const pausedNotices = (tg: MockChannel) => tg.sent.filter((m) => /are paused until it fits again/.test(m.text));

describe("a session too full for a turn, after forced compaction gave up", () => {
  // The regression: every cron turn sent into such a session was refused for
  // size in a few seconds, and could be billed for the whole prompt each time.
  it("makes no model call for a cron turn", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const before = modelCalls().length;

      void agent.handleCronMessage(formatTomoEvent("cron", 'Scheduled task "morning" triggered. Say good morning.', { name: "morning" }), KEY, {
        jobId: "job-1", jobName: "morning",
      });
      await drainQueue(agent);
      await expectNoChangeFor(() => expect(modelCalls()).toHaveLength(before));
      expect(modelCalls().some((p) => p.includes("Say good morning"))).toBe(false);
    } finally {
      await agent.stop();
    }
  });

  it("holds each automated source without a model call, tells the owner once, lets the owner through, and runs what waited once a turn gets through", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      expect(agent.isContextBlocked(KEY)).toBe(true);
      expect(pausedNotices(tg)).toHaveLength(1);
      expect(pausedNotices(tg)[0].chatId).toBe("12345");
      const before = modelCalls().length;

      // A scheduled job, as the scheduler sends it.
      const job = { released: 0, claimed: 0, shutdown: [] as string[] };
      const cron = agent.handleCronMessage(formatTomoEvent("cron", 'Scheduled task "morning" triggered. Say good morning.', { name: "morning" }), KEY, {
        waitForHandoff: true, jobId: "job-1", jobName: "morning",
        whileWaiting: { release: () => { job.released++; }, claim: () => { job.claimed++; return true; } },
        onShutdown: (kind) => { job.shutdown.push(kind); },
      });
      // Two heartbeats.
      await agent.handleContinuity(formatTomoEvent("heartbeat", "It is 02:00. Free time."));
      await agent.handleContinuity(formatTomoEvent("heartbeat", "It is 02:30. Free time."));
      // A sub-session's report wake (the report itself is a pending note), as the wakes run it.
      const relay = formatTomoEvent("subsession-report", "A sub-session's report is in a note above: act on it as the note says.", { name: "check" });
      const turns = agentInternals(agent).backgroundTurns;
      const wakeDeps = (agentInternals(agent).wakes as unknown as { deps: SubsessionWakesDeps }).deps;
      await agentInternals(agent).sessionQueue.enqueue(KEY, () => wakeDeps.runRelayTurn(relay, KEY, ownerT("notices")("suppressed.turn.subsessionReport"), { onUsageLimit: () => {} }));
      // A system notice: how a credential request ended.
      const notice = agent.handleCronMessage(formatTomoEvent("credential", "The owner stored it.", { name: "result" }), KEY, { showTyping: false });
      // A context nudge is dropped, not kept: its producer asks again after the next turn.
      await expect(agent.handleCronMessage(formatTomoEvent("context-nudge", "Context usage is at 99%.", { name: "prune" }), KEY, {
        showTyping: false, suppressDelivery: true, whenContextFull: "skip",
      })).resolves.toBe(false);

      // The wake for a message a restart cut short runs no turn: its note is read by the session's next turn.
      await expect(turns.runInterruptedWake(KEY, formatTomoEvent("inbox", "Tomo has just started again.", { name: "wake" }), { channel: tg, chatId: "12345" })).resolves.toBe(false);

      await drainQueue(agent);
      await expectNoChangeFor(() => expect(modelCalls()).toHaveLength(before));
      expect(job).toEqual({ released: 1, claimed: 0, shutdown: [] });
      expect(agentInternals(agent).contextBlock.state(KEY)?.held).toEqual([
        'scheduled job "morning"', "heartbeat", "task-relay: subsession-report", "system notice: credential",
      ]);
      // Each held turn is named in the log by what it is.
      const held = vi.mocked(log.info).mock.calls
        .filter((c) => typeof c[1] === "string" && c[1].startsWith("Automated turn held without a model call"))
        .map((c) => (c[0] as { turn: string }).turn);
      expect(held).toEqual(['scheduled job "morning"', "heartbeat", "task-relay: subsession-report", "system notice: credential"]);

      // The owner's own message still reaches the model while it is blocked, and is still refused.
      await ownerWrites(agent, tg, "what is going on?");
      expect(modelCalls()).toHaveLength(before + 1);
      expect(modelCalls().at(-1)).toContain("what is going on?");
      expect(agent.isContextBlocked(KEY)).toBe(true);
      // Told once for the whole episode, and no compaction beyond the schedule.
      expect(pausedNotices(tg)).toHaveLength(1);
      expect(forceCompactSession).toHaveBeenCalledTimes(FORCE_COMPACT_MAX_PER_HOUR);

      // The owner fixes it; their next message gets through, and that opens the gate.
      mockSdk.responseFn = (text) => (text.includes("better now?") ? "Yes." : "NO_REPLY");
      await ownerWrites(agent, tg, "better now?");
      await expect(cron).resolves.toBe(true);
      await expect(notice).resolves.toBe(true);
      await drainQueue(agent);
      expect(agent.isContextBlocked(KEY)).toBe(false);
      expect(job).toEqual({ released: 1, claimed: 1, shutdown: [] });

      // What waited ran once each, in the order it came; one heartbeat, the newest.
      const after = modelCalls().slice(before + 1);
      expect(after).toHaveLength(5);
      expect(after[0]).toContain("better now?");
      expect(after[1]).toContain("Say good morning");
      expect(after[2]).toContain("It is 02:30");
      expect(after[3]).toContain('type="subsession-report"');
      expect(after[4]).toContain('type="credential"');
      expect(after.some((p) => p.includes("It is 02:00"))).toBe(false);
      expect(after.some((p) => p.includes("context-nudge"))).toBe(false);
      expect(pausedNotices(tg)).toHaveLength(1);
    } finally {
      await agent.stop();
    }
  });

  it("merges only true copies: the same relay for two tasks runs twice; heartbeats run once, on the newest, carrying what each older one said once", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const before = modelCalls().length;
      // As the continuity runner sends them when a script is configured.
      const beat = (time: string, output: string) => {
        const compose = (older: readonly string[]) => formatTomoEvent("heartbeat", [`It is ${time}.`, output, ...(older.length ? ["Earlier:", ...older] : [])].join("\n"));
        return agent.handleContinuity(compose([]), { carry: { text: `[${time}] ${output}`, compose } });
      };
      await beat("02:00", "Script: the oven timer went off.");
      await beat("02:30", "Script: nothing new.");
      await beat("03:00", "Script: the parcel came.");
      // The same report wake for two sub-sessions, and an exact copy of the first.
      const relay = formatTomoEvent("subsession-report", "A sub-session's report is in a note above: act on it as the note says.", { name: "check" });
      const turns = agentInternals(agent).backgroundTurns;
      const queue = agentInternals(agent).sessionQueue;
      const relayFor = (taskId: string) => queue.enqueue(KEY, () => turns.processContinuity(relay, KEY, undefined, ownerT("notices")("suppressed.turn.subsessionReport"), "task-relay", taskId));
      await relayFor("s1");
      await relayFor("s2");
      await relayFor("s1");
      await drainQueue(agent);
      expect(agentInternals(agent).contextBlock.state(KEY)?.held).toEqual([
        "heartbeat", "task-relay: subsession-report", "task-relay: subsession-report",
      ]);

      mockSdk.responseFn = (text) => (text.includes("better now?") ? "Yes." : "NO_REPLY");
      await ownerWrites(agent, tg, "better now?");
      await drainQueue(agent);
      // The owner's turn, then each of the three that waited.
      await waitFor(() => expect(modelCalls().slice(before)).toHaveLength(4));
      const after = modelCalls().slice(before + 1);
      const beats = after.filter((p) => p.includes('type="heartbeat"'));
      expect(beats).toHaveLength(1);
      expect(beats[0]).toContain("It is 03:00.");
      expect(beats[0]).toContain("Script: the parcel came.");
      expect(beats[0]).toContain("[02:00] Script: the oven timer went off.");
      expect(beats[0]).toContain("[02:30] Script: nothing new.");
      expect(beats[0]).not.toContain("[03:00]");
      expect(after.filter((p) => p.includes('type="subsession-report"'))).toHaveLength(2);

      // Taken: the next heartbeat, run at once, carries nothing older.
      await beat("04:00", "Script: quiet.");
      await drainQueue(agent);
      await waitFor(() => expect(modelCalls().slice(before)).toHaveLength(5));
      expect(modelCalls().at(-1)).not.toContain("Earlier:");
    } finally {
      await agent.stop();
    }
  });

  it("turns reserved on disk as deferred rows: two with the same text wait apart, and a shutdown drops neither", async () => {
    const { agent, tg } = await ownerSession();
    let stopped = false;
    try {
      await untilCompactionGivesUp(agent, tg);
      const turns = agentInternals(agent).backgroundTurns;
      const queue = agentInternals(agent).sessionQueue;
      const restart = formatTomoEvent("restart", "Tomo restarted.", { name: "restart" });
      const kind = ownerT("notices")("suppressed.turn.restart");
      for (const waiting of [{ rowId: 1 }, { rowId: 2 }, undefined]) {
        void queue.enqueue(KEY, () => turns.processContinuity(restart, KEY, undefined, kind, "restart", undefined, waiting));
      }
      await drainQueue(agent);
      expect(agentInternals(agent).contextBlock.state(KEY)?.held).toHaveLength(3);
      await agent.stop();
      stopped = true;
      // Only the one with nothing on disk is told as dropped.
      expect(tg.sent.filter((m) => /Tomo stopped while/.test(m.text)).map((m) => m.text)).toEqual([
        "⚠️ Tomo stopped while 1 automated turn (restart notice) was paused for a full context. It was dropped and will not run after the restart. Scheduled jobs stay due.",
      ]);
    } finally {
      if (!stopped) await agent.stop();
    }
  });

  it("a shutdown notice that hangs does not cost the stop its clean mark", async () => {
    const { agent, tg } = await ownerSession();
    await untilCompactionGivesUp(agent, tg);
    await agent.handleContinuity(formatTomoEvent("heartbeat", "It is 02:00. Free time."));
    await drainQueue(agent);
    expect(agentInternals(agent).contextBlock.state(KEY)?.held).toEqual(["heartbeat"]);
    const markCleanStop = vi.fn();
    Object.defineProperty(agentInternals(agent).inboxCustody, "inbox", { value: { markCleanStop, close: () => {} }, configurable: true });
    const notify = vi.spyOn(agent, "notifyOwner").mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let done = false;
      const stopping = agent.stop().finally(() => { done = true; });
      for (let i = 0; i < 40 && !done; i++) await vi.advanceTimersByTimeAsync(1_000);
      await stopping;
      expect(notify).toHaveBeenCalledOnce();
      expect(markCleanStop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("held heartbeats carry the newest script output within the budget, say how many older ones were left out, and keep it all when the turn is refused for size", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const before = modelCalls().length;
      const beat = (i: number, output: string) => {
        const compose = (older: readonly string[], leftOut = 0) =>
          formatTomoEvent("heartbeat", [`Beat ${i}.`, output, ...(older.length ? [`Earlier (${leftOut} left out):`, ...older] : [])].join("\n"));
        return agent.handleContinuity(compose([]), { carry: { text: `[${i}] ${output}`, compose } });
      };
      const big = (i: number) => `out${i}:${"x".repeat(1_500)}`;
      for (let i = 1; i <= 5; i++) await beat(i, big(i));
      await drainQueue(agent);

      // A compaction loaded by hand lets the held heartbeat try; it is refused for size.
      agentInternals(agent).forceCompactor.fileChanged(KEY);
      await drainQueue(agent);
      await waitFor(() => expect(modelCalls().slice(before).filter((p) => p.includes('type="heartbeat"'))).toHaveLength(1));
      const refused = modelCalls().slice(before).find((p) => p.includes('type="heartbeat"'))!;
      expect(refused).toContain("Beat 5.");
      // Each text is about 1,500 characters: the newest two older ones fit, two are left out.
      expect(refused).toContain("Earlier (2 left out):");
      expect(refused).toContain("[4] out4:");
      expect(refused).toContain("[3] out3:");
      expect(refused).not.toContain("[2] out2:");
      // Its own output and the framing besides; all five uncapped would be over 9,000.
      expect(refused.length).toBeLessThan(HEARTBEAT_CARRY_MAX_CHARS + 3_500);
      expect(agent.isContextBlocked(KEY)).toBe(true);

      // A later heartbeat, once a turn gets through, still carries what the refused one did.
      await beat(6, "out6");
      await drainQueue(agent);
      mockSdk.responseFn = (text) => (text.includes("better now?") ? "Yes." : "NO_REPLY");
      await ownerWrites(agent, tg, "better now?");
      await waitFor(() => expect(modelCalls().slice(before).filter((p) => p.includes("Beat 6."))).toHaveLength(1));
      const ran = modelCalls().slice(before).find((p) => p.includes("Beat 6."))!;
      expect(ran).toContain("[5] out5:");
      expect(ran).toContain("Earlier (3 left out):");
    } finally {
      await agent.stop();
    }
  });

  it("a held heartbeat whose older output alone is past the budget carries its start, not nothing", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const before = modelCalls().length;
      const beat = (i: number, output: string) => {
        const compose = (older: readonly string[], leftOut = 0) =>
          formatTomoEvent("heartbeat", [`Beat ${i}.`, output, ...(older.length ? [`Earlier (${leftOut} left out):`, ...older] : [])].join("\n"));
        return agent.handleContinuity(compose([]), { carry: { text: `[${i}] ${output}`, compose } });
      };
      await beat(1, `head-${"y".repeat(HEARTBEAT_CARRY_MAX_CHARS + 2_000)}-tail`);
      await beat(2, "out2");
      await drainQueue(agent);
      mockSdk.responseFn = (text) => (text.includes("better now?") ? "Yes." : "NO_REPLY");
      await ownerWrites(agent, tg, "better now?");
      await waitFor(() => expect(modelCalls().slice(before).filter((p) => p.includes("Beat 2."))).toHaveLength(1));
      const ran = modelCalls().slice(before).find((p) => p.includes("Beat 2."))!;
      expect(ran).toContain("Earlier (0 left out):\n[1] head-yyy");
      expect(ran).not.toContain("-tail");
      expect(ran).toContain("y…");
    } finally {
      await agent.stop();
    }
  });

  it("a shutdown that drops held turns tells the owner once what they were; the scheduled job is kept and not counted", async () => {
    const { agent, tg } = await ownerSession();
    let stopped = false;
    try {
      await untilCompactionGivesUp(agent, tg);
      const job = { refused: 0 };
      const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), KEY, {
        waitForHandoff: true, jobId: "job-1", jobName: "morning",
        whileWaiting: { release: () => {}, claim: () => true },
        onShutdown: () => { job.refused++; },
      });
      await agent.handleContinuity(formatTomoEvent("heartbeat", "It is 02:00. Free time."));
      const relay = formatTomoEvent("subsession-report", "A sub-session's report is in a note above.", { name: "check" });
      const turns = agentInternals(agent).backgroundTurns;
      await agentInternals(agent).sessionQueue.enqueue(KEY, () => turns.processContinuity(relay, KEY, undefined, ownerT("notices")("suppressed.turn.subsessionReport"), "task-relay", "s1"));
      await drainQueue(agent);
      expect(agentInternals(agent).contextBlock.state(KEY)?.held).toHaveLength(3);

      await agent.stop();
      stopped = true;
      await expect(cron).resolves.toBe(false);
      expect(job.refused).toBe(1);
      const told = tg.sent.filter((m) => /Tomo stopped while/.test(m.text));
      expect(told.map((m) => m.text)).toEqual([
        "⚠️ Tomo stopped while 2 automated turns (heartbeat and sub-session report) were paused for a full context. They were dropped and will not run after the restart. Scheduled jobs stay due.",
      ]);
      expect(told[0].chatId).toBe("12345");
    } finally {
      if (!stopped) await agent.stop();
    }
  });

  it("the owner's turn that gets an answer opens it even when the usage reading cannot be had", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), KEY, { jobId: "job-1", jobName: "morning" });
      await drainQueue(agent);
      const before = modelCalls().length;

      mockSdk.contextUsageFails = true;
      mockSdk.responseFn = () => "Fine.";
      await ownerWrites(agent, tg, "better now?");
      await waitFor(() => expect(modelCalls()).toHaveLength(before + 2));
      expect(modelCalls().at(-1)).toContain("Say good morning");
      await expect(cron).resolves.toBe(true);
      expect(agent.isContextBlocked(KEY)).toBe(false);
    } finally {
      await agent.stop();
    }
  });

  describe("the conversation starts over or changes: /new, /rewind, a compact the session loads", () => {
    it("/new, the command itself: what waited runs, with no model call for the command", async () => {
      const { agent, tg } = await ownerSession();
      try {
        await untilCompactionGivesUp(agent, tg);
        const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), KEY, { jobId: "job-1", jobName: "morning" });
        await drainQueue(agent);
        expect(agent.isContextBlocked(KEY)).toBe(true);
        const before = modelCalls().length;

        mockSdk.responseFn = () => "Good morning.";
        await tg.simulateCommand("new", "12345", "Owner", undefined, "12345");
        expect(tg.sent.at(-1)?.text).toContain("New session");
        expect(agent.isContextBlocked(KEY)).toBe(false);
        await waitFor(() => expect(modelCalls()).toHaveLength(before + 1));
        expect(modelCalls().at(-1)).toContain("Say good morning");
        await expect(cron).resolves.toBe(true);
        // The owner ended it: no "back on" notice.
        await expectNoChangeFor(() => expect(tg.sent.filter((m) => /back on/.test(m.text))).toEqual([]));
      } finally {
        await agent.stop();
      }
    });

    it("/new with nothing waiting: the next automated turn runs in the new conversation, and the owner is not told a second time", async () => {
      const { agent, tg } = await ownerSession();
      try {
        await untilCompactionGivesUp(agent, tg);
        expect(pausedNotices(tg)).toHaveLength(1);
        mockSdk.responseFn = () => "NO_REPLY";
        await tg.simulateCommand("new", "12345", "Owner", undefined, "12345");
        const before = modelCalls().length;

        // A heartbeat before the owner's next message.
        await agent.handleContinuity(formatTomoEvent("heartbeat", "It is 03:00. Free time."));
        await drainQueue(agent);
        expect(modelCalls()).toHaveLength(before + 1);
        expect(modelCalls().at(-1)).toContain("It is 03:00");
        expect(agent.isContextBlocked(KEY)).toBe(false);
        expect(pausedNotices(tg)).toHaveLength(1);
      } finally {
        await agent.stop();
      }
    });

    it("/rewind, the command itself: the shorter conversation is tried by one held turn", async () => {
      const { agent, tg } = await ownerSession();
      try {
        prepareRewind.mockReset().mockImplementation(async (_sid: string, count: number) =>
          ({ sessionId: "fork-1", count, preview: "earlier", assertUnchanged: () => {}, discard: async () => {} }));
        await untilCompactionGivesUp(agent, tg);
        const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), KEY, { jobId: "job-1", jobName: "morning" });
        const notice = agent.handleCronMessage(formatTomoEvent("credential", "The owner stored it.", { name: "result" }), KEY, { showTyping: false });
        await drainQueue(agent);
        const before = modelCalls().length;

        mockSdk.responseFn = () => "Good morning.";
        await tg.simulateCommand("rewind", "12345", "Owner", "1", "12345");
        expect(prepareRewind).toHaveBeenCalledOnce();
        // The oldest held turn is the probe; it reached the model, so the rest follow.
        await waitFor(() => expect(modelCalls()).toHaveLength(before + 2));
        expect(modelCalls()[before]).toContain("Say good morning");
        expect(modelCalls()[before + 1]).toContain('type="credential"');
        await expect(cron).resolves.toBe(true);
        await expect(notice).resolves.toBe(true);
        expect(agent.isContextBlocked(KEY)).toBe(false);
        await expectNoChangeFor(() => expect(tg.sent.filter((m) => /back on/.test(m.text))).toEqual([]));
      } finally {
        await agent.stop();
      }
    });

    it("/rewind with nothing held: a wake that would skip is the turn that tries the session", async () => {
      const { agent, tg } = await ownerSession();
      try {
        prepareRewind.mockReset().mockImplementation(async (_sid: string, count: number) =>
          ({ sessionId: "fork-2", count, preview: "earlier", assertUnchanged: () => {}, discard: async () => {} }));
        await untilCompactionGivesUp(agent, tg);
        expect((agentInternals(agent).wakes as unknown as { deps: SubsessionWakesDeps }).deps.contextBlocked?.(KEY)).toBe(true);
        await tg.simulateCommand("rewind", "12345", "Owner", "1", "12345");
        // The rollup runner, the sub-session wakes and the usage-limit wakes ask this before sending theirs.
        expect(agent.isContextBlocked(KEY)).toBe(false);
        const subsessionWakes = agentInternals(agent).wakes as unknown as { deps: SubsessionWakesDeps };
        expect(subsessionWakes.deps.contextBlocked?.(KEY)).toBe(false);
        const before = modelCalls().length;

        mockSdk.responseFn = () => "NO_REPLY";
        const turns = agentInternals(agent).backgroundTurns;
        await expect(turns.runInterruptedWake(KEY, formatTomoEvent("inbox", "Tomo has just started again.", { name: "wake" }), { channel: tg, chatId: "12345" })).resolves.toBe(true);
        expect(modelCalls()).toHaveLength(before + 1);
        expect(agentInternals(agent).contextBlock.isBlocked(KEY)).toBe(false);
      } finally {
        await agent.stop();
      }
    });

    it("a compact published by hand while nothing runs: the next automated turn is the one that tries the session", async () => {
      const { agent, tg } = await ownerSession();
      try {
        await untilCompactionGivesUp(agent, tg);
        const sid = agentInternals(agent).sessions.getSdkSessionId(KEY)!;
        mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
        appendCompactTrigger(sid, mockConfig.sdkSessionsDir, "compact");
        mockSdk.responseFn = () => "Good morning.";
        const before = modelCalls().length;
        const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), KEY, { jobId: "job-1", jobName: "morning" });
        // Bounded: a held job fails here rather than at the test's timeout.
        await waitFor(() => expect(modelCalls()).toHaveLength(before + 1));
        await expect(cron).resolves.toBe(true);
        expect(agent.isContextBlocked(KEY)).toBe(false);
      } finally {
        await agent.stop();
      }
    });

    it("a compact the session loads at the end of a turn (published from a terminal during it) is tried by one held turn", async () => {
      const { agent, tg } = await ownerSession();
      try {
        await untilCompactionGivesUp(agent, tg);
        const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), KEY, { jobId: "job-1", jobName: "morning" });
        await drainQueue(agent);
        const sid = agentInternals(agent).sessions.getSdkSessionId(KEY)!;
        mockSdk.responseFn = (text) => {
          if (!text.includes("compacting by hand")) return "Good morning.";
          // `tomo lcm daily` publishes while this turn runs; the turn itself is still refused.
          mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
          appendCompactTrigger(sid, mockConfig.sdkSessionsDir, "compact");
          mockSdk.nextResult = { subtype: "success", is_error: true, result: "Prompt is too long" };
          return [];
        };
        const before = modelCalls().length;
        await ownerWrites(agent, tg, "compacting by hand");
        await waitFor(() => expect(modelCalls()).toHaveLength(before + 2));
        expect(modelCalls()[before + 1]).toContain("Say good morning");
        await expect(cron).resolves.toBe(true);
        expect(agent.isContextBlocked(KEY)).toBe(false);
      } finally {
        await agent.stop();
      }
    });
  });

  it("the owner's compact from the web UI runs on a held session: it is the owner's turn, not an automated one", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const before = modelCalls().length;
      mockSdk.responseFn = () => "NO_REPLY";
      const outcome: string[] = [];
      expect(agentInternals(agent).contextNudger.requestCompact(KEY, (o) => outcome.push(o))).toBe("queued");
      // Bounded waits: a held compact fails here rather than at the test's timeout.
      await waitFor(() => expect(modelCalls()).toHaveLength(before + 1));
      await waitFor(() => expect(outcome).toHaveLength(1));
      expect(modelCalls().at(-1)).toContain("The owner requested a compact from the web UI");
      expect(agentInternals(agent).contextBlock.state(KEY)?.held ?? []).toEqual([]);
    } finally {
      await agent.stop();
    }
  });

  it("at shutdown gives a held scheduled job back as refused: it is still due after the restart", async () => {
    const { agent, tg } = await ownerSession();
    await untilCompactionGivesUp(agent, tg);
    const before = modelCalls().length;
    const shutdown: string[] = [];
    const cron = agent.handleCronMessage(formatTomoEvent("cron", "Say good morning.", { name: "morning" }), KEY, {
      jobId: "job-1", jobName: "morning", onShutdown: (kind) => { shutdown.push(kind); },
    });
    await drainQueue(agent);
    await agent.stop();
    await expect(cron).resolves.toBe(false);
    expect(shutdown).toEqual(["refused"]);
    expect(modelCalls()).toHaveLength(before);
  });
});

describe("a scheduled job held for a full context, with the real scheduler", () => {
  const HOUR = 60 * 60_000;

  /** An hourly job on the owner's session (catch-up window 30 min), due a second ago, dispatched and held. */
  async function heldJob(agent: Agent) {
    const store = new CronStore(mockConfig.dbPath);
    const job = store.add({ name: "morning", schedule: { kind: "every", everyMs: HOUR }, message: "Say good morning.", sessionKey: KEY });
    const dueAt = Date.now() - 1_000;
    editJobs(mockConfig.dbPath, (jobs) => { jobs.find((j) => j.id === job.id)!.nextRunAt = dueAt; });
    const scheduler = new CronScheduler(agent, store);
    // Not awaited: the poll waits for the run, which waits for the gate.
    const poll = tick(scheduler);
    await waitFor(() => expect(agentInternals(agent).contextBlock.state(KEY)?.held).toEqual(['scheduled job "morning"']));
    return { store, scheduler, job, dueAt, poll };
  }

  it("past its window when the gate opens, it is skipped as the scheduler skips a stale run, and the owner told the same way", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const { store, scheduler, job, dueAt, poll } = await heldJob(agent);
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(dueAt + 2 * HOUR);
      // The scheduler keeps polling while the job is held: nothing to report yet.
      await tick(scheduler);

      mockSdk.responseFn = (text) => (text.includes("better now?") ? "Yes." : "Good morning.");
      await ownerWrites(agent, tg, "better now?");
      await poll;
      expect(modelCalls().some((p) => p.includes("Say good morning"))).toBe(false);
      const after = store.get(job.id)!;
      expect(after.enabled).toBe(true);
      expect(after.nextRunAt).toBe(dueAt + 3 * HOUR);
      expect(after.skipNotice).toMatchObject({ count: 1, windowMs: 30 * 60_000 });
      expect(after.lastRunId).toBe(after.lastCompletedRunId);
      // The owner, told the session was paused, hears it is back, with the job too late to run counted.
      await waitFor(() => expect(tg.sent.map((m) => m.text)).toContain(
        "✅ The context of your conversation fits again, and its automated turns are back on. 1 scheduled job was skipped as too late.",
      ));
      expect(tg.sent.filter((m) => /back on/.test(m.text))[0]!.chatId).toBe("12345");

      // The next poll tells the owner, in the scheduler's own words.
      tg.clearDelivered();
      await tick(scheduler);
      await waitFor(() => expect(tg.sent.some((m) => /skipped rather than run late/.test(m.text) && m.text.includes("morning"))).toBe(true));
      await waitFor(() => expect(store.get(job.id)!.skipNotice ?? null).toBeNull());
    } finally {
      vi.useRealTimers();
      await agent.stop();
    }
  });

  it("within its window when the gate opens, it runs, claimed again, and is recorded as run", async () => {
    const { agent, tg } = await ownerSession();
    try {
      await untilCompactionGivesUp(agent, tg);
      const { store, job, dueAt, poll } = await heldJob(agent);
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(dueAt + 10 * 60_000);

      mockSdk.responseFn = (text) => (text.includes("better now?") ? "Yes." : "Good morning.");
      await ownerWrites(agent, tg, "better now?");
      await poll;
      expect(modelCalls().at(-1)).toContain("Say good morning");
      const after = store.get(job.id)!;
      expect(after.lastStatus).toBe("ok");
      expect(after.skipNotice ?? null).toBeNull();
      expect(after.nextRunAt).toBe(dueAt + HOUR);
      await waitFor(() => expect(tg.sent.map((m) => m.text)).toContain(
        "✅ The context of your conversation fits again, and its automated turns are back on. 1 paused turn ran.",
      ));
    } finally {
      vi.useRealTimers();
      await agent.stop();
    }
  });
});
