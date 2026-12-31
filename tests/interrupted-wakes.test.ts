import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { InterruptedWakes } = await import("../src/agent/interrupted-wakes.js");
const { SUMMONED_GROUP_IN_NOTE } = await import("../src/agent/inbound-replay.js");
const { INTERRUPTED_NOTE_MARKER } = await import("../src/agent/pending-notes-queue.js");
const { resetConfig } = await import("./helpers/agent-harness.js");
type Deps = import("../src/agent/interrupted-wakes.js").InterruptedWakesDeps;
type WakeMark = import("../src/agent/durable-inbox.js").WakeMark;
type Channel = import("../src/channels/types.js").Channel;

const OWNER = "dm:owner";
const GROUP = "telegram:-1001";
/** The owner's per-channel DM key from before dm: keys. */
const LEGACY = "telegram:12345";
const INTERRUPTED = '<tomo-event type="inbox" name="interrupted">Message 1 — hi</tomo-event>';

/**
 * The wake after a start (agent/interrupted-wakes.ts) on fake parts: which
 * marks get a turn, where it answers, the cap and its one notice, and what
 * happens to the mark however the wake ends.
 */

const channel = (name: string) => ({ name }) as Channel;
const mark = (over: Partial<WakeMark> = {}): WakeMark => ({
  attempts: 0,
  replyTarget: { channelName: "imessage", chatId: "+1555" },
  inbound: { channel: "imessage", chatId: "+1555", isGroup: false },
  receivedAt: Date.now(),
  mentioned: true,
  ...over,
});
const groupMark = (over: Partial<WakeMark> = {}) => mark({ replyTarget: { channelName: "telegram", chatId: "-1001" }, inbound: { channel: "telegram", chatId: "-1001", isGroup: true }, ...over });

function setup(marks: Record<string, WakeMark>, over: Partial<Deps> = {}) {
  const stored = new Map(Object.entries(marks));
  const tasks: Array<{ key: string; task: () => Promise<void> }> = [];
  const runs: Array<{ key: string; target: { channel: Channel; chatId: string }; prompt: string }> = [];
  const notices: string[] = [];
  const notes = new Map<string, string[]>([[OWNER, [INTERRUPTED]], [GROUP, [INTERRUPTED]]]);
  const inbox = {
    wakes: () => new Map(stored),
    countWake: vi.fn((key: string, attempts?: number): boolean => { const m = stored.get(key); if (m) stored.set(key, { ...m, attempts: attempts ?? m.attempts + 1 }); return true; }),
    clearWake: vi.fn((key: string): boolean => { stored.delete(key); return true; }),
  };
  let stopping = false;
  const deps: Deps = {
    inbox: () => inbox as never,
    router: { isAllowed: () => true, ownerSessionKey: () => OWNER },
    pauses: { state: () => "clear" },
    pendingNotesQueue: { peekNotes: (key) => notes.get(key) ?? [] },
    getChannel: (name) => (["imessage", "telegram"].includes(name) ? channel(name) : undefined),
    summonedDmKeyForGroupSession: () => undefined,
    enqueueForSession: async (key, task) => { tasks.push({ key, task }); },
    runWakeTurn: async (key, prompt, target) => { runs.push({ key, target, prompt }); return true; },
    notifyOwner: async (text) => { notices.push(String(text)); return true; },
    isStopping: () => stopping,
    ...over,
  };
  const wakes = new InterruptedWakes(deps);
  const runAll = async () => { for (const { task } of tasks.splice(0)) await task(); };
  return { wakes, stored, tasks, runs, notices, notes, inbox, runAll, stop: () => { stopping = true; } };
}

const none = { replayedOn: new Set<string>(), toldGivenUp: false };

beforeEach(() => { resetConfig(); });

