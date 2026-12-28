import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent, MockChannel, SessionStore, agentInternals, drainQueue, expectNoChangeFor, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor,
} from "./helpers/agent-harness.js";
import { CONTINUITY_DELIVERY_NOTE } from "../src/continuity-defaults.js";
import { parseGroupPolicies } from "../src/config-group-policies.js";
import { buildTomoInternalTools } from "../src/mcp/internal-server.js";
import { groupStrictDelivery } from "../src/permissions/group-policy.js";
import { groupPolicyProblems, PLACES_AS_TYPED } from "../src/permissions/policy-config.js";
import { canonicalPolicy } from "../src/permissions/policy-levels.js";
import type { RuntimeTool } from "../src/runtime/types.js";
import { noteDirectSend } from "../src/agent/send-attempts.js";
import { watchStrictTurn } from "../src/agent/strict-delivery.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { watchBus } from "../src/watch/bus.js";
import { renderSessionSection } from "../src/workspace/system-prompt-blocks.js";

installAgentTestHooks();

/**
 * Strict delivery (`groupPolicies[key].strictDelivery`): the group's own
 * session speaks in its chat only through `send_message`. What the model
 * writes as reply text, between tool calls or at the end, is never posted;
 * a reply written and never sent gets one reminder turn, then a private
 * notice to the owner, and is never posted by the harness.
 */

const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100777";
const GROUP = `telegram:${GROUP_CHAT}`;
const READ = { type: "tool_use" as const, name: "Read", input: { file_path: "/tmp/a" } };

async function boot(opts: { strict?: boolean; passive?: boolean } = {}): Promise<{ agent: Agent; tg: MockChannel }> {
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    groupPolicies: opts.strict === false ? {} : { [GROUP]: { strictDelivery: true } },
    ...(opts.passive ? { passiveGroups: { telegram: [GROUP_CHAT] } } : {}),
    tomoHome: mockConfig.tomoHome,
  });
  const tg = new MockChannel("telegram");
  const agent = new Agent();
  agent.addChannel(tg);
  await agent.start();
  return { agent, tg };
}

const groupMsg = (text: string, over: Parameters<typeof makeMsg>[0] = {}) =>
  makeMsg({ chatId: GROUP_CHAT, text, isGroup: true, isMentioned: true, senderName: "Robin", chatTitle: "Book Club", ...over });
const toGroup = (tg: MockChannel) => tg.delivered.filter((d) => d.chatId === GROUP_CHAT).map((d) => d.text);
const toOwner = (tg: MockChannel) => tg.delivered.filter((d) => d.chatId === OWNER_CHAT).map((d) => d.text);
const prompts = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key);
const isNudge = (text: string) => text.includes('<tomo-event type="strict-delivery" name="unsent"');

