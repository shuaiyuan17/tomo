import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, agentInternals, installAgentTestHooks, makeMsg, mockConfig, mockSdk, peekPendingNotes, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { INTERRUPTED_NOTE_MARKER } from "../src/agent/pending-notes-queue.js";
import { WebChannel } from "../src/channels/web.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { OWN_THREAD_CALL } from "../src/runtime/types.js";
import { spacesDir } from "../src/spaces/store.js";
import { webSessionId } from "../src/web/owner.js";

// task_move: the owner's main conversation moves a task between itself and a
// project. From the write on, one conversation answers for the task: what it
// had handed over unread goes along, what was read is told to the new one,
// and nothing is said twice.

installAgentTestHooks();

const DM = "dm:alex";
const PROJECT = "space:c1";
const SANDBOX = "space:c2";
const OTHER = "space:c3";
const GROUP = "telegram:-100271";

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };
type Said = { text: string; isError: boolean };

let agent: Agent;
let web: WebChannel;
let telegram: MockChannel;
/** What each conversation's model does with a prompt; the default never ends, so a turn stays open. */
let answer: (prompt: string, key: string | undefined) => Promise<string> | string | undefined;

beforeEach(async () => {
  rmSync(spacesDir(mockConfig.tomoHome), { recursive: true, force: true });
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true },
    web: { enabled: true },
    passiveGroups: { telegram: ["-100271"] },
    tomoHome: mockConfig.tomoHome,
  } as never);
  agent = new Agent();
  web = new WebChannel(mockConfig.owner, undefined, { spaces: agent.webSpaces(), subsessions: agent.webSubsessions() });
  telegram = new MockChannel("telegram");
  agent.addChannel(telegram); agent.addChannel(web);
  web.createSpace("Launch", undefined, true);
  web.createSpace("Rewrite");
  web.createSpace("Garden", undefined, true);
  await agent.start();
  answer = () => undefined;
  mockSdk.responseFn = (prompt: string) => {
    const key = [...mockSdk.promptsBySession].reverse().find((p) => p.text === prompt)?.sessionKey;
    return answer(prompt, key) ?? new Promise(() => {});
  };
});
afterEach(async () => { await agent.stop(); });

const toolsOf = (key: string) => (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools;
const call = async (key: string, name: string, args: Record<string, unknown>, extra: unknown = OWN_THREAD_CALL): Promise<Said> => {
  const tool = toolsOf(key).find((t) => t.name === name);
  if (!tool) return { text: "(no such tool)", isError: true };
  const r = await tool.handler(args, extra);
  return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
};
const promptsOf = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key).map((p) => p.text);
const task = (id: string) => agent.subsessions!.get(id)!;
const notes = (key: string, id = "s1") => peekPendingNotes(agent, key).filter((n) => new RegExp(`name="${id}[:#]`).test(n));
/** task_move as the main conversation calls it on a turn the owner's message started (who may call it at all: "is the owner's to ask for…" below). */
const move = async (id: string, to: string): Promise<Said> => {
  const owners = vi.spyOn(agentInternals(agent).turnScope.turnAudiences, "hasOwnerMessage").mockReturnValue(true);
  try { return await call(DM, "task_move", { id, to }); } finally { owners.mockRestore(); }
};
const ownerSays = (text: string) => telegram.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text, rawText: text }));
const spawnIn = (key: string, title = "Compare venues") => agent.subsessions!.spawn(key, { title, brief: "b" });

/** A task of `key` whose first turn did `during` (a call of its own tools) and ended: it runs no turn now. */
async function idleTask(key: string, during: (taskKey: string) => Promise<unknown>, status: string, id = "s1"): Promise<void> {
  const before = answer;
  answer = (prompt, at) => (at === `task:${id}` ? during(`task:${id}`).then(() => "ok") : before(prompt, at));
  expect(spawnIn(key).ok).toBe(true);
  await waitFor(() => expect(task(id).status).toBe(status));
  await waitFor(() => expect(agentInternals(agent).liveSessionManager.hasTurnInFlight?.(`task:${id}`) ?? false).toBe(false));
}
const asks = (taskKey: string) => call(taskKey, "task_ask", { question: "Mill or barn?" }, {});
const finishes = (taskKey: string) => call(taskKey, "task_finish", { report: "The mill is cheapest." }, {});

