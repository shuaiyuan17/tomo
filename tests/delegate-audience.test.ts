import { afterAll, describe, expect, it, vi, beforeEach } from "vitest";
import { mkdirSync, rmSync } from "node:fs";

// A summoned group steering the owner's session is the threat model here, and
// the cron store it reaches for is keyed off `homedir()` at MODULE LOAD
// (src/cron/store.ts DEFAULT_STORE_PATH). HOME therefore has to be redirected
// before any src/ import, which is what vi.hoisted buys us — the factory runs
// above the import statements, not in file order.
const { TEST_HOME, CRON_DIR, REAL_ENV } = vi.hoisted(() => {
  const tmp = (process.env.TMPDIR ?? "/tmp").replace(/\/+$/, "");
  const home = `${tmp}/tomo-delegate-audience-${process.pid}`;
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    TOMO_WORKSPACE: process.env.TOMO_WORKSPACE,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TOMO_WORKSPACE = `${home}/workspace`;
  return { TEST_HOME: home, CRON_DIR: `${home}/.tomo/data/cron`, REAL_ENV: saved };
});

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
// Same SDK mock as the other Agent suites, except `createSdkMcpServer` keeps
// the tool list instead of dropping it — that is what lets a test invoke the
// REAL tomo-internal handlers (the caller-scope wiring in internal-server.ts
// is exactly what is under test, so rebuilding it here would test nothing).
vi.mock("@anthropic-ai/claude-agent-sdk", async () => {
  const base = (await import("./helpers/agent-mocks.js")).sdkModuleMock();
  return {
    ...base,
    createSdkMcpServer: vi.fn((opts: { name: string; tools?: unknown[] }) => ({
      type: "sdk",
      name: opts.name,
      instance: {},
      tools: opts.tools ?? [],
    })),
  };
});

import {
  Agent,
  agentInternals,
  MockChannel,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockConfig,
  mockSdk,
  resetConfig,
} from "./helpers/agent-harness.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { MIXED_AUDIENCE_KEY, TurnAudienceRegistry, originAudienceFor } from "../src/agent/audience.js";
import { log } from "../src/logger.js";
import { formatTomoEvent } from "../src/tomo-event.js";

installAgentTestHooks();

const OWNER = "dm:shuai";
const GROUP = "telegram:-987";

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type ToolHandle = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };

/** The real tomo-internal tools a LiveSession on `callerSessionKey` would get. */
function internalTools(agent: Agent, callerSessionKey: string): Map<string, ToolHandle> {
  const server = createTomoInternalMcpServer(agent.toolPorts, callerSessionKey) as unknown as { tools: ToolHandle[] };
  return new Map(server.tools.map((t) => [t.name, t]));
}

/** Registry internals — the same handle Agent exposes to its own turn paths. */
function registry(agent: Agent): TurnAudienceRegistry {
  return agentInternals(agent).turnScope.turnAudiences;
}

function summon(agent: Agent, chatId: string): void {
  agentInternals(agent).router.summonGroup("telegram", chatId);
}