/** One of Tomo's own tools as `key`'s session gets it, with its real handler. */
function tool(agent: Agent, name: string, key: string): RuntimeTool {
  const found = buildTomoInternalTools(agent.toolPorts, key).find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} tool`);
  return found;
}
/** `send_message` as the model calls it with `mode` left out: the schema fills in `delegate`. */
async function sendTool(agent: Agent, key: string, args: { target: string; message: string; reply_to?: string }): Promise<string> {
  const result = await tool(agent, "send_message", key).handler({ mode: "delegate", ...args }, {}) as { content: Array<{ text: string }> };
  return result.content[0]!.text;
}
const transcript = (key: string) => new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir).get(key).messages;

describe("strict delivery is off unless the group's policy turns it on", () => {
  it("a group with no setting: every block is delivered as it closes, and the prompt says nothing of it", async () => {
    const { agent, tg } = await boot({ strict: false });
    mockSdk.responseFn = () => ["Looking that up.", READ, "It is 42."];
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);

    expect(toGroup(tg)).toEqual(["Looking that up.", "It is 42."]);
    expect(prompts(GROUP)).toHaveLength(1);
    expect(prompts(GROUP)[0]!.text).not.toContain("strict-delivery");
    expect(prompts(GROUP)[0]!.systemPrompt).not.toContain("Strict delivery");
    expect(groupStrictDelivery(GROUP, mockConfig)).toBe(false);
    await agent.stop();
  });

  it("the owner's DM is not touched by a group's setting", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = () => ["One moment.", READ, "Done."];
    await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "hi" }));
    await drainQueue(agent);

    expect(toOwner(tg)).toEqual(["One moment.", "Done."]);
    expect(prompts("dm:alex")[0]!.text).not.toContain("strict-delivery");
    await agent.stop();
  });

  it("another group is not touched either", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = () => "Hello there.";
    await tg.simulateMessage(groupMsg("hi", { chatId: "-100888" }));
    await drainQueue(agent);

    expect(tg.delivered.map((d) => [d.chatId, d.text])).toEqual([["-100888", "Hello there."]]);
    await agent.stop();
  });
});

describe("strict delivery on", () => {
  it("delivers no reply text: not between tool calls, not the final block", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = (text) => (isNudge(text) ? "NO_REPLY" : ["Let me look at the files first.", READ, "The answer is 42."]);
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);
    await waitFor(() => expect(prompts(GROUP)).toHaveLength(2));
    await drainQueue(agent);

    expect(tg.delivered).toEqual([]);
    // What it wrote is on record as never sent, so no history reads it as said.
    expect(transcript(GROUP).filter((m) => m.role === "assistant").map((m) => m.content))
      .toEqual(["[not delivered] Let me look at the files first.\nThe answer is 42."]);
    await agent.stop();
  });

  it("records notes a turn ended on NO_REPLY after as not delivered too; a bare NO_REPLY as it is", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = (text) => (text.includes("second") ? "NO_REPLY" : ["Checking the thread first.", READ, "NO_REPLY"]);
    await tg.simulateMessage(groupMsg("first"));
    await drainQueue(agent);
    await tg.simulateMessage(groupMsg("second"));
    await drainQueue(agent);

    expect(transcript(GROUP).filter((m) => m.role === "assistant").map((m) => m.content))
      .toEqual(["[not delivered] Checking the thread first.", "NO_REPLY"]);
    expect(tg.delivered).toEqual([]);
    await agent.stop();
  });

  it("tells the model on every turn and in the group's prompt section", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    await tg.simulateMessage(groupMsg("first"));
    await drainQueue(agent);
    await tg.simulateMessage(groupMsg("second"));
    await drainQueue(agent);

    const turns = prompts(GROUP);
    expect(turns).toHaveLength(2);
    for (const turn of turns) {
      expect(turn.text).toContain('<tomo-event type="strict-delivery" name="reminder"');
      expect(turn.text).toContain(`call send_message with mode "direct" and target "${GROUP}"`);
    }
    const section = renderSessionSection({ sessionKey: GROUP, group: { isPassive: false, strictDelivery: true } });
    expect(section).toContain("**Strict delivery is on.**");
    expect(section).toContain(`send_message with mode \`direct\` and target \`${GROUP}\``);
    expect(renderSessionSection({ sessionKey: GROUP, group: { isPassive: false } })).not.toContain("Strict delivery");
    expect(tg.delivered).toEqual([]);
    await agent.stop();
  });

  it("send_message to the group's own chat is sent as written when mode is left out, and the turn asks for nothing more", async () => {
    const { agent, tg } = await boot();
    let result = "";
    mockSdk.responseFn = async () => {
      result = await sendTool(agent, GROUP, { target: GROUP, message: "It is 42." });
      return "Sent.";
    };
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);

    expect(result).toBe("OK (direct).");
    expect(toGroup(tg)).toEqual(["It is 42."]);
    // No delegate turn was queued on the group, and a turn that spoke gets no reminder.
    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(1));
    expect(toOwner(tg)).toEqual([]);
    await agent.stop();
  });

  it("reply_to threads such a send, and a MEDIA: line attaches a file", async () => {
    const { agent, tg } = await boot();
    Object.assign(tg, { recentMessages: () => [{ id: "77", text: "what is it?", timestamp: 1, fromMe: false }] });
    mkdirSync(mockConfig.workspaceDir, { recursive: true });
    const picture = join(mockConfig.workspaceDir, "chart.png");
    writeFileSync(picture, "png");
    const results: string[] = [];
    mockSdk.responseFn = async () => {
      results.push(await sendTool(agent, GROUP, { target: GROUP, message: "Here.", reply_to: "what is" }));
      results.push(await sendTool(agent, GROUP, { target: GROUP, message: `The chart.\nMEDIA:${picture}` }));
      return "NO_REPLY";
    };
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);

    expect(results).toEqual(["OK (direct).", "OK (direct)."]);
    expect(tg.sent.map((m) => ({ text: m.text, replyTo: m.replyTo, photo: m.photo }))).toEqual([
      { text: "Here.", replyTo: "77", photo: undefined },
      { text: "The chart.", replyTo: undefined, photo: undefined },
      { text: "", replyTo: undefined, photo: picture },
    ]);
    await agent.stop();
  });

  it("a send elsewhere keeps the mode it was given: only the group's own chat is forced direct", async () => {
    const { agent, tg } = await boot({ strict: false });
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="delegate"')) return "Composed here.";
      expect(await sendTool(agent, GROUP, { target: GROUP, message: "say hello" })).toBe("OK (delegate).");
      return "Asked.";
    };
    await tg.simulateMessage(groupMsg("hello?"));
    await drainQueue(agent);
    await waitFor(() => expect(prompts(GROUP).some((p) => p.text.includes('type="delegate"'))).toBe(true));
    await drainQueue(agent);

    expect(toGroup(tg)).toEqual(["Asked.", "Composed here."]);
    await agent.stop();
  });

  it("a scheduled job and a delegate on the group's session are silent too, and are told to use send_message", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = () => "Good morning, everyone.";
    await agent.handleCronMessage(formatTomoEvent("cron", "Post the morning greeting.", { name: "greeting" }), GROUP, { jobName: "greeting" });

    expect(tg.delivered).toEqual([]);
    const turn = prompts(GROUP).at(-1)!.text;
    expect(turn).toContain(`${CONTINUITY_DELIVERY_NOTE}\n</tomo-event>`);
    // Not a message's turn: nobody is waiting, so it is not asked again.
    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(1));
    await agent.stop();
  });
});

