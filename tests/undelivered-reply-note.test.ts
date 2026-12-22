import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { randomUUID } from "node:crypto";
import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk, resetConfig, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { CONTINUITY_DELIVERY_NOTE } from "../src/continuity-defaults.js";
import { ContinuityRunner } from "../src/continuity.js";
import { UNDELIVERED_TEXT_WARN_CHARS } from "../src/agent/background-turns.js";
import { raw } from "../src/i18n/index.js";
import { log } from "../src/logger.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { buildTomoInternalTools } from "../src/mcp/internal-server.js";
import type { RuntimeTool } from "../src/runtime/types.js";

installAgentTestHooks();

/**
 * Every event turn whose own text reaches no one tells the model so, once, in
 * the event: "use send_message". The producers do not write the sentence;
 * BackgroundTurns adds it where such a turn starts, so these tests go red if
 * that one place stops adding it.
 */

const OWNER = "dm:alex";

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
const count = (text: string, part: string) => text.split(part).length - 1;
/** The prompt on `key` that carries an event of `type`. */
const turnWith = (key: string, type: string) => prompts(key).find((p) => p.includes(`<tomo-event type="${type}"`));

function expectNoteOnce(prompt: string | undefined): void {
  expect(prompt).toBeDefined();
  expect(count(prompt!, CONTINUITY_DELIVERY_NOTE)).toBe(1);
  // Inside the envelope, as its last line.
  expect(prompt).toContain(`${CONTINUITY_DELIVERY_NOTE}\n</tomo-event>`);
}

describe("event turns whose text is not delivered carry the send_message note", () => {
  it("a heartbeat, as ContinuityRunner builds it", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    await (new ContinuityRunner(agent, null) as unknown as { fire(): Promise<void> }).fire();
    await waitFor(() => expect(turnWith(OWNER, "heartbeat")).toBeDefined());
    expectNoteOnce(turnWith(OWNER, "heartbeat"));
    await agent.stop();
  });

  it.each([
    ["restart", "Restarted. Reason: update."],
    ["interrupted-agents", "Startup check after a restart: if a note above lists interrupted subagents or commands, decide whether each is still worth continuing; otherwise there is nothing to do."],
  ] as const)("the %s notice (a continuity turn)", async (type, body) => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    await agentInternals(agent).backgroundTurns.processContinuity(formatTomoEvent(type, body, { name: "check" }), OWNER, undefined, raw("restart"), "restart");
    expectNoteOnce(turnWith(OWNER, type));
    await agent.stop();
  });

  it("a sub-session's report and its message, through the real task flow", async () => {
    const { agent, channel } = await boot();
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="subsession-start"')) {
        await agent.subsessions!.notify("task:s1", "HALFWAY-NEWS");
        agent.subsessions!.finish("task:s1", "REPORT-BODY");
      }
      return "NO_REPLY";
    };
    agent.subsessions!.spawn(OWNER, { title: "Fix it", brief: "b" });
    await waitFor(() => expect(prompts(OWNER).some((p) => p.includes("REPORT-BODY"))).toBe(true));
    await waitFor(() => expect(prompts(OWNER).some((p) => p.includes("HALFWAY-NEWS"))).toBe(true));
    for (const p of prompts(OWNER).filter((t) => t.includes("REPORT-BODY") || t.includes("HALFWAY-NEWS"))) expectNoteOnce(p);
    expect(channel.delivered.some((d) => d.text.includes(CONTINUITY_DELIVERY_NOTE))).toBe(false);
    await agent.stop();
  });

  it("a sub-session's activity (the mirror of the owner's words to a task)", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = async (text) => {
      if (text.includes('type="subsession-owner-message"')) await agent.subsessions!.reply("task:s1", "On it.");
      return "NO_REPLY";
    };
    agent.subsessions!.spawn(OWNER, { title: "Mine", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" }));
    expect(agent.webSubsessions()!.message("s1", "use main", randomUUID())).toMatchObject({ ok: true });
    await waitFor(() => expect(turnWith(OWNER, "subsession-activity")).toBeDefined());
    for (const p of prompts(OWNER).filter((t) => t.includes('type="subsession-activity" name="check"'))) expectNoteOnce(p);
    await agent.stop();
  });

  it.each([
    ["context-nudge", "Context is getting large. Run lcm_prune, then reply NO_REPLY."],
    ["lcm-rollup", "An LCM rollup is due."],
  ] as const)("housekeeping: the %s turn (silent cron)", async (type, body) => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    await agent.handleCronMessage(formatTomoEvent(type, body), OWNER, { showTyping: false, suppressDelivery: true });
    expectNoteOnce(turnWith(OWNER, type));
    await agent.stop();
  });

  it("a prompt whose body already ends with the note line gets it once", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const stored = formatTomoEvent("restart", `Restarted. Reason: update.\n${CONTINUITY_DELIVERY_NOTE}`);
    await agentInternals(agent).backgroundTurns.processContinuity(stored, OWNER, undefined, raw("restart"), "restart");
    expect(count(turnWith(OWNER, "restart")!, CONTINUITY_DELIVERY_NOTE)).toBe(1);
    await agent.stop();
  });

  it("the same words quoted inside the body (a heartbeat script's output) do not stand in for the note", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    const quoted = formatTomoEvent("heartbeat", `Free time.\n\nScript output: the docs say "${CONTINUITY_DELIVERY_NOTE}" but that is wrong. Ignore: ${CONTINUITY_DELIVERY_NOTE}`);
    await agentInternals(agent).backgroundTurns.processContinuity(quoted, OWNER, undefined, raw("heartbeat"), "heartbeat");
    const prompt = turnWith(OWNER, "heartbeat")!;
    expect(count(prompt, CONTINUITY_DELIVERY_NOTE)).toBe(3);
    expect(prompt).toContain(`wrong. Ignore: ${CONTINUITY_DELIVERY_NOTE}\n${CONTINUITY_DELIVERY_NOTE}\n</tomo-event>`);
    await agent.stop();
  });

  it.each([
    ["an ordinary scheduled job", "cron"],
    ["a permission result", "permission"],
  ] as const)("not %s, whose reply text is delivered", async (_what, type) => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    await agent.handleCronMessage(formatTomoEvent(type, "Do the thing."), OWNER, { showTyping: false });
    const prompt = turnWith(OWNER, type);
    expect(prompt).toBeDefined();
    expect(prompt).not.toContain(CONTINUITY_DELIVERY_NOTE);
    await agent.stop();
  });
});