const store = () => (agent.subsessions as unknown as { store: { update(id: string, fn: (r: Record<string, unknown>) => void): unknown } }).store;
/** A turn that never ends runs on `key`: what is handed to it meanwhile stays unread. */
async function busy(key: string): Promise<void> {
  const before = promptsOf(key).length;
  await web.receive({ requestId: randomUUID(), text: "think about the launch", targetId: webSessionId(key) });
  await waitFor(() => expect(promptsOf(key).length).toBe(before + 1));
}

describe("moving a task into a project", () => {
  it("makes the project the one it answers to: its coordinator is told and gets the open question, the task is told, and its end is told to the main conversation once", async () => {
    await idleTask(DM, asks, "waiting");
    // The main conversation read the question: its wake turn took the note.
    await waitFor(() => expect(promptsOf(DM).some((p) => p.includes("Mill or barn?"))).toBe(true));
    const closed = vi.spyOn(agentInternals(agent).liveSessionManager, "closeToResume");
    const moved = await move("s1", PROJECT);
    expect(moved, moved.text).toMatchObject({ isError: false, text: expect.stringContaining("Moved s1 to space:c1. It is waiting.") });
    // Its live session goes, so the next turn is built for where it is now.
    expect(closed.mock.calls.map((c) => c[0])).toEqual(["task:s1"]);
    // A task that waits goes on waiting: the news of the move is kept for its next turn and starts none.
    await new Promise((r) => setTimeout(r, 60));
    expect(promptsOf("task:s1").length).toBe(1);
    // Kept as held input: a restart owes the task no turn for it.
    expect(task("s1").heldThrough).toBe(task("s1").nextInputSeq - 1);
    expect(moved.text).toContain("Its open question is the project's to answer now");
    expect(task("s1")).toMatchObject({ parentKey: PROJECT, origin: DM, status: "waiting" });

    // The coordinator is woken for it: what moved in, and the question put again, to it.
    await waitFor(() => expect(promptsOf(PROJECT).length).toBe(1));
    const told = promptsOf(PROJECT)[0]!;
    expect(told).toContain('Sub-session s1 ("Compare venues") was moved here from the owner\'s main conversation');
    expect(told).toContain("nothing here asks you to start anything");
    expect(told).toContain('Sub-session s1 ("Compare venues") asks you (task_ask):\nMill or barn?');
    // It is the project's to manage now, and no longer the main conversation's.
    expect((await call(DM, "task_progress", { id: "s1" })).isError).toBe(true);
    answer = (prompt, key) => (key === "task:s1" && prompt.includes("The mill.") ? finishes("task:s1").then(() => "ok") : undefined);
    expect((await call(PROJECT, "message_task", { task_id: "s1", text: "The mill." }, {})).isError).toBe(false);
    // The task hears of the move with its next turn, in a session built for its new place: a project's task writes no memory.
    await waitFor(() => expect(promptsOf("task:s1").length).toBe(2));
    expect(promptsOf("task:s1")[1]).toContain('you now answer to the project "Launch", not the owner\'s main conversation');
    expect(toolsOf("task:s1").map((t) => t.name)).not.toContain("memory_write");

    // Its report is the project's; the main conversation hears of the end once, in a line.
    await waitFor(() => expect(task("s1").status).toBe("finished"));
    const seenBy = (key: string) => [...peekPendingNotes(agent, key), ...promptsOf(key)].join("\n");
    await waitFor(() => expect(seenBy(PROJECT)).toContain('type="subsession-report" name="s1#1"'));
    await waitFor(() => expect(seenBy(DM).match(/type="project-task-ended"/g)?.length).toBe(1));
    expect(seenBy(DM)).not.toContain('type="subsession-report"');
    expect(task("s1").origin).toBeUndefined();
  });

  it("is refused for a task in the middle of a turn, a group's, a cloud or agent CLI one, a place that is no project, and a project that is full", async () => {
    let summoned: Said | undefined;
    answer = (prompt, key) => (key !== DM ? undefined : prompt.includes("move it for me") ? move("s2", PROJECT).then((r) => { summoned = r; return "NO_REPLY"; }) : "NO_REPLY");
    expect(spawnIn(DM).ok).toBe(true);
    await waitFor(() => expect(promptsOf("task:s1").length).toBe(1));
    expect(await move("s1", PROJECT)).toMatchObject({ isError: true, text: expect.stringContaining("in the middle of a turn") });
    await agent.subsessions!.cancel("s1", "stop");

    await idleTask(DM, asks, "waiting", "s2");
    for (const to of [SANDBOX, "space:c9", GROUP, "task:s2"]) expect(await move("s2", to), to).toMatchObject({ isError: true, text: expect.stringContaining("is not the owner's main conversation or a project of theirs") });
    expect(await move("s2", "main")).toMatchObject({ isError: true, text: expect.stringContaining("already in the owner's main conversation") });
    expect(await move("s9", PROJECT)).toMatchObject({ isError: true, text: expect.stringContaining("no sub-session s9") });
    web.deleteSpace(webSessionId(OTHER));
    expect(await move("s2", OTHER)).toMatchObject({ isError: true });
    for (const backend of ["managed", "acp"]) {
      store().update("s2", (r) => { r.backend = backend; });
      expect(await move("s2", PROJECT), backend).toMatchObject({ isError: true, text: expect.stringContaining("only a task in one of this machine's own sessions is moved") });
    }
    store().update("s2", (r) => { delete r.backend; });

    // A group's task never reaches the owner's own conversation, and is not told apart from one that does not exist.
    await idleTask(GROUP, asks, "waiting", "s3");
    const groups = await move("s3", "main");
    expect(groups).toMatchObject({ isError: true, text: expect.stringContaining("no sub-session s3") });
    expect(await move("s3", PROJECT)).toMatchObject({ isError: true });
    expect(task("s3").parentKey).toBe(GROUP);

    // Only the owner's main conversation has the tool, and only on a turn that is the owner's own.
    for (const key of [PROJECT, GROUP, "task:s2"]) expect(toolsOf(key).map((t) => t.name), key).not.toContain("task_move");
    agentInternals(agent).router.summonGroup("telegram", "-100271");
    await telegram.simulateMessage(makeMsg({ chatId: "-100271", isGroup: true, senderId: "777", senderName: "Sam", text: "move it for me" }));
    await waitFor(() => expect(summoned).toBeDefined());
    expect(summoned).toMatchObject({ isError: true, text: expect.stringContaining("no group has a part in. Nothing was moved.") });
    expect(summoned!.text).not.toContain("Launch");

    // A project holds three open tasks: a fourth does not move in.
    for (const n of [4, 5, 6]) expect(spawnIn(PROJECT, `own ${n}`).ok).toBe(true);
    expect(await move("s2", PROJECT)).toMatchObject({ isError: true, text: expect.stringContaining("already has 3 open sub-sessions") });
    expect(task("s2")).toMatchObject({ parentKey: DM, status: "waiting" });
    expect(task("s2").origin).toBeUndefined();
    expect(notes(PROJECT, "s2")).toEqual([]);
  });

  it("is moved by the owner's main conversation and no other: a project's key in its place moves nothing", async () => {
    await idleTask(OTHER, asks, "waiting");
    const service = agent.subsessions as unknown as { move(ownerKey: string, id: string, to: string): { ok: boolean; error?: string } };
    expect(service.move(PROJECT, "s1", PROJECT)).toEqual({ ok: false, error: expect.stringContaining("only the owner's main conversation moves a sub-session") });
    expect(task("s1").parentKey).toBe(OTHER);
  });

  it("is the owner's to ask for: moved on a turn their own message started, by the conversation itself; not on a turn nobody sent, outside a turn, or by a subagent", async () => {
    const said: Record<string, Said> = {};
    const raw = (extra?: unknown) => call(DM, "task_move", { id: "s1", to: PROJECT }, extra);
    answer = (prompt, key) => {
      if (key !== DM) return undefined;
      // The turn the task's question woke: nobody sent it.
      if (prompt.includes("Mill or barn?") && !prompt.includes("move s1")) return raw().then((r) => { said.woken = r; return "NO_REPLY"; });
      if (!prompt.includes("move s1 to the launch project")) return "NO_REPLY";
      return (async () => {
        // A subagent's call is not known to be the thread's own.
        said.subagent = await raw({ _meta: { "claudecode/toolUseId": "toolu_unknown" } });
        said.owner = await raw();
        return "NO_REPLY";
      })();
    };
    await idleTask(DM, asks, "waiting");
    await waitFor(() => expect(said.woken).toBeDefined());
    expect(said.woken).toMatchObject({ isError: true, text: expect.stringContaining("on a turn the owner's own message started") });
    // No turn runs: a call left over from one.
    await waitFor(() => expect(agentInternals(agent).liveSessionManager.hasTurnInFlight?.(DM) ?? false).toBe(false));
    expect(await raw()).toMatchObject({ isError: true, text: expect.stringContaining("Nothing was moved.") });
    expect(task("s1").parentKey).toBe(DM);

    await ownerSays("move s1 to the launch project");
    await waitFor(() => expect(said.owner).toBeDefined());
    expect(said.subagent).toMatchObject({ isError: true, text: expect.stringContaining("by that conversation itself (no subagent)") });
    expect(said.owner, said.owner!.text).toMatchObject({ isError: false });
    expect(task("s1").parentKey).toBe(PROJECT);
  });

  it("takes no new slot of the whole: a task already open moves though every slot is taken", async () => {
    resetConfig({ ...mockConfig, subsessions: { ...mockConfig.subsessions, enabled: true, maxOpen: 3 } } as never);
    await idleTask(DM, asks, "waiting", "s1");
    await idleTask(DM, asks, "waiting", "s2");
    await idleTask(DM, asks, "waiting", "s3");
    expect(spawnIn(DM).ok).toBe(false);
    expect(await move("s1", PROJECT)).toMatchObject({ isError: false });
    // The projects' share of the slots holds for a move as for a start: one of three here.
    expect(await move("s2", PROJECT)).toMatchObject({ isError: true, text: expect.stringContaining("between them") });
  });
});