describe("a reply written and never sent", () => {
  it("is asked for once, then the owner is told in private, and the text is never posted", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = () => "The answer is 42.";
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    await drainQueue(agent);

    const turns = prompts(GROUP).map((p) => p.text);
    expect(turns).toHaveLength(2);
    expect(isNudge(turns[0]!)).toBe(false);
    expect(isNudge(turns[1]!)).toBe(true);
    expect(turns[1]).toContain("reply NO_REPLY");
    // Nothing was sent in that turn, and the follow-up says so.
    expect(turns[1]).toContain("no send_message of yours reached the group during the turn");
    expect(turns[1]).not.toContain("did arrive");
    expect(turns[1]).toContain(CONTINUITY_DELIVERY_NOTE);
    // Once: the reminder's own unsent text starts no third turn.
    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(2));

    expect(toGroup(tg)).toEqual([]);
    expect(toOwner(tg)).toHaveLength(1);
    expect(toOwner(tg)[0]).toContain("Book Club");
    expect(toOwner(tg)[0]).toContain("did not send it");
    expect(toOwner(tg)[0]).not.toContain("42");
    await agent.stop();
  });

  it("is sent by the reminder turn when the model then calls send_message: no notice", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = async (text) => {
      if (!isNudge(text)) return "The answer is 42.";
      await sendTool(agent, GROUP, { target: GROUP, message: "The answer is 42." });
      return "Sent it now.";
    };
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);
    await waitFor(() => expect(toGroup(tg)).toEqual(["The answer is 42."]));
    await drainQueue(agent);

    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(2));
    expect(toOwner(tg)).toEqual([]);
    await agent.stop();
  });

  it("is not asked for when the owner stopped the turn: no reminder turn, no notice", async () => {
    const { agent, tg } = await boot();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mockSdk.responseFn = async () => { await held; return "too late"; };
    await tg.simulateMessage(groupMsg("what is it?"));
    await waitFor(() => expect(prompts(GROUP)).toHaveLength(1));
    // The turn has written text of its own when the Stop comes (the events are read in order).
    mockSdk.queryControllers.at(-1)!.pushEvent({ type: "assistant", message: { content: [{ type: "text", text: "The answer is" }] } });
    await expect(agent.stopTurn(GROUP)).resolves.toBe("stopped");
    release();
    await drainQueue(agent);

    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(1));
    expect(tg.delivered).toEqual([]);
    expect(transcript(GROUP).map((m) => m.content).join("\n")).toContain("The answer is");
    await agent.stop();
  });

  it("is dropped without a notice when the reminder turn answers NO_REPLY", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = (text) => (isNudge(text) ? "NO_REPLY" : "Hmm, nothing to add.");
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);
    await waitFor(() => expect(prompts(GROUP)).toHaveLength(2));
    await drainQueue(agent);

    await expectNoChangeFor(() => expect(tg.delivered).toEqual([]));
    await agent.stop();
  });

  it.each([
    ["NO_REPLY", "NO_REPLY"],
    ["notes ending on NO_REPLY", ["Checking the thread.", READ, "NO_REPLY"]],
  ] as const)("%s starts no reminder", async (_label, response) => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = () => response as string | Array<string | typeof READ>;
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);

    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(1));
    expect(tg.delivered).toEqual([]);
    await agent.stop();
  });

  it("chatter that did not address Tomo starts no reminder", async () => {
    const { agent, tg } = await boot({ passive: true });
    mockSdk.responseFn = () => "Not for me, staying out of it.";
    await tg.simulateMessage(groupMsg("see you all tomorrow", { isMentioned: false }));
    await drainQueue(agent);

    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(1));
    expect(tg.delivered).toEqual([]);
    await agent.stop();
  });

  it("a progress message, then work, then the answer as plain text: the answer is asked for", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = async (text) => {
      if (isNudge(text)) {
        await sendTool(agent, GROUP, { target: GROUP, message: "It is 42." });
        return "NO_REPLY";
      }
      await sendTool(agent, GROUP, { target: GROUP, message: "On it, about five minutes." });
      return [READ, "It is 42."];
    };
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);
    await waitFor(() => expect(toGroup(tg)).toEqual(["On it, about five minutes.", "It is 42."]));
    await drainQueue(agent);

    expect(prompts(GROUP).map((p) => isNudge(p.text))).toEqual([false, true]);
    // The progress message arrived: the follow-up must not read as if it had not, or it is sent twice.
    const followUp = prompts(GROUP)[1]!.text;
    expect(followUp).toContain("that closing text was NOT delivered");
    expect(followUp).toContain("What you sent earlier in that turn with send_message did arrive; do not send it again.");
    expect(followUp).not.toContain("no send_message of yours reached the group");
    expect(followUp).not.toContain("heard nothing");
    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(2));
    expect(toOwner(tg)).toEqual([]);
    await agent.stop();
  });

  it.each([
    ["NO_REPLY", "NO_REPLY"],
    ["a word about the send", "Done, told them."],
  ] as const)("work, then the send as the last act, then %s: nothing more is asked", async (_label, ending) => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = async () => {
      watchBus.publish({ type: "tool.start", sessionKey: GROUP, tool: "Read" });
      watchBus.publish({ type: "tool.start", sessionKey: GROUP, tool: "mcp__tomo-internal__send_message" });
      await sendTool(agent, GROUP, { target: GROUP, message: "It is 42." });
      return ending;
    };
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);

    await expectNoChangeFor(() => expect(prompts(GROUP)).toHaveLength(1));
    expect(toGroup(tg)).toEqual(["It is 42."]);
    await agent.stop();
  });

  it("what counts as left unsaid: nothing sent, or other tool work after the last send into the group", () => {
    const tool = (name: string) => watchBus.publish({ type: "tool.start", sessionKey: GROUP, tool: name });
    const SEND = "mcp__tomo-internal__send_message";
    const run = (steps: Array<"work" | "send" | "send-elsewhere" | "send+work" | "failed-send">): boolean => {
      const watch = watchStrictTurn(GROUP);
      for (const step of steps) {
        if (step === "work") tool("Bash");
        else if (step === "send") { tool(SEND); noteDirectSend(GROUP, GROUP); }
        else if (step === "send-elsewhere") { tool(SEND); noteDirectSend(GROUP, "dm:alex"); }
        else if (step === "failed-send") tool(SEND);
        // Called in one step: both calls start before the send lands.
        else { tool(SEND); tool("Bash"); noteDirectSend(GROUP, GROUP); }
      }
      return watch.stop().leftUnsaid;
    };
    expect(run([])).toBe(true);
    expect(run(["work"])).toBe(true);
    expect(run(["send-elsewhere"])).toBe(true);
    expect(run(["failed-send"])).toBe(true);
    expect(run(["send"])).toBe(false);
    expect(run(["work", "send"])).toBe(false);
    expect(run(["send", "work", "send"])).toBe(false);
    expect(run(["send", "send-elsewhere"])).toBe(false);
    expect(run(["send", "work"])).toBe(true);
    expect(run(["send", "work", "send", "work"])).toBe(true);
    expect(run(["send+work"])).toBe(true);
    // Another session's tools and sends are not this turn's.
    const watch = watchStrictTurn(GROUP);
    noteDirectSend("dm:alex", GROUP);
    expect(watch.stop().leftUnsaid).toBe(true);
    const other = watchStrictTurn(GROUP);
    noteDirectSend(GROUP, GROUP);
    watchBus.publish({ type: "tool.start", sessionKey: "telegram:-100888", tool: "Bash" });
    expect(other.stop().leftUnsaid).toBe(false);
  });

  it("a mention steered into a turn that began as overheard chatter makes it addressed", async () => {
    const { agent, tg } = await boot({ passive: true });
    mockSdk.steerEcho = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = false;
    mockSdk.responseFn = async (text) => {
      if (isNudge(text)) return "NO_REPLY";
      if (text.includes("FIRST")) {
        started = true;
        await gate;
        return "Just chatter.";
      }
      return "It is 42.";
    };
    await tg.simulateMessage(groupMsg("FIRST chatter", { isMentioned: false }));
    await waitFor(() => expect(started).toBe(true));
    await tg.simulateMessage(groupMsg("SECOND: what is it?"));
    const live = () => (agentInternals(agent).liveSessionManager as unknown as { liveSessions: Map<string, { pendingSteers: unknown[] }> }).liveSessions.get(GROUP)!;
    await waitFor(() => expect(live().pendingSteers).toHaveLength(1));
    release();
    await waitFor(() => expect(prompts(GROUP).some((p) => isNudge(p.text))).toBe(true));
    await drainQueue(agent);

    expect(tg.delivered).toEqual([]);
    await agent.stop();
  });

  it("a send to another chat does not count as having answered the group", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = async (text) => {
      if (isNudge(text)) return "NO_REPLY";
      await tool(agent, "send_message", GROUP).handler({ target: "alex", message: "FYI", mode: "direct" }, {});
      return "The answer is 42.";
    };
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);

    await waitFor(() => expect(prompts(GROUP)).toHaveLength(2));
    expect(toGroup(tg)).toEqual([]);
    await agent.stop();
  });
});

