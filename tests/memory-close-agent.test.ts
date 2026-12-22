import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
const due = vi.hoisted(() => ({ list: [] as Array<{ level: "daily"; period: string; childCount: number }> }));
vi.mock("../src/lcm/blocks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lcm/blocks.js")>()),
  findDuePromotions: () => due.list,
}));

import { Agent, MockChannel, agentEnv, drainQueue, installAgentTestHooks, makeMsg, mockSdk, peekPendingNotes, resetConfig, agentInternals } from "./helpers/agent-harness.js";
import { SHARED_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { MEMORY_CHECK_TOOL_REFUSAL } from "../src/mcp/memory-check-tools.js";
import { configuredUrgentNotifier, urgentNoteText } from "../src/memory/close.js";
import { insertMemoryChecks } from "../src/memory/checks.js";
import { sharedTomoDb } from "../src/db/index.js";
import { config } from "../src/config.js";
import { log } from "../src/logger.js";
import { RollupRunner } from "../src/lcm/runner.js";
import { NudgeCooldownStore } from "../src/lcm/nudge-cooldown-store.js";
import { watchBus } from "../src/watch/bus.js";
import { ActivityLog } from "../src/metrics/activity-log.js";

installAgentTestHooks();

// Stage 3 of the memory loop on a real Agent: the gate of memory_check_list
// and memory_check_resolve turn by turn, the daemon's urgent note (the
// start.ts wiring: configuredUrgentNotifier) held for the owner's own turn
// on the full prompt, and no finding text in a note, the pending_notes table
// or the log line processCronMessage writes for every nudge.
const OWNER = "dm:shuai";
const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100270";
const SECRET = { reason: "PRIVATE-REASON", lines: "- PRIVATE-LINE", evidence: "PRIVATE-EVIDENCE", path: "private-file.md" };

type AgentInstance = InstanceType<typeof Agent>;
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };
interface Internals {
  router: { summonGroup(channel: string, chatId: string): void; dismissGroup(channel: string, chatId: string): boolean };
  liveSessionManager: { hasSharedPrompt(key: string): boolean | undefined };
}
const internals = (agent: AgentInstance) => agentInternals(agent) as unknown as Internals;

