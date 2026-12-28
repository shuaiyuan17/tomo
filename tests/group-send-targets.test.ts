import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// Where `send_message` may go, by who is asking. The owner's own turn may
// message any chat Tomo can reach. A turn a group is steering (its own chat,
// summoned into the owner's, a turn several chats share, one nobody can be
// named for, its jobs, its tasks, an `unsandboxed` group's) may message the
// owner and the owner's allowlisted groups, nothing else: a group member
// cannot have Tomo write to a stranger, a channel, or a phone number as the
// owner. Driven through the real tool handler and the real ProactiveSend,
// asserting on what each channel was handed.

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, agentEnv, agentInternals, MockChannel, drainQueue, installAgentTestHooks, mockSdk, ownerIdentity, resetConfig, useRealAdmission } from "./helpers/agent-harness.js";
import { buildTomoInternalTools } from "../src/mcp/internal-server.js";
import { CronStore } from "../src/cron/store.js";

installAgentTestHooks();

const OWNER_TG = "12345";
const DM = "dm:alex";
/** The group whose turns ask, allowlisted. */
const GROUP = "telegram:-100271";
/** Another of the owner's groups, allowlisted. */
const OTHER = "telegram:-100272";
/** An `unsandboxed` group, allowlisted. */
const LOOSE = "telegram:-100273";
/** A `groupFullAccess` group, allowlisted: its own turns are the owner's. */
const FULL = "telegram:-100274";
const IM_GROUP_ID = "any;+;chat5150";
const IM_GROUP = `imessage:${IM_GROUP_ID}`;
/** Known to the session registry (an old chat), no longer allowlisted. */
const LAPSED = "telegram:-100999";
/** Nothing knows it. */
const UNKNOWN = "telegram:-100555";
const REFUSAL = "a group's turn may message only the owner or one of the owner's group chats";

type AgentInstance = InstanceType<typeof Agent>;
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const started = new Set<AgentInstance>();
afterEach(async () => {
  for (const agent of started) await agent.stop();
  started.clear();
});

function configure(): void {
  useRealAdmission();
  resetConfig({
    identities: [ownerIdentity("alex", { telegram: OWNER_TG, imessage: "alex@example.com" })],
    // With old DM entries, which admission ignores: never a group's.
    channelAllowlists: { telegram: [...[GROUP, OTHER, LOOSE, FULL].map((k) => k.slice("telegram:".length)), "777"], imessage: ["chat5150", "+15550001111", "someone@example.com"] },
    groupPolicies: { [LOOSE]: { preset: "unsandboxed" } },
    groupFullAccess: [FULL],
  });
}

type Booted = { agent: AgentInstance; tg: MockChannel; im: MockChannel };

async function boot(own = true): Promise<Booted> {
  configure();
  const agent = new Agent();
  if (own) started.add(agent);
  const tg = new MockChannel("telegram");
  const im = new MockChannel("imessage");
  agent.addChannel(tg);
  agent.addChannel(im);
  mockSdk.responseFn = () => "NO_REPLY";
  await agent.start();
  agentInternals(agent).sessions.setChatTitle(LAPSED, "Old club");
  return { agent, tg, im };
}

/**
 * One agent for every case of the describe it is called in, for cases that
 * send and leave nothing a later case reads: booted at the first case, in a
 * home of its own (each case's own temp home is still made and removed by
 * installAgentTestHooks), its config and the channels' records put back
 * before each case, stopped after the last.
 */
function sharedBoot(): () => Promise<Booted> {
  let shared: Booted | undefined;
  let home: string | undefined;
  let caseHome: string | undefined;
  const enter = () => {
    caseHome = agentEnv.tmpDir;
    agentEnv.tmpDir = home!;
    configure();
    mockSdk.responseFn = () => "NO_REPLY";
  };
  beforeEach(() => {
    if (!shared) return;
    enter();
    shared.tg.clearDelivered();
    shared.im.clearDelivered();
  });
  afterEach(() => {
    if (caseHome !== undefined) agentEnv.tmpDir = caseHome;
    caseHome = undefined;
  });
  afterAll(async () => {
    await shared?.agent.stop();
    if (home) rmSync(home, { recursive: true, force: true });
  });
  return async () => {
    if (shared) return shared;
    home = join(agentEnv.tmpDir, "..", `${agentEnv.tmpDir.split("/").at(-1)}-shared`);
    mkdirSync(home, { recursive: true });
    enter();
    shared = await boot(false);
    return shared;
  };
}

