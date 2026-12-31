import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentEnv, agentInternals, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { registry } from "./helpers/group-session.js";
import { WebChannel } from "../src/channels/web.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { SETTINGS_CHANGE_REFUSAL, SETTINGS_READ_REFUSAL } from "../src/mcp/settings-tools.js";
import { OWN_THREAD_CALL } from "../src/runtime/types.js";
import type { ListedSetting } from "../src/settings/tomo-settings.js";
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
    turns.noteOwnerMessage(id, true);
    try {
      expect(await call({})).toEqual({ text: SETTINGS_READ_REFUSAL, isError: true });
      expect(await more()).toEqual({ text: SETTINGS_CHANGE_REFUSAL, isError: true });
    } finally { turns.end(DM, id); }
    expect(file()).toEqual(UNTOUCHED);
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
  expect(of("proactiveDelivery")).toMatchObject({ value: "chat", takes: '"chat", "app", "app-only"', applies: "at once" });
  expect(of("steering")).toMatchObject({ value: true, takes: "true, false", applies: "after a restart" });
  expect(of("city")).toMatchObject({ value: null, takes: "a city's name, at most 80 characters, or null (not set)" });
});