describe("InterruptedWakes", () => {
  it("wakes the owner's session on the note, answering where the message's reply would go, and clears the mark after", async () => {
    const s = setup({ [OWNER]: mark() });
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.inbox.countWake).toHaveBeenCalledWith(OWNER);
    expect(s.tasks.map((t) => t.key)).toEqual([OWNER]);
    expect(s.stored.get(OWNER)?.attempts).toBe(1);
    await s.runAll();
    expect(s.runs.map((r) => [r.key, r.target.channel.name, r.target.chatId])).toEqual([[OWNER, "imessage", "+1555"]]);
    expect(s.runs[0]!.prompt).toMatch(/<tomo-event type="inbox" name="wake"[\s\S]*NO_REPLY/);
    // iMessage marks every group message as addressing Tomo: the prompt says what a listen-only group is owed.
    expect(s.runs[0]!.prompt).toContain("In a group where you only listen, nothing is owed unless you were addressed.");
    // A reply the record lost (F10): the model's own conversation still has it.
    expect(s.runs[0]!.prompt).toContain("If your own conversation shows a reply you wrote to a message, take it that it arrived unless the note says it was not delivered");
    expect(s.stored.size).toBe(0);
  });

  it("wakes a legacy DM key, live while the owner's adoption of it is deferred, as the owner's session is woken", async () => {
    const s = setup({ [LEGACY]: mark({ replyTarget: { channelName: "telegram", chatId: "12345" }, inbound: { channel: "telegram", chatId: "12345", isGroup: false } }) });
    s.notes.set(LEGACY, [INTERRUPTED]);
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.tasks.map((t) => t.key)).toEqual([LEGACY]);
    await s.runAll();
    expect(s.runs.map((r) => [r.key, r.target.channel.name, r.target.chatId])).toEqual([[LEGACY, "telegram", "12345"]]);
    expect(s.stored.size).toBe(0);
  });

  it("answers where a reply to the message goes, not where it came from, when the two differ", async () => {
    const s = setup({ [OWNER]: mark({ replyTarget: { channelName: "telegram", chatId: "777" } }) });
    s.wakes.wakeAfterStart(none, { countAttempts: false });
    await s.runAll();
    expect(s.runs.map((r) => [r.target.channel.name, r.target.chatId])).toEqual([["telegram", "777"]]);
  });

  it("a channel still retrying at start: no wake and no count, the mark kept for a later start", () => {
    const s = setup({ [OWNER]: mark() }, { getChannel: (name) => ({ name, reachable: () => false }) as Channel });
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.tasks).toEqual([]);
    expect(s.inbox.countWake).not.toHaveBeenCalled();
    expect(s.stored.get(OWNER)?.attempts).toBe(0);
  });

  it("after a clean stop it neither counts nor gives up", () => {
    const s = setup({ [OWNER]: mark({ attempts: 2 }) });
    s.wakes.wakeAfterStart(none, { countAttempts: false });
    expect(s.inbox.countWake).not.toHaveBeenCalled();
    expect(s.tasks).toHaveLength(1);
    expect(s.notices).toEqual([]);
  });

  it("a reply channel that is down: a private chat falls back to the chat the message came from; a group gets no wake", async () => {
    const s = setup({
      [OWNER]: mark({ replyTarget: { channelName: "web", chatId: "w" }, inbound: { channel: "telegram", chatId: "777", isGroup: false } }),
      [GROUP]: groupMark({ replyTarget: { channelName: "gone", chatId: "-1001" } }),
    });
    s.wakes.wakeAfterStart(none, { countAttempts: false });
    await s.runAll();
    expect(s.runs.map((r) => [r.key, r.target.channel.name, r.target.chatId])).toEqual([[OWNER, "telegram", "777"]]);
    expect(s.stored.size).toBe(0);
  });

  it("past the cap: no wake, the mark spent, and the owner told once, on the owner's session only", () => {
    const s = setup({ [OWNER]: mark({ attempts: 2 }), [GROUP]: groupMark({ attempts: 2 }) });
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.tasks).toEqual([]);
    expect([...s.stored.values()].map((m) => m.attempts)).toEqual([3, 3]);
    expect(s.notices).toHaveLength(1);
    expect(s.notices[0]).toMatch(/will not try again by itself/);
    // Spent: another start, clean or not, neither wakes nor says anything.
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    s.wakes.wakeAfterStart(none, { countAttempts: false });
    expect(s.tasks).toEqual([]);
    expect(s.notices).toHaveLength(1);
  });

  it("notes a turn already took and did not finish: given up, the owner told only after an unclean stop", () => {
    const tried = `${INTERRUPTED_NOTE_MARKER}\n${INTERRUPTED}`;
    for (const countAttempts of [true, false]) {
      const s = setup({ [OWNER]: mark() });
      s.notes.set(OWNER, [tried]);
      s.wakes.wakeAfterStart(none, { countAttempts });
      expect(s.tasks).toEqual([]);
      expect(s.stored.get(OWNER)?.attempts).toBe(3);
      expect(s.notices).toHaveLength(countAttempts ? 1 : 0);
    }
    // One fresh note beside them: woken (it reads both).
    const fresh = setup({ [OWNER]: mark() });
    fresh.notes.set(OWNER, [tried, INTERRUPTED]);
    fresh.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(fresh.tasks).toHaveLength(1);
  });

  it("a spent mark holds back a fresh note behind the one given up on, until no interrupted note is left", () => {
    const s = setup({ [OWNER]: mark({ attempts: 3 }) });
    s.notes.set(OWNER, [`${INTERRUPTED_NOTE_MARKER}\n${INTERRUPTED}`, INTERRUPTED]);
    s.wakes.wakeAfterStart(none, { countAttempts: false });
    expect(s.tasks).toEqual([]);
    expect(s.stored.has(OWNER)).toBe(true);
    s.notes.set(OWNER, []);
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.stored.size).toBe(0);
    expect(s.notices).toEqual([]);
  });

  it("past the cap, not told again when the replay's given-up notice already said it, nor when the mark cannot be cleared", () => {
    const told = setup({ [OWNER]: mark({ attempts: 2 }) });
    told.wakes.wakeAfterStart({ ...none, toldGivenUp: true }, { countAttempts: true });
    expect(told.notices).toEqual([]);
    const stuck = setup({ [OWNER]: mark({ attempts: 2 }) });
    stuck.inbox.countWake.mockReturnValue(false);
    stuck.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(stuck.notices).toEqual([]);
    expect(stuck.tasks).toEqual([]);
  });

  it("a count that cannot be written: no wake (it could not be capped)", () => {
    const s = setup({ [OWNER]: mark() });
    s.inbox.countWake.mockReturnValue(false);
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.tasks).toEqual([]);
  });

  it("no wake this run for a group whose pause is unknown (pauses.json unreadable): the mark stays, unspent, for a start that can read the file", () => {
    const s = setup({ [GROUP]: groupMark() }, { pauses: { state: (k: string) => (k === GROUP ? "unknown" : "clear") } });
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.tasks).toEqual([]);
    expect(s.inbox.clearWake).not.toHaveBeenCalled();
    expect(s.inbox.countWake).not.toHaveBeenCalled();
    expect(s.stored.get(GROUP)?.attempts).toBe(0);
  });

  for (const [what, marks, over, replay] of [
    ["a sub-session", { "task:t1": mark() }, {}, none],
    ["a space", { "space:s1": mark() }, {}, none],
    ["a private chat's raw key with no owner configured (no DM is admitted then)", { [LEGACY]: mark() }, { router: { isAllowed: () => true, ownerSessionKey: () => undefined } }, none],
    ["a session a replayed message of its own reads first", { [OWNER]: mark() }, {}, { ...none, replayedOn: new Set([OWNER]) }],
    ["a message too old to answer", { [OWNER]: mark({ receivedAt: Date.now() - 7 * 60 * 60_000 }) }, {}, none],
    ["a passive group's message that did not address Tomo", { [GROUP]: groupMark({ mentioned: false }) }, {}, none],
    ["a paused group", { [GROUP]: groupMark() }, { pauses: { state: (k: string) => (k === GROUP ? "paused" : "clear") } }, none],
    ["a group no longer allowlisted", { [GROUP]: groupMark() }, { router: { isAllowed: () => false, ownerSessionKey: () => OWNER } }, none],
    ["a group summoned into the owner's session", { [GROUP]: groupMark() }, { summonedDmKeyForGroupSession: () => OWNER }, none],
    ["a stop under way", { [OWNER]: mark() }, { isStopping: () => true }, none],
  ] as const) {
    it(`no wake for ${what}: the mark is cleared and the note left for the next turn`, () => {
      const s = setup(marks, over as Partial<Deps>);
      // Each marked session owes a fresh note, so only the reason named here stops the wake.
      for (const key of Object.keys(marks)) if (!s.notes.has(key)) s.notes.set(key, [INTERRUPTED]);
      s.wakes.wakeAfterStart(replay, { countAttempts: true });
      expect(s.tasks).toEqual([]);
      expect(s.inbox.countWake).not.toHaveBeenCalled();
      expect(s.stored.size).toBe(0);
    });
  }

  it("a note quoting a summoned group's message on the owner's session: no wake, whatever mark is there", async () => {
    const s = setup({ [OWNER]: mark() });
    s.notes.set(OWNER, [INTERRUPTED, `<tomo-event type="inbox" name="interrupted">${SUMMONED_GROUP_IN_NOTE}Message 1 — Pat: hi</tomo-event>`]);
    s.wakes.wakeAfterStart(none, { countAttempts: false });
    await s.runAll();
    expect(s.runs).toEqual([]);
    expect(s.stored.size).toBe(0);
  });

  it("a note quoting a summoned group's message after an unclean stop: nothing queued or counted, and no given-up notice, however many tries the mark has", () => {
    const quoting = `<tomo-event type="inbox" name="interrupted">${SUMMONED_GROUP_IN_NOTE}Message 1 — Pat: hi</tomo-event>`;
    for (const attempts of [0, 2]) {
      const s = setup({ [OWNER]: mark({ attempts }) });
      s.notes.set(OWNER, [INTERRUPTED, quoting]);
      s.wakes.wakeAfterStart(none, { countAttempts: true });
      expect(s.tasks).toEqual([]);
      expect(s.inbox.countWake).not.toHaveBeenCalled();
      expect(s.notices).toEqual([]);
      expect(s.stored.size).toBe(0);
    }
  });

  it("a note a turn queued at start took and did not finish (its CLI died): the wake makes no model call", async () => {
    const s = setup({ [OWNER]: mark() });
    s.wakes.wakeAfterStart(none, { countAttempts: false });
    expect(s.tasks).toHaveLength(1);
    s.notes.set(OWNER, [`${INTERRUPTED_NOTE_MARKER}\n${INTERRUPTED}`]);
    await s.runAll();
    expect(s.runs).toEqual([]);
    expect(s.stored.size).toBe(0);
  });

  it("a note an earlier turn already read: no model call, the mark cleared", async () => {
    const s = setup({ [OWNER]: mark() });
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    s.notes.set(OWNER, ['<tomo-event type="errors">x</tomo-event>']);
    await s.runAll();
    expect(s.runs).toEqual([]);
    expect(s.stored.size).toBe(0);
  });

  it("a stop before or during the wake keeps the mark for the next start; a wake that fails clears it, never retried", async () => {
    const before = setup({ [OWNER]: mark() });
    before.wakes.wakeAfterStart(none, { countAttempts: false });
    before.stop();
    await before.runAll();
    expect(before.runs).toEqual([]);
    expect(before.stored.has(OWNER)).toBe(true);

    const during = setup({ [OWNER]: mark() }, { runWakeTurn: async () => { during.stop(); return false; } });
    during.wakes.wakeAfterStart(none, { countAttempts: false });
    await during.runAll();
    expect(during.stored.has(OWNER)).toBe(true);

    const failed = setup({ [OWNER]: mark() }, { runWakeTurn: async () => { throw new Error("boom"); } });
    failed.wakes.wakeAfterStart(none, { countAttempts: false });
    await expect(failed.runAll()).rejects.toThrow("boom");
    expect(failed.stored.size).toBe(0);
    expect(failed.tasks).toEqual([]);
  });

  it("no inbox: nothing to do", () => {
    const s = setup({ [OWNER]: mark() }, { inbox: () => undefined });
    s.wakes.wakeAfterStart(none, { countAttempts: true });
    expect(s.tasks).toEqual([]);
  });
});