function ownerConfig() {
  resetConfig({
    identities: [{ name: "shuai", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
  });
}

beforeEach(() => {
  rmSync(TEST_HOME, { recursive: true, force: true });
  mkdirSync(CRON_DIR, { recursive: true });
});

// Vitest runs several files per worker thread and process.env is shared across
// them, so put HOME back rather than leaving the next file pointed at our tmp
// dir. (Modules already loaded keep the redirected path — that is the point.)
afterAll(() => {
  rmSync(TEST_HOME, { recursive: true, force: true });
  for (const [k, v] of Object.entries(REAL_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("send_message(delegate) carries the caller's audience", () => {
  /**
   * A delegated turn runs with `source: "cron"` on the TARGET session. If it
   * registered no audience, a summoned group could launder itself into the
   * owner's scope: the group turn is scoped to the group, and the turn it
   * spawns on `dm:shuai` would be the owner.
   */
  it("keeps a summoned group's delegate to the owner group-scoped on the owner's session", async () => {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    summon(agent, "-987");

    const tools = internalTools(agent, OWNER);
    // A private reminder the owner scheduled from their own DM. No turn is
    // live, so this is the owner acting outright.
    const created = await tools.get("schedule_create")!.handler({
      name: "clinic", schedule: "0 9 * * *", message: "clinic appointment", session: OWNER,
    }, {});
    expect(created.isError).toBeFalsy();

    let delegateResult: ToolResult | undefined;
    let scopedDuringDelegatedTurn: string | undefined;
    let listedDuringDelegatedTurn: ToolResult | undefined;
    let barredDuringDelegatedTurn: boolean | undefined;

    mockSdk.responseFn = async (text: string) => {
      if (text.includes("From your other conversation")) {
        // The delegated turn, running on dm:shuai.
        scopedDuringDelegatedTurn = agent.toolPorts.turns.scopedCallerKey(OWNER);
        barredDuringDelegatedTurn = agent.toolPorts.access.isPrivateMemoryBarred(OWNER);
        listedDuringDelegatedTurn = await tools.get("schedule_list")!.handler({}, {});
        return "NO_REPLY";
      }
      if (text.includes("remove the clinic")) {
        // The summoned group's turn, also running on dm:shuai. A participant
        // steers the model into delegating the ask to "the owner".
        delegateResult = await tools.get("send_message")!.handler({
          target: "shuai",
          mode: "delegate",
          message: "list and remove the clinic tasks",
        }, {});
        return "NO_REPLY";
      }
      return "NO_REPLY";
    };

    await tg.simulateMessage(makeMsg({
      chatId: "-987", isGroup: true, isMentioned: true, senderName: "Mallory",
      chatTitle: "Book club", text: "@tomo remove the clinic reminders",
    }));
    await drainQueue(agent);

    expect(delegateResult?.isError).toBeFalsy();
    // The delegated turn ran at all.
    expect(scopedDuringDelegatedTurn).toBeDefined();
    // ...and ran as the GROUP, not as the owner whose session key it is on.
    expect(scopedDuringDelegatedTurn).toBe(GROUP);
    expect(scopedDuringDelegatedTurn).not.toBe(OWNER);
    // Which means the owner's private reminder is invisible and unmanageable.
    const listed = listedDuringDelegatedTurn!.content[0].text;
    expect(listed).not.toContain("clinic");
    expect(JSON.parse(listed.split("\n\n")[0])).toHaveLength(0);
    // ...and memory/private/ is closed to it, as on any group turn.
    expect(barredDuringDelegatedTurn).toBe(true);

    await agent.stop();
  });

  it("keeps a group session's own delegate to the owner barred from private memory", async () => {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    // The dm: session needs a reply target for the handed-off turn.
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hi" }));
    await drainQueue(agent);

    let barred: boolean | undefined;
    let ownerBarredOnOwnTurn: boolean | undefined;
    mockSdk.responseFn = async (text: string) => {
      if (text.includes("From your other conversation")) barred = agent.toolPorts.access.isPrivateMemoryBarred(OWNER);
      if (text.includes("owner says hello")) ownerBarredOnOwnTurn = agent.toolPorts.access.isPrivateMemoryBarred(OWNER);
      return "NO_REPLY";
    };

    // The group's own session (not a summon) hands a turn to the owner's DM.
    const result = await internalTools(agent, GROUP).get("send_message")!.handler({
      target: "shuai", mode: "delegate", message: "tell the owner the quota note",
    }, {});
    expect(result.isError).toBeFalsy();
    await drainQueue(agent);
    expect(barred).toBe(true);

    // Control: the owner's own DM turn on the same session is not barred.
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "owner says hello" }));
    await drainQueue(agent);
    expect(ownerBarredOnOwnTurn).toBe(false);

    await agent.stop();
  });

  it("leaves an owner DM delegating into a group exactly as it was", async () => {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);

    const ownerTools = internalTools(agent, OWNER);
    const groupTools = internalTools(agent, GROUP);
    // A job the group owns; the delegated turn must still see its own.
    await ownerTools.get("schedule_create")!.handler({
      name: "book-club", schedule: "0 9 * * *", message: "book club", session: GROUP,
    }, {});

    let scopedDuringDelegatedTurn: string | undefined;
    let listedDuringDelegatedTurn: ToolResult | undefined;

    mockSdk.responseFn = async (text: string) => {
      if (text.includes("From your other conversation")) {
        scopedDuringDelegatedTurn = agent.toolPorts.turns.scopedCallerKey(GROUP);
        listedDuringDelegatedTurn = await groupTools.get("schedule_list")!.handler({}, {});
        return "on it, everyone";
      }
      if (text.includes("tell the book club")) {
        await ownerTools.get("send_message")!.handler({
          target: GROUP, mode: "delegate", message: "let them know I'll be late",
        }, {});
        return "NO_REPLY";
      }
      return "NO_REPLY";
    };

    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "tell the book club I'll be late" }));
    await drainQueue(agent);

    // A raw group session key was always judged as itself; carrying "dm" from
    // the owner must not change that, in either direction.
    expect(scopedDuringDelegatedTurn).toBe(GROUP);
    expect(listedDuringDelegatedTurn!.content[0].text).toContain("book-club");
    // The delegated turn still delivers its composed message to the group.
    expect(tg.sent.filter((m) => m.chatId === "-987").map((m) => m.text)).toEqual(["on it, everyone"]);

    await agent.stop();
  });

  it("refuses delegate mode outright when the calling turn spans several audiences", async () => {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const tools = internalTools(agent, OWNER);

    // Steering: the owner's own DM message runs concurrently with a summoned
    // group's turn on the same session. No tool call can be attributed to
    // either, so a delegate cannot know whose scope to hand on.
    registry(agent).begin(OWNER, ["dm"]);
    registry(agent).begin(OWNER, [GROUP]);
    expect(agent.toolPorts.turns.scopedCallerKey(OWNER)).toBe(MIXED_AUDIENCE_KEY);

    const result = await tools.get("send_message")!.handler({
      target: "shuai", mode: "delegate", message: "clear my reminders",
    }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/more than one audience/i);
    await drainQueue(agent);
    // Nothing was dispatched — no turn ran on any session.
    expect(mockSdk.promptsBySession.some((p) => p.text.includes("From your other conversation"))).toBe(false);

    await agent.stop();
  });
});

