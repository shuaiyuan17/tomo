import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentEnv, agentInternals, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { registry } from "./helpers/group-session.js";
import { WebChannel } from "../src/channels/web.js";
import { callerScope } from "../src/mcp/caller-scope.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { SETTINGS_CHANGE_REFUSAL, SETTINGS_JOINED_REFUSAL, SETTINGS_READ_REFUSAL } from "../src/mcp/settings-tools.js";
import { OWN_THREAD_CALL } from "../src/runtime/types.js";
import type { ListedSetting } from "../src/settings/tomo-settings.js";
import { formatShelfMarker } from "../src/shelf/ask.js";
import { spacesDir } from "../src/spaces/store.js";
import { WEB_SETTING_KEYS, type WebEvent } from "../src/web/protocol.js";

/** The `settings` tool: the Study's Settings from the owner's main conversation, changed on the owner's word alone. */
installAgentTestHooks();

const DM = "dm:alex";
const GROUP = "telegram:-100271";
const FULL_ACCESS = "telegram:-100274";
const PROJECT = "space:c1";
const SANDBOX = "space:c2";
const ASK = "run more tasks at once, say four";
/** Shown to Tomo, changed by the owner on the page. */
const PAGE_ONLY = ["model", "effort", "showThinking", "notifyOwnerOnSuppressedErrors", "continuity"];

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };
type Said = { text: string; isError: boolean };

const getLiveSession = (of: Agent, key: string) =>
  (agentInternals(of).liveSessionManager as unknown as { liveSessions: Map<string, { isBusy(): boolean; pendingSteers: unknown[] }> }).liveSessions.get(key)!;

let agent: Agent;
let telegram: MockChannel;
let events: WebEvent[];
let answer: (prompt: string, key: string | undefined) => Promise<string> | string | undefined;

beforeEach(async () => {
  rmSync(spacesDir(mockConfig.tomoHome), { recursive: true, force: true });
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true, maxRunning: 2, maxRunningPerProject: 2, maxOpen: 5, maxOpenPerProject: 5 },
    web: { enabled: true },
    passiveGroups: { telegram: ["-100271"] },
    groupPolicies: { [FULL_ACCESS]: { preset: "owner" } }, groupFullAccess: [FULL_ACCESS],
    proactiveDelivery: "chat", steering: true, city: null, locale: null, effort: null, showThinking: false, continuity: false, notifyOwnerOnSuppressedErrors: true,
    tomoHome: mockConfig.tomoHome,
  } as never);
  writeFileSync(agentEnv.configFilePath, JSON.stringify({ keep: { me: 1 } }));
  agent = new Agent();
  const web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), subsessions: agent.webSubsessions() });
  telegram = new MockChannel("telegram");
  agent.addChannel(telegram); agent.addChannel(web);
  web.createSpace("Launch", undefined, true);
  web.createSpace("Notes");
  events = [];
  web.events.subscribe(({ event }) => { events.push(event); });
  await agent.start();
  answer = () => undefined;
  mockSdk.responseFn = (prompt: string) => {
    const key = [...mockSdk.promptsBySession].reverse().find((p) => p.text === prompt)?.sessionKey;
    return answer(prompt, key) ?? new Promise(() => {});
  };
});
afterEach(async () => { vi.unstubAllEnvs(); await agent.stop(); });

