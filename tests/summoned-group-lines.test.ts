import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockSdk, resetConfig, waitFor, agentInternals } from "./helpers/agent-harness.js";
import type { IncomingMessage } from "../src/channels/types.js";
import { readHistoryPage } from "../src/sessions/history-reader.js";
import { LEGACY_LINES_BEFORE, summonedGroupLine } from "../src/sessions/summoned-group-line.js";
import { transcriptFileStem } from "../src/sessions/transcript-names.js";
import type { SessionMessage } from "../src/sessions/types.js";

/**
 * A group summoned into the owner's conversation: its messages are recorded
 * there with where they were said, so the owner's apps can show them as the
 * group's, and only the owner's own (by the channel's verified sender id) as
 * the owner's. The history route hands the apps that, with the words apart
 * from the `[group …] name:` head the model reads.
 */

installAgentTestHooks();

const OWNER_KEY = "dm:shuai";
const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100270";
let seq = 0;

interface Internals {
  router: { summonGroup(channel: string, chatId: string): void };
  sessions: { get(key: string): { messages: SessionMessage[] } };
}
const internals = (agent: InstanceType<typeof Agent>) => agentInternals(agent) as unknown as Internals;

const msg = (o: Partial<IncomingMessage>): IncomingMessage => {
  seq += 1;
  return makeMsg({ id: `m${seq}`, timestamp: 1_760_000_000_000 + seq * 1000, ...o });
};
const ownerDm = (text: string) => msg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, senderName: "Owner", text });
const groupFrom = (who: "owner" | "other" | "unverified", text: string) => msg({
  chatId: GROUP_CHAT,
  isGroup: true,
  isMentioned: true,
  chatTitle: "Book club",
  ...(who === "owner" ? { senderId: OWNER_CHAT, senderName: "Owner" }
    : who === "other" ? { senderId: "555", senderName: "Alice" }
    // A row the channel could not verify: no sender id, whatever the name says.
    : { senderName: "Owner" }),
  text,
});

function setup() {
  seq = 0;
  resetConfig({
    identities: [{ name: "shuai", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    passiveGroups: { telegram: [GROUP_CHAT] },
  });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  return { agent, tg };
}

const recorded = (agent: InstanceType<typeof Agent>, text: string) =>
  internals(agent).sessions.get(OWNER_KEY).messages.find((m) => m.role === "user" && m.content.endsWith(text));

describe("recording a summoned group's message in the owner's transcript", () => {
  it("records the group and the sender, and the owner only by verified id", async () => {
    const { agent, tg } = setup();
    await tg.simulateMessage(ownerDm("seed"));
    await drainQueue(agent);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    for (const m of [groupFrom("other", "FROM-ALICE"), groupFrom("owner", "FROM-OWNER"), groupFrom("unverified", "FROM-UNVERIFIED")]) {
      await tg.simulateMessage(m);
      await drainQueue(agent);
    }

    const alice = recorded(agent, "FROM-ALICE")!;
    expect(alice.content).toBe('[group "Book club"] Alice: FROM-ALICE');
    expect(alice.groupOrigin).toEqual({ title: "Book club", chat: "telegram:-100270" });
    expect(summonedGroupLine(alice)).toEqual({ line: { title: "Book club", sender: "Alice", text: "FROM-ALICE" }, chat: "telegram:-100270" });

    const owner = recorded(agent, "FROM-OWNER")!;
    expect(owner.groupOrigin).toEqual({ title: "Book club", owner: true, chat: "telegram:-100270" });
    expect(summonedGroupLine(owner)?.line).toEqual({ title: "Book club", sender: "Owner", owner: true, text: "FROM-OWNER" });

    expect(recorded(agent, "FROM-UNVERIFIED")!.groupOrigin).toEqual({ title: "Book club", chat: "telegram:-100270" });
    // The owner's private message carries none.
    expect(recorded(agent, "seed")!.groupOrigin).toBeUndefined();
    await agent.stop();
  });

  it("records it on a batch too", async () => {
    const { agent, tg } = setup();
    await tg.simulateMessage(ownerDm("seed"));
    await drainQueue(agent);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("HOLD")) await gate; return "ok"; };
    await tg.simulateMessage(ownerDm("HOLD"));
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.text.includes("HOLD"))).toBe(true));
    await tg.simulateMessage(groupFrom("other", "B-ALICE"));
    await tg.simulateMessage(groupFrom("owner", "B-OWNER"));
    release();
    await drainQueue(agent);
    expect(recorded(agent, "B-ALICE")!.groupOrigin).toEqual({ title: "Book club", chat: "telegram:-100270" });
    expect(recorded(agent, "B-OWNER")!.groupOrigin).toEqual({ title: "Book club", owner: true, chat: "telegram:-100270" });
    await agent.stop();
  });
});