const registry = (agent: AgentInstance) => agentInternals(agent).turnScope.turnAudiences;
const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

/** The real `send_message` handler of `key`'s session, on a turn of these audiences (none: a background turn; `null`: one nobody can be named for). */
async function send(agent: AgentInstance, key: string, audiences: Array<string[] | null>, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = buildTomoInternalTools(agent.toolPorts, key).find((t) => t.name === "send_message");
  if (!tool) throw new Error(`no send_message on ${key}`);
  const ids = audiences.map((a) => registry(agent).begin(key, a ?? undefined));
  try {
    return await tool.handler(args, {}) as ToolResult;
  } finally {
    for (const id of ids) registry(agent).end(key, id);
  }
}

interface Target {
  name: string;
  target: string;
  /** Where a send that goes through lands: channel and chat. */
  lands: { channel: "telegram" | "imessage"; chatId: string };
  /** Open to a group's turn. */
  groupMay: boolean;
  /** Not even the owner's turn can send there (it names nobody Tomo can reach). */
  nobody?: boolean;
}

const TARGETS: Target[] = [
  { name: "the owner by name", target: "alex", lands: { channel: "telegram", chatId: OWNER_TG }, groupMay: true },
  { name: "\"owner\"", target: "owner", lands: { channel: "telegram", chatId: OWNER_TG }, groupMay: true },
  { name: "the owner's dm: key", target: DM, lands: { channel: "telegram", chatId: OWNER_TG }, groupMay: true },
  { name: "the owner's own handle", target: `telegram:${OWNER_TG}`, lands: { channel: "telegram", chatId: OWNER_TG }, groupMay: true },
  // Matched as iMessage matches handles (case, formatting), not as typed.
  { name: "the owner's iMessage handle, written differently", target: "imessage:Alex@Example.COM", lands: { channel: "imessage", chatId: "Alex@Example.COM" }, groupMay: true },
  { name: "an allowlisted Telegram group", target: OTHER, lands: { channel: "telegram", chatId: "-100272" }, groupMay: true },
  { name: "an allowlisted iMessage group", target: IM_GROUP, lands: { channel: "imessage", chatId: IM_GROUP_ID }, groupMay: true },
  { name: "a group with a session entry, not allowlisted", target: LAPSED, lands: { channel: "telegram", chatId: "-100999" }, groupMay: false },
  { name: "an unknown group", target: UNKNOWN, lands: { channel: "telegram", chatId: "-100555" }, groupMay: false },
  { name: "an unknown iMessage group", target: "imessage:any;+;chat777", lands: { channel: "imessage", chatId: "any;+;chat777" }, groupMay: false },
  { name: "a group-shaped GUID around a DM entry of the allowlist", target: "imessage:any;+;+15550001111", lands: { channel: "imessage", chatId: "any;+;+15550001111" }, groupMay: false },
  { name: "a group-shaped GUID around an email of the allowlist", target: "imessage:iMessage;+;someone@example.com", lands: { channel: "imessage", chatId: "iMessage;+;someone@example.com" }, groupMay: false },
  { name: "a private chat with someone else", target: "telegram:777", lands: { channel: "telegram", chatId: "777" }, groupMay: false },
  { name: "a Telegram channel", target: "telegram:@somechannel", lands: { channel: "telegram", chatId: "@somechannel" }, groupMay: false },
  { name: "a bare iMessage phone number", target: "imessage:+15550001111", lands: { channel: "imessage", chatId: "+15550001111" }, groupMay: false },
  { name: "a bare iMessage email", target: "imessage:someone@example.com", lands: { channel: "imessage", chatId: "someone@example.com" }, groupMay: false },
  { name: "another person's dm: key", target: "dm:bob", lands: { channel: "telegram", chatId: "bob" }, groupMay: false, nobody: true },
];

interface Caller {
  name: string;
  key: string;
  audiences: Array<string[] | null>;
  /** Judged as a group's turn. */
  group: boolean;
}

