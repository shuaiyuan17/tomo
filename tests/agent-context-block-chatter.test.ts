import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { CONTEXT_BLOCK_GROUP_TURN_GAP_MS } from "../src/agent/context-block.js";
import { DurableInbox } from "../src/agent/durable-inbox.js";
import { FORCE_COMPACT_MAX_PER_HOUR } from "../src/agent/force-compactor.js";
import { ownerT } from "../src/i18n/index.js";
import { rawSessionKey } from "../src/sessions/keys.js";
import { transcriptFileStem } from "../src/sessions/transcript-names.js";
import {
  Agent, MockChannel, agentEnv, agentInternals, drainQueue, expectNoChangeFor, installAgentTestHooks, makeMsg, mockConfig, mockSdk,
  ownerIdentity, resetConfig, useRealAdmission, waitFor,
} from "./helpers/agent-harness.js";

installAgentTestHooks();

// A group whose own session is too full for automated turns spends no model
// call on chatter nobody addressed; what addressed Tomo still runs. Through the
// real inbound path, with real admission and the durable inbox.

const OWNER_TG = "12345";
const OWNER_IM = "+15550001111";
const TG_GROUP = "-100555";
const IM_GROUP = "iMessage;+;chat-book-club";
const TG_KEY = rawSessionKey("telegram", TG_GROUP);
const IM_KEY = rawSessionKey("imessage", IM_GROUP);

async function start(over: Parameters<typeof resetConfig>[0] = {}): Promise<{ agent: Agent; tg: MockChannel; im: MockChannel }> {
  useRealAdmission();
  resetConfig({
    inbox: true,
    tomoHome: mockConfig.tomoHome,
    identities: [ownerIdentity("owner", { telegram: OWNER_TG, imessage: OWNER_IM })],
    channelAllowlists: { telegram: [TG_GROUP], imessage: [IM_GROUP] },
    passiveGroups: { telegram: [TG_GROUP] },
    ...over,
  });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  const im = new MockChannel("imessage", { everyGroupTextAddressed: true });
  agent.addChannel(tg);
  agent.addChannel(im);
  await agent.start();
  mockSdk.responseFn = () => "NO_REPLY";
  return { agent, tg, im };
}

/** The compactor's own state on `key`: refused for size, the hour's runs spent. The gate begins the block when next asked. */
function fullContext(agent: Agent, key: string): void {
  const fc = agentInternals(agent).forceCompactor as unknown as { refusedForSize: Set<string>; runs: Map<string, number[]> };
  fc.refusedForSize.add(key);
  fc.runs.set(key, Array.from({ length: FORCE_COMPACT_MAX_PER_HOUR }, () => Date.now()));
}

const prompts = (text: string): string[] => mockSdk.promptsBySession.map((p) => p.text).filter((t) => t.includes(text));