describe("summonedGroupLine", () => {
  const NEW = LEGACY_LINES_BEFORE + 1;
  const OLD = LEGACY_LINES_BEFORE - 1;
  const base = { role: "user" as const, channel: "imessage", timestamp: NEW };
  const line = (record: Parameters<typeof summonedGroupLine>[0]) => summonedGroupLine(record)?.line;

  it("takes the people-registry name when the head has one, and keeps the group's chat apart", () => {
    expect(summonedGroupLine({ ...base, senderName: "+15550100", content: '[group "Lunch"] +15550100 (Kevin): liner?', groupOrigin: { title: "Lunch", canonical: "Kevin", chat: "imessage:any;+;chat42" } }))
      .toEqual({ line: { title: "Lunch", sender: "Kevin", text: "liner?" }, chat: "imessage:any;+;chat42" });
  });

  it("refuses a record whose text does not start with the head its origin names, or a bad origin", () => {
    expect(line({ ...base, senderName: "Alice", content: '[group "Other"] Alice: hi', groupOrigin: { title: "Lunch" } })).toBeUndefined();
    expect(line({ ...base, senderName: "Alice", content: "hi", groupOrigin: { title: "Lunch" } })).toBeUndefined();
    expect(line({ ...base, senderName: "Alice", content: '[group "Lunch"] Alice: hi', groupOrigin: { title: "Lunch", owner: "yes" } as never })).toBeUndefined();
    // A chat that is not a group's: never one whose files it may name.
    expect(line({ ...base, senderName: "Alice", content: '[group "Lunch"] Alice: hi', groupOrigin: { title: "Lunch", chat: "dm:owner" } })).toBeUndefined();
  });

  it("reads a record from before the field existed from its head, without claiming it was the owner's", () => {
    expect(summonedGroupLine({ ...base, timestamp: OLD, senderName: "+15550100", content: '[group "🦀 \\"Lunch\\""] +15550100 (Kevin): [replying to: "x"] sure' }))
      .toEqual({ line: { title: '🦀 "Lunch"', sender: "Kevin", text: '[replying to: "x"] sure' } });
    expect(line({ ...base, timestamp: OLD, senderName: "Alice", content: "[group] Alice: hi" })).toEqual({ sender: "Alice", text: "hi" });
    // A sender whose label had to be quoted.
    expect(line({ ...base, timestamp: OLD, senderName: "[bot]", content: '[group "G"] "[bot]": hi' })).toEqual({ title: "G", sender: "[bot]", text: "hi" });
  });

  it("a later record without the field is a plain message, whatever its text looks like", () => {
    // The owner typing a head into their own private chat does not make it someone's group line.
    expect(line({ ...base, senderName: "Owner", content: '[group "Work"] Owner (Alice): hello' })).toBeUndefined();
    expect(line({ ...base, senderName: "Alice", content: '[group "Work"] Alice: hello' })).toBeUndefined();
  });

  it("leaves the owner's private messages and web messages alone", () => {
    expect(line({ ...base, timestamp: OLD, senderName: "Owner", content: "plain words" })).toBeUndefined();
    expect(line({ ...base, timestamp: OLD, senderName: "Bob", content: '[group "G"] Alice: hi' })).toBeUndefined();
    expect(line({ role: "user", channel: "web", timestamp: OLD, senderName: "Owner", content: '[group "G"] Owner: hi' })).toBeUndefined();
    expect(line({ role: "assistant", channel: "imessage", timestamp: OLD, senderName: "Owner", content: '[group "G"] Owner: hi' })).toBeUndefined();
  });
});

describe("the history route", () => {
  let root: string;
  let dirs: { sessionsDir: string; sdkSessionsDir: string };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tomo-summoned-lines-"));
    dirs = { sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk") };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const write = (key: string, records: object[]) => {
    mkdirSync(dirs.sessionsDir, { recursive: true });
    writeFileSync(join(dirs.sessionsDir, `${transcriptFileStem(key)}.jsonl`), records.map((r) => JSON.stringify(r) + "\n").join(""));
  };
  const line = { role: "user", channel: "telegram", senderName: "Alice", content: '[group "Book club"] Alice: hi', timestamp: LEGACY_LINES_BEFORE + 1, seq: 1, groupOrigin: { title: "Book club", chat: "telegram:-100270" } };

  it("sends the group line in the owner's conversation, never the record's own origin", async () => {
    write("dm:owner", [line]);
    const [message] = (await readHistoryPage(dirs, "dm:owner")).messages;
    expect(message!.group).toEqual({ title: "Book club", sender: "Alice", text: "hi" });
    expect(message!.content).toBe('[group "Book club"] Alice: hi');
    expect(message).not.toHaveProperty("groupOrigin");
    expect(message).not.toHaveProperty("senderName");
  });

  it("sends none for a group's own conversation", async () => {
    write("telegram:-100270", [line]);
    const [message] = (await readHistoryPage(dirs, "telegram:-100270")).messages;
    expect(message).not.toHaveProperty("group");
  });
});
