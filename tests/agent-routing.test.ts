import { describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { buildTomoInternalTools } from "../src/mcp/internal-server.js";
import { toolOutcome } from "../src/web/activity.js";
import { MIXED_AUDIENCE_KEY } from "../src/agent/audience.js";
import { formatInboundStamp } from "../src/agent/inbound-markers.js";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent,
  MockChannel,
  agentEnv,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockSdk,
  ownerIdentity,
  resetConfig,
  useRealAdmission,
  agentInternals,
} from "./helpers/agent-harness.js";

installAgentTestHooks();

describe("DM message routing", () => {
  it("falls back to the inbound chat as a unit when the fixed reply channel is not registered", async () => {
    // Identity pins replies to iMessage, but only Telegram is running (provider
    // disabled, say). The fallback must move channel AND chat id together:
    // keeping the iMessage handle would hand it to the Telegram bot.
    resetConfig({
      identities: [{
        name: "shuai",
        channels: { telegram: "12345", imessage: "+15551234567" },
        replyPolicy: "imessage",
      }],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "Hi there!";

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hello" }));
    await drainQueue(agent);

    expect(tg.delivered).toHaveLength(1);
    expect(tg.delivered[0].chatId).toBe("12345");
    expect(tg.delivered[0].text).toBe("Hi there!");

    await agent.stop();
  });

  it("refuses to answer a summoned group when the private reply channel is not registered", async () => {
    // The summon runs the group's messages on the owner's private dm: session
    // and promises its plain output stays private. With the private channel
    // (iMessage) down there is nowhere private to reply — the turn must not
    // run into the group.
    resetConfig({
      identities: [{ name: "shuai", channels: { imessage: "+15551234567" }, replyPolicy: "last-active" }],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    agentInternals(agent).router.summonGroup("telegram", "-100270");

    mockSdk.responseFn = () => "private side-note for the owner";

    await tg.simulateMessage(makeMsg({
      chatId: "-100270",
      text: "@tomo what did we say in private?",
      isGroup: true,
      isMentioned: true,
      senderName: "Alice",
    }));
    await drainQueue(agent);

    expect(tg.delivered).toEqual([]);
    expect(mockSdk.promptsBySession).toEqual([]);

    await agent.stop();
  });

  it("routes DM and replies on the same channel", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "Hi there!";

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hello" }));
    await drainQueue(agent);

    expect(tg.delivered).toHaveLength(1);
    expect(tg.delivered[0].chatId).toBe("12345");
    expect(tg.delivered[0].text).toBe("Hi there!");

    await agent.stop();
  });

  it("creates separate sessions for different chatIds", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    let n = 0;
    mockSdk.responseFn = () => `reply-${++n}`;

    await tg.simulateMessage(makeMsg({ chatId: "111", text: "A" }));
    await drainQueue(agent);
    await tg.simulateMessage(makeMsg({ chatId: "222", text: "B" }));
    await drainQueue(agent);

    expect(tg.delivered).toHaveLength(2);
    expect(tg.delivered[0].chatId).toBe("111");
    expect(tg.delivered[1].chatId).toBe("222");

    await agent.stop();
  });

  it("reacts to the latest inbound message in a DM session", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "NO_REPLY";

    await tg.simulateMessage(makeMsg({ id: "41", chatId: "12345", text: "First" }));
    await drainQueue(agent);
    await tg.simulateMessage(makeMsg({ id: "42", chatId: "12345", text: "Second" }));
    await drainQueue(agent);

    const result = await agent.toolPorts.send.reactToMessage("telegram:12345", "like");

    expect(result.ok).toBe(true);
    expect(tg.reacted).toEqual([{ chatId: "12345", messageId: "42", reaction: "like", remove: false }]);

    await agent.stop();
  });

  it("reacts to the last active channel for an identity session", async () => {
    resetConfig({
      identities: [
        { name: "shuai", channels: { telegram: "12345", imessage: "+15551234567" }, replyPolicy: "last-active" },
      ],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    const im = new MockChannel("imessage");
    agent.addChannel(tg);
    agent.addChannel(im);

    mockSdk.responseFn = () => "NO_REPLY";

    await tg.simulateMessage(makeMsg({ id: "11", chatId: "12345", text: "From Telegram" }));
    await drainQueue(agent);
    await im.simulateMessage(makeMsg({ id: "im-22", chatId: "+15551234567", text: "From iMessage" }));
    await drainQueue(agent);

    const result = await agent.toolPorts.send.reactToMessage("shuai", "love", true);

    expect(result.ok).toBe(true);
    expect(tg.reacted).toHaveLength(0);
    expect(im.reacted).toEqual([{ chatId: "+15551234567", messageId: "im-22", reaction: "love", remove: true }]);

    await agent.stop();
  });

  it("names the message it reacted to as its transcript recorded it, and the tool says so only to that conversation", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    mockSdk.responseFn = () => "NO_REPLY";
    Object.assign(tg, { recentMessages: () => [{ id: "41", text: "Ship   it\nnow", timestamp: 1_700_000_000_123, fromMe: false }, { id: "42", text: "ok", timestamp: 1_700_000_000_456, fromMe: false }] });
    await tg.simulateMessage(makeMsg({ id: "41", chatId: "12345", text: "Ship   it\nnow", timestamp: 1_700_000_000_123 }));
    await drainQueue(agent);
    await tg.simulateMessage(makeMsg({ id: "42", chatId: "12345", text: "ok", timestamp: 1_700_000_000_456 }));
    await drainQueue(agent);

    const latest = await agent.toolPorts.send.reactToMessage("telegram:12345", "like");
    expect(latest).toMatchObject({ ok: true, reacted: { channel: "telegram", at: 1_700_000_000_456, text: "ok" } });
    const matched = await agent.toolPorts.send.reactToMessage("telegram:12345", "love", false, "ship");
    expect(matched).toMatchObject({ ok: true, reacted: { channel: "telegram", at: 1_700_000_000_123, text: "Ship it now" } });
    // The session and timestamp are the transcript record's own.
    const session = (matched as { reacted: { session: string } }).reacted.session;
    const sessions = agentInternals(agent).sessions;
    expect(sessions.get(session).messages.filter((m) => m.role === "user" && m.timestamp === 1_700_000_000_123).map((m) => m.content)).toEqual(["Ship   it\nnow"]);

    type Tool = { name: string; handler: (args: never, extra: never) => Promise<{ content: Array<{ text: string }> }> };
    const react = async (caller: string) => {
      const tool = (buildTomoInternalTools(agent.toolPorts, caller) as unknown as Tool[]).find((t) => t.name === "react_to_message")!;
      return (await tool.handler({ target: "telegram:12345", reaction: "like", remove: false } as never, undefined as never)).content[0].text;
    };
    const here = await react(session);
    expect(toolOutcome("mcp__tomo-internal__react_to_message", here)).toEqual({ reacted: { channel: "telegram", at: 1_700_000_000_456, text: "ok" } });
    // Called from a group's conversation: refused, and nothing of this one's message comes back.
    const elsewhere = await react("telegram:-100other");
    expect(elsewhere).toMatch(/only on that chat's own messages/);
    expect(elsewhere).not.toContain("ok");
    expect(tg.reacted.map((r) => r.chatId)).toEqual(["12345", "12345", "12345"]);
    await agent.stop();
  });

  it("a group summoned into the owner's chat gets a Target only for its own messages, never the owner's private ones", async () => {
    const agent = new Agent();
    const reacted = (chatId: string) => ({ ok: true as const, reacted: { session: "dm:owner", channel: "telegram", chatId, at: 5, text: "secret plans" } });
    const spy = vi.spyOn(agent.toolPorts.send, "reactToMessage");
    vi.spyOn(agent.toolPorts.turns, "isOwnAudienceTurn").mockReturnValue(false);
    vi.spyOn(agent.toolPorts.turns, "scopedCallerKey").mockReturnValue("telegram:-100grp");
    type Tool = { name: string; handler: (args: never, extra: never) => Promise<{ content: Array<{ text: string }> }> };
    const tool = (buildTomoInternalTools(agent.toolPorts, "dm:owner") as unknown as Tool[]).find((t) => t.name === "react_to_message")!;
    const call = async () => (await tool.handler({ target: "dm:owner", reaction: "like", remove: false, match: "plans" } as never, undefined as never)).content[0].text;
    spy.mockResolvedValueOnce(reacted("12345"));
    expect(await call()).toBe("OK. Reaction sent.");
    spy.mockResolvedValueOnce(reacted("-100grp"));
    expect(toolOutcome("mcp__tomo-internal__react_to_message", await call())).toEqual({ reacted: { channel: "telegram", at: 5, text: "secret plans" } });
    // The owner's own turn there: its own messages.
    vi.spyOn(agent.toolPorts.turns, "isOwnAudienceTurn").mockReturnValue(true);
    spy.mockResolvedValueOnce(reacted("12345"));
    expect(await call()).toContain("Target: ");
    await agent.stop();
  });

  describe("a group's turn acts only in its own chat", () => {
    type Tool = { name: string; handler: (args: never, extra: never) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> };
    const OUT_OF_REACH = /only on that chat's own messages/;
    const GROUP_REFUSAL = /a group's turn may message only the owner or one of the owner's group chats, with reply_to only in its own chat/;

    async function setUp() {
      resetConfig({ identities: [ownerIdentity("owner", { telegram: "12345" })] });
      const agent = new Agent();
      const tg = new MockChannel("telegram");
      const edited: string[] = [];
      const unsent: string[] = [];
      Object.assign(tg, {
        recentMessages: () => [{ id: "mine", text: "hello there", timestamp: 1, fromMe: true }, { id: "theirs", text: "hello there", timestamp: 1, fromMe: false }],
        editMessage: async (chatId: string) => { edited.push(chatId); },
        unsendMessage: async (chatId: string) => { unsent.push(chatId); },
      });
      agent.addChannel(tg);
      mockSdk.responseFn = () => "NO_REPLY";
      await tg.simulateMessage(makeMsg({ id: "dm-1", chatId: "12345", text: "private" }));
      await tg.simulateMessage(makeMsg({ id: "g-1", chatId: "-100grp", text: "ours", isGroup: true, chatTitle: "Ours" }));
      await tg.simulateMessage(makeMsg({ id: "o-1", chatId: "-100other", text: "theirs", isGroup: true, chatTitle: "Theirs" }));
      await drainQueue(agent);
      const tools = (caller: string) => buildTomoInternalTools(agent.toolPorts, caller) as unknown as Tool[];
      const call = async (caller: string, name: string, args: Record<string, unknown>) => {
        const tool = tools(caller).find((t) => t.name === name);
        if (!tool) throw new Error(`no ${name}`);
        return (await tool.handler(args as never, undefined as never)).content[0].text;
      };
      return { agent, tg, edited, unsent, call };
    }

    const listedGroups = (text: string) => (JSON.parse(text) as { groups: Array<{ key: string }> }).groups.map((g) => g.key);

    it("on the group's own session: every chat action elsewhere is refused, its own chat works, and it lists only itself", async () => {
      const { agent, tg, edited, unsent, call } = await setUp();
      const group = "telegram:-100grp";
      for (const target of ["owner", "telegram:12345", "telegram:-100other"]) {
        expect(await call(group, "react_to_message", { target, reaction: "like", remove: false })).toMatch(OUT_OF_REACH);
        expect(await call(group, "react_to_message", { target, reaction: "like", remove: false, match: "hello" })).toMatch(OUT_OF_REACH);
        expect(await call(group, "edit_message", { target, new_text: "rewritten" })).toMatch(OUT_OF_REACH);
        expect(await call(group, "unsend_message", { target })).toMatch(OUT_OF_REACH);
      }
      expect(await call(group, "rename_group_chat", { target: "telegram:-100other", title: "Renamed" })).toMatch(OUT_OF_REACH);
      expect([tg.reacted, edited, unsent, tg.renamed]).toEqual([[], [], [], []]);

      expect(await call(group, "react_to_message", { target: group, reaction: "like", remove: false })).toMatch(/^OK/);
      expect(await call(group, "edit_message", { target: group, new_text: "rewritten" })).toBe("OK. Message edited.");
      expect(await call(group, "edit_message", { target: group, new_text: "NO_REPLY" })).toBe("edit_message failed: The new text is NO_REPLY, so nothing was edited. To take the message back, use unsend_message.");
      const stamp = formatInboundStamp("telegram", new Date(2034, 0, 2, 10, 0));
      expect(await call(group, "edit_message", { target: group, new_text: `${stamp} Alex: hi` })).toMatch(/^OK\. Message edited\. Note: .*fabricated inbound marker/);
      expect(await call(group, "unsend_message", { target: group })).toBe("OK. Message unsent.");
      expect(await call(group, "rename_group_chat", { target: group, title: "Renamed" })).toMatch(/^OK/);
      expect(tg.reacted.map((r) => r.chatId)).toEqual(["-100grp"]);
      expect([edited, unsent, tg.renamed.map((r) => r.chatId)]).toEqual([["-100grp", "-100grp"], ["-100grp"], ["-100grp"]]);

      expect(listedGroups(await call(group, "list_sessions", {}))).toEqual([group]);

      const send = (target: string, reply_to?: string) => call(group, "send_message", { target, message: "hi", mode: "direct", reply_to });
      for (const target of ["owner", "telegram:12345", "telegram:-100other"]) {
        // reply_to elsewhere gets the group refusal, so it cannot tell an allowlisted chat from another.
        const hit = await send(target, "hello");
        expect(hit).toMatch(GROUP_REFUSAL);
        expect(await send(target, "no such words")).toBe(hit);
        expect(await send(target)).toMatch(/^OK/);
      }
      expect(await send(group, "hello")).toMatch(/^OK/);
      await agent.stop();
    });

    it("summoned into the owner's session: the group's own chat only; a turn spanning several chats, none; the owner's own turn, every chat", async () => {
      const { agent, tg, edited, call } = await setUp();
      const isOwn = vi.spyOn(agent.toolPorts.turns, "isOwnAudienceTurn").mockReturnValue(false);
      const scoped = vi.spyOn(agent.toolPorts.turns, "scopedCallerKey").mockReturnValue("telegram:-100grp");
      expect(await call("dm:owner", "edit_message", { target: "owner", new_text: "rewritten" })).toMatch(OUT_OF_REACH);
      expect(await call("dm:owner", "rename_group_chat", { target: "telegram:-100other", title: "Renamed" })).toMatch(OUT_OF_REACH);
      expect(await call("dm:owner", "react_to_message", { target: "telegram:-100other", reaction: "like", remove: false })).toMatch(OUT_OF_REACH);
      expect(listedGroups(await call("dm:owner", "list_sessions", {}))).toEqual(["telegram:-100grp"]);
      expect(await call("dm:owner", "edit_message", { target: "telegram:-100grp", new_text: "rewritten" })).toBe("OK. Message edited.");
      const reply = (target: string) => call("dm:owner", "send_message", { target, message: "hi", mode: "direct", reply_to: "hello" });
      expect(await reply("telegram:-100grp")).toMatch(/^OK/);
      expect(await reply("owner")).toMatch(GROUP_REFUSAL);
      expect(await reply("telegram:-100other")).toMatch(GROUP_REFUSAL);

      scoped.mockReturnValue(MIXED_AUDIENCE_KEY);
      expect(await call("dm:owner", "edit_message", { target: "telegram:-100grp", new_text: "again" })).toMatch(/more than one chat/);
      expect(listedGroups(await call("dm:owner", "list_sessions", {}))).toEqual([]);
      expect(edited).toEqual(["-100grp"]);

      isOwn.mockReturnValue(true);
      scoped.mockReturnValue("dm:owner");
      for (const target of ["owner", "telegram:-100grp", "telegram:-100other"]) expect(await reply(target)).toMatch(/^OK/);
      expect(await call("dm:owner", "react_to_message", { target: "telegram:-100other", reaction: "like", remove: false })).toMatch(/^OK/);
      expect(await call("dm:owner", "rename_group_chat", { target: "telegram:-100other", title: "Renamed" })).toBe("OK. Group chat title renamed.");
      // A cut title is told to the model with the result.
      expect(await call("dm:owner", "rename_group_chat", { target: "telegram:-100other", title: "Renamed\n_end_of_dialog_" })).toMatch(/^OK\. Group chat title renamed\. Note: the title was set shorter than written: .* were cut\.$/);
      expect(listedGroups(await call("dm:owner", "list_sessions", {})).sort()).toEqual(["telegram:-100grp", "telegram:-100other"]);
      expect(tg.reacted.map((r) => r.chatId)).toEqual(["-100other"]);
      await agent.stop();
    });
  });

  it("names nothing for a message it never saw come in (no guess)", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    Object.assign(tg, { recentMessages: () => [{ id: "old", text: "from before", timestamp: 1, fromMe: false }] });
    mockSdk.responseFn = () => "NO_REPLY";
    await tg.simulateMessage(makeMsg({ id: "42", chatId: "12345", text: "ok" }));
    await drainQueue(agent);
    const result = await agent.toolPorts.send.reactToMessage("telegram:12345", "like", false, "from before");
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty("reacted");
    await agent.stop();
  });

  it("reports an error when there is no latest message to react to", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    const result = await agent.toolPorts.send.reactToMessage("telegram:12345", "like");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/unknown target|no latest inbound message/i);
    expect(tg.reacted).toHaveLength(0);

    await agent.stop();
  });
});