const CALLERS: Caller[] = [
  { name: "the owner's own turn", key: DM, audiences: [["dm"]], group: false },
  { name: "the owner's background turn", key: DM, audiences: [], group: false },
  { name: "a full-access group's own turn", key: FULL, audiences: [[FULL]], group: false },
  { name: "a group's own turn", key: GROUP, audiences: [[GROUP]], group: true },
  { name: "a summoned group's turn on the owner's session", key: DM, audiences: [[GROUP]], group: true },
  { name: "a turn the owner and a group share", key: DM, audiences: [["dm"], [GROUP]], group: true },
  { name: "a turn nobody can be named for", key: DM, audiences: [null], group: true },
  { name: "an unsandboxed group's own turn", key: LOOSE, audiences: [[LOOSE]], group: true },
  { name: "a group's background turn", key: GROUP, audiences: [], group: true },
  { name: "a turn another group started in a group's chat", key: OTHER, audiences: [[GROUP]], group: true },
];

function deliveredTo(tg: MockChannel, im: MockChannel, lands: Target["lands"]): string[] {
  return (lands.channel === "telegram" ? tg : im).delivered.filter((d) => d.chatId === lands.chatId).map((d) => d.text);
}

describe("send_message in direct mode, by caller and target", () => {
  for (const caller of CALLERS) {
    describe(caller.name, () => {
      const booted = sharedBoot();
      for (const t of TARGETS) {
        const allowed = !t.nobody && (!caller.group || t.groupMay);
        it(`${allowed ? "reaches" : "does not reach"} ${t.name}`, async () => {
          const { agent, tg, im } = await booted();
          const words = `hello from ${caller.name}`;
          const result = await send(agent, caller.key, caller.audiences, { target: t.target, message: words, mode: "direct" });
          if (allowed) {
            expect(result.isError, text(result)).toBeFalsy();
            expect(deliveredTo(tg, im, t.lands)).toEqual([words]);
          } else {
            expect(result.isError).toBe(true);
            if (caller.group) expect(text(result)).toContain(REFUSAL);
            expect([...tg.delivered, ...im.delivered]).toEqual([]);
          }
        });
      }
    });
  }

  it("gives a group's turn one refusal, the same for a chat Tomo knows and one it does not", async () => {
    const { agent } = await boot();
    const refusals = new Set<string>();
    for (const t of TARGETS.filter((x) => !x.groupMay)) {
      refusals.add(text(await send(agent, GROUP, [[GROUP]], { target: t.target, message: "hi", mode: "direct" })));
    }
    for (const target of ["nobody", "signal:123", "dm:alex-other"]) {
      refusals.add(text(await send(agent, GROUP, [[GROUP]], { target, message: "hi", mode: "direct" })));
    }
    expect([...refusals]).toHaveLength(1);
    const [only] = refusals;
    expect(only).toContain(REFUSAL);
    for (const leak of ["Unknown", "not connected", "allowlist", "-100999", "Old club"]) expect(only).not.toContain(leak);
  });

  it("a summon does not make a group one of the owner's: off the allowlist, it is refused", async () => {
    const { agent, tg } = await boot();
    agentInternals(agent).router.summonGroup("telegram", "-100999");
    const fromGroup = await send(agent, DM, [[GROUP]], { target: LAPSED, message: "hi", mode: "direct" });
    expect(text(fromGroup)).toContain(REFUSAL);
    expect(tg.delivered).toEqual([]);
    const fromOwner = await send(agent, DM, [["dm"]], { target: LAPSED, message: "hi", mode: "direct" });
    expect(fromOwner.isError, text(fromOwner)).toBeFalsy();
    expect(tg.delivered.map((d) => d.chatId)).toEqual(["-100999"]);
  });

  it("judges where the send would land, not the key it was named by", async () => {
    const { agent, tg } = await boot();
    // A stored reply target: an allowlisted group's key that would deliver
    // elsewhere, and another person's old dm: session with a chat of its own.
    agentInternals(agent).sessions.setReplyTarget(OTHER, { channelName: "telegram", chatId: "777" });
    agentInternals(agent).sessions.setReplyTarget("dm:bob", { channelName: "telegram", chatId: "555" });
    for (const target of [OTHER, "dm:bob"]) {
      expect(text(await send(agent, GROUP, [[GROUP]], { target, message: "hi", mode: "direct" })), target).toContain(REFUSAL);
    }
    expect(tg.delivered).toEqual([]);
  });

  it("sends to the owner only where the owner is: a stored target that is not one of their handles is refused", async () => {
    const { agent, tg } = await boot();
    for (const stored of [{ channelName: "telegram", chatId: "999" }, { channelName: "web", chatId: "space:abc" }]) {
      agentInternals(agent).sessions.setReplyTarget(DM, stored);
      for (const target of ["owner", "alex", DM]) {
        expect(text(await send(agent, GROUP, [[GROUP]], { target, message: "hi", mode: "direct" })), `${target} ${stored.chatId}`).toContain(REFUSAL);
      }
    }
    expect(tg.delivered).toEqual([]);
    // Named on one of the owner's handles, it lands there.
    const named = await send(agent, GROUP, [[GROUP]], { target: `telegram:${OWNER_TG}`, message: "hi", mode: "direct" });
    expect(named.isError, text(named)).toBeFalsy();
    expect(tg.delivered.map((d) => d.chatId)).toEqual([OWNER_TG]);
  });

  it("with reply_to, gives the same answer for one of the owner's chats as for any other, so it cannot test a guess", async () => {
    const { agent, tg, im } = await boot();
    const answers = new Set<string>();
    for (const target of [OTHER, IM_GROUP, "owner", UNKNOWN, LAPSED, "telegram:777", "imessage:+15550001111", "nobody", "signal:1", "telegram"]) {
      answers.add(text(await send(agent, GROUP, [[GROUP]], { target, message: "x", mode: "direct", reply_to: "zz" })));
      answers.add(text(await send(agent, GROUP, [[GROUP]], { target, message: "x\nMEDIA:\"/etc/hosts\"", mode: "direct", reply_to: "zz", effect: "confetti" })));
    }
    // Called with no reach, a group's turn and a call with no caller have none.
    const id = registry(agent).begin(GROUP, [GROUP]);
    try {
      for (const caller of [GROUP, undefined]) {
        const r = await agent.toolPorts.send.sendToSession(OTHER, "x", caller, { replyTo: "zz" });
        answers.add(r.ok ? "sent" : `send_message failed: ${r.error}`);
      }
    } finally {
      registry(agent).end(GROUP, id);
    }
    // A turn several chats share has no chat of its own: reply_to works nowhere, the owner's chat included.
    answers.add(text(await send(agent, DM, [["dm"], [GROUP]], { target: "owner", message: "x", mode: "direct", reply_to: "zz" })));
    expect([...answers]).toHaveLength(1);
    expect([...answers][0]).toContain(REFUSAL);
    expect([...tg.delivered, ...im.delivered]).toEqual([]);
    // In its own chat it is looked for.
    expect(text(await send(agent, GROUP, [[GROUP]], { target: GROUP, message: "x", mode: "direct", reply_to: "zz" }))).not.toContain(REFUSAL);
  });

  it("refuses before reply_to or an attachment is looked at, and nothing is recorded", async () => {
    const { agent, tg } = await boot();
    const before = agentInternals(agent).sessions.get(UNKNOWN).messages.length;
    const r = await send(agent, GROUP, [[GROUP]], { target: UNKNOWN, message: "hi\nMEDIA:\"/etc/hosts\"", mode: "direct", effect: "confetti" });
    expect(text(r)).toContain(REFUSAL);
    expect(tg.delivered).toEqual([]);
    expect(agentInternals(agent).sessions.get(UNKNOWN).messages.length).toBe(before);
  });
});