const { InboxReplay } = await import("../src/agent/inbound-replay.js");
const { PendingNotesQueue } = await import("../src/agent/pending-notes-queue.js");
const { DELIVERY_FAILED_MARKER, DELIVERY_UNKNOWN_MARKER, NOT_DELIVERED_MARKER } = await import("../src/agent/block-transcript.js");
const NOTHING = "[When Tomo restarted, its record showed nothing sent after it (a reply going out the moment Tomo stopped may still have arrived).]";
type InboxReplayDeps = import("../src/agent/inbound-replay.js").InboxReplayDeps;
type InboxRecord = import("../src/agent/durable-inbox.js").InboxRecord;
type SessionMessage = import("../src/sessions/types.js").SessionMessage;

/** The replay's side: what the interrupted note says was sent after each message, and which sessions it marks owed a wake. */
describe("InboxReplay: the interrupted note and its wake mark", () => {
  const row = (id: string, sessionKey: string, status: InboxRecord["status"] = "started"): InboxRecord => ({
    id, channel: "imessage",
    resolution: { sessionKey, replyTarget: { channelName: "imessage", chatId: "+1555" } },
    message: { id, chatId: "+1555", text: `text ${id}`, senderName: "Owner", timestamp: 1 } as InboxRecord["message"],
    receivedAt: Date.now(), status,
  });
  const line = (role: SessionMessage["role"], content: string, inboxId?: string): SessionMessage => ({ role, content, channel: "imessage", timestamp: 1, ...(inboxId ? { inboxId } : {}) });

  function replay(records: InboxRecord[], tail: SessionMessage[] | (() => never)) {
    const stored = new Map<string, string[]>();
    const queue = new PendingNotesQueue({
      getPendingNotes: (key) => stored.get(key) ?? [],
      setPendingNotes: (key, notes) => { stored.set(key, notes); },
      setPendingNotesWith: (key, notes, also) => { also(); stored.set(key, notes); },
    });
    const marked: string[] = [];
    const dues = new Map<string, unknown>();
    const inbox = { markDoneOrThrow: () => {}, markDone: () => {}, countReplays: () => {}, markWakeDueOrThrow: (key: string, due: unknown) => { marked.push(key); dues.set(key, due); } };
    const deps = {
      inbox: () => inbox,
      router: { ownerSessionKey: () => OWNER },
      taskRouting: { taskHasOwnerMessage: () => false },
      pendingNotesQueue: queue,
      getChannel: () => channel("imessage"),
      queue: { dispatchInbound: () => true, keepWaiting: () => {} },
      transcript: { recordInboundItems: () => {} },
      waitNotices: { tellDeferredGivenUp: async () => true },
      notifyOwner: async () => true,
      sessions: { get: () => (typeof tail === "function" ? tail() : { messages: tail }) },
    } as unknown as InboxReplayDeps;
    const outcome = new InboxReplay(deps).replayInbox(records, { countReplays: true });
    return { note: (key: string) => queue.peekNotes(key).join("\n"), marked, dues, outcome };
  }

  it("says what the record shows: something sent, a reply of unknown fate, nothing, or that it cannot tell", () => {
    expect(replay([row("a", OWNER)], [line("user", "text a", "a"), line("assistant", "here you go")]).note(OWNER))
      .toContain("[When Tomo restarted, its record showed something sent in this conversation after it: check it before answering again.]");
    expect(replay([row("a", OWNER)], [line("user", "text a", "a"), line("assistant", `${DELIVERY_UNKNOWN_MARKER}here you go`)]).note(OWNER))
      .toContain("[When Tomo restarted, a reply to it had been going out, and whether it reached them was not known.]");
    expect(replay([row("a", OWNER)], [line("assistant", "earlier"), line("user", "text a", "a"), line("assistant", "[not processed — shutting down]")]).note(OWNER))
      .toContain(NOTHING);
    // A block recorded as failed, or kept out of a strict-delivery chat, was not sent, and the note says so.
    for (const marker of [DELIVERY_FAILED_MARKER, NOT_DELIVERED_MARKER]) {
      expect(replay([row("a", OWNER)], [line("user", "text a", "a"), line("assistant", `${marker}here you go`)]).note(OWNER))
        .toContain("[When Tomo restarted, its record showed a reply to it that was not delivered.]");
    }
    // A recorded silence sent nothing: a turn shutdown cut short records the manager's NO_REPLY.
    expect(replay([row("a", OWNER)], [line("user", "text a", "a"), line("assistant", "NO_REPLY")]).note(OWNER)).toContain(NOTHING);
    // What a project or the main conversation left on the page is no reply to it.
    for (const mark of [{ fromMain: true as const }, { fromProject: { id: "c1", title: "Launch" } }]) {
      expect(replay([row("a", OWNER)], [line("user", "text a", "a"), { ...line("assistant", "the list is ready"), ...mark }]).note(OWNER)).toContain(NOTHING);
    }
    // Only what followed the message's own entry counts, not a reply to an earlier one.
    expect(replay([row("a", OWNER)], [line("user", "older", "z"), line("assistant", "re: older"), line("user", "text a", "a")]).note(OWNER)).toContain(NOTHING);
    expect(replay([row("a", OWNER)], []).note(OWNER)).toContain("[When Tomo restarted, its record did not show whether anything was sent after it.]");
    expect(replay([row("a", OWNER)], () => { throw new Error("unreadable"); }).note(OWNER)).toContain("[When Tomo restarted, its record did not show whether anything was sent after it.]");
  });

  it("a record marked going out, with nothing on record after it: the note says a reply may have reached them and not to start again", () => {
    const going = { ...row("a", OWNER), replyGoingOut: true as const };
    const warned = "[When Tomo restarted, a reply to it had been going out, before its record was written: they may have received it, in whole or in part. "
      + "Do not answer it again from the start: check what your own conversation shows you said, and continue from there if it was cut short; "
      + "if you cannot tell, say briefly that a restart interrupted you and ask whether your reply arrived.";
    for (const tail of [[line("user", "text a", "a")], [line("user", "text a", "a"), line("assistant", "[not processed — shutting down]")], [], [line("user", "older", "z"), line("assistant", "re: older")]]) {
      const note = replay([going], tail).note(OWNER);
      expect(note).toContain(warned);
      expect(note).not.toContain(NOTHING);
    }
    // What is on record wins: a reply recorded after it is read as before.
    expect(replay([going], [line("user", "text a", "a"), line("assistant", "here you go")]).note(OWNER))
      .toContain("[When Tomo restarted, its record showed something sent in this conversation after it: check it before answering again.]");
    expect(replay([going], [line("user", "text a", "a"), line("assistant", `${DELIVERY_FAILED_MARKER}here you go`)]).note(OWNER))
      .toContain("[When Tomo restarted, its record showed a reply to it that was not delivered.]");
  });

  it("marks a wake only for a session with a chat of its own, and names the sessions a replayed message of their own audience reads first", () => {
    const r = replay([row("a", OWNER), row("b", GROUP), row("c", "task:t1"), row("d", OWNER, "received")], []);
    expect(r.marked.sort()).toEqual([GROUP, OWNER].sort());
    expect([...r.outcome.replayedOn]).toEqual([OWNER]);
    // The wake answers where the newest message's reply would go.
    const later = { ...row("n", OWNER), resolution: { sessionKey: OWNER, replyTarget: { channelName: "telegram", chatId: "777" } }, receivedAt: Date.now() + 1 };
    expect(replay([row("o", OWNER), later], []).dues.get(OWNER)).toMatchObject({ replyTarget: { channelName: "telegram", chatId: "777" }, receivedAt: later.receivedAt });
    // A summoned group's message cut short on the owner's session, alone or with the owner's own: no wake.
    const groupOnOwner = { ...row("g", OWNER), channel: "telegram", message: { ...row("g", OWNER).message, chatId: "-1001", isGroup: true } };
    for (const batch of [[groupOnOwner], [row("o", OWNER), groupOnOwner]]) {
      const r2 = replay(batch, []);
      expect(r2.marked).toEqual([]);
      expect(r2.note(OWNER)).toContain(SUMMONED_GROUP_IN_NOTE.trim());
    }
    // The mark says whether any message cut short addressed Tomo: a passive group's chatter alone is not woken for.
    const groupRow = (id: string, isMentioned?: boolean) => ({ ...row(id, GROUP), message: { ...row(id, GROUP).message, isGroup: true, ...(isMentioned === undefined ? {} : { isMentioned }) } });
    expect(replay([groupRow("p"), groupRow("q", false)], []).dues.get(GROUP)).toMatchObject({ mentioned: false });
    expect(replay([groupRow("p"), groupRow("q", true)], []).dues.get(GROUP)).toMatchObject({ mentioned: true });
    // A legacy DM key has a chat of its own: woken as dm: is.
    expect(replay([row("l", LEGACY)], []).marked).toEqual([LEGACY]);
    // Known as a group's by its chat even where the message does not say so.
    expect(replay([{ ...groupOnOwner, message: { ...groupOnOwner.message, isGroup: undefined } }], []).marked).toEqual([]);
    // A summoned group's message replayed on the owner's session is not the owner's audience.
    const summoned = { ...row("e", OWNER, "received"), message: { ...row("e", OWNER).message, isGroup: true } };
    expect([...replay([summoned], []).outcome.replayedOn]).toEqual([]);
  });
});