describe("what the harness itself says still reaches a strict-delivery group", () => {
  it("a turn's error notice", async () => {
    const { agent, tg } = await boot();
    mockSdk.responseFn = () => [];
    mockSdk.nextResult = { subtype: "success", is_error: true, result: "API Error: 529 overloaded" };
    await tg.simulateMessage(groupMsg("what is it?"));
    await drainQueue(agent);

    expect(toGroup(tg)).toHaveLength(1);
    expect(toGroup(tg)[0]).toContain("[error]");
    await agent.stop();
  });
});

describe("the setting", () => {
  it("is a boolean of the group's policy, kept with any preset", () => {
    expect(parseGroupPolicies({ [GROUP]: { strictDelivery: true } }, {}, PLACES_AS_TYPED)).toEqual({ ok: true, policies: { [GROUP]: { strictDelivery: true } } });
    expect(parseGroupPolicies({ [GROUP]: { strictDelivery: "yes" } }, {}, PLACES_AS_TYPED).ok).toBe(false);
    expect(groupPolicyProblems({ preset: "owner", strictDelivery: true })).toEqual([]);
    expect(groupStrictDelivery(GROUP, { groupPolicies: { [GROUP]: { preset: "owner", strictDelivery: true } } })).toBe(true);
    expect(groupStrictDelivery(GROUP, { groupPolicies: { [GROUP]: { strictDelivery: false } } })).toBe(false);
    expect(groupStrictDelivery(GROUP, { groupPolicies: { "telegram:-100888": { strictDelivery: true } } })).toBe(false);
    expect(groupStrictDelivery("dm:alex", { groupPolicies: { "dm:alex": { strictDelivery: true } } })).toBe(false);
    expect(groupStrictDelivery(GROUP, {})).toBe(false);
  });

  it("survives a save from the Groups page, which rewrites the entry", () => {
    expect(canonicalPolicy({ strictDelivery: true, shell: "sandboxed" })).toEqual({ strictDelivery: true });
    expect(canonicalPolicy({ preset: "owner", strictDelivery: true, model: "sonnet" })).toEqual({ preset: "owner", model: "sonnet", strictDelivery: true });
    expect(canonicalPolicy({ strictDelivery: false })).toEqual({});
  });

  it("is refused with send_message turned off: the group would hear nothing", () => {
    expect(groupPolicyProblems({ strictDelivery: true, tomoTools: { deny: ["send_message"] } }).map((p) => [p.code, p.settings]))
      .toEqual([["strict_delivery_no_send", ["strictDelivery", "tomoTools"]]]);
    const byPreset = groupPolicyProblems({ preset: "qa", strictDelivery: true });
    expect(byPreset.map((p) => p.code)).toEqual(["strict_delivery_no_send"]);
    expect(byPreset[0]!.message).toContain('by preset "qa"');
    expect(groupPolicyProblems({ strictDelivery: true, tomoTools: { deny: ["task_spawn"] } })).toEqual([]);
    expect(groupPolicyProblems({ preset: "qa", strictDelivery: true, tomoTools: { deny: [] } })).toEqual([]);
  });

  it("refused that way, the group's turn is held to it: it runs with send_message, where a send goes direct", async () => {
    // RUNS the pair the check accepts: strict delivery beside other tools turned off.
    resetConfig({
      identities: [{ name: "alex", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
      groupPolicies: { [GROUP]: { strictDelivery: true, tomoTools: { deny: ["task_spawn"] } } },
      tomoHome: mockConfig.tomoHome,
    });
    const tg = new MockChannel("telegram");
    const agent = new Agent();
    agent.addChannel(tg);
    await agent.start();
    mockSdk.responseFn = async () => {
      await sendTool(agent, GROUP, { target: GROUP, message: "Hello." });
      return "NO_REPLY";
    };
    await tg.simulateMessage(groupMsg("hi"));
    await drainQueue(agent);

    expect(buildTomoInternalTools(agent.toolPorts, GROUP).map((t) => t.name)).not.toContain("task_spawn");
    expect(toGroup(tg)).toEqual(["Hello."]);
    await agent.stop();
  });
});