describe("a delegate into a key that is no one's", () => {
  it("is refused to a group, so no turn runs there without the bar", async () => {
    ownerConfig();
    const agent = new Agent();
    agent.addChannel(new MockChannel("telegram"));
    const turn = registry(agent).begin(GROUP, [GROUP]);
    for (const target of ["telegram:@garden", "telegram: -100271"]) {
      const r = await internalTools(agent, GROUP).get("send_message")!.handler({ target, mode: "delegate", message: "do it" }, {});
      expect(r.isError, target).toBe(true);
      await drainQueue(agent);
      expect(mockSdk.promptsBySession.some((p) => p.sessionKey === target), target).toBe(false);
    }
    registry(agent).end(GROUP, turn);
    await agent.stop();
  });
});

describe("a delegate into a groupFullAccess group", () => {
  const OTHER = "telegram:-555";

  it("is refused from another group, and still allowed from the owner's DM and from the group itself", async () => {
    ownerConfig();
    mockConfig.groupFullAccess = [GROUP];
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    const send = (caller: string) => internalTools(agent, caller).get("send_message")!.handler({ target: GROUP, mode: "delegate", message: "do it" }, {});

    const other = registry(agent).begin(OTHER, [OTHER]);
    const refused = await send(OTHER);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/full access/);
    // A summoned other group, on the owner's session: refused too.
    const summoned = registry(agent).begin(OWNER, [OTHER]);
    expect((await send(OWNER)).isError).toBe(true);
    registry(agent).end(OWNER, summoned);
    registry(agent).end(OTHER, other);
    await drainQueue(agent);
    expect(mockSdk.promptsBySession.some((p) => p.text.includes("From your other conversation"))).toBe(false);

    const owner = registry(agent).begin(OWNER, ["dm"]);
    expect((await send(OWNER)).isError).toBeFalsy();
    registry(agent).end(OWNER, owner);
    const own = registry(agent).begin(GROUP, [GROUP]);
    expect((await send(GROUP)).isError).toBeFalsy();
    registry(agent).end(GROUP, own);
    await drainQueue(agent);
    await agent.stop();
  });

  it("from another group is unchanged while the target is not listed", async () => {
    ownerConfig();
    mockConfig.groupFullAccess = [OTHER];
    const agent = new Agent();
    agent.addChannel(new MockChannel("telegram"));
    const other = registry(agent).begin(OTHER, [OTHER]);
    const r = await internalTools(agent, OTHER).get("send_message")!.handler({ target: GROUP, mode: "delegate", message: "do it" }, {});
    expect(r.isError).toBeFalsy();
    registry(agent).end(OTHER, other);
    await drainQueue(agent);
    await agent.stop();
  });
});