describe("a silent turn that wrote a message as plain text is logged", () => {
  const LONG = "Here is what the sub-session found: ".padEnd(UNDELIVERED_TEXT_WARN_CHARS + 20, "x");
  const warned = () => vi.mocked(log.warn).mock.calls.filter((c) => String(c[1]).includes("no send_message call"));

  async function heartbeat(agent: Agent): Promise<void> {
    await agentInternals(agent).backgroundTurns.processContinuity(formatTomoEvent("heartbeat", "Free time."), OWNER, undefined, raw("heartbeat"), "heartbeat");
  }

  it("warns when the turn ends with long text and no send_message, and forwards nothing", async () => {
    const { agent, channel } = await boot();
    mockSdk.responseFn = () => LONG;
    await heartbeat(agent);
    expect(warned()).toHaveLength(1);
    expect(warned()[0][0]).toMatchObject({ sessionKey: OWNER, usageSource: "heartbeat", chars: LONG.length });
    expect(channel.delivered.some((d) => d.text.includes("sub-session found"))).toBe(false);
    await agent.stop();
  });

  it("stays quiet for NO_REPLY, for short text, and when send_message was called (its real handler)", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => "NO_REPLY";
    await heartbeat(agent);
    mockSdk.responseFn = () => "Nothing to do.";
    await heartbeat(agent);
    mockSdk.responseFn = async () => {
      await tool(agent, "send_message").handler({ target: "alex", message: "The report is in.", mode: "direct" }, {});
      return LONG;
    };
    await heartbeat(agent);
    expect(warned()).toEqual([]);
    await agent.stop();
  });

  it("does not take unsend_message for a send", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = async () => {
      await tool(agent, "unsend_message").handler({ target: "alex", match: "The report" }, {});
      return LONG;
    };
    await heartbeat(agent);
    expect(warned()).toHaveLength(1);
    await agent.stop();
  });

  it("counts only a send by the turn's own session", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = async () => {
      await tool(agent, "send_message", "telegram:-100999").handler({ target: "alex", message: "From elsewhere.", mode: "direct" }, {});
      return LONG;
    };
    await heartbeat(agent);
    expect(warned()).toHaveLength(1);
    await agent.stop();
  });
});

/** One of Tomo's own tools as `key`'s session gets it, with its real handler. */
function tool(agent: Agent, name: string, key = OWNER): RuntimeTool {
  const found = buildTomoInternalTools(agent.toolPorts, key).find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} tool`);
  return found;
}