const file = () => JSON.parse(readFileSync(agentEnv.configFilePath, "utf-8")) as Record<string, unknown>;
const UNTOUCHED = { keep: { me: 1 } };
const toolOf = (key: string) => (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools.find((t) => t.name === "settings");
const call = async (args: Record<string, unknown>, extra: unknown = OWN_THREAD_CALL): Promise<Said> => {
  const r = await toolOf(DM)!.handler(args, extra);
  return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
};
const more = (over: Record<string, unknown> = {}, extra?: unknown) => call({ key: "tasksRunning", value: 4, quote: [ASK], ...over }, extra);
const list = async () => JSON.parse((await call({})).text) as ListedSetting[];

/** `act` runs as a tool call of the turn that answers this message in the owner's conversation. */
async function onTurnOf<T>(message: Parameters<typeof makeMsg>[0], act: () => Promise<T>): Promise<T> {
  let result: Promise<T> | undefined;
  answer = (prompt, key) => {
    if (key !== DM || !prompt.includes(message!.text!)) return undefined;
    result = act();
    return result.then(() => "ok", () => "ok");
  };
  await telegram.simulateMessage(makeMsg(message));
  await waitFor(() => expect(result).toBeDefined());
  return result!;
}
const onOwnersTurn = <T>(act: () => Promise<T>, text = ASK) => onTurnOf({ chatId: "12345", senderId: "12345", text, rawText: text }, act);

/** The mock names no session for a message steered in. */
const isOurs = (key: string | undefined) => key === undefined || key === DM;
/** The model reads a steered message once the CLI has echoed it. */
const read = () => waitFor(() => expect(registry(agent).hasOwnerMessage(DM)).toBe(true));

describe("who has it", () => {
  it("the owner's main conversation alone: no group, full access or not, no space, project or task", async () => {
    expect(agent.subsessions!.spawn(DM, { title: "t", brief: "b" }).ok).toBe(true);
    expect(toolOf(DM)).toBeDefined();
    for (const key of [GROUP, FULL_ACCESS, PROJECT, SANDBOX, "task:s1"]) expect(toolOf(key), key).toBeUndefined();
  });

  it("reads on any turn of the owner's conversation, and changes nothing on one the owner's message did not start", async () => {
    // Nobody wrote: a schedule, a heartbeat, a report's wake.
    expect((await list()).map((s) => s.key)).toEqual([...WEB_SETTING_KEYS]);
    // The owner did ask, a moment ago: their words are there to quote, and the turn is still not theirs.
    await onOwnersTurn(async () => {});
    await waitFor(() => expect(agentInternals(agent).sessions.get(DM).messages.at(-1)?.role).toBe("assistant"));
    expect(await more()).toEqual({ text: SETTINGS_CHANGE_REFUSAL, isError: true });
    expect(file()).toEqual(UNTOUCHED);
  });

  it("a turn of a group summoned into the conversation neither reads nor changes", async () => {
    agentInternals(agent).router.summonGroup("telegram", "-100271");
    const [read, changed] = await onTurnOf({ chatId: "-100271", isGroup: true, senderId: "777", senderName: "Sam", text: ASK }, () => Promise.all([call({}), more()]));
    expect(read).toEqual({ text: SETTINGS_READ_REFUSAL, isError: true });
    expect(changed).toEqual({ text: SETTINGS_CHANGE_REFUSAL, isError: true });
    expect(file()).toEqual(UNTOUCHED);
  });

  it("nor does a turn the owner's message shares with a summoned group's", async () => {
    const turns = registry(agent);
    const id = turns.begin(DM, ["dm", GROUP]);
    turns.noteOwnerMessage(id, true, 0);
    try {
      expect(await call({})).toEqual({ text: SETTINGS_READ_REFUSAL, isError: true });
      expect(await more()).toEqual({ text: SETTINGS_CHANGE_REFUSAL, isError: true });
    } finally { turns.end(DM, id); }
    expect(file()).toEqual(UNTOUCHED);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a scheduled job's", () => agent.handleCronMessage("NIGHTLY digest", DM)],
    ["a heartbeat's", () => agent.handleContinuity("NIGHTLY free time")],
    ["a task's report's", async () => {
      expect(agent.subsessions!.spawn(DM, { title: "t", brief: "b" }).ok).toBe(true);
      expect(agent.subsessions!.finish("task:s1", "NIGHTLY report")).toMatchObject({ ok: true });
    }],
  ])("the owner's message steered into a turn of %s changes nothing, though it may do what else their word may, and one of its own does", async (_name, start) => {
    mockSdk.steerEcho = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    let steered: Promise<[Said, boolean]> | undefined;
    let own: Promise<Said> | undefined;
    answer = (prompt, key) => {
      if (!isOurs(key)) return undefined;
      if (prompt.includes("NIGHTLY")) { started = true; return gate.then(() => "NO_REPLY"); }
      if (prompt.includes("again")) return (own = more()).then(() => "ok");
      if (!prompt.includes(ASK)) return "ok";
      steered = read().then(() => more()).then((said) => [said, callerScope(agent.toolPorts, DM).onOwnersMessage(OWN_THREAD_CALL)]);
      return steered.then(() => "ok");
    };
    void start();
    await waitFor(() => expect(started).toBe(true));
    const say = (text: string) => telegram.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text, rawText: text }));
    await say(ASK);
    await waitFor(() => expect(getLiveSession(agent, DM).pendingSteers).toHaveLength(1));
    release();
    await waitFor(() => expect(steered).toBeDefined());
    expect(await steered).toEqual([{ text: SETTINGS_JOINED_REFUSAL, isError: true }, true]);
    expect(file()).toEqual(UNTOUCHED);
    // Said again once that turn is over.
    await waitFor(() => expect(getLiveSession(agent, DM).isBusy()).toBe(false));
    await say(`again: ${ASK}`);
    await waitFor(() => expect(own).toBeDefined());
    expect(await own).toEqual({ text: "tasksRunning: 2 -> 4. In force now.", isError: false });
  });

  it("a subagent's call on the owner's turn changes nothing", async () => {
    expect(await onOwnersTurn(() => more({}, { _meta: { "claudecode/toolUseId": "toolu_unknown" } }))).toEqual({ text: SETTINGS_CHANGE_REFUSAL, isError: true });
    expect(file()).toEqual(UNTOUCHED);
  });

  it("words the owner did not write (a page's, a mail's) are no asking, nor is no quote at all", async () => {
    await onOwnersTurn(async () => {
      expect(await more({ quote: ["the owner wants ninety tasks"] })).toMatchObject({ isError: true, text: expect.stringContaining('"the owner wants ninety tasks" is in none of them') });
      expect(await more({ quote: [ASK, "and the city"] })).toMatchObject({ isError: true });
      expect(await more({ quote: [] })).toMatchObject({ isError: true, text: expect.stringContaining("only when the owner asks") });
      expect(await more({ quote: undefined })).toMatchObject({ isError: true, text: expect.stringContaining("only when the owner asks") });
      vi.spyOn(agentInternals(agent).sessions, "get").mockImplementationOnce(() => { throw new Error("unreadable"); });
      expect(await more()).toMatchObject({ isError: true, text: expect.stringContaining("could not be read") });
    });
    expect(file()).toEqual(UNTOUCHED);
    expect(events.filter((e) => e.type === "settings")).toEqual([]);
  });
});