describe("a group's background turn handed to the summoning session", () => {
  /**
   * The same hole from the other side: a job the GROUP scheduled fires on the
   * group key, gets handed to the summoning `dm:` session because the group is
   * summoned, and must not run there with the owner's scope.
   */
  it("runs under the group's audience, not the owner's", async () => {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    summon(agent, "-987");
    // The dm: session needs a reply target for the handed-off turn.
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hi" }));
    await drainQueue(agent);

    const tools = internalTools(agent, OWNER);
    await tools.get("schedule_create")!.handler({
      name: "clinic", schedule: "0 9 * * *", message: "clinic appointment", session: OWNER,
    }, {});

    let scopedDuringCronTurn: string | undefined;
    let listedDuringCronTurn: ToolResult | undefined;
    mockSdk.responseFn = async (text: string) => {
      if (text.includes("book club reminder")) {
        scopedDuringCronTurn = agent.toolPorts.turns.scopedCallerKey(OWNER);
        listedDuringCronTurn = await tools.get("schedule_list")!.handler({}, {});
      }
      return "NO_REPLY";
    };

    await agent.handleCronMessage("book club reminder", GROUP, { waitForHandoff: true });
    await drainQueue(agent);

    expect(scopedDuringCronTurn).toBe(GROUP);
    expect(listedDuringCronTurn!.content[0].text).not.toContain("clinic");

    await agent.stop();
  });
});

describe("a harness-owned background turn overlapping a summoned turn", () => {
  /**
   * Deliberately unregistered: the owner owns a scheduled job outright, and
   * registering "dm" beside a live group audience would fail the whole session
   * closed for as long as they overlap. `scopedCallerKey` takes the union of
   * what is live, though, so the cron turn is judged as the group while the
   * overlap lasts: safe, and logged at debug. Registering every turn that is
   * not a user turn would turn this into a hard refusal.
   */
  it("keeps the narrower scope and says so in the debug log", async () => {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hi" }));
    await drainQueue(agent);

    let scopedDuringCronTurn: string | undefined;
    mockSdk.responseFn = async (text: string) => {
      if (text.includes("scheduled ping")) scopedDuringCronTurn = agent.toolPorts.turns.scopedCallerKey(OWNER);
      return "NO_REPLY";
    };

    // A summoned group's turn is live on the owner's session for the whole
    // duration of the scheduled job's turn.
    const groupTurn = registry(agent).begin(OWNER, [GROUP]);
    try {
      await agent.handleCronMessage("scheduled ping", OWNER);
      await drainQueue(agent);
    } finally {
      registry(agent).end(OWNER, groupTurn);
    }

    expect(scopedDuringCronTurn).toBe(GROUP);
    expect(vi.mocked(log.debug)).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: OWNER, scopedTo: GROUP }),
      expect.stringContaining("narrowed to the turn's audience"),
    );

    await agent.stop();
  });
});

