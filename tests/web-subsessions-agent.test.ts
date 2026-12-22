import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { randomUUID } from "node:crypto";
import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk, resetConfig, waitFor, agentInternals } from "./helpers/agent-harness.js";

installAgentTestHooks();

/** As a client that knows groups' tasks asks (`?groups=1`). */
const G = { groups: true };

/**
 * Agent.webSubsessions: what the web UI may see of the owner's sub-sessions
 * and how it writes to one. The owner's own scope only; a write is exactly
 * the `/s <id> <text>` path (SubsessionService.ownerMessage).
 */
async function boot(): Promise<Agent> {
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true },
    tomoHome: mockConfig.tomoHome,
  });
  const agent = new Agent();
  agent.addChannel(new MockChannel("telegram"));
  await agent.start();
  // Turns hang, so a task stays active (and working) while the test looks at it.
  mockSdk.responseFn = () => new Promise(() => {});
  return agent;
}

describe("the web's access to sub-sessions", () => {
  it("lists, opens and writes the owner's tasks, and every group's named by its group, never another conversation's", async () => {
    const agent = await boot();
    const changed = vi.fn();
    agent.onSubsessionsChanged(changed);
    const { webSessionId } = await import("../src/web/owner.js");
    const sessions = (agentInternals(agent) as unknown as { sessions: { ensureEntry: (key: string) => unknown; setChatTitle: (key: string, title: string) => void } }).sessions;
    sessions.ensureEntry("telegram:-100");
    sessions.setChatTitle("telegram:-100", "Book club");
    const mine = agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "Do mine." });
    const theirs = agent.subsessions!.spawn("telegram:-100", { title: "A group's", brief: "Do theirs." });
    // Neither the owner's nor a group's: a legacy DM key.
    const other = agent.subsessions!.spawn("telegram:777", { title: "Someone's", brief: "Do someone's." });
    expect(mine.ok && theirs.ok && other.ok).toBe(true);
    expect(changed).toHaveBeenCalled();
    const web = agent.webSubsessions()!;
    await waitFor(() => expect(web.list().tasks.find((t) => t.id === "s1")?.working).toBe(true));
    const group = { sessionId: webSessionId("telegram:-100"), title: "Book club" };
    // A client that did not ask for groups' tasks (an older one, which would take them for the owner's) sees none of them.
    expect(web.list().tasks.map((t) => t.id)).toEqual(["s1"]);
    expect(web.list("theirs").tasks).toEqual([]);
    expect(web.get("s2")).toBeUndefined();
    expect(web.message("s2", "private words", randomUUID())).toEqual({ ok: false, reason: "unknown" });
    expect(agent.subsessions!.get("s2")!.conversation).toHaveLength(0);
    expect(web.list(undefined, G)).toMatchObject({ available: true, tasks: [{ id: "s1", title: "Mine", status: "active" }, { id: "s2", title: "A group's", group }] });
    expect(web.list(undefined, G).tasks.map((t) => t.id)).toEqual(["s1", "s2"]);
    expect(web.list(undefined, G).tasks[0]).not.toHaveProperty("group");
    expect(web.get("s2", G)).toMatchObject({ id: "s2", brief: "Do theirs.", group });
    expect(web.get("s3", G)).toBeUndefined();
    // Whose subagents the browser may be shown: the tasks of the conversation that is both the one it shows and the one listed here.
    expect(web.owns!("s1", "dm:alex")).toBe(true);
    expect(web.owns!("s2", "dm:alex")).toBe(false);
    expect(web.owns!("s2", "telegram:-100")).toBe(false);
    expect(web.owns!("s1", "telegram:12345")).toBe(false);
    expect(web.get("s1")).toMatchObject({ id: "s1", brief: "Do mine.", conversation: [] });
    // A search covers the groups' tasks too (by the brief, or the group's name), never another conversation's.
    expect(web.list("do MINE", G).tasks.map((t) => t.id)).toEqual(["s1"]);
    expect(web.list("theirs", G).tasks.map((t) => t.id)).toEqual(["s2"]);
    expect(web.list("book club", G).tasks.map((t) => t.id)).toEqual(["s2"]);
    expect(web.list("someone", G).tasks).toEqual([]);
    expect(web.list("nothing like it")).toEqual({ available: true, searched: true, tasks: [] });
    expect(web.list()).not.toHaveProperty("searched");

    const requestId = randomUUID();
    expect(web.message("s1", "use plan B", requestId)).toMatchObject({ ok: true, duplicate: false, task: { id: "s1", revision: 1 } });
    expect(agent.subsessions!.get("s1")).toMatchObject({ ownerMessageIds: [`web:${requestId}`], conversation: [{ from: "owner", kind: "message", text: "use plan B" }] });
    expect(agent.subsessions!.get("s1")!.pendingInput.at(-1)).toMatchObject({ from: "owner", words: "use plan B" });
    // A retry of the same request is recognised, not delivered twice.
    expect(web.message("s1", "use plan B", requestId)).toMatchObject({ ok: true, duplicate: true });
    expect(agent.subsessions!.get("s1")!.conversation).toHaveLength(1);
    // A group's task takes the owner's word as theirs, the way their own task does; it stays the group's.
    expect(web.message("s2", "go ahead", randomUUID(), G)).toMatchObject({ ok: true, duplicate: false, task: { id: "s2", group } });
    expect(agent.subsessions!.get("s2")).toMatchObject({ parentKey: "telegram:-100", conversation: [{ from: "owner", kind: "message", text: "go ahead" }] });
    expect(agent.subsessions!.get("s2")!.pendingInput.at(-1)).toMatchObject({ from: "owner", words: "go ahead", source: "panel" });
    // What the owner wrote to the group's task is shown in the group's conversation (the mirror), never in their own DM.
    expect(agent.subsessions!.hasUnseenOwnerWords("telegram:-100")).toBe(true);
    expect(agent.subsessions!.mirrorNote("telegram:-100")?.text).toContain("go ahead");
    expect(agent.subsessions!.mirrorNote("dm:alex")?.text ?? "").not.toContain("go ahead");
    // Any other conversation's task cannot be written from the web.
    expect(web.message("s3", "hijack", randomUUID(), G)).toEqual({ ok: false, reason: "unknown" });
    expect(agent.subsessions!.get("s3")!.conversation).toHaveLength(0);
    await agent.stop();
  });

  it("answers a group task's question from the panel without leaving the group to put it again", async () => {
    const agent = await boot();
    agent.subsessions!.spawn("telegram:-100", { title: "A group's", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")?.status).toBe("active"));
    // As task_ask leaves it: waiting on the owner, its question a note in the group's session.
    const asked = await agent.subsessions!.ask("task:s1", "Which venue?");
    expect(asked).toMatchObject({ ok: true });
    const record = agent.subsessions!.get("s1")!;
    expect(record).toMatchObject({ status: "waiting", waitingOn: "owner" });
    const note = record.askViaMain!.note!;
    const notes = (agentInternals(agent) as unknown as { pendingNotesQueue: { hasNote: (key: string, p: (n: string) => boolean) => boolean; peekNotes: (key: string) => string[] } }).pendingNotesQueue;
    const { messageNoteNameOf } = await import("../src/agent/subsessions/notes.js");
    const isQuestion = (n: string) => messageNoteNameOf(n) === note;
    // The group's session has taken the question into a turn (it may be asking the group now).
    await waitFor(() => expect(notes.hasNote("telegram:-100", isQuestion) && !notes.peekNotes("telegram:-100").some(isQuestion)).toBe(true));
    const web = agent.webSubsessions()!;
    const listed = web.list(undefined, G).tasks[0];
    expect(listed).toMatchObject({ id: "s1", status: "waiting", group: { sessionId: expect.any(String) } });
    expect(listed).not.toHaveProperty("waitingOn");
    expect(listed).not.toHaveProperty("ask");
    expect(web.message("s1", "The library", randomUUID(), G)).toMatchObject({ ok: true });
    const answered = agent.subsessions!.get("s1")!;
    expect(answered.askViaMain).toBeUndefined();
    expect(answered.waitingOn).toBeUndefined();
    expect(answered.pendingInput.at(-1)).toMatchObject({ from: "owner", words: "The library", source: "panel" });
    // The group's session is told the question no longer stands, so it neither waits on nor asks it again; the owner's DM hears nothing of it.
    const retracts = notes.peekNotes("telegram:-100").filter((n) => messageNoteNameOf(n)?.startsWith("s1:retract-"));
    expect(retracts).toHaveLength(1);
    expect(retracts[0]).toContain("no longer waits on its question (the owner wrote to it directly)");
    expect(notes.peekNotes("dm:alex").some((n) => n.includes("s1"))).toBe(false);
    await agent.stop();
  });

  it("takes back a group task's question the group has not read yet when the owner answers it from the panel", async () => {
    const agent = await boot();
    // The group's session does not get to read the question first.
    (agentInternals(agent) as unknown as { wakes: { message: (key: string) => void } }).wakes.message = () => {};
    agent.subsessions!.spawn("telegram:-100", { title: "A group's", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")?.status).toBe("active"));
    expect(await agent.subsessions!.ask("task:s1", "Which venue?")).toMatchObject({ ok: true });
    const note = agent.subsessions!.get("s1")!.askViaMain!.note!;
    const notes = (agentInternals(agent) as unknown as { pendingNotesQueue: { peekNotes: (key: string) => string[] } }).pendingNotesQueue;
    const { messageNoteNameOf } = await import("../src/agent/subsessions/notes.js");
    const named = (key: string) => notes.peekNotes(key).map((n) => messageNoteNameOf(n));
    expect(named("telegram:-100")).toContain(note);
    expect(agent.webSubsessions()!.message("s1", "The library", randomUUID(), G)).toMatchObject({ ok: true });
    // Withdrawn unread: nothing is left for the group to put to anyone, and nothing to retract.
    expect(named("telegram:-100").filter((n) => n?.startsWith("s1:"))).toEqual([]);
    expect(named("dm:alex").filter((n) => n?.startsWith("s1:"))).toEqual([]);
    await agent.stop();
  });

  it("marks a task waiting on something external as working in the background while its session's background work runs", async () => {
    const agent = await boot();
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")?.status).toBe("active"));
    // As a turn that ended with a check-back scheduled leaves it.
    const moved = (agent.subsessions as unknown as { store: { transition: (id: string, e: string, o: object) => { ok: boolean } } })
      .store.transition("s1", "wait_external", { reason: "waiting for its scheduled check-back", expectFrom: ["active"] });
    expect(moved.ok).toBe(true);
    const background = vi.spyOn(agentInternals(agent).liveSessionManager, "hasBackgroundWork").mockImplementation((key) => key === "task:s1");
    const web = agent.webSubsessions()!;
    expect(web.list().tasks[0]).toMatchObject({ id: "s1", status: "waiting", waitingOn: "external", background: true });
    expect(web.get("s1")).toMatchObject({ background: true });
    expect(agent.subsessions!.backgroundRunning(agent.subsessions!.get("s1")!)).toBe(true);
    background.mockReturnValue(false);
    expect(web.list().tasks[0]).not.toHaveProperty("background");
    await agent.stop();
  });

  it("puts the SDK's own compaction of a task's conversation on its record, and never a /compact's or another session's", async () => {
    const agent = await boot();
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    const { watchBus } = await import("../src/watch/bus.js");
    watchBus.publish({ type: "compact", sessionKey: "task:s1", preTokens: 368_000, postTokens: 42_000, trigger: "auto" });
    // A `/compact` turn records its own result; the owner's session is no task.
    watchBus.publish({ type: "compact", sessionKey: "task:s1", preTokens: 100_000, postTokens: 20_000, trigger: "manual" });
    watchBus.publish({ type: "compact", sessionKey: "task:s1", preTokens: 100_000, postTokens: 20_000 });
    watchBus.publish({ type: "compact", sessionKey: "dm:alex", preTokens: 900_000, postTokens: 90_000, trigger: "auto" });
    expect(agent.webSubsessions()!.get("s1")!.compactions).toMatchObject([{ by: "auto", before: 368_000, after: 42_000 }]);
    expect(agent.webSubsessions()!.get("s1")!.compactions).toHaveLength(1);
    await agent.stop();
    // Stopped: nothing listens any more.
    watchBus.publish({ type: "compact", sessionKey: "task:s1", preTokens: 368_000, postTokens: 42_000, trigger: "auto" });
    expect(agent.subsessions!.get("s1")!.compactions).toHaveLength(1);
  });

  it("names the model each task runs on, resolved: its own, else the configured default", async () => {
    const agent = await boot();
    agent.subsessions!.spawn("dm:alex", { title: "Default", brief: "b" });
    agent.subsessions!.spawn("dm:alex", { title: "Own", brief: "b", model: "fable" });
    const web = agent.webSubsessions()!;
    expect(web.list().tasks.map((t) => [t.id, t.model])).toEqual([["s1", "claude-sonnet-5[1m]"], ["s2", "claude-fable-5-2"]]);
    expect(web.get("s2")).toMatchObject({ model: "claude-fable-5-2" });
    await agent.stop();
  });

  it("reads the task table once per list and once per task opened, however many tasks there are", async () => {
    const agent = await boot();
    for (let i = 0; i < 5; i++) agent.subsessions!.spawn("dm:alex", { title: `Task ${i}`, brief: "b", ...(i % 2 ? { model: "fable" } : {}) });
    const web = agent.webSubsessions()!;
    const store = (agent.subsessions as unknown as { store: { read: () => unknown } }).store;
    const reads = vi.spyOn(store, "read");
    const tasks = web.list().tasks;
    expect(tasks).toHaveLength(5);
    expect(tasks.map((t) => t.model)).toEqual(["claude-sonnet-5[1m]", "claude-fable-5-2", "claude-sonnet-5[1m]", "claude-fable-5-2", "claude-sonnet-5[1m]"]);
    // One read, not one more per task listed (each task's model looked up by key).
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockClear();
    expect(web.get("s2")).toMatchObject({ model: "claude-fable-5-2" });
    expect(reads).toHaveBeenCalledTimes(1);
    await agent.stop();
  });

  it("shows the pull requests a task's own commands opened, in its owner's list only, and keeps what they are called out of the task", async () => {
    const agent = await boot();
    const { PullRequestClient } = await import("../src/agent/subsessions/pull-request-client.js");
    const asked = vi.spyOn(PullRequestClient.prototype, "status").mockImplementation(async (ref) => ({ ok: true, status: { state: "open", ci: "passed", title: "OTHER PEOPLE'S WORDS", additions: 1, deletions: 2, createdAt: Date.now() + ref.number } }));
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    agent.subsessions!.spawn("telegram:-100", { title: "A group's", brief: "b" });
    const url = (n: number) => `https://github.com/acme/app/pull/${n}`;
    const result = (key: string, command: string, output: string) => (agentInternals(agent) as unknown as { handleToolResult: (...args: unknown[]) => void })
      .handleToolResult(key, "Bash", output, false, undefined, { command, startedAt: Date.now() });
    result("task:s1", "gh pr create --fill", url(1));
    result("task:s1", "gh pr create --fill", url(1));
    result("task:s1", "gh pr view 2", url(2));
    result("task:s2", "gh pr create --fill", url(3));
    result("dm:alex", "gh pr create --fill", url(4));
    const web = agent.webSubsessions()!;
    expect(web.list(undefined, G).tasks.map((t) => [t.id, t.pullRequests])).toEqual([["s1", [{ url: url(1), provider: "github", number: 1 }]], ["s2", [{ url: url(3), provider: "github", number: 3 }]]]);
    agent.subsessionsViewed();
    const full = { url: url(1), provider: "github", number: 1, state: "open", ci: "passed", title: "OTHER PEOPLE'S WORDS", additions: 1, deletions: 2 };
    await waitFor(() => expect(web.list().tasks[0].pullRequests).toEqual([full]));
    expect(web.get("s1")!.pullRequests).toEqual([full]);
    // The owner sees the group's task with its link, but only the owner's own tasks are asked about.
    expect(web.get("s2", G)!.pullRequests).toEqual([{ url: url(3), provider: "github", number: 3 }]);
    expect(asked.mock.calls.map(([ref]) => ref.number)).toEqual([1]);
    // One the host says was there long before the call is taken off the task, and off the page.
    asked.mockImplementation(async () => ({ ok: true, status: { state: "open", createdAt: 1 } }));
    result("task:s1", "gh pr create --fill", url(5));
    await waitFor(() => expect(agent.subsessions!.get("s1")!.openedPullRequests!.map((p) => p.url)).toEqual([url(1)]));
    expect(web.list().tasks[0].pullRequests).toEqual([full]);
    const { buildTaskSelfTools } = await import("../src/mcp/subsession-tools.js");
    expect(JSON.stringify(agent.subsessions!.get("s1"))).not.toContain("OTHER PEOPLE");
    const status = buildTaskSelfTools({ key: "task:s1", service: () => agent.subsessions }).find((tool) => tool.name === "task_status")!;
    expect(JSON.stringify(await status.handler({}, {} as never))).not.toContain("OTHER PEOPLE");
    await agent.stop();
    asked.mockRestore();
  });

  it("Done clears what the report asked exactly as `/s <id> done <report>` does, and only for that report", async () => {
    const agent = await boot();
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    agent.subsessions!.spawn("telegram:-100", { title: "A group's", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")?.status).toBe("active"));
    // As task_finish leaves a second report that asks the owner to do something.
    const store = (agent.subsessions as unknown as { store: {
      transition: (id: string, e: string, o: object) => { ok: boolean };
      update: (id: string, fn: (r: Record<string, unknown>) => void) => unknown;
    } }).store;
    expect(store.transition("s1", "finish", { expectFrom: ["active"] }).ok).toBe(true);
    store.update("s1", (r) => { r.ownerAction = "Merge PR #3"; r.reportSeq = 2; });
    const web = agent.webSubsessions()!;
    expect(web.list().tasks.find((t) => t.id === "s1")).toMatchObject({ ownerAction: "Merge PR #3", reportSeq: 2 });
    // An answer to the earlier report does not clear the newer one's ask.
    expect(web.done("s1", 1)).toEqual({ ok: false, reason: "newer" });
    expect(web.done("s1", 3)).toEqual({ ok: false, reason: "nothing" });
    // Nothing asked of the owner on the group's task.
    expect(web.done("s2", 1, G)).toEqual({ ok: false, reason: "nothing" });
    const result = web.done("s1", 2);
    expect(result).toMatchObject({ ok: true, task: { id: "s1", status: "finished" } });
    expect(result.ok && result.task).not.toHaveProperty("ownerAction");
    expect(agent.subsessions!.get("s1")!.ownerAction).toBeUndefined();
    // Nothing left to clear.
    expect(web.done("s1", 2)).toEqual({ ok: false, reason: "nothing" });
    // A group's task's report: Done clears it as for the owner's own, and the task stays the group's.
    expect(store.transition("s2", "finish", { expectFrom: ["active", "queued"] }).ok).toBe(true);
    store.update("s2", (r) => { r.ownerAction = "Book the room"; r.reportSeq = 1; });
    expect(web.list(undefined, G).tasks.find((t) => t.id === "s2")).toMatchObject({ ownerAction: "Book the room", reportSeq: 1, group: { sessionId: expect.any(String) } });
    // Not for a client that did not ask for groups' tasks.
    expect(web.done("s2", 1)).toEqual({ ok: false, reason: "unknown" });
    const notes = (agentInternals(agent) as unknown as { pendingNotesQueue: { peekNotes: (key: string) => string[] } }).pendingNotesQueue;
    const { messageNoteNameOf } = await import("../src/agent/subsessions/notes.js");
    const doneNotes = (key: string) => notes.peekNotes(key).filter((n) => messageNoteNameOf(n)?.includes(":done-"));
    expect(doneNotes("dm:alex")).toEqual([]);
    expect(web.done("s2", 1, G)).toMatchObject({ ok: true, task: { id: "s2", group: { sessionId: expect.any(String) } } });
    // The group's session is told, so it does not go on reminding anyone of what the report asked; the owner's DM is not.
    expect(doneNotes("telegram:-100")).toHaveLength(1);
    expect(doneNotes("telegram:-100")[0]).toContain("Book the room");
    expect(doneNotes("dm:alex")).toEqual([]);
    expect(agent.subsessions!.get("s2")).toMatchObject({ parentKey: "telegram:-100" });
    expect(agent.subsessions!.get("s2")!.ownerAction).toBeUndefined();
    // Another conversation's task (neither the owner's nor a group's) cannot be marked from the web.
    agent.subsessions!.spawn("telegram:777", { title: "Someone's", brief: "b" });
    expect(web.done("s3", 1, G)).toEqual({ ok: false, reason: "unknown" });
    await agent.stop();
  });

  it("refuses a task that has ended", async () => {
    const agent = await boot();
    // Turns end at once here, so the cancel does not wait for one to stop.
    mockSdk.responseFn = () => "ok";
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    await agent.subsessions!.cancel("s1", "test");
    expect(agent.webSubsessions()!.message("s1", "hello?", randomUUID())).toEqual({ ok: false, reason: "ended" });
    expect(agent.webSubsessions()!.get("s1")).toMatchObject({ status: "cancelled", writable: false });
    await agent.stop();
  });
});