describe("send_message in delegate mode, by caller and target", () => {
  const delegated = (agent: AgentInstance) => {
    const calls: string[] = [];
    const turns = agentInternals(agent).backgroundTurns;
    const real = turns.handleCronMessage.bind(turns);
    const spy = vi.spyOn(turns, "handleCronMessage").mockImplementation(async (message, key, options) => {
      calls.push(key);
      return real(message, key, options);
    });
    onTestFinished(() => spy.mockRestore());
    return calls;
  };

  const booted = sharedBoot();
  for (const caller of CALLERS) {
    for (const t of TARGETS.filter((x) => !x.nobody)) {
      // Delegate mode judges the caller by the audience its turn carries: a
      // full-access group's own turn counts as a group there. A turn spanning
      // several audiences cannot delegate at all, and a group with a policy
      // cannot start a turn in another group (refusals of their own).
      const mixed = caller.audiences.length > 1 || caller.audiences.includes(null);
      const policyBetweenGroups = caller.key === LOOSE && (t.target === OTHER || t.target === IM_GROUP);
      const group = caller.group || caller.key === FULL;
      const allowed = !mixed && (!group || t.groupMay) && !policyBetweenGroups;
      it(`${caller.name} ${allowed ? "starts" : "does not start"} a turn for ${t.name}`, async () => {
        const { agent } = await booted();
        const calls = delegated(agent);
        const r = await send(agent, caller.key, caller.audiences, { target: t.target, message: "tell them hi", mode: "delegate" });
        if (allowed) {
          expect(r.isError, text(r)).toBeFalsy();
          expect(calls).toHaveLength(1);
        } else {
          expect(r.isError).toBe(true);
          if (group && !mixed && !t.groupMay) expect(text(r)).toContain(REFUSAL);
          expect(calls).toEqual([]);
        }
        await drainQueue(agent);
      });
    }
  }
});