describe("moving a task back to the main conversation", () => {
  it("brings along what its project had not read (a question, a report), each once, and tells the project it left", async () => {
    await busy(PROJECT);
    await idleTask(PROJECT, asks, "waiting");
    await idleTask(PROJECT, finishes, "finished", "s2");
    // The project's turn in flight read neither.
    expect(notes(PROJECT).length).toBe(1);
    expect(notes(PROJECT, "s2").length).toBe(1);
    const askNote = task("s1").askViaMain!.note;

    const asked = await move("s1", "main");
    expect(asked, asked.text).toMatchObject({ isError: false, text: expect.stringContaining("1 unread note of it went along: you get them on your next turn.") });
    expect(asked.text).not.toContain("open question");
    const reported = await move("s2", "main");
    expect(reported.text).not.toContain("was read in the project already");
    expect(task("s1")).toMatchObject({ parentKey: DM, askViaMain: { note: askNote } });
    expect(task("s2")).toMatchObject({ parentKey: DM, reportDelivered: true });

    // In the main conversation's queue, marked as the owner's alone; gone from the project's, which has a line that it left.
    const all = (key: string, _id: string) => [...peekPendingNotes(agent, key), ...promptsOf(key)].join("\n");
    await waitFor(() => expect(all(DM, "s1")).toContain(`name="${askNote}"`));
    expect(all(DM, "s1").match(new RegExp(`name="${askNote}"`, "g"))!.length).toBe(1);
    expect(all(DM, "s2").match(/type="subsession-report" name="s2#1"/g)!.length).toBe(1);
    // Written for who reads it now: the main conversation's tools, not the project's.
    expect(all(DM, "s2")).toContain("task_progress s2 shows its brief");
    expect(all(DM, "s2")).not.toContain("read_task");
    expect(all(DM, "s1")).toMatch(new RegExp(`name="${askNote}"[^>]* audience="owner"`));
    const left = peekPendingNotes(agent, PROJECT).join("\n");
    expect(left).not.toContain(`name="${askNote}"`);
    expect(left).not.toContain('type="subsession-report"');
    expect(left).toContain('Sub-session s1 ("Compare venues") was moved to the owner\'s main conversation');
    expect(left).toContain("It is no longer yours");
    expect(left).not.toContain("Its question is not yours");
    // The main conversation answers it now; the project's tools no longer reach it.
    expect((await call(PROJECT, "message_task", { task_id: "s1", text: "The barn." }, {})).isError).toBe(true);
    expect((await call(DM, "task_message", { id: "s1", text: "The mill." })).isError).toBe(false);
  });

  it("tells the main conversation what the project had already read: a report is not handed over twice, a question is put again and the project told to drop it", async () => {
    answer = (prompt, key) => (key === PROJECT ? "NO_REPLY" : undefined);
    await idleTask(PROJECT, asks, "waiting");
    await idleTask(PROJECT, finishes, "finished", "s2");
    await waitFor(() => expect(promptsOf(PROJECT).join("\n")).toContain("Mill or barn?"));
    await waitFor(() => expect(promptsOf(PROJECT).join("\n")).toContain('name="s2#1"'));
    await waitFor(() => expect(peekPendingNotes(agent, PROJECT)).toEqual([]));

    const reported = await move("s2", "main");
    expect(reported, reported.text).toMatchObject({ isError: false, text: expect.stringContaining("Its report #1 was read in the project already and is not handed over again: task_progress s2 shows it.") });
    expect([...peekPendingNotes(agent, DM), ...promptsOf(DM)].join("\n")).not.toContain('type="subsession-report"');

    const asked = await move("s1", "main");
    expect(asked.text).toContain("Its open question comes to you in a note on your next turn.");
    await waitFor(() => expect(promptsOf(DM).join("\n")).toContain('Sub-session s1 ("Compare venues") asks you (task_ask):\nMill or barn?'));
    await waitFor(() => expect(promptsOf(PROJECT).join("\n")).toContain("Its question is not yours to put to the owner any more:\nMill or barn?"));
  });

  it("puts a question again whose record names no note (one from before questions were named), once, and names it from then on", async () => {
    // Read by the project: nothing of it is in a queue.
    answer = (prompt, key) => (key === PROJECT ? "NO_REPLY" : undefined);
    await idleTask(PROJECT, asks, "waiting");
    await waitFor(() => expect(promptsOf(PROJECT).join("\n")).toContain("Mill or barn?"));
    await waitFor(() => expect(peekPendingNotes(agent, PROJECT)).toEqual([]));
    store().update("s1", (r) => { delete (r.askViaMain as { note?: string }).note; });
    expect(task("s1").askViaMain!.note).toBeUndefined();
    const asked = await move("s1", "main");
    expect(asked, asked.text).toMatchObject({ isError: false, text: expect.stringContaining("Its open question comes to you in a note on your next turn.") });
    const seen = () => [...peekPendingNotes(agent, DM), ...promptsOf(DM)].join("\n");
    await waitFor(() => expect(seen()).toContain('Sub-session s1 ("Compare venues") asks you (task_ask):\nMill or barn?'));
    expect(task("s1").askViaMain!.note).toMatch(/^s1:ask:/);
    await waitFor(() => expect(promptsOf(PROJECT).join("\n")).toContain("Its question is not yours to put to the owner any more:\nMill or barn?"));

    // Still unread where it is: it goes along as the one note, not a second time.
    await busy(OTHER);
    await idleTask(OTHER, asks, "waiting", "s2");
    expect(notes(OTHER, "s2").length).toBe(1);
    store().update("s2", (r) => { delete (r.askViaMain as { note?: string }).note; });
    expect((await move("s2", "main")).isError).toBe(false);
    await waitFor(() => expect(seen().match(/Sub-session s2 \("Compare venues"\) asks you \(task_ask\)/g)?.length).toBe(1));
    expect(notes(OTHER, "s2").join("\n")).not.toContain("asks you");
  });

  it("keeps the mark of a cut-short turn on a question that goes along: the main conversation is told the owner may have been asked already", async () => {
    await busy(PROJECT);
    await idleTask(PROJECT, asks, "waiting");
    // As the queue leaves a note whose turn took it and did not finish.
    const queued = (agentInternals(agent).pendingNotesQueue as unknown as { notes: Map<string, Array<{ text: string }>> }).notes.get(PROJECT)!;
    const mine = queued.find((n) => n.text.includes("Mill or barn?"))!;
    mine.text = `${INTERRUPTED_NOTE_MARKER}\n${mine.text}`;
    expect((await move("s1", "main")).isError).toBe(false);
    const seen = () => [...peekPendingNotes(agent, DM), ...promptsOf(DM)].join("\n");
    await waitFor(() => expect(seen()).toContain("Mill or barn?"));
    // Marked, and still the owner's alone in the main conversation's queue.
    expect(seen()).toMatch(new RegExp(`${INTERRUPTED_NOTE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n<tomo-event type="subsession-message" name="s1:ask:[^"]*"[^>]* audience="owner">`));
    expect(seen().match(/asks you \(task_ask\)/g)).toHaveLength(1);
  });

  it("clears who else hears of its end: back under the main conversation, its report is all that is said", async () => {
    await idleTask(DM, asks, "waiting");
    expect((await move("s1", PROJECT)).isError).toBe(false);
    expect(task("s1").origin).toBe(DM);
    await waitFor(() => expect(promptsOf(PROJECT).length).toBe(1));
    // Told of the move, a waiting task does not start a turn for it.
    expect(promptsOf("task:s1").length).toBe(1);
    await waitFor(async () => expect((await move("s1", "main")).isError).toBe(false));
    expect(task("s1")).toMatchObject({ parentKey: DM });
    expect(task("s1").origin).toBeUndefined();
    answer = (prompt, key) => (key === "task:s1" && prompt.includes("The mill.") ? finishes("task:s1").then(() => "ok") : undefined);
    expect((await call(DM, "task_message", { id: "s1", text: "The mill." })).isError).toBe(false);
    await waitFor(() => expect(task("s1").status).toBe("finished"));
    await waitFor(() => expect([...peekPendingNotes(agent, DM), ...promptsOf(DM)].join("\n")).toContain('type="subsession-report" name="s1#1"'));
    expect([...peekPendingNotes(agent, DM), ...promptsOf(DM)].join("\n")).not.toContain('type="project-task-ended"');
  });

  it("changes nothing when the write fails: the notes stay where they were, and so does the task", async () => {
    await busy(PROJECT);
    await idleTask(PROJECT, asks, "waiting");
    const before = peekPendingNotes(agent, PROJECT);
    const update = vi.spyOn(store() as { update: (...args: never[]) => unknown }, "update").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(await move("s1", "main")).toMatchObject({ isError: true, text: expect.stringContaining("could not be saved; nothing changed") });
    update.mockRestore();
    expect(task("s1").parentKey).toBe(PROJECT);
    expect(peekPendingNotes(agent, PROJECT)).toEqual(before);
    expect(notes(DM)).toEqual([]);
  });
});
