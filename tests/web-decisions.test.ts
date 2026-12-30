import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { Agent, MockChannel, SessionStore, agentInternals, installAgentTestHooks, makeMsg, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { WebChannel } from "../src/channels/web.js";
import { OwnerQuestions } from "../src/agent/owner-questions.js";
import { OwnerQuestionStore } from "../src/owner-questions/store.js";
import { WebRequestJournal } from "../src/web/request-journal.js";
import { webSessionId } from "../src/web/owner.js";
import { sharedTomoDb } from "../src/db/index.js";
import type { WebDecision } from "../src/web/decision-protocol.js";
import type { WebEvent } from "../src/web/protocol.js";

// A pick made in the app, through the real Agent and web channel: the server
// goes by the option's number and its own words, the first answer stands, and
// an answer whose message never arrived leaves its question open.

installAgentTestHooks();

const DM = "dm:alex";
const PHONE = "+15550100";
const PLACES = [{ label: "The barn", detail: "seats sixty" }, { label: "The hall" }];

let agent: Agent;
let chat: MockChannel;
let web: WebChannel;
let events: WebEvent[];
const journalPath = () => join(mockConfig.tomoHome, "data", "web", "requests.jsonl");

/** A run of the daemon over what the last one left on disk. */
async function boot(): Promise<void> {
  agent = new Agent();
  chat = new MockChannel("imessage");
  chat.sendIds = true;
  agent.addChannel(chat);
  web = new WebChannel(mockConfig.owner, undefined, { journal: new WebRequestJournal(journalPath()), questions: agent.webQuestions(), subsessions: agent.webSubsessions() });
  vi.spyOn(web, "ownerConversationServing").mockReturnValue(true);
  events = [];
  web.events.subscribe(({ event }) => { events.push(event); });
  agent.addChannel(web);
  await agent.start();
}
beforeEach(async () => {
  resetConfig({
    identities: [{ name: "alex", channels: { imessage: PHONE }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, web: { enabled: true }, inbox: true, tomoHome: mockConfig.tomoHome,
  } as never);
  mockSdk.responseFn = () => "NO_REPLY";
  await boot();
});
afterEach(async () => { vi.restoreAllMocks(); await agent.stop(); rmSync(journalPath(), { force: true }); });

const parts = () => (agent as unknown as { parts: { ownerQuestions: { ask(conversation: string, input: object): Promise<{ ok: boolean; error?: string }> }; inboundDispatcher: { deps: { queue: { dispatchInbound(...args: unknown[]): boolean } } } } }).parts;
async function ask(question = "Which place?", over: object = {}): Promise<number> {
  const asked = await parts().ownerQuestions.ask(DM, { question, choices: { options: PLACES }, ...over });
  expect(asked.ok, asked.error).toBe(true);
  return web.decisionsFor().at(-1)!.id;
}
const now = (id: number): WebDecision => web.decisionsFor([id])[0]!;
const click = (id: number, option: number, requestId: string = randomUUID()) => web.answerDecision(id, { requestId, option }).decision;
const type = (text: string, requestId: string = randomUUID()) => web.receive({ requestId, text });
const refusal = (act: () => unknown) => { try { act(); return "none"; } catch (err) { return (err as { code?: string }).code; } };
const prompts = () => mockSdk.promptsBySession.filter((p) => p.sessionKey === DM).map((p) => p.text);
const picksRead = () => prompts().join("\n").match(/\[The owner picked option \d/g) ?? [];
const recorded = () => agentInternals(agent).sessions.get(DM).messages;
/** What a crash leaves: the message is taken, and nothing ever reads it. */
const diesOnceQueued = () => vi.spyOn(parts().inboundDispatcher.deps.queue, "dispatchInbound").mockReturnValue(true);
const restart = async () => { vi.restoreAllMocks(); await agent.stop(); await boot(); };

describe("a click on an option", () => {
  it("is the pick: Tomo reads the option's own words, and the record says what was picked and no more is said", async () => {
    const id = await ask();
    const requestId = randomUUID();
    expect(click(id, 1, requestId)).toMatchObject({ id, sessionId: webSessionId(DM), state: "picked", picked: [1], answeredOn: "web" });
    await waitFor(() => expect(picksRead()).toEqual(["[The owner picked option 2"]));
    expect(prompts().at(-1)).toContain('"The hall", as their answer to the question "Which place?"');
    expect(recorded().find((m) => m.requestId === requestId)).toMatchObject({ role: "user", channel: "web", picked: { id, options: [1], labels: ["The hall"] } });
    // No bubble of its own: the request names no text.
    const told = events.flatMap((e) => e.type === "request" && e.request.requestId === requestId ? [e.request] : []);
    expect(told[0]).toMatchObject({ picked: true });
    expect(told.every((request) => request.text === undefined)).toBe(true);
    expect(events.flatMap((e) => e.type === "decision" ? [e.decision.state] : [])).toEqual(["open", "picked"]);
  });

  it("carries a task's question back under its title, and never its id", async () => {
    const service = agent.subsessions!;
    expect(service.spawn(DM, { title: "Book the venue", brief: "Book it." }).ok).toBe(true);
    await waitFor(() => expect(service.get("s1")?.lastTurnAt).toBeDefined());
    await service.ask("task:s1", "Which place?", { options: PLACES });
    const id = await ask(undefined, { question: undefined, choices: undefined, task: "s1" });
    expect(now(id)).toMatchObject({ task: { title: "Book the venue" }, question: "Which place?" });
    expect(JSON.stringify(now(id))).not.toContain("s1");
    click(id, 0);
    await waitFor(() => expect(prompts().at(-1)).toContain("sub-session s1"));
  });

  it("is refused for an option or a question that is not there, and for a request id used before", async () => {
    const id = await ask();
    expect(refusal(() => click(id, 2))).toBe("invalid_answer");
    expect(refusal(() => click(id + 1, 0))).toBe("decision_unknown");
    const used = randomUUID();
    await type("Hello", used);
    expect(refusal(() => click(id, 0, used))).toBe("request_id_conflict");
  });

  it("never asks for a question that did not go out", async () => {
    chat.send = async () => { throw new Error("no line"); };
    await parts().ownerQuestions.ask(DM, { question: "Which place?", choices: { options: PLACES } });
    const [row] = sharedTomoDb(mockConfig.dbPath).all<{ id: number }>("SELECT id FROM owner_questions");
    expect(now(row!.id)?.state ?? "withdrawn").toBe("withdrawn");
  });
});

describe("the first answer stands", () => {
  it("over a second click, from the same page or another one, which is told what stands", async () => {
    const id = await ask();
    const first = randomUUID();
    click(id, 0, first);
    expect(click(id, 1)).toMatchObject({ state: "picked", picked: [0] });
    // The same request again, its answer lost on the way.
    expect(click(id, 0, first)).toMatchObject({ state: "picked", picked: [0] });
    await waitFor(() => expect(picksRead()).toHaveLength(1));
    await type("And then?");
    await waitFor(() => expect(prompts().at(-1)).toContain("And then?"));
    expect(picksRead()).toEqual(["[The owner picked option 1"]);
  });

  it("over a click after words, and over words after a click", async () => {
    const typed = await ask();
    await type("neither, somewhere smaller");
    expect(click(typed, 0)).toMatchObject({ state: "typed", answeredOn: "web" });
    const clicked = await ask("Which day?");
    click(clicked, 1);
    await type("2");
    expect(now(clicked)).toMatchObject({ state: "picked", picked: [1] });
    await waitFor(() => expect(prompts().at(-1)).toMatch(/2$/));
    expect(picksRead()).toHaveLength(1);
  });

  it("when a digit in another chat came first: the pages hear of it at once, with where it was answered", async () => {
    vi.mocked(web.ownerConversationServing).mockReturnValue(false);
    const id = await ask();
    await chat.simulateMessage(makeMsg({ chatId: PHONE, senderId: PHONE, text: "2", rawText: "2" }));
    expect(events.filter((e) => e.type === "decision").at(-1)).toMatchObject({ decision: { id, state: "picked", picked: [1], answeredOn: "imessage" } });
    expect(click(id, 0)).toMatchObject({ picked: [1], answeredOn: "imessage" });
    await waitFor(() => expect(picksRead()).toHaveLength(1));
  });

  it("and a question that needs no answer any more takes none", async () => {
    const id = await ask();
    await ask("Which place, now that the barn is gone?");
    expect(events.flatMap((e) => e.type === "decision" && e.decision.id === id ? [e.decision.state] : [])).toEqual(["open", "withdrawn"]);
    const sent = prompts().length;
    expect(click(id, 0).state).toBe("withdrawn");
    expect(prompts()).toHaveLength(sent);
  });
});

it("takes no pick for a question of a group or a project: the page answers for the owner's own conversation alone", async () => {
  const store = new OwnerQuestionStore(mockConfig.dbPath);
  const sent = prompts().length;
  for (const conversation of ["telegram:-100271", "space:c1"]) {
    const { id } = store.open({ conversation, question: "Which place?", choices: { options: PLACES } });
    store.showing(id, "telegram", "-100271");
    store.sent(id, ["m1"]);
    refusal(() => click(id, 0));
    expect(store.get(id), conversation).toMatchObject({ state: "open" });
  }
  expect(prompts()).toHaveLength(sent);
});

describe("an answer that does not arrive", () => {
  it("is refused with the options back, when the message cannot be queued", async () => {
    const id = await ask();
    for (const queue of [() => false, () => { throw new Error("disk full"); }]) {
      vi.spyOn(parts().inboundDispatcher.deps.queue, "dispatchInbound").mockImplementation(queue);
      expect(refusal(() => click(id, 0))).toBe("ingress_refused");
      expect(now(id)).toMatchObject({ state: "open" });
      expect(now(id).picked).toBeUndefined();
    }
    vi.restoreAllMocks();
    expect(click(id, 0).state).toBe("picked");
  });

  it("opens its question again after a crash, and nothing else is said of a click", async () => {
    const id = await ask();
    diesOnceQueued();
    expect(click(id, 0).state).toBe("picked");
    await restart();
    expect(now(id).state).toBe("open");
    expect(web.interruptedAwaiting()).toEqual([]);
    expect(web.unnotifiedAtStart).toEqual([]);
    click(id, 1);
    await waitFor(() => expect(picksRead()).toEqual(["[The owner picked option 2"]));
    // And once it has arrived, the next start leaves it alone.
    await waitFor(() => expect(recorded().some((m) => m.picked)).toBe(true));
    await restart();
    expect(now(id)).toMatchObject({ state: "picked", picked: [1] });
  });

  it("does so for a digit too, and for words, which stay for the owner to send again", async () => {
    const digit = await ask();
    diesOnceQueued();
    await type("2");
    expect(now(digit).state).toBe("picked");
    await restart();
    expect(now(digit).state).toBe("open");
    expect(web.interruptedAwaiting()).toEqual([]);
    diesOnceQueued();
    const words = randomUUID();
    await type("neither", words);
    expect(now(digit).state).toBe("typed");
    await restart();
    expect(now(digit).state).toBe("open");
    expect(web.interruptedAwaiting()).toEqual([words]);
  });

  it("stays settled when the crash came after the message was recorded", async () => {
    const id = await ask();
    const requestId = randomUUID();
    click(id, 0, requestId);
    await waitFor(() => expect(recorded().some((m) => m.requestId === requestId)).toBe(true));
    // The run that never got to write that the turn ended.
    rmSync(journalPath());
    const journal = new WebRequestJournal(journalPath());
    journal.load();
    journal.recordReceived(requestId, "0".repeat(64), "The barn", Date.now());
    sharedTomoDb(mockConfig.dbPath).run("UPDATE owner_questions SET answered_request = ? WHERE id = ?", requestId, id);
    await restart();
    expect(now(id)).toMatchObject({ state: "picked", picked: [0] });
  });

  it("opens nothing again beside a newer question", async () => {
    const id = await ask();
    diesOnceQueued();
    click(id, 0);
    vi.restoreAllMocks();
    vi.spyOn(web, "ownerConversationServing").mockReturnValue(true);
    const next = await ask("Which day?");
    await restart();
    expect([now(id).state, now(next).state]).toEqual(["withdrawn", "open"]);
  });

  it("stays given when the transcript cannot say that it is missing: unreadable, or read only past the question", async () => {
    const id = await ask();
    diesOnceQueued();
    const requestId = randomUUID();
    click(id, 0, requestId);
    vi.restoreAllMocks();
    await agent.stop();
    const read = vi.spyOn(SessionStore.prototype, "get").mockImplementation(() => { throw new Error("unreadable"); });
    agent = new Agent();
    const questions = agent.webQuestions();
    const unfinished = [{ id: requestId, refused: false, click: true }];
    expect(questions.reopenUnread(unfinished)).toEqual([]);
    // The file reads as nothing, or its tail begins after the question: no evidence either way.
    read.mockImplementation((key) => ({ key, messages: [{ role: "user", content: "Later", channel: "web", timestamp: Date.now() }], createdAt: 0, updatedAt: 0 }));
    expect(questions.reopenUnread(unfinished)).toEqual([]);
    expect(questions.views([id])[0]).toMatchObject({ state: "picked", picked: [0] });
    // Still to be told: a start that can read it opens the question.
    read.mockRestore();
    expect(questions.reopenUnread(unfinished)).toEqual([requestId]);
    expect(questions.views([id])[0]!.state).toBe("open");
    await boot();
  });

  it("opens its question again when the crash came between the refusal and that", async () => {
    const id = await ask();
    const dispatch = vi.spyOn(parts().inboundDispatcher.deps.queue, "dispatchInbound").mockReturnValue(false);
    vi.spyOn(OwnerQuestions.prototype, "notArrived").mockImplementation(() => {});
    click(id, 0);
    expect(dispatch).toHaveBeenCalled();
    expect(now(id).state).toBe("picked");
    await restart();
    expect(now(id).state).toBe("open");
    expect(web.interruptedAwaiting()).toEqual([]);
  });

  it("leaves nothing to say of a click cut off before it picked", async () => {
    const id = await ask();
    // The process dies in the pick: whatever it would have written after is not.
    vi.spyOn(OwnerQuestions.prototype, "choose").mockImplementation(() => { throw new Error("gone"); });
    vi.spyOn(WebRequestJournal.prototype, "recordState").mockImplementation(() => {});
    expect(refusal(() => click(id, 0))).toBe("ingress_refused");
    await restart();
    expect(now(id).state).toBe("open");
    expect([web.interruptedAwaiting(), web.unnotifiedAtStart]).toEqual([[], []]);
  });

  it("leaves everything as it was when what became of the requests cannot be read", async () => {
    const id = await ask();
    diesOnceQueued();
    click(id, 0);
    vi.spyOn(WebRequestJournal.prototype, "load").mockImplementation(() => { throw new Error("unreadable"); });
    await agent.stop();
    await boot();
    expect(now(id).state).toBe("picked");
    await restart();
    expect(now(id).state).toBe("open");
  });
});
