import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { randomUUID } from "node:crypto";
import { Agent, MockChannel, agentInternals, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { SUBSESSION_EVENT_MS, WebChannel } from "../src/channels/web.js";
import { messageNoteNameOf } from "../src/agent/subsessions/notes.js";
import { sharedTomoDb } from "../src/db/index.js";
import type { WebEvent } from "../src/web/protocol.js";

// A task's question picked on the task's own page, through the real Agent and
// web channel: the pick goes to the task, in the write that gives it the
// answer, and it is the same question the owner's conversation shows.

installAgentTestHooks();

const DM = "dm:alex";
const GROUP = "telegram:-100";
const PHONE = "+15550100";
const PLACES = [{ label: "The barn", detail: "seats sixty" }, { label: "The hall" }];

let agent: Agent;
let chat: MockChannel;
let web: WebChannel;
let events: WebEvent[];
beforeEach(async () => {
  resetConfig({
    identities: [{ name: "alex", channels: { imessage: PHONE }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, web: { enabled: true }, inbox: true, tomoHome: mockConfig.tomoHome,
  } as never);
  // A task answers what the owner writes to it: one that says nothing is asked again.
  mockSdk.responseFn = async (prompt: string) => {
    if (prompt.includes("The owner wrote to you")) await service().reply("task:s1", "On it.");
    return "NO_REPLY";
  };
  agent = new Agent();
  chat = new MockChannel("imessage");
  chat.sendIds = true;
  agent.addChannel(chat);
  web = new WebChannel(mockConfig.owner, undefined, { questions: agent.webQuestions(), subsessions: agent.webSubsessions() });
  vi.spyOn(web, "ownerConversationServing").mockReturnValue(true);
  events = [];
  web.events.subscribe(({ event }) => { events.push(event); });
  agent.addChannel(web);
  await agent.start();
});
afterEach(async () => { vi.restoreAllMocks(); await agent.stop(); });

const service = () => agent.subsessions!;
const notes = () => agentInternals(agent).pendingNotesQueue;
const unread = (key = DM) => notes().peekNotes(key).map((n) => messageNoteNameOf(n) ?? "");
/** The owning session is not woken, so what it is told stays unread. */
const deaf = () => { agentInternals(agent).wakes.message = () => {}; };
/** A task that waits on "Which place?". */
async function waiting(parent = DM): Promise<string> {
  const spawned = service().spawn(parent, { title: "Book the venue", brief: "Book it." });
  if (!spawned.ok) throw new Error(spawned.error);
  const { id } = spawned.record;
  await waitFor(() => expect(service().get(id)?.lastTurnAt).toBeDefined());
  expect(await service().ask(`task:${id}`, "Which place?", { options: PLACES, recommended: 0 })).toMatchObject({ ok: true });
  return id;
}
/** Tomo puts the task's question to the owner. */
async function ask(task: string): Promise<void> {
  const { ownerQuestions } = (agent as unknown as { parts: { ownerQuestions: { ask(conversation: string, input: object): Promise<{ ok: boolean; error?: string }> } } }).parts;
  const asked = await ownerQuestions.ask(DM, { task });
  expect(asked.ok, asked.error).toBe(true);
}
const type = (text: string) => chat.simulateMessage(makeMsg({ chatId: PHONE, senderId: PHONE, text, rawText: text }));
const G = { groups: true, projects: true };
const page = (id: string) => web.subsession(id, G);
const listed = (id: string) => web.subsessionList(undefined, G).tasks.find((t) => t.id === id)!;
const pick = (decision: number, option: number, requestId: string = randomUUID()) => web.answerDecision(decision, { requestId, option, to: "task" }).decision;
const pickInChat = (decision: number, option: number) => web.answerDecision(decision, { requestId: randomUUID(), option }).decision;
const refusal = (act: () => unknown) => { try { act(); return "none"; } catch (err) { return (err as { code?: string }).code; } };
const rows = () => sharedTomoDb(mockConfig.dbPath).all<{ state: string; picked: string | null }>("SELECT state, picked FROM owner_questions ORDER BY id");
const taskRead = (id: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === `task:${id}`).map((p) => p.text).join("\n");
const mainRead = () => mockSdk.promptsBySession.filter((p) => p.sessionKey === DM).map((p) => p.text).join("\n");

describe("the question on its task's page", () => {
  it("is there from the moment the task asks, and asks the owner only once Tomo has put it to them", async () => {
    deaf();
    const id = await waiting();
    expect(page(id).decision).toMatchObject({ question: "Which place?", options: PLACES, recommended: 0, state: "open" });
    expect(page(id).conversation.at(-1)).toMatchObject({ kind: "ask", text: "Which place?" });
    expect(listed(id)).not.toHaveProperty("waitingOn");
    expect(page(id)).not.toHaveProperty("waitingOn");
    // Not put to them: the owner's conversation does not show it.
    expect(web.decisionsFor()).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, SUBSESSION_EVENT_MS + 50));
    events.length = 0;
    await ask(id);
    expect(listed(id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    expect(listed(id)).not.toHaveProperty("decision");
    expect(page(id).decision!.id).toBe(web.decisionsFor()[0]!.id);
    // The open pages read the tasks again: nothing in the task's own record changed.
    await waitFor(() => expect(events.some((e) => e.type === "subsessions")).toBe(true));
  });

  it("stays with the pick made in the chat until the task is told, and then goes", async () => {
    deaf();
    const id = await waiting();
    await ask(id);
    const decision = page(id).decision!.id;
    pickInChat(decision, 1);
    expect(page(id)).toMatchObject({ status: "waiting", decision: { id: decision, state: "picked", picked: [1] } });
    expect(listed(id)).not.toHaveProperty("waitingOn");
    expect(service().relay(id, "The hall.").ok).toBe(true);
    expect(page(id)).not.toHaveProperty("decision");
  });

  it("is not on a group's task, whose question is the group's", async () => {
    const id = await waiting(GROUP);
    expect(page(id)).toMatchObject({ status: "waiting" });
    expect(page(id)).not.toHaveProperty("decision");
    // Nowhere else on its page, then: its words keep them.
    expect(page(id).conversation.at(-1)!.text).toContain("The hall");
    expect(rows()).toEqual([]);
  });
});

describe("a pick on the task's page", () => {
  it("goes into the task as the owner's answer: the wait ends, the conversation keeps the label, the task reads what was picked of what", async () => {
    const id = await waiting();
    const decision = page(id).decision!.id;
    expect(pick(decision, 1)).toMatchObject({ id: decision, state: "picked", picked: [1], answeredOn: "web" });
    expect(rows()).toEqual([{ state: "picked", picked: "[1]" }]);
    expect(service().get(id)!.askViaMain).toBeUndefined();
    expect(page(id).conversation.at(-1)).toMatchObject({ from: "owner", text: "The hall" });
    expect(page(id)).not.toHaveProperty("decision");
    await waitFor(() => expect(taskRead(id)).toContain('[The owner picked option 2, "The hall", as their answer to the question "Which place?".'));
    // It is told to the task itself, not asked to pass it on.
    expect(taskRead(id)).not.toContain("pass the answer on");
  });

  it("answers the same question in the owner's conversation, and Tomo there is told not to ask or pass it on", async () => {
    const id = await waiting();
    // The question is in Tomo's hands by now.
    await waitFor(() => expect(mainRead()).toContain("Which place?"));
    await ask(id);
    const decision = page(id).decision!.id;
    pick(decision, 0);
    expect(web.decisionsFor([decision])[0]).toMatchObject({ state: "picked", picked: [0] });
    await waitFor(() => expect(events.flatMap((e) => e.type === "decision" ? [e.decision.state] : [])).toEqual(["open", "picked"]));
    // Nothing of the pick reaches Tomo as something the owner said there; a digit after it is only a digit.
    await type("2");
    await waitFor(() => expect(mainRead()).toContain("no longer waits on its question (the owner wrote to it directly)"));
    expect(mainRead()).toContain("don't pass the pick on");
    expect(mainRead()).not.toContain("The owner picked option");
    expect(rows()).toEqual([{ state: "picked", picked: "[0]" }]);
  });

  it("takes back the question Tomo has not read yet", async () => {
    deaf();
    const id = await waiting();
    const { note } = service().get(id)!.askViaMain!;
    expect(unread()).toContain(note);
    pick(page(id).decision!.id, 0);
    expect(unread()).not.toContain(note);
    expect(unread().filter((n) => n.startsWith(`${id}:retract-`))).toEqual([]);
  });
});

describe("two answers at once", () => {
  it("the task's page first: the chat's pick is told what stands, and Tomo hears of no pick", async () => {
    const id = await waiting();
    await ask(id);
    const decision = page(id).decision!.id;
    pick(decision, 1);
    expect(pickInChat(decision, 0)).toMatchObject({ state: "picked", picked: [1] });
    await waitFor(() => expect(taskRead(id)).toContain("picked option 2"));
    expect(mainRead()).not.toContain("The owner picked option");
  });

  it("the chat first: the task's page is told what stands, and the task hears it from Tomo alone", async () => {
    const id = await waiting();
    await ask(id);
    const decision = page(id).decision!.id;
    pickInChat(decision, 0);
    expect(pick(decision, 1)).toMatchObject({ state: "picked", picked: [0] });
    expect(service().get(id)).toMatchObject({ status: "waiting" });
    expect(page(id).conversation.some((entry) => entry.from === "owner")).toBe(false);
    await waitFor(() => expect(mainRead()).toContain("The owner picked option 1"));
  });

  it("the same click twice, or a second one, tells the task once", async () => {
    const id = await waiting();
    const decision = page(id).decision!.id;
    const requestId = randomUUID();
    pick(decision, 1, requestId);
    expect(pick(decision, 1, requestId)).toMatchObject({ state: "picked", picked: [1] });
    expect(pick(decision, 0)).toMatchObject({ state: "picked", picked: [1] });
    expect(page(id).conversation.filter((entry) => entry.from === "owner")).toHaveLength(1);
  });
});

describe("a pick in the chat, and words on the task's page", () => {
  const write = (id: string, text: string) => web.messageSubsession(id, { requestId: randomUUID(), text }, G);
  const inputs = (id: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === `task:${id}` && p.text.includes("The owner wrote to you"));

  it("the pick first, not passed on yet: the task gets both in one message, the pick before the words, and Tomo is told to pass nothing on", async () => {
    const id = await waiting();
    await waitFor(() => expect(mainRead()).toContain("Which place?"));
    await ask(id);
    pickInChat(page(id).decision!.id, 1);
    expect(write(id, "And book parking too.")).toMatchObject({ status: "delivered" });
    await waitFor(() => expect(inputs(id)).toHaveLength(1));
    expect(inputs(id)[0]!.text).toMatch(/\[The owner picked option 2, "The hall"[^\n]*\]\n\nAnd book parking too\./);
    // Their own bubble is what they wrote.
    expect(page(id).conversation.filter((entry) => entry.from === "owner").map((entry) => entry.text)).toEqual(["And book parking too."]);
    expect(rows()).toEqual([{ state: "picked", picked: "[1]" }]);
    await type("Thanks");
    await waitFor(() => expect(mainRead()).toContain("the sub-session has been told which. Don't ask them, and don't pass the pick on."));
    expect(mainRead()).not.toContain("you may still pass it on");
  });

  it("the words first: they are the answer, and the pick after them goes nowhere", async () => {
    const id = await waiting();
    await ask(id);
    const decision = page(id).decision!.id;
    write(id, "Neither, keep looking.");
    expect(pickInChat(decision, 1)).toMatchObject({ state: "typed" });
    await waitFor(() => expect(inputs(id)).toHaveLength(1));
    expect(taskRead(id)).not.toContain("The owner picked option");
    expect(mainRead()).not.toContain("The owner picked option");
  });

  it("the words after Tomo passed the pick on are words alone", async () => {
    const id = await waiting();
    await ask(id);
    pickInChat(page(id).decision!.id, 1);
    expect(service().relay(id, "The hall.").ok).toBe(true);
    write(id, "And book parking too.");
    await waitFor(() => expect(taskRead(id)).toContain("And book parking too."));
    expect(taskRead(id)).not.toContain("The owner picked option");
  });
});

it("a question picked on the task's page while it is on its way to a chat: what arrives there is answered already, and the task hears one answer", async () => {
  const id = await waiting();
  let arrive!: () => void;
  const onItsWay = new Promise<void>((resolve) => { arrive = resolve; });
  const send = chat.send.bind(chat);
  chat.send = async (message) => { await onItsWay; return send(message); };
  const asked = ask(id);
  await waitFor(() => expect(listed(id)).toMatchObject({ waitingOn: "owner" }));
  const decision = page(id).decision!.id;
  pick(decision, 1);
  arrive();
  await asked;
  expect(chat.sent.some((m) => m.text.includes("Which place?"))).toBe(true);
  expect(pickInChat(decision, 0)).toMatchObject({ state: "picked", picked: [1] });
  await type("1");
  await waitFor(() => expect(mainRead()).toContain("don't pass the pick on"));
  expect(rows()).toEqual([{ state: "picked", picked: "[1]" }]);
  expect(mainRead()).not.toContain("The owner picked option");
  expect(taskRead(id).match(/\[The owner picked option \d/g)).toEqual(["[The owner picked option 2"]);
});

describe("a pick that cannot stand", () => {
  it("is refused with nothing told, for an option or a question that is not there, and for one that is no task's", async () => {
    const id = await waiting();
    const decision = page(id).decision!.id;
    expect(refusal(() => pick(decision, 2))).toBe("invalid_answer");
    expect(refusal(() => pick(decision + 1, 0))).toBe("decision_unknown");
    // The owner's conversation takes none for a question it was not asked.
    expect(refusal(() => pickInChat(decision, 0))).toBe("decision_unknown");
    expect(page(id)).toMatchObject({ status: "waiting", decision: { state: "open" } });
  });

  it("leaves the task waiting and the question open when either cannot be written", async () => {
    const id = await waiting();
    const decision = page(id).decision!.id;
    const db = sharedTomoDb(mockConfig.dbPath);
    db.exec("CREATE TRIGGER no_pick BEFORE UPDATE ON owner_questions BEGIN SELECT RAISE(ABORT, 'disk'); END");
    try { expect(refusal(() => pick(decision, 1))).toBe("subsessions_unavailable"); } finally { db.exec("DROP TRIGGER no_pick"); }
    expect(page(id)).toMatchObject({ status: "waiting", decision: { state: "open" } });
    expect(page(id).conversation.some((entry) => entry.from === "owner")).toBe(false);
    expect(pick(decision, 1)).toMatchObject({ state: "picked", picked: [1] });
  });

  it("is told how it ended when the task went on first", async () => {
    const id = await waiting();
    const decision = page(id).decision!.id;
    expect(service().relay(id, "The barn.").ok).toBe(true);
    expect(pick(decision, 1)).toMatchObject({ state: "withdrawn" });
    expect(page(id).conversation.some((entry) => entry.from === "owner")).toBe(false);
  });
});