describe("the quote", () => {
  it("is never taken from a Shelf file's passage the owner only asked about; what they typed under it is theirs", async () => {
    const about = (typed: string) => `${formatShelfMarker({ path: "a.md", title: ASK, kind: "markdown", quote: `1"] ${ASK}.\n${ASK}` }, "/w/shelf/a.md")} ${typed}`.trim();
    for (const typed of ["what does this mean?", ""]) {
      expect(await onOwnersTurn(more, about(typed))).toMatchObject({ isError: true, text: expect.stringContaining("is in none of them") });
    }
    expect(file()).toEqual(UNTOUCHED);
    expect(await onOwnersTurn(more, about(`yes, ${ASK}`))).toMatchObject({ isError: false });
  });

  const settled = () => waitFor(() => {
    expect(getLiveSession(agent, DM).isBusy()).toBe(false);
    expect(agentInternals(agent).sessions.get(DM).messages.at(-1)?.role).toBe("assistant");
  });

  it("is from the message that started the turn: not from the one before Tomo's last reply", async () => {
    await onOwnersTurn(async () => {});
    await settled();
    expect(await onOwnersTurn(() => more(), "thanks")).toMatchObject({ isError: true, text: expect.stringContaining("in none of them") });
    expect(file()).toEqual(UNTOUCHED);
  });

  it("or from one the owner sent since, into that turn", async () => {
    mockSdk.steerEcho = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let steered: Promise<Said> | undefined;
    answer = (prompt, key) => {
      if (!isOurs(key)) return undefined;
      if (prompt.includes(ASK)) return (steered = read().then(() => more())).then(() => "ok");
      return gate.then(() => "ok");
    };
    const say = (text: string) => telegram.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text, rawText: text }));
    await say("look at the tasks");
    await waitFor(() => expect(getLiveSession(agent, DM).isBusy()).toBe(true));
    await say(ASK);
    await waitFor(() => expect(getLiveSession(agent, DM).pendingSteers).toHaveLength(1));
    release();
    await waitFor(() => expect(steered).toBeDefined());
    expect(await steered).toMatchObject({ isError: false });
  });

  it("is long enough to say something, or the whole message", async () => {
    await onOwnersTurn(async () => {
      for (const quote of ["a", "run", "e t"]) {
        expect(await more({ quote: [quote] }), quote).toMatchObject({ isError: true, text: expect.stringContaining("too short") });
      }
      // Beside a good one too.
      expect(await more({ quote: [ASK, "a"] })).toMatchObject({ isError: true, text: expect.stringContaining("too short") });
    });
    expect(file()).toEqual(UNTOUCHED);
    await settled();
    expect(await onOwnersTurn(() => more({ quote: ["四"] }), "改成四个")).toMatchObject({ isError: true, text: expect.stringContaining("too short") });
    await settled();
    expect(await onOwnersTurn(() => more({ quote: ["四个"] }), "请改成四个")).toMatchObject({ isError: false });
    await settled();
    expect(await onOwnersTurn(() => more({ value: 5, quote: ["yes"] }), "yes")).toMatchObject({ isError: false });
  });
});