function transcript(key: string): string {
  const file = join(mockConfig.sessionsDir, `${transcriptFileStem(key)}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function inbox(): DurableInbox {
  return new DurableInbox({ dbPath: mockConfig.dbPath, legacyPath: join(mockConfig.tomoHome, "data", "inbox.jsonl"), readOnly: true });
}

const groupMsg = (chatId: string, text: string, isMentioned: boolean, from: { senderName: string; senderId: string } = { senderName: "Alice", senderId: "777" }) =>
  makeMsg({ chatId, text, isGroup: true, isMentioned, ...from, chatTitle: "Book club" });

/** A Telegram passive group's chatter, and what the channel marks a mention or a reply to the bot. */
const tgChatter = (text: string) => groupMsg(TG_GROUP, text, false);
const tgAddressed = (text: string) => groupMsg(TG_GROUP, `@tomo ${text}`, true);
/** iMessage marks every group message addressed (it has no mentions), a tapback never. */
const imText = (text: string) => groupMsg(IM_GROUP, text, true);
const imTapback = (text: string) => groupMsg(IM_GROUP, text, false);

describe("a group too full for automated turns: chatter nobody addressed", () => {
  it("open, the group's chatter runs as it does today", async () => {
    const { agent, tg } = await start();
    try {
      await tg.simulateMessage(tgChatter("anyone seen the new chapter?"));
      await drainQueue(agent);
      await waitFor(() => expect(prompts("anyone seen the new chapter?")).toHaveLength(1));
    } finally {
      await agent.stop();
    }
  });

  it("on Telegram: recorded, no model call, done in the inbox and not woken after a restart; a mention runs", async () => {
    const { agent, tg } = await start();
    let stopped = false;
    try {
      fullContext(agent, TG_KEY);
      await tg.simulateMessage(tgChatter("anyone seen the new chapter?"));
      await drainQueue(agent);
      await expectNoChangeFor(() => expect(prompts("anyone seen the new chapter?")).toEqual([]));
      expect(agentInternals(agent).contextBlock.isBlocked(TG_KEY)).toBe(true);
      expect(transcript(TG_KEY)).toContain("anyone seen the new chapter?");
      expect(inbox().pending()).toEqual([]);
      expect(tg.sent.filter((m) => m.chatId === TG_GROUP)).toEqual([]);

      await tg.simulateMessage(tgAddressed("what did you think of it?"));
      await drainQueue(agent);
      await waitFor(() => expect(prompts("what did you think of it?")).toHaveLength(1));

      await agent.stop();
      stopped = true;
      expect(inbox().pending()).toEqual([]);
      expect([...inbox().wakes().keys()]).toEqual([]);
    } finally {
      if (!stopped) await agent.stop();
    }
    const again = await start();
    try {
      await drainQueue(again.agent);
      await expectNoChangeFor(() => expect(prompts("anyone seen the new chapter?")).toEqual([]));
    } finally {
      await again.agent.stop();
    }
  });

  it("on iMessage: a group message is addressed and runs; a tapback is not, and makes no model call", async () => {
    const { agent, im } = await start();
    try {
      fullContext(agent, IM_KEY);
      await im.simulateMessage(imTapback("Loved “see you at 7”"));
      await drainQueue(agent);
      await expectNoChangeFor(() => expect(prompts("see you at 7")).toEqual([]));
      expect(transcript(IM_KEY)).toContain("see you at 7");
      expect(inbox().pending()).toEqual([]);

      await im.simulateMessage(imText("is it still at 7?"));
      await drainQueue(agent);
      await waitFor(() => expect(prompts("is it still at 7?")).toHaveLength(1));
    } finally {
      await agent.stop();
    }
  });

  it("a batch: none addressed makes no model call; one addressed runs, with the chatter in it", async () => {
    const { agent, im } = await start({ imessageInboundSettleMs: 50 });
    try {
      fullContext(agent, IM_KEY);
      await im.simulateMessage(imTapback("Liked “pizza tonight”"));
      await im.simulateMessage(imTapback("Loved “pizza tonight”"));
      await waitFor(() => expect(transcript(IM_KEY)).toContain("Loved"));
      await drainQueue(agent);
      await expectNoChangeFor(() => expect(prompts("pizza tonight")).toEqual([]));
      expect(inbox().pending()).toEqual([]);

      // The addressed one first: any message in the batch counts, not the last.
      await im.simulateMessage(imText("can you book it?"));
      await im.simulateMessage(imTapback("Emphasized “pizza tonight”"));
      await waitFor(() => expect(prompts("can you book it?")).toHaveLength(1));
      expect(prompts("can you book it?")[0]).toContain("Emphasized");
      expect(prompts("can you book it?")[0]).toContain("2 messages arrived from this group");
    } finally {
      await agent.stop();
    }
  });

  it("an unsandboxed group is held the same way", async () => {
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ groupSandbox: { groups: { [TG_KEY]: { unsandboxed: true } } } }));
    const { agent, tg } = await start();
    try {
      fullContext(agent, TG_KEY);
      await tg.simulateMessage(tgChatter("anyone seen the new chapter?"));
      await drainQueue(agent);
      await expectNoChangeFor(() => expect(prompts("anyone seen the new chapter?")).toEqual([]));
      expect(inbox().pending()).toEqual([]);
    } finally {
      await agent.stop();
    }
  });

  it("a summoned group's chatter on the owner's session runs, even while the owner's session is too full", async () => {
    const { agent, tg } = await start();
    try {
      await tg.simulateCommand("summon", TG_GROUP, "Owner", undefined, OWNER_TG);
      fullContext(agent, "dm:owner");
      fullContext(agent, TG_KEY);
      await tg.simulateMessage(tgChatter("anyone seen the new chapter?"));
      await drainQueue(agent);
      await waitFor(() => expect(prompts("anyone seen the new chapter?")).toHaveLength(1));
    } finally {
      await agent.stop();
    }
  });
});

type FakeTimer = { fn: () => void; at: number; done: boolean };

/** The gate's clock and timers, moved by the test (the retry schedule's included: it never fires on its own). */
function gateClock(agent: Agent) {
  let now = Date.now();
  const timers: FakeTimer[] = [];
  const gate = agentInternals(agent).contextBlock as unknown as { now: () => number; timers: { set(fn: () => void, ms: number): unknown; clear(h: unknown): void } };
  gate.now = () => now;
  gate.timers = {
    set: (fn, ms) => { const t: FakeTimer = { fn, at: now + ms, done: false }; timers.push(t); return t; },
    clear: (h) => { (h as FakeTimer).done = true; },
  };
  return {
    /** `drain: false` when something on a key is meant to stay busy. */
    advance: async (ms: number, drain = true) => {
      now += ms;
      for (;;) {
        const due = timers.filter((t) => !t.done && t.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.done = true;
        due.fn();
      }
      if (drain) await drainQueue(agent);
    },
  };
}

/** From now on every turn is refused for size: the block stays on through the turns the test lets run. */
function refuseEveryTurnForSize(): void {
  mockSdk.responseFn = () => {
    mockSdk.nextResult = { subtype: "success", is_error: true, result: "Prompt is too long" };
    return [];
  };
}


/** `texts` appear in `prompt` in this order. */
const order = (prompt: string | undefined, texts: string[]): boolean => {
  const at = texts.map((t) => prompt?.indexOf(t) ?? -1);
  return at.every((i, n) => i >= 0 && (n === 0 || i > (at[n - 1] ?? -1)));
};
const count = (haystack: string | undefined, needle: string): number => (haystack ?? "").split(needle).length - 1;
const latestInbound = (agent: Agent, key: string): string | undefined =>
  (agentInternals(agent).proactive as unknown as { latestInboundMessages: Map<string, { messageId: string }> }).latestInboundMessages.get(key)?.messageId;

const imFromOwner = (text: string) => groupMsg(IM_GROUP, text, true, { senderName: "Owner", senderId: OWNER_IM });

async function imSays(agent: Agent, im: MockChannel, msg: ReturnType<typeof groupMsg>): Promise<void> {
  await im.simulateMessage(msg);
  await drainQueue(agent);
}

describe("a group too full for automated turns, on a channel where every group text is addressed: one turn per window", () => {
  it("the first runs; what comes inside the window starts no turn, stays owed, and runs as one turn when the window ends", async () => {
    const { agent, im } = await start();
    try {
      const clock = gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await waitFor(() => expect(prompts("is it still at 7?")).toHaveLength(1));

      await clock.advance(60_000);
      await imSays(agent, im, imText("or should we say 8?"));
      await imSays(agent, im, imText("I can bring wine"));
      await expectNoChangeFor(() => expect(prompts("or should we say 8?")).toEqual([]));
      expect(prompts("I can bring wine")).toEqual([]);
      expect(agentInternals(agent).contextBlock.isBlocked(IM_KEY)).toBe(true);
      // Nothing lost: in the transcript, and still owed in the inbox.
      expect(transcript(IM_KEY)).toContain("or should we say 8?");
      expect(transcript(IM_KEY)).toContain("I can bring wine");
      expect(inbox().pending().map((r) => r.message.text)).toEqual(["or should we say 8?", "I can bring wine"]);

      await clock.advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS - 60_000 - 1);
      expect(prompts("or should we say 8?")).toEqual([]);
      await clock.advance(1);
      await waitFor(() => expect(prompts("or should we say 8?")).toHaveLength(1));
      const [held] = prompts("or should we say 8?");
      expect(held).toContain("I can bring wine");
      expect(held).toContain("2 messages arrived from this group");
      expect(prompts("is it still at 7?")).toHaveLength(1);
      await waitFor(() => expect(inbox().pending()).toEqual([]));
    } finally {
      await agent.stop();
    }
  });

  it("with nothing inside the window, the next message after it runs at once", async () => {
    const { agent, im } = await start();
    try {
      const clock = gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await clock.advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
      await imSays(agent, im, imText("anyone there?"));
      await waitFor(() => expect(prompts("anyone there?")).toHaveLength(1));
      expect(prompts("is it still at 7?")).toHaveLength(1);
    } finally {
      await agent.stop();
    }
  });

  it("when the block ends, what waited runs at once, and the group is not limited any more", async () => {
    const { agent, im } = await start();
    try {
      gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await imSays(agent, im, imText("or should we say 8?"));
      await expectNoChangeFor(() => expect(prompts("or should we say 8?")).toEqual([]));

      mockSdk.responseFn = () => "NO_REPLY";
      agentInternals(agent).forceCompactor.startedOver(IM_KEY);
      await drainQueue(agent);
      await waitFor(() => expect(prompts("or should we say 8?")).toHaveLength(1));
      expect(agentInternals(agent).contextBlock.isBlocked(IM_KEY)).toBe(false);

      await imSays(agent, im, imText("see you all then"));
      await imSays(agent, im, imText("bring umbrellas"));
      await waitFor(() => expect(prompts("bring umbrellas")).toHaveLength(1));
      expect(prompts("see you all then")).toHaveLength(1);
      await waitFor(() => expect(inbox().pending()).toEqual([]));
    } finally {
      await agent.stop();
    }
  });

  it("a tapback is still skipped with no model call, and not kept for a later turn", async () => {
    const { agent, im } = await start();
    try {
      const clock = gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imTapback("Loved “see you at 7”"));
      await expectNoChangeFor(() => expect(prompts("see you at 7")).toEqual([]));
      expect(inbox().pending()).toEqual([]);
      // The window was not spent on it: the next text runs.
      await imSays(agent, im, imText("is it still at 7?"));
      await waitFor(() => expect(prompts("is it still at 7?")).toHaveLength(1));
      await clock.advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
      expect(prompts("see you at 7")).toEqual([]);
    } finally {
      await agent.stop();
    }
  });

  it("the owner's own message inside the window runs at once, with what waited in front of it, each once", async () => {
    const { agent, im } = await start();
    try {
      gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await imSays(agent, im, imText("should we cancel?"));
      await imSays(agent, im, imFromOwner("Tomo, book it"));
      await waitFor(() => expect(prompts("Tomo, book it")).toHaveLength(1));
      const [prompt] = prompts("Tomo, book it");
      expect(order(prompt, ["should we cancel?", "Tomo, book it"])).toBe(true);
      expect(prompts("should we cancel?")).toHaveLength(1);
      expect(count(prompt, "should we cancel?")).toBe(1);
      await waitFor(() => expect(inbox().pending()).toEqual([]));
    } finally {
      await agent.stop();
    }
  });

  it("the owner's /new ends the block and runs what waited", async () => {
    const { agent, im } = await start();
    try {
      gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await imSays(agent, im, imText("or should we say 8?"));
      expect(prompts("or should we say 8?")).toEqual([]);

      mockSdk.responseFn = () => "NO_REPLY";
      await im.simulateCommand("new", IM_GROUP, "Owner", undefined, OWNER_IM);
      expect(im.sent.some((m) => m.chatId === IM_GROUP && m.text === ownerT("commands")("newSession"))).toBe(true);
      await drainQueue(agent);
      await waitFor(() => expect(prompts("or should we say 8?")).toHaveLength(1));
      expect(agentInternals(agent).contextBlock.isBlocked(IM_KEY)).toBe(false);
    } finally {
      await agent.stop();
    }
  });

  it("a message queued behind a busy key when the window ends joins what waited, behind it, in one turn", async () => {
    const { agent, im } = await start();
    try {
      const clock = gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await clock.advance(60_000);
      await imSays(agent, im, imText("or should we say 8?"));
      // The key is busy (a turn running) as the window ends, with a newer message queued behind it.
      let free!: () => void;
      const busy = agentInternals(agent).sessionQueue.enqueue(IM_KEY, () => new Promise<void>((resolve) => { free = resolve; }));
      const newer = imText("8 works for me");
      await im.simulateMessage(newer);
      await clock.advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS, false);
      free();
      await busy;
      await drainQueue(agent);
      await waitFor(() => expect(prompts("8 works for me")).toHaveLength(1));
      const [prompt] = prompts("8 works for me");
      expect(order(prompt, ["or should we say 8?", "8 works for me"])).toBe(true);
      expect(prompts("or should we say 8?")).toHaveLength(1);
      expect(count(prompt, "or should we say 8?")).toBe(1);
      // What react_to_message takes as the latest message is the newest one.
      expect(latestInbound(agent, IM_KEY)).toBe(newer.id);
      await waitFor(() => expect(inbox().pending()).toEqual([]));
    } finally {
      await agent.stop();
    }
  });

  it("summoned inside the window: what the group held back reaches the owner's session ahead of its next message, in one turn", async () => {
    const { agent, im } = await start();
    try {
      gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await imSays(agent, im, imText("or should we say 8?"));
      expect(prompts("or should we say 8?")).toEqual([]);

      mockSdk.responseFn = () => "NO_REPLY";
      await im.simulateCommand("summon", IM_GROUP, "Owner", undefined, OWNER_IM);
      await imSays(agent, im, imText("8 works for me"));
      await waitFor(() => expect(prompts("8 works for me")).toHaveLength(1));
      const [prompt] = prompts("8 works for me");
      expect(order(prompt, ["or should we say 8?", "8 works for me"])).toBe(true);
      expect(prompts("or should we say 8?")).toHaveLength(1);
      expect(count(prompt, "or should we say 8?")).toBe(1);
      expect(mockSdk.promptsBySession.find((p) => p.text.includes("8 works for me"))?.sessionKey).toBe("dm:owner");
      await waitFor(() => expect(inbox().pending()).toEqual([]));
    } finally {
      await agent.stop();
    }
  });

  it("not doubled: across two windows, what waited reaches the model once and is in the transcript once", async () => {
    const { agent, im } = await start();
    try {
      const clock = gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await imSays(agent, im, imText("or should we say 8?"));
      await clock.advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
      await waitFor(() => expect(prompts("or should we say 8?")).toHaveLength(1));
      await imSays(agent, im, imText("I can bring wine"));
      await clock.advance(CONTEXT_BLOCK_GROUP_TURN_GAP_MS);
      await waitFor(() => expect(prompts("I can bring wine")).toHaveLength(1));
      expect(prompts("or should we say 8?")).toHaveLength(1);
      expect(count(transcript(IM_KEY), "or should we say 8?")).toBe(1);
      expect(count(transcript(IM_KEY), "I can bring wine")).toBe(1);
    } finally {
      await agent.stop();
    }
  });

  it("a restart before the window ends replays what waited: nothing a person said is lost", async () => {
    const { agent, im } = await start();
    let stopped = false;
    try {
      gateClock(agent);
      fullContext(agent, IM_KEY);
      refuseEveryTurnForSize();
      await imSays(agent, im, imText("is it still at 7?"));
      await imSays(agent, im, imText("or should we say 8?"));
      await expectNoChangeFor(() => expect(prompts("or should we say 8?")).toEqual([]));
      await agent.stop();
      stopped = true;
      expect(inbox().pending().map((r) => r.message.text)).toEqual(["or should we say 8?"]);
    } finally {
      if (!stopped) await agent.stop();
    }
    const again = await start();
    try {
      await drainQueue(again.agent);
      await waitFor(() => expect(prompts("or should we say 8?")).toHaveLength(1));
      await waitFor(() => expect(inbox().pending()).toEqual([]));
    } finally {
      await again.agent.stop();
    }
  });

  it("on Telegram, where mentions are real, every addressed message runs while blocked", async () => {
    const { agent, tg } = await start();
    try {
      gateClock(agent);
      fullContext(agent, TG_KEY);
      expect(agentInternals(agent).contextBlock.wouldHold(TG_KEY)).toBe(true);
      refuseEveryTurnForSize();
      await tg.simulateMessage(tgAddressed("what did you think of it?"));
      await drainQueue(agent);
      await waitFor(() => expect(prompts("what did you think of it?")).toHaveLength(1));
      await tg.simulateMessage(tgAddressed("and the ending?"));
      await drainQueue(agent);
      await waitFor(() => expect(prompts("and the ending?")).toHaveLength(1));
      expect(agentInternals(agent).contextBlock.isBlocked(TG_KEY)).toBe(true);
    } finally {
      await agent.stop();
    }
  });
});