describe("allowlist enforcement", () => {
  it("blocks messages from unknown senders", async () => {
    resetConfig({ channelAllowlists: { telegram: ["999"] } });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hello" }));
    await drainQueue(agent);

    expect(tg.delivered).toHaveLength(0);

    await agent.stop();
  });

  it("allows the owner's DM", async () => {
    resetConfig({
      channelAllowlists: { telegram: ["-100555"] },
      identities: [ownerIdentity("alex", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hello" }));
    await drainQueue(agent);

    expect(tg.delivered.map((m) => m.chatId)).toEqual(["12345"]);

    await agent.stop();
  });

  // Channels ask this BEFORE they download an attachment (Telegram's photo and
  // document handlers), so an excluded chat cannot make the daemon spend
  // bandwidth, CPU and disk on bytes enqueueMessage is about to drop anyway.
  // The answer has to come from the same allowlist, not a second copy of it.
  it("registers an admission predicate backed by the router", async () => {
    resetConfig({
      channelAllowlists: { telegram: ["-100555", "999"] },
      identities: [ownerIdentity("alex", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    expect(typeof tg.admissionPredicate).toBe("function");
    expect(tg.admissionPredicate?.("12345")).toBe(true);
    expect(tg.admissionPredicate?.("-100555")).toBe(true);
    // A DM entry in the allowlist is ignored: there are no guest DMs.
    expect(tg.admissionPredicate?.("999")).toBe(false);

    await agent.stop();
  });

  it("fails closed on a channel with no allowlist: only owner DMs are admitted", async () => {
    useRealAdmission();
    resetConfig({
      channelAllowlists: {},
      identities: [ownerIdentity("alex", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    expect(tg.admissionPredicate?.("12345")).toBe(true);
    expect(tg.admissionPredicate?.("99999")).toBe(false);
    expect(tg.admissionPredicate?.("-100555")).toBe(false);

    await agent.stop();
  });
});

describe("group chat handling", () => {
  it("ignores group messages when not mentioned", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateMessage(makeMsg({
      chatId: "-100123",
      text: "Hey everyone",
      isGroup: true,
      isMentioned: false,
    }));
    await drainQueue(agent);

    expect(tg.delivered).toHaveLength(0);

    await agent.stop();
  });

  it("responds to group messages when mentioned", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "Group reply!";

    await tg.simulateMessage(makeMsg({
      chatId: "-100123",
      text: "@tomo what's up",
      isGroup: true,
      isMentioned: true,
      senderName: "Alice",
    }));
    await drainQueue(agent);

    expect(tg.delivered.map((m) => [m.chatId, m.text])).toEqual([["-100123", "Group reply!"]]);

    await agent.stop();
  });

  it("uses channel:chatId session key for groups even with identity", async () => {
    resetConfig({
      identities: [ownerIdentity("alice", { telegram: "12345" })],
      // No explicit allowlist — identity alone should NOT enable allowlist enforcement
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "reply";

    // DM → the owner's dm:alice session
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "DM" }));
    await drainQueue(agent);

    expect(tg.delivered.map((m) => m.chatId)).toEqual(["12345"]);

    tg.clearDelivered();

    // Group → uses telegram:-100999 (separate session, NOT dm:alice)
    await tg.simulateMessage(makeMsg({
      chatId: "-100999",
      text: "@tomo hi",
      isGroup: true,
      isMentioned: true,
      senderName: "Alice",
    }));
    await drainQueue(agent);

    expect(tg.delivered.map((m) => m.chatId)).toEqual(["-100999"]);
    // Group → its own telegram:-100999 session, NOT dm:alice.
    expect(mockSdk.promptsBySession.map((p) => p.sessionKey)).toEqual(["dm:alice", "telegram:-100999"]);

    await agent.stop();
  });

  // Groups on a channel with no allowlist are closed, so the secret is the
  // way in: it must persist the group, next to whatever the allowlist held.
  // That never locks anyone out: the owner's DM is admitted by its identity
  // binding, not the allowlist. (agent-admission runs the same for an
  // iMessage group GUID.)
  it.each([
    ["an existing allowlist", ["-100555"], ["-100555", "-100group"]],
    ["no allowlist", undefined, ["-100group"]],
  ])("activates a group by the secret phrase on a channel with %s, persisting it, and the owner DM still gets through", async (_label, before, after) => {
    useRealAdmission();
    const configPath = join(agentEnv.tmpDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      channels: { telegram: { token: "test", ...(before ? { allowlist: before } : {}) } },
    }));

    resetConfig({
      channelAllowlists: before ? { telegram: before } : {},
      groupSecret: "tomo-secret-123",
      identities: [ownerIdentity("alex", { telegram: "12345" })],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    // Before activation the group is refused.
    mockSdk.responseFn = () => "group reply";
    await tg.simulateMessage(makeMsg({ chatId: "-100group", text: "@tomo hi", isGroup: true, isMentioned: true, senderName: "Alice" }));
    await drainQueue(agent);
    expect(tg.sent).toHaveLength(0);

    await tg.simulateMessage(makeMsg({
      chatId: "-100group",
      text: "tomo-secret-123",
      isGroup: true,
      isMentioned: false,
      senderName: "Alice",
    }));
    await drainQueue(agent);

    expect(tg.sent.map((m) => [m.chatId, m.text])).toEqual([["-100group", "Tomo activated in this group."]]);
    const cfg = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(cfg.channels.telegram.allowlist).toEqual(after);
    expect(tg.admissionPredicate?.("-100group")).toBe(true);

    // The owner's DM still gets through; a stranger still does not.
    mockSdk.responseFn = () => "Hi there!";
    await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "Hello" }));
    await tg.simulateMessage(makeMsg({ chatId: "99999", senderId: "99999", text: "Hello" }));
    await drainQueue(agent);
    expect(tg.delivered.some(m => m.chatId === "12345")).toBe(true);
    expect(tg.delivered.some(m => m.chatId === "99999")).toBe(false);

    await agent.stop();
  });

  it("renames a group chat and updates the session catalog title", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    mockSdk.responseFn = () => "Group reply!";

    await tg.simulateMessage(makeMsg({
      chatId: "-100123",
      text: "@tomo hi",
      isGroup: true,
      isMentioned: true,
      senderName: "Alice",
      chatTitle: "Old Title",
    }));
    await drainQueue(agent);

    const result = await agent.toolPorts.send.renameGroupChat("telegram:-100123", "New Title");

    expect(result.ok).toBe(true);
    expect(tg.renamed).toEqual([{ chatId: "-100123", title: "New Title" }]);
    // Participants persist via the metadata stub even before an SDK session id
    // is captured for the group.
    expect(agent.toolPorts.send.listSessionCatalog().groups).toContainEqual({
      key: "telegram:-100123",
      title: "New Title",
      participants: ["Alice"],
    });

    await agent.stop();
  });

  it("rejects group rename for non-group targets", async () => {
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "Hello" }));
    await drainQueue(agent);

    const result = await agent.toolPorts.send.renameGroupChat("telegram:12345", "Nope");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not a group/i);
    expect(tg.renamed).toHaveLength(0);

    await agent.stop();
  });
});

describe("identity multi-channel routing", () => {
  it("unifies sessions under dm: key", async () => {
    resetConfig({
      identities: [
        { name: "shuai", channels: { telegram: "12345", imessage: "+15551234567" }, replyPolicy: "last-active" },
      ],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    const im = new MockChannel("imessage");
    agent.addChannel(tg);
    agent.addChannel(im);

    let n = 0;
    mockSdk.responseFn = () => `reply-${++n}`;

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "From Telegram" }));
    await drainQueue(agent);

    // iMessage message — same identity, last-active should route here
    await im.simulateMessage(makeMsg({ chatId: "+15551234567", text: "From iMessage" }));
    await drainQueue(agent);

    expect(tg.delivered.map((m) => [m.chatId, m.text])).toEqual([["12345", "reply-1"]]);
    expect(im.delivered.map((m) => [m.chatId, m.text])).toEqual([["+15551234567", "reply-2"]]);
    // Both channels' messages ran in the one owner session.
    expect(mockSdk.promptsBySession.map((p) => p.sessionKey)).toEqual(["dm:shuai", "dm:shuai"]);

    await agent.stop();
  });

  it("ignores a legacy fixed replyPolicy: the reply goes to the channel the owner wrote from", async () => {
    resetConfig({
      identities: [
        { name: "shuai", channels: { telegram: "12345", imessage: "+15551234567" }, replyPolicy: "telegram" },
      ],
    });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    const im = new MockChannel("imessage");
    agent.addChannel(tg);
    agent.addChannel(im);

    mockSdk.responseFn = () => "Last-active reply";

    await im.simulateMessage(makeMsg({ chatId: "+15551234567", text: "Hello" }));
    await drainQueue(agent);

    expect(im.delivered.map((m) => m.chatId)).toEqual(["+15551234567"]);
    expect(tg.delivered).toHaveLength(0);

    await agent.stop();
  });
});
