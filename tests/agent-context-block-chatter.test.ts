import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { DurableInbox } from "../src/agent/durable-inbox.js";
import { FORCE_COMPACT_MAX_PER_HOUR } from "../src/agent/force-compactor.js";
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
const TG_GROUP = "-100555";
const IM_GROUP = "iMessage;+;chat-book-club";
const TG_KEY = rawSessionKey("telegram", TG_GROUP);
const IM_KEY = rawSessionKey("imessage", IM_GROUP);

async function start(over: Parameters<typeof resetConfig>[0] = {}): Promise<{ agent: Agent; tg: MockChannel; im: MockChannel }> {
  useRealAdmission();
  resetConfig({
    inbox: true,
    tomoHome: mockConfig.tomoHome,
    identities: [ownerIdentity("owner", { telegram: OWNER_TG })],
    channelAllowlists: { telegram: [TG_GROUP], imessage: [IM_GROUP] },
    passiveGroups: { telegram: [TG_GROUP] },
    ...over,
  });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  const im = new MockChannel("imessage");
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

const groupMsg = (chatId: string, text: string, isMentioned: boolean) =>
  makeMsg({ chatId, text, isGroup: true, isMentioned, senderName: "Alice", senderId: "777", chatTitle: "Book club" });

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