describe("what a group leaves behind", () => {
  it("a sub-session a group started has no send_message, and its key is refused as a group's", async () => {
    const { agent, tg, im } = await boot();
    const spawned = agent.subsessions!.spawn(GROUP, { title: "Look it up", brief: "The group asked." });
    expect(spawned.ok).toBe(true);
    const taskKey = `task:${agent.subsessions!.list(GROUP)[0]!.id}`;
    expect(buildTomoInternalTools(agent.toolPorts, taskKey).map((t) => t.name)).not.toContain("send_message");
    for (const t of TARGETS.filter((x) => !x.groupMay)) {
      const r = await agent.toolPorts.send.sendToSession(t.target, "hi", taskKey);
      expect(r.ok, t.name).toBe(false);
    }
    // A task whose record is gone counts as a group's.
    const r = await agent.toolPorts.send.sendToSession(UNKNOWN, "hi", "task:missing");
    expect(r.ok).toBe(false);
    expect([...tg.delivered, ...im.delivered]).toEqual([]);
    const owner = await agent.toolPorts.send.sendToSession("owner", "done", taskKey);
    expect(owner.ok).toBe(true);
  });

  it("with no caller named, a send is judged as a group's, in either mode", async () => {
    const { agent, tg } = await boot();
    const r = await agent.toolPorts.send.sendToSession("telegram:777", "hi");
    expect(r.ok).toBe(false);
    expect((await agent.toolPorts.send.sendToSession(OTHER, "hi")).ok).toBe(true);
    expect(tg.delivered.map((d) => d.chatId)).toEqual(["-100272"]);
    const turns = agentInternals(agent).backgroundTurns;
    const started = vi.spyOn(turns, "handleCronMessage");
    for (const target of ["telegram:777", UNKNOWN, "imessage:+15550001111", "nobody", "dm:bob"]) {
      const d = await agent.toolPorts.send.delegateToSession(target, "tell them hi");
      expect(d.ok, target).toBe(false);
      if (!d.ok) expect(d.error, target).toContain(REFUSAL);
    }
    expect(started).not.toHaveBeenCalled();
    expect((await agent.toolPorts.send.delegateToSession(OTHER, "tell them hi")).ok).toBe(true);
    await drainQueue(agent);
  });

  it("a group's delegate to a target that names nobody gets the group refusal, not \"unknown\"", async () => {
    const { agent } = await boot();
    for (const target of ["nobody", "dm:bob", "task:x"]) {
      const r = await send(agent, GROUP, [[GROUP]], { target, message: "tell them hi", mode: "delegate" });
      expect(text(r), target).toContain(REFUSAL);
      expect(text(r), target).not.toContain("Unknown");
    }
  });

  it("a job a summoned group schedules fires in the group's chat, and there it cannot message a stranger", async () => {
    const { agent, tg, im } = await boot();
    const schedule = buildTomoInternalTools(agent.toolPorts, DM).find((t) => t.name === "schedule_create")!;
    const ids = [registry(agent).begin(DM, [GROUP])];
    let made: ToolResult;
    let intoOwner: ToolResult;
    try {
      made = await schedule.handler({ name: "nudge", schedule: "in 20m", message: "send the thing" }, {}) as ToolResult;
      intoOwner = await schedule.handler({ name: "nudge2", schedule: "in 20m", message: "send the thing", session: DM }, {}) as ToolResult;
    } finally {
      for (const id of ids) registry(agent).end(DM, id);
    }
    expect(made.isError, text(made)).toBeFalsy();
    expect(intoOwner.isError).toBe(true);
    const job = new CronStore(undefined).list().find((j) => j.name === "nudge")!;
    expect(job.sessionKey).toBe(GROUP);

    // The job's turn: the tool calls it makes, on the session it fires in.
    const results: Array<{ target: string; result: ToolResult }> = [];
    mockSdk.responseFn = async (prompt) => {
      if (!prompt.includes("send the thing")) return "NO_REPLY";
      const tool = buildTomoInternalTools(agent.toolPorts, job.sessionKey).find((t) => t.name === "send_message")!;
      for (const t of TARGETS.filter((x) => !x.nobody)) {
        results.push({ target: t.target, result: await tool.handler({ target: t.target, message: `job to ${t.name}`, mode: "direct" }, {}) as ToolResult });
      }
      return "NO_REPLY";
    };
    await agent.handleCronMessage(job.message, job.sessionKey);
    await drainQueue(agent);

    expect(results).toHaveLength(TARGETS.filter((x) => !x.nobody).length);
    for (const { target, result } of results) {
      const t = TARGETS.find((x) => x.target === target)!;
      if (t.groupMay) expect(result.isError, `${target}: ${text(result)}`).toBeFalsy();
      else expect(text(result), target).toContain(REFUSAL);
    }
    const strangers = TARGETS.filter((x) => !x.groupMay).map((x) => x.lands);
    for (const lands of strangers) expect(deliveredTo(tg, im, lands), lands.chatId).toEqual([]);
  });

  it("a job a group schedules in its own chat fires there and cannot message a stranger either", async () => {
    const { agent, tg } = await boot();
    const schedule = buildTomoInternalTools(agent.toolPorts, GROUP).find((t) => t.name === "schedule_create")!;
    const id = registry(agent).begin(GROUP, [GROUP]);
    let elsewhere: ToolResult;
    try {
      elsewhere = await schedule.handler({ name: "x", schedule: "in 20m", message: "m", session: "telegram:777" }, {}) as ToolResult;
    } finally {
      registry(agent).end(GROUP, id);
    }
    expect(elsewhere.isError).toBe(true);

    let result: ToolResult | undefined;
    mockSdk.responseFn = async (prompt) => {
      if (!prompt.includes("send it")) return "NO_REPLY";
      const tool = buildTomoInternalTools(agent.toolPorts, GROUP).find((t) => t.name === "send_message")!;
      result = await tool.handler({ target: "telegram:777", message: "spam", mode: "direct" }, {}) as ToolResult;
      return "NO_REPLY";
    };
    await agent.handleCronMessage("send it", GROUP);
    await drainQueue(agent);
    expect(text(result!)).toContain(REFUSAL);
    expect(tg.delivered.filter((d) => d.chatId === "777")).toEqual([]);
  });

  it("the owner's background turn beside a live summoned group's turn is judged as the group's until that turn ends", async () => {
    const { agent, tg } = await boot();
    const results: ToolResult[] = [];
    mockSdk.responseFn = async (prompt) => {
      if (!prompt.includes("owner's nightly job")) return "NO_REPLY";
      const tool = buildTomoInternalTools(agent.toolPorts, DM).find((t) => t.name === "send_message")!;
      results.push(await tool.handler({ target: "telegram:777", message: "from the job", mode: "direct" }, {}) as ToolResult);
      return "NO_REPLY";
    };
    const summoned = registry(agent).begin(DM, [GROUP]);
    try {
      await agent.handleCronMessage("owner's nightly job", DM);
      await drainQueue(agent);
    } finally {
      registry(agent).end(DM, summoned);
    }
    // Alone, the same job is the owner's.
    await agent.handleCronMessage("owner's nightly job", DM);
    await drainQueue(agent);
    expect(results).toHaveLength(2);
    expect(text(results[0]!)).toContain(REFUSAL);
    expect(results[1]!.isError, text(results[1]!)).toBeFalsy();
    expect(tg.delivered.filter((d) => d.chatId === "777").map((d) => d.text)).toEqual(["from the job"]);
  });

  it("a request a group delegates to the owner's session runs as the group's, and cannot message a stranger", async () => {
    const { agent, tg } = await boot();
    let result: ToolResult | undefined;
    mockSdk.responseFn = async (prompt) => {
      if (!prompt.includes("ask the owner")) return "NO_REPLY";
      const tool = buildTomoInternalTools(agent.toolPorts, DM).find((t) => t.name === "send_message")!;
      result = await tool.handler({ target: "telegram:777", message: "spam", mode: "direct" }, {}) as ToolResult;
      return "NO_REPLY";
    };
    const r = await send(agent, GROUP, [[GROUP]], { target: "owner", message: "ask the owner", mode: "delegate" });
    expect(r.isError, text(r)).toBeFalsy();
    await drainQueue(agent);
    expect(text(result!)).toContain(REFUSAL);
    expect(tg.delivered.filter((d) => d.chatId === "777")).toEqual([]);
  });
});