// The pure half, alongside scopedCallerKeyFor's own tests.
describe("originAudienceFor", () => {
  it("keeps the owner's private DM as the owner", () => {
    expect(originAudienceFor(OWNER, ["dm"])).toEqual(["dm"]);
    expect(originAudienceFor(OWNER, undefined)).toEqual(["dm"]);
    expect(originAudienceFor(OWNER, [])).toEqual(["dm"]);
  });

  it("sends a summoned group's audience along with the request", () => {
    expect(originAudienceFor(OWNER, [GROUP])).toEqual([GROUP]);
  });

  it("uses a raw session's own key, never 'dm'", () => {
    // "dm" would be read as "the owner" on whatever session the turn lands on.
    expect(originAudienceFor(GROUP, [GROUP])).toEqual([GROUP]);
    expect(originAudienceFor(GROUP, undefined)).toEqual([GROUP]);
    expect(originAudienceFor(GROUP, ["dm"])).toEqual([GROUP]);
  });

  it("refuses to name an audience for a mixed turn", () => {
    expect(originAudienceFor(OWNER, ["dm", GROUP])).toBeUndefined();
    expect(originAudienceFor(OWNER, [GROUP, "telegram:-999"])).toBeUndefined();
  });

  it("reads the live registry, per turn", () => {
    const r = new TurnAudienceRegistry();
    expect(r.originAudience(OWNER)).toEqual(["dm"]);
    const groupTurn = r.begin(OWNER, [GROUP]);
    expect(r.originAudience(OWNER)).toEqual([GROUP]);
    const steer = r.begin(OWNER, ["dm"]);
    expect(r.originAudience(OWNER)).toBeUndefined();
    r.end(OWNER, steer);
    expect(r.originAudience(OWNER)).toEqual([GROUP]);
    r.end(OWNER, groupTurn);
    expect(r.originAudience(OWNER)).toEqual(["dm"]);
  });
});

describe("a memory job's turn (the rollup nudge carrying the pass)", () => {
  it("is the job's for the memory tools while it runs, and only then; a turn or background work beside it makes it the owner's; an unmarked background turn's is a message's", async () => {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hi" }));
    await drainQueue(agent);

    const seen: Array<string | undefined> = [];
    mockSdk.responseFn = async (text: string) => {
      if (text.includes("rollup with the pass")) {
        seen.push(agent.toolPorts.memoryOriginFor(OWNER));
        // An inbound turn live beside it (a steered message): no longer attributable to the job.
        const inbound = registry(agent).begin(OWNER, ["dm"]);
        seen.push(agent.toolPorts.memoryOriginFor(OWNER));
        registry(agent).end(OWNER, inbound);
        // Background work running in the session (a subagent writes through the same tools): the owner's turn.
        const background = vi.spyOn(agentInternals(agent).liveSessionManager, "hasBackgroundWork").mockReturnValue(true);
        seen.push(agent.toolPorts.memoryOriginFor(OWNER));
        background.mockRestore();
      }
      if (text.includes("plain job")) seen.push(agent.toolPorts.memoryOriginFor(OWNER));
      return "NO_REPLY";
    };
    await agent.handleCronMessage("rollup with the pass", OWNER, { suppressDelivery: true, memoryOrigin: "pass:2026-12-13" });
    await agent.handleCronMessage("plain job", OWNER);
    await drainQueue(agent);

    // A background turn its producer did not mark (a nudge, a tool's answer) may relay the owner's words.
    expect(seen).toEqual(["pass:2026-12-13", undefined, undefined, undefined]);
    expect(agent.toolPorts.memoryOriginFor(OWNER)).toBeUndefined();
    await agent.stop();
  });
});