const ownerMsg = (text: string) => makeMsg({ chatId: OWNER_CHAT, text });
const groupMsg = (text: string) => makeMsg({ chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Alice", chatTitle: "Book club", text });

const running = new Set<AgentInstance>();
afterEach(async () => {
  for (const agent of [...running]) await agent.stop();
  running.clear();
});

/** The prompts of the model turns that contain `match`, with whether they ran on the shared prompt. */
function turns(match: string): Array<{ text: string; shared: boolean }> {
  return mockSdk.promptsBySession.filter((p) => p.text.includes(match)).map((p) => ({ text: p.text, shared: p.systemPrompt.includes(SHARED_PROMPT_MARK) }));
}

/** An agent with act on (or off), an owner DM and a group, and one open finding of each urgency. */
async function setup(act = true): Promise<{ agent: AgentInstance; tg: MockChannel; ids: number[] }> {
  resetConfig({
    identities: [{ name: "shuai", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    memory: { storeGuard: "enforce", verify: { enabled: true, model: "sonnet", act } },
  } as never);
  mkdirSync(join(agentEnv.tmpDir, "data"), { recursive: true });
  const agent = new Agent();
  running.add(agent);
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  const ids = insertMemoryChecks(sharedTomoDb(config.dbPath), null, Date.now(), [
    { writeIds: [], firstWriteAt: Date.now(), path: SECRET.path, lens: "placement", verdict: "fail", reason: SECRET.reason, lines: SECRET.lines, evidence: SECRET.evidence },
    { writeIds: [], firstWriteAt: Date.now(), path: SECRET.path, lens: "evidence", verdict: "fail", reason: SECRET.reason, lines: SECRET.lines },
  ]);
  mockSdk.responseFn = () => "noted";
  await tg.simulateMessage(ownerMsg("seed hello"));
  await drainQueue(agent);
  return { agent, tg, ids };
}

function tool(agent: AgentInstance, key: string, name: string): SdkTool | undefined {
  return (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools.find((t) => t.name === name);
}

/** From inside the turn whose prompt contains `match`: the gate, and what memory_check_list answers. */
async function listDuring(agent: AgentInstance, match: string, trigger: () => Promise<unknown>, during?: () => void): Promise<{ gate: boolean; result: ToolResult }> {
  const list = tool(agent, OWNER, "memory_check_list")!;
  let out: { gate: boolean; result: ToolResult } | undefined;
  mockSdk.responseFn = async (text) => {
    if (!text.includes(match)) return "ok";
    during?.();
    out = { gate: agent.toolPorts.ownerFullPromptTurn(OWNER), result: await list.handler({}, {}) };
    return "NO_REPLY";
  };
  await trigger();
  await drainQueue(agent);
  if (!out) throw new Error(`no turn matched ${match}`);
  return out;
}

function expectNoFindingText(text: string): void {
  for (const s of Object.values(SECRET)) expect(text).not.toContain(s);
}

const timesListed = (id: number) => Number(sharedTomoDb(config.dbPath).get<{ n: number }>("SELECT times_listed AS n FROM memory_checks WHERE id = ?", id)!.n);

describe("the gate of memory_check_list and memory_check_resolve, turn by turn", () => {
  it("open on the owner's own message on the full prompt: the findings, counted once", async () => {
    const { agent, tg, ids } = await setup();
    const { gate, result } = await listDuring(agent, "OWNER-ASK", () => tg.simulateMessage(ownerMsg("OWNER-ASK")));
    expect(gate).toBe(true);
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain(`Finding #${ids[0]}: placement fail, file ${SECRET.path}`);
    expect(result.content[0].text.indexOf(`Finding #${ids[0]}:`)).toBeLessThan(result.content[0].text.indexOf(`Finding #${ids[1]}:`));
    expect(timesListed(ids[0])).toBe(1);
  });

  it("refused on a summoned group's turn on the owner's session", async () => {
    const { agent, tg, ids } = await setup();
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    const { gate, result } = await listDuring(agent, "GROUP-ASK", () => tg.simulateMessage(groupMsg("@tomo GROUP-ASK")));
    expect(gate).toBe(false);
    expect(result).toEqual({ content: [{ type: "text", text: MEMORY_CHECK_TOOL_REFUSAL }], isError: true });
    expect(timesListed(ids[0])).toBe(0);
  });

  it("refused on the owner's own turn while a group is summoned in (the shared prompt)", async () => {
    const { agent, tg } = await setup();
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    const { gate, result } = await listDuring(agent, "OWNER-SUMMONED", () => tg.simulateMessage(ownerMsg("OWNER-SUMMONED")));
    expect(gate).toBe(false);
    expect(result.content[0].text).toBe(MEMORY_CHECK_TOOL_REFUSAL);
  });

  it("refused on the owner's turn on a session still on the shared variant after the summon ended (or whose variant is unknown)", async () => {
    const { agent, tg } = await setup();
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    await tg.simulateMessage(ownerMsg("DURING"));
    await drainQueue(agent);
    internals(agent).router.dismissGroup("telegram", GROUP_CHAT);
    const live = internals(agent).liveSessionManager;
    const shared = await listDuring(agent, "AFTER-SUMMON", () => tg.simulateMessage(ownerMsg("AFTER-SUMMON")), () => { vi.spyOn(live, "hasSharedPrompt").mockReturnValue(true); });
    expect(shared.gate).toBe(false);
    expect(shared.result.content[0].text).toBe(MEMORY_CHECK_TOOL_REFUSAL);
    vi.mocked(live.hasSharedPrompt).mockReturnValue(undefined);
    const unknown = await listDuring(agent, "UNKNOWN-VARIANT", () => tg.simulateMessage(ownerMsg("UNKNOWN-VARIANT")));
    expect(unknown.gate).toBe(false);
    expect(unknown.result.content[0].text).toBe(MEMORY_CHECK_TOOL_REFUSAL);
    vi.mocked(live.hasSharedPrompt).mockRestore();
  });

  it("a task's session has neither tool, and the agent refuses it too; resolve refuses before any lookup", async () => {
    const { agent, tg, ids } = await setup();
    expect(tool(agent, "task:s1", "memory_check_list")).toBeUndefined();
    expect(tool(agent, "task:s1", "memory_check_resolve")).toBeUndefined();
    expect(agent.toolPorts.ownerFullPromptTurn("task:s1")).toBe(false);
    expect(agent.toolPorts.ownerFullPromptTurn(`telegram:${GROUP_CHAT}`)).toBe(false);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    const resolve = tool(agent, OWNER, "memory_check_resolve")!;
    let answers: string[] = [];
    mockSdk.responseFn = async (text) => {
      if (!text.includes("GROUP-RESOLVE")) return "ok";
      answers = [
        (await resolve.handler({ id: ids[0], outcome: "dismissed", note: "x" }, {})).content[0].text,
        (await resolve.handler({ id: 424242, outcome: "dismissed", note: "x" }, {})).content[0].text,
      ];
      return "NO_REPLY";
    };
    await tg.simulateMessage(groupMsg("@tomo GROUP-RESOLVE"));
    await drainQueue(agent);
    expect(answers).toEqual([MEMORY_CHECK_TOOL_REFUSAL, MEMORY_CHECK_TOOL_REFUSAL]);
  });

  it("with act off, the owner's DM has neither tool", async () => {
    const { agent } = await setup(false);
    expect(tool(agent, OWNER, "memory_check_list")).toBeUndefined();
    expect(tool(agent, OWNER, "memory_check_resolve")).toBeUndefined();
  });
});

describe("the urgent note, as the daemon wires it (configuredUrgentNotifier)", () => {
  function pendingRows(): string {
    return JSON.stringify(sharedTomoDb(config.dbPath).all("SELECT * FROM pending_notes"));
  }

  it("queues ONE fixed-text note, marks the finding, holds it through a summon and the reload turn, and delivers it on the owner's full-prompt turn", async () => {
    const { agent, tg, ids } = await setup();
    const notify = configuredUrgentNotifier(agent);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    expect(notify()).toBe(true);
    expect(notify()).toBe(false);
    const notes = peekPendingNotes(agent, OWNER).filter((n) => n.includes('type="memory-check"'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(urgentNoteText(1));
    expect(notes[0]).toMatch(/audience="owner" prompt="full">/);
    expectNoFindingText(notes[0]);
    expect(pendingRows()).toContain("call memory_check_list now");
    expectNoFindingText(pendingRows());
    expect(sharedTomoDb(config.dbPath).get<{ n: number | null }>("SELECT notified_at AS n FROM memory_checks WHERE id = ?", ids[0])!.n).not.toBeNull();

    await tg.simulateMessage(groupMsg("@tomo GROUP-ASK"));
    await drainQueue(agent);
    await tg.simulateMessage(ownerMsg("OWNER-DURING-SUMMON"));
    await drainQueue(agent);
    expect(turns("OWNER-DURING-SUMMON")).toEqual([expect.objectContaining({ shared: true })]);
    expect(turns("call memory_check_list now")).toEqual([]);

    internals(agent).router.dismissGroup("telegram", GROUP_CHAT);
    // The first turn after the summon finds the session still on the shared
    // prompt when its notes are taken (it is reloaded after): still held.
    await tg.simulateMessage(ownerMsg("OWNER-RELOAD"));
    await drainQueue(agent);
    expect(turns("call memory_check_list now")).toEqual([]);
    await tg.simulateMessage(ownerMsg("OWNER-AFTER"));
    await drainQueue(agent);
    const after = turns("OWNER-AFTER");
    expect(after).toHaveLength(1);
    expect(after[0].shared).toBe(false);
    expect(after[0].text).toContain('<tomo-event type="memory-check" name="urgent"');
    expect(after[0].text).toContain(urgentNoteText(1));
    expectNoFindingText(after[0].text);
    expect(peekPendingNotes(agent, OWNER).some((n) => n.includes('type="memory-check"'))).toBe(false);
    // Nothing new: the next tick queues nothing.
    expect(notify()).toBe(false);
  });

  it("with act off it reads and queues nothing", async () => {
    const { agent } = await setup(false);
    expect(configuredUrgentNotifier(agent)()).toBe(false);
    expect(peekPendingNotes(agent, OWNER).some((n) => n.includes('type="memory-check"'))).toBe(false);
  });

  it("goes nowhere without an owner", () => {
    resetConfig({ identities: [] });
    const agent = new Agent();
    running.add(agent);
    expect(agent.queueMemoryCheckNoteWith(urgentNoteText(1), () => {})).toBe(false);
    expect(agent.hasQueuedMemoryCheckNote()).toBe(false);
  });
});

describe("the daily nudge through the real agent", () => {
  it("processCronMessage logs the nudge, and the log holds the count sentence and no finding text", async () => {
    const { agent } = await setup();
    vi.mocked(log.info).mockClear();
    due.list = [{ level: "daily", period: "2026-12-13", childCount: 4 }];
    const recorder = { begin: () => 1, finish: () => true, skipped: () => undefined, lastRunId: () => 0, closeInterrupted: () => 0 };
    const memoryDir = join(agentEnv.tmpDir, "workspace", "memory");
    mkdirSync(memoryDir, { recursive: true });
    const runner = new RollupRunner(agent, new NudgeCooldownStore(null), { memoryDir: () => memoryDir }, recorder as never);
    mockSdk.responseFn = () => "NO_REPLY";
    // The runner skips outside 07:00–22:00 local time: pin noon of today, the
    // clock only (timers stay real for the queue).
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(noon);
    try {
      await (runner as unknown as { checkAll(): Promise<void> }).checkAll();
      await drainQueue(agent);
    } finally {
      vi.useRealTimers();
      due.list = [];
    }
    const nudge = turns("the memory pass for 2026-12-13");
    expect(nudge).toHaveLength(1);
    expect(nudge[0].text).toContain("the nightly memory check has 2 open findings: call memory_check_list and settle each before the rollup.");
    const logged = JSON.stringify([...vi.mocked(log.info).mock.calls, ...vi.mocked(log.warn).mock.calls]);
    expect(logged).toContain("call memory_check_list and settle each before the rollup");
    expectNoFindingText(logged);
    expectNoFindingText(nudge[0].text);
  });
});

describe("the urgent note's coverage, on the real notes queue", () => {
  it("a note already taken by a turn does not cover a finding recorded after: a second note is queued for it", async () => {
    const { agent, tg } = await setup();
    const notify = configuredUrgentNotifier(agent);
    expect(notify()).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = false;
    let during: boolean | undefined;
    let laterId = 0;
    mockSdk.responseFn = async (text) => {
      if (!text.includes("HOLD")) return "ok";
      started = true;
      // The first note is in flight now; a new urgent finding comes in.
      laterId = insertMemoryChecks(sharedTomoDb(config.dbPath), null, Date.now(), [{ writeIds: [], firstWriteAt: Date.now(), path: "x.md", lens: "placement", verdict: "fail", reason: "r" }])[0];
      during = notify();
      await gate;
      return "ok";
    };
    await tg.simulateMessage(ownerMsg("HOLD"));
    await vi.waitFor(() => expect(started).toBe(true));
    release();
    await drainQueue(agent);
    expect(turns("HOLD")[0].text).toContain(urgentNoteText(1));
    expect(during).toBe(true);
    expect(sharedTomoDb(config.dbPath).get<{ n: number | null }>("SELECT notified_at AS n FROM memory_checks WHERE id = ?", laterId)!.n).not.toBeNull();
    expect(peekPendingNotes(agent, OWNER).filter((n) => n.includes('type="memory-check"'))).toHaveLength(1);
  });

  it("with act turned off while it waits, the note is dropped on the owner's next turn, not delivered", async () => {
    const { agent, tg } = await setup();
    expect(configuredUrgentNotifier(agent)()).toBe(true);
    (config.memory.verify as { act: boolean }).act = false;
    await tg.simulateMessage(ownerMsg("AFTER-OFF"));
    await drainQueue(agent);
    expect(turns("AFTER-OFF")[0].text).not.toContain("memory_check_list");
    expect(peekPendingNotes(agent, OWNER).some((n) => n.includes('type="memory-check"'))).toBe(false);
    expect(JSON.stringify(sharedTomoDb(config.dbPath).all("SELECT * FROM pending_notes"))).not.toContain("memory-check");
    // The findings it covered are no longer noted: act back on, the next tick queues a note again.
    expect(sharedTomoDb(config.dbPath).all("SELECT notified_at FROM memory_checks WHERE lens = 'placement'")).toEqual([{ notified_at: null }]);
    (config.memory.verify as { act: boolean }).act = true;
    expect(configuredUrgentNotifier(agent)()).toBe(true);
    await tg.simulateMessage(ownerMsg("AFTER-ON"));
    await drainQueue(agent);
    expect(turns("AFTER-ON")[0].text).toContain(urgentNoteText(1));
  });
});

describe("the tools' calls as the live daemon observes them", () => {
  it("the daemon log, the watch bus and the activity log hold no finding text, path or note", async () => {
    const { agent, tg, ids } = await setup();
    const activityPath = join(agentEnv.tmpDir, "activity.ndjson");
    const activity = new ActivityLog({ path: activityPath, includeMessageText: true });
    activity.start();
    const events: unknown[] = [];
    const unsubscribe = watchBus.subscribe((e) => { events.push(e); });
    vi.mocked(log.info).mockClear();
    const list = tool(agent, OWNER, "memory_check_list")!;
    const resolve = tool(agent, OWNER, "memory_check_resolve")!;
    const NOTE = "PRIVATE-NOTE moved the private-file.md line by hand";
    let answer = "";
    let resolved = "";
    try {
      mockSdk.responseFn = async (text) => {
        if (!text.includes("SETTLE")) return "ok";
        answer = (await list.handler({}, {})).content[0].text;
        resolved = (await resolve.handler({ id: ids[1], outcome: "dismissed", note: NOTE }, {})).content[0].text;
        const query = mockSdk.queryControllers[mockSdk.optionsBySession.findIndex((o) => o.sessionKey === OWNER)];
        query.pushEvent({ type: "assistant", message: { content: [
          { type: "tool_use", id: "c1", name: "mcp__tomo-internal__memory_check_list", input: {} },
          { type: "tool_use", id: "c2", name: "mcp__tomo-internal__memory_check_resolve", input: { id: ids[1], outcome: "dismissed", note: NOTE } },
        ] } });
        query.pushEvent({ type: "user", message: { content: [
          { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: answer }] },
          { type: "tool_result", tool_use_id: "c2", content: [{ type: "text", text: resolved }] },
        ] } });
        return "done";
      };
      await tg.simulateMessage(ownerMsg("SETTLE"));
      await drainQueue(agent);
    } finally {
      unsubscribe();
      activity.stop();
    }
    expect(answer).toContain(SECRET.reason);
    expect(resolved).toBe(`Finding #${ids[1]} is dismissed.`);
    const logged = JSON.stringify([...vi.mocked(log.info).mock.calls, ...vi.mocked(log.warn).mock.calls]);
    expect(logged).toContain("memory_check_resolve #");
    expect(logged).toContain("(memory check findings: private, not logged)");
    const bus = JSON.stringify(events);
    expect(bus).toContain('"tool":"mcp__tomo-internal__memory_check_list"');
    const file = readFileSync(activityPath, "utf8");
    expect(file).toContain("memory_check_resolve");
    for (const surface of [logged, bus, file]) {
      expectNoFindingText(surface);
      expect(surface).not.toContain("PRIVATE-NOTE");
    }
  });
});