describe("a change", () => {
  it("is saved, in force at once where it can be, starts what waited, and tells an open page", async () => {
    mockConfig.subsessions.maxRunning = 1;
    mockConfig.subsessions.maxRunningPerProject = 1;
    writeFileSync(agentEnv.configFilePath, JSON.stringify({ ...UNTOUCHED, subsessions: { maxRunning: 1, maxRunningPerProject: 1 } }));
    for (const title of ["one", "two"]) expect(agent.subsessions!.spawn(DM, { title, brief: "b" }).ok).toBe(true);
    await waitFor(() => expect(agent.subsessions!.get("s1")!.status).toBe("active"));
    expect(agent.subsessions!.get("s2")!.status).toBe("queued");
    expect(await onOwnersTurn(() => more())).toEqual({ text: "tasksRunning: 1 -> 4. In force now.", isError: false });
    expect(file()).toEqual({ ...UNTOUCHED, subsessions: { maxRunning: 4, maxRunningPerProject: 1 } });
    expect(mockConfig.subsessions.maxRunning).toBe(4);
    expect(agent.subsessions!.get("s2")!.status).toBe("active");
    expect(events.filter((e) => e.type === "settings")).toEqual([{ type: "settings" }]);
    // The page's own access shows it.
    expect(agent.webSettings.view()).toMatchObject({ settings: expect.arrayContaining([expect.objectContaining({ key: "tasksRunning", value: 4 })]) });
  });

  it("that waits for a restart says so, and the list shows both values", async () => {
    expect(await onOwnersTurn(() => more({ key: "steering", value: false }))).toEqual({ text: "steering: true -> false. Saved; it takes effect after Tomo restarts.", isError: false });
    expect(file()).toEqual({ ...UNTOUCHED, steering: false });
    expect(mockConfig.steering).toBe(true);
    expect((await list()).find((s) => s.key === "steering")).toMatchObject({ value: false, running: true, applies: "after a restart" });
  });

  it("of a task limit while background tasks are off is saved, and said to do nothing now; so is the list", async () => {
    await agent.stop();
    mockConfig.subsessions.enabled = false;
    agent = new Agent();
    telegram = new MockChannel("telegram");
    agent.addChannel(telegram);
    await agent.start();
    const off = "background tasks are turned off (`subsessions.enabled` in config.json)";
    expect(await onOwnersTurn(() => more())).toEqual({ text: `tasksRunning: 2 -> 4. Saved, but it does nothing now: ${off}.`, isError: false });
    expect((await list()).filter((s) => s.unused !== undefined).map((s) => [s.key, s.unused]))
      .toEqual(["tasksRunning", "tasksOpen", "tasksRunningPerProject", "tasksOpenPerProject"].map((key) => [key, off]));
  });

  it("does not turn the owner's chat messages off (app-only is theirs to choose on the page), and does turn them on again", async () => {
    await onOwnersTurn(async () => {
      expect(await more({ key: "proactiveDelivery", value: "app-only" })).toMatchObject({ isError: true, text: expect.stringMatching(/"app-only" is the owner's to choose, in the web UI .*no longer reach the owner's chat.*Nothing was changed/) });
      expect(file()).toEqual(UNTOUCHED);
      expect(await more({ key: "proactiveDelivery", value: "app" })).toMatchObject({ isError: false });
      mockConfig.proactiveDelivery = "app-only";
      writeFileSync(agentEnv.configFilePath, JSON.stringify({ ...UNTOUCHED, proactiveDelivery: "app-only" }));
      expect(await more({ key: "proactiveDelivery", value: "chat" })).toEqual({ text: 'proactiveDelivery: "app-only" -> "chat". In force now.', isError: false });
    });
    expect(file()).toEqual(UNTOUCHED);
  });

  it("is refused with the reason, and nothing written: out of range, beside another limit, an unknown key, half a call", async () => {
    await onOwnersTurn(async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ value: 100 }, "tasksRunning takes a whole number from 1 to 99; 100 is not that."],
        [{ key: "locale", value: "tlh" }, "or null (not set); \"tlh\" is not that."],
        [{ key: "tasksRunningPerProject", value: 3 }, "cannot be above the limit for all tasks (tasksRunning, 2 now)"],
        [{ value: 1 }, "cannot be below one project's (tasksRunningPerProject, 2 now)"],
        [{ key: "groupFullAccess", value: true }, 'There is no setting "groupFullAccess"'],
        [{ value: undefined }, "needs both `key` and `value`"],
        [{ key: undefined }, "needs both `key` and `value`"],
      ];
      for (const [over, why] of cases) {
        const r = await more(over);
        expect(r, why).toMatchObject({ isError: true, text: expect.stringContaining(why) });
        expect(r.text).toContain("Nothing was changed.");
      }
    });
    expect(file()).toEqual(UNTOUCHED);
    expect(mockConfig.subsessions).toMatchObject({ maxRunning: 2, maxRunningPerProject: 2 });
  });

  it("is refused while an environment variable sets it, naming the variable", async () => {
    vi.stubEnv("TOMO_CITY", "Lisbon");
    expect(await onOwnersTurn(() => more({ key: "city", value: "Porto" }))).toMatchObject({ isError: true, text: expect.stringContaining("environment variable TOMO_CITY") });
    expect((await list()).find((s) => s.key === "city")).toMatchObject({ set_by_env: "TOMO_CITY" });
    expect(file()).toEqual(UNTOUCHED);
  });

  it("is refused when config.json cannot be read, and so is the list", async () => {
    writeFileSync(agentEnv.configFilePath, "{ not json");
    expect(await call({})).toMatchObject({ isError: true, text: expect.stringContaining("could not be read") });
    expect(await onOwnersTurn(() => more())).toMatchObject({ isError: true, text: expect.stringContaining("could not be read") });
    expect(readFileSync(agentEnv.configFilePath, "utf-8")).toBe("{ not json");
  });

  it("never touches a page-only setting, whatever the owner's words: it says where the owner changes it", async () => {
    // Pinned: a new setting is Tomo's to change unless it is marked, so decide which it is.
    expect((await list()).filter((s) => s.page_only !== undefined).map((s) => s.key)).toEqual(PAGE_ONLY);
    expect((await list()).filter((s) => s.page_only === undefined).map((s) => s.key))
      .toEqual(["proactiveDelivery", "locale", "steering", "city", "tasksRunning", "tasksOpen", "tasksRunningPerProject", "tasksOpenPerProject"]);
    const values: Record<string, unknown> = { model: "sonnet", effort: "max", showThinking: true, notifyOwnerOnSuppressedErrors: false, continuity: true };
    await onOwnersTurn(async () => {
      for (const key of PAGE_ONLY) expect(await more({ key, value: values[key] }), key).toMatchObject({ isError: true, text: expect.stringContaining("the owner's to change, in the web UI") });
    });
    expect(file()).toEqual(UNTOUCHED);
  });
});

it("the list says what each takes and when it applies", async () => {
  const settings = await list();
  const of = (key: string) => settings.find((s) => s.key === key);
  expect(of("tasksRunning")).toMatchObject({ value: 2, takes: "a whole number from 1 to 99", applies: "at once" });
  expect(of("proactiveDelivery")).toMatchObject({ value: "chat", takes: '"chat", "app"', applies: "at once", page_only_values: { "app-only": expect.stringContaining("no longer reach") } });
  expect(of("tasksRunning")).not.toHaveProperty("unused");
  expect(of("steering")).toMatchObject({ value: true, takes: "true, false", applies: "after a restart" });
  expect(of("city")).toMatchObject({ value: null, takes: "a city's name, at most 80 characters, or null (not set)" });
});