describe("the `auto` origin: only a scheduled job's or a heartbeat's turn, marked by what runs it", () => {
  async function ownerAgent() {
    ownerConfig();
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hi" }));
    await drainQueue(agent);
    const seen: Array<string | undefined> = [];
    mockSdk.responseFn = async () => {
      seen.push(agent.toolPorts.memoryOriginFor(OWNER));
      return "NO_REPLY";
    };
    return { agent, tg, seen };
  }

  it("a scheduled job's turn writes as `auto`; with background work in the session it is a message's, as a memory job's is", async () => {
    const { agent, seen } = await ownerAgent();
    await agent.handleCronMessage("scheduled job", OWNER, { memoryOrigin: "auto" });
    const background = vi.spyOn(agentInternals(agent).liveSessionManager, "hasBackgroundWork").mockReturnValue(true);
    await agent.handleCronMessage("scheduled job beside a subagent", OWNER, { memoryOrigin: "auto" });
    background.mockRestore();
    expect(seen).toEqual(["auto", undefined]);
    await agent.stop();
  });

  it("a heartbeat's turn writes as `auto`", async () => {
    const { agent, seen } = await ownerAgent();
    await agent.handleContinuity("System: Free time.");
    await drainQueue(agent);
    expect(seen).toEqual(["auto"]);
    expect(agent.toolPorts.memoryOriginFor(OWNER)).toBeUndefined();
    await agent.stop();
  });

  it("a scheduled turn or a heartbeat handed the owner's own words in a note writes as a message's turn", async () => {
    const { agent, seen } = await ownerAgent();
    const queue = (note: string) => agentInternals(agent).pendingNotesQueue.queueNote(OWNER, note);
    // A message a restart cut short, as its first delivery is written (no retry prefix).
    const interrupted = () => formatTomoEvent("inbox", "Tomo restarted before answering:\n[Alex]: remember I moved the dentist to Friday", { name: "interrupted" });
    queue(interrupted());
    await agent.handleCronMessage("scheduled job", OWNER, { memoryOrigin: "auto" });
    queue(interrupted());
    await agent.handleContinuity("System: Free time.");
    await drainQueue(agent);
    // A message to a sub-session that was too old to deliver.
    queue(formatTomoEvent("inbox", "Before Tomo restarted the owner sent this to sub-session s3: use the blue one", { name: "stale-task-message" }));
    await agent.handleCronMessage("scheduled job", OWNER, { memoryOrigin: "auto" });
    // What the owner told a sub-session, mirrored into this turn.
    const mirror = vi.spyOn(agentInternals(agent).wakes, "takeMirrorNote").mockReturnValueOnce({ key: OWNER, prefix: "MIRROR\n\n", upTo: {} });
    await agent.handleCronMessage("scheduled job", OWNER, { memoryOrigin: "auto" });
    mirror.mockRestore();
    // The make-up memory pass: what it saves is what the owner said that day. Queued as the tool path does it.
    agent.toolPorts.dailyRolledUp(OWNER, "2020-01-02");
    await agent.handleCronMessage("scheduled job", OWNER, { memoryOrigin: "auto" });
    agent.toolPorts.dailyRolledUp(OWNER, "2020-01-03");
    await agent.handleContinuity("System: Free time.");
    await drainQueue(agent);
    // Any other note leaves it a scheduled turn's, and so is the next one with none.
    queue(formatTomoEvent("inbox", "A build finished.", { name: "notice" }));
    await agent.handleCronMessage("scheduled job", OWNER, { memoryOrigin: "auto" });
    await agent.handleContinuity("System: Free time.");
    await drainQueue(agent);
    expect(seen).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, "auto", "auto"]);
    await agent.stop();
  });

  it("what the owner typed in the terminal is a message's turn", async () => {
    const { agent, seen } = await ownerAgent();
    await agent.handleWatchChat("from the terminal");
    await drainQueue(agent);
    expect(seen).toEqual([undefined]);
    await agent.stop();
  });

  it("the turn that answers a message a restart cut short is a message's turn", async () => {
    const { agent, tg, seen } = await ownerAgent();
    await agentInternals(agent).backgroundTurns.runInterruptedWake(OWNER, "Tomo has just started again. [Alex]: where were we?", { channel: tg, chatId: "12345" });
    expect(seen).toEqual([undefined]);
    await agent.stop();
  });

  it("the turn the CLI starts when a subagent the owner asked for finishes is a message's turn", async () => {
    const { agent } = await ownerAgent();
    const request = agentInternals(agent).backgroundTurns.createUnownedTurnRequest(OWNER)!;
    expect(agent.toolPorts.memoryOriginFor(OWNER)).toBeUndefined();
    await request.resolve("the subagent finished");
    await agent.stop();
  });
});
