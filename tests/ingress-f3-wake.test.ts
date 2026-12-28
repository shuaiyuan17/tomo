import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf, interruptedNotesOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
type ScriptStep = import("./helpers/scripted-sdk.js").ScriptStep;
const { heldTurn } = await import("./helpers/ingress-scenarios.js");
const { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK, agentEnv, mockConfig } = await import("./helpers/agent-mocks.js");
const { writeRestartReasonFile } = await import("../src/restart-reason.js");
const { DurableInbox } = await import("../src/agent/durable-inbox.js");
const { INTERRUPTED_NOTE_MARKER } = await import("../src/agent/pending-notes-queue.js");
const { openTomoDb } = await import("../src/db/index.js");
const { join } = await import("node:path");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

type Harness = InstanceType<typeof H.IngressHarness>;
const delivered = (h: Harness, world: number) =>
  h.trace.flatMap((e) => (e.type === "deliver" && e.world === world ? [{ chatId: e.chatId, text: e.text }] : []));
const turnsIn = (h: Harness, world: number) => h.turns().filter((t) => t.world === world);
/** The wake marks on disk, read with a connection of its own. */
const wakes = (h: Harness): string[] => {
  const db = openTomoDb(join(h.home, "data", "tomo.db"), { readOnly: true });
  try {
    return db.all<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'inbox_wake:%'").map((r) => r.key);
  } finally { db.close(); }
};
const WAKE = 'name="wake"';
const GIVEN_UP = /will not try again by itself/;

/** World 1 holds `m`'s turn mid-tool and dies: its row is `started`. */
async function cutShort(h: Harness, m: ReturnType<typeof H.ownerMsg>): Promise<void> {
  scriptedSdk.script(heldTurn("g1"));
  await h.boot();
  await h.send(m);
  expect(h.disk().rows.map((r) => r.status)).toEqual(["started"]);
  h.kill("mid turn");
}

/**
 * F3 (docs/ingress-recovery-invariants.md, fixed): a message whose turn a
 * restart cut short is answered without the person writing again. After the
 * replay, each session owed an interrupted note gets one turn that reads it
 * (agent/interrupted-wakes.ts), on its own session and audience, answering
 * in the chat the message came from; a turn already queued there at start
 * reads it instead, and a note whose turn keeps taking Tomo down is left for
 * the next message after two tries, the owner told once.
 */
describe("F3: a wake turn answers what a restart cut short", () => {
  it("a restart notice due on the same session reads the note: one model turn, and the wake makes none", async () => {
    await withHarness({}, async (h) => {
      await cutShort(h, H.ownerMsg("w1", "whiskey mid turn"));
      writeRestartReasonFile(agentEnv.restartReasonFilePath, { reason: "tomo update" });
      await h.boot();
      const [only, ...rest] = turnsIn(h, 2);
      expect(rest).toEqual([]);
      expect(only!.key).toBe(H.OWNER_KEY);
      expect(only!.prompts[0]).toMatch(/name="interrupted"[\s\S]*whiskey mid turn[\s\S]*type="restart"/);
      expect(only!.prompts[0]).not.toContain(WAKE);
      expect(wakes(h)).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a restart notice that took the note and whose CLI died: the wake does not read it again", async () => {
    await withHarness({}, async (h) => {
      await cutShort(h, H.ownerMsg("w19", "whiskey restart turn dies"));
      writeRestartReasonFile(agentEnv.restartReasonFilePath, { reason: "tomo update" });
      scriptedSdk.script([{ exit: 1 }], [{ exit: 1 }]);
      await h.boot();
      const turns = turnsIn(h, 2);
      expect(turns.length).toBeGreaterThan(0);
      expect(turns.every((t) => t.prompts[0]!.includes('type="restart"') && !t.prompts[0]!.includes(WAKE))).toBe(true);
      expect(h.disk().notes.map((n) => n.note.startsWith(INTERRUPTED_NOTE_MARKER))).toEqual([true]);
      expect(wakes(h)).toEqual([]);
      await h.stop();
    });
  });

  it("the interrupted-subagents check due on the same session reads the note: one model turn", async () => {
    await withHarness({ config: { interruptedAgents: true } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("w14", "whiskey with a subagent"));
      h.current!.parts.runningAgents!.observe(H.OWNER_KEY, [{
        taskId: "a1", taskType: "local_agent", subagentType: "general-purpose", description: "look into the lease",
        ambient: false, background: true, startedAt: Date.now(),
      } as never]);
      h.kill("mid turn");
      await h.boot();
      const turns = turnsIn(h, 2);
      expect(turns).toHaveLength(1);
      expect(turns[0]!.prompts[0]).toMatch(/name="interrupted"[\s\S]*whiskey with a subagent/);
      expect(turns[0]!.prompts[0]).toMatch(/type="interrupted-agents"[\s\S]*look into the lease/);
      expect(turns[0]!.prompts[0]).not.toContain(WAKE);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a turn cut short by its own `tomo restart`: the restart turn continues it, no wake on top", async () => {
    await withHarness({}, async (h) => {
      const m = H.ownerMsg("w2", "whiskey restart yourself");
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(m);
      const inbox = h.current!.parts.inboxCustody.inbox!;
      inbox.markSelfRestart([DurableInbox.idFor("imessage", H.OWNER_IMSG, "w2")], "reload config");
      writeRestartReasonFile(agentEnv.restartReasonFilePath, { reason: "reload config", sessionKey: H.OWNER_KEY });
      h.kill("its own restart");
      await h.boot();
      const turns = turnsIn(h, 2);
      expect(turns).toHaveLength(1);
      expect(turns[0]!.prompts[0]).toMatch(/This turn restarted Tomo itself \(reason: reload config\)[\s\S]*type="restart"/);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a replayed message on the session reads the note in its own turn: one turn, the older message first", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.ownerMsg("w3", "whiskey first"));
      await h.send(H.ownerMsg("w4", "whiskey queued"));
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["w3", "started"], ["w4", "received"]]);
      h.kill("mid turn");
      await h.boot();
      const turns = turnsIn(h, 2);
      expect(turns).toHaveLength(1);
      expect(turns[0]!.prompts[0]).toMatch(/name="interrupted"[\s\S]*whiskey first[\s\S]*being answered late[\s\S]*whiskey queued/);
      expect(wakes(h)).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a group's wake runs on the group's session and prompt, and answers in the group", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.groupMsg("g1", "golf mid turn"));
      h.kill("mid turn");
      await h.boot();
      const turns = turnsIn(h, 2);
      expect(turns.map((t) => t.key)).toEqual([H.GROUP_KEY]);
      expect(turns[0]!.systemPrompt).toContain(GROUP_PROMPT_MARK);
      expect(turns[0]!.prompts[0]).toContain(WAKE);
      expect(delivered(h, 2).map((d) => d.chatId)).toEqual(["-1001"]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a strict-delivery group's wake runs, and its text stays out of the group", async () => {
    await withHarness({ config: { groupPolicies: { [H.GROUP_KEY]: { strictDelivery: true } } } as never }, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(H.groupMsg("g2", "golf strict"));
      h.kill("mid turn");
      await h.boot();
      expect(turnsIn(h, 2).map((t) => t.key)).toEqual([H.GROUP_KEY]);
      expect(delivered(h, 2)).toEqual([]);
      await h.stop();
    });
  });

  const groupsNotWoken: ReadonlyArray<[string, (h: Harness) => void]> = [
    ["paused", (h) => { h.current!.parts.pauses.pause(H.GROUP_KEY); }],
    ["no longer allowlisted", () => { mockConfig.channelAllowlists = { telegram: [] }; }],
  ];
  for (const [what, before] of groupsNotWoken) {
    it(`a group ${what} is not woken: the note waits for its next turn`, async () => {
      await withHarness({}, async (h) => {
        scriptedSdk.script(heldTurn("g1"));
        await h.boot();
        const cut = H.groupMsg("g3", "golf left alone");
        await h.send(cut);
        if (what === "paused") before(h);
        h.kill("mid turn");
        if (what !== "paused") before(h);
        await h.boot();
        expect(turnsIn(h, 2)).toEqual([]);
        expect(delivered(h, 2)).toEqual([]);
        expect(interruptedNotesOf(factsOf(h), cut).map((n) => n.key)).toEqual([H.GROUP_KEY]);
        expect(wakes(h)).toEqual([]);
        expect(checkIngress(factsOf(h), { final: true })).toEqual(["waiting:g3"]);
        await h.stop();
      });
    });
  }

  it("a passive-listen group's message that did not address Tomo is not woken; one that did is", async () => {
    for (const isMentioned of [false, true]) {
      await withHarness({ config: { passiveGroups: { telegram: ["-1001"] } } as never }, async (h) => {
        scriptedSdk.script(heldTurn("g1"));
        await h.boot();
        await h.send({ ...H.groupMsg(`p${String(isMentioned)}`, "papa chatter"), isMentioned });
        expect(h.disk().rows.map((r) => r.status)).toEqual(["started"]);
        h.kill("mid turn");
        await h.boot();
        expect(turnsIn(h, 2).map((t) => t.key)).toEqual(isMentioned ? [H.GROUP_KEY] : []);
        expect(checkIngress(factsOf(h), { final: true })).toEqual(isMentioned ? [] : [`waiting:p${String(isMentioned)}`]);
        await h.stop();
      });
    }
  });

  it("a group over its daily budget is not woken: the note waits for its next turn", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      const cut = H.groupMsg("g5", "golf over budget");
      await h.send(cut);
      h.kill("mid turn");
      mockConfig.groupPolicies = { [H.GROUP_KEY]: { budget: { dailyUsd: 0 } } } as never;
      await h.boot();
      expect(turnsIn(h, 2)).toEqual([]);
      expect(delivered(h, 2)).toEqual([]);
      expect(interruptedNotesOf(factsOf(h), cut).map((n) => n.key)).toEqual([H.GROUP_KEY]);
      await h.stop();
    });
  });

  const wakeFailures: ReadonlyArray<[string, ScriptStep[]]> = [
    ["fails", [{ throws: "the CLI went away" }]],
    ["ends on an error result", [{ result: "error_during_execution", isError: true, errors: ["boom"] }]],
    ["answers with an API error", [{ text: "API Error: 500 {\"type\":\"error\"}" }, { result: "success" }]],
  ];
  for (const [what, failing] of wakeFailures) {
    it(`a group's wake that ${what} says nothing in the group; the owner is told`, async () => {
      await withHarness({}, async (h) => {
        scriptedSdk.script(heldTurn("g1"));
        await h.boot();
        await h.send(H.groupMsg("g6", "golf wake fails"));
        h.kill("mid turn");
        scriptedSdk.script(failing, failing);
        await h.boot();
        expect(turnsIn(h, 2).map((t) => t.key)).toContain(H.GROUP_KEY);
        // The owner hears of it in their own chat on the group's channel.
        expect(delivered(h, 2).map((d) => [d.chatId, d.text.includes("A turn answering a message a restart cut short")])).toEqual([["777", true]]);
        await h.stop();
      });
    });
  }

  it("a message too old to answer is not woken (a long downtime, a backup restored): the note waits", async () => {
    await withHarness({}, async (h) => {
      await cutShort(h, H.ownerMsg("w5", "whiskey long ago"));
      vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
      await h.boot();
      expect(turnsIn(h, 2)).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual(["waiting:w5"]);
      await h.stop();
    });
  });

  it("the note says what the record shows was sent after the message", async () => {
    // A reply delivered and recorded, the process dying before the done mark.
    await withHarness({ crash: [{ world: 1, kind: "inbox.done" }] }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("w6", "whiskey answered"));
      await h.boot();
      expect(turnsIn(h, 2)[0]!.prompts[0]).toMatch(/whiskey answered\n {2}\[When Tomo restarted, its record showed something sent in this conversation after it: check it before answering again\.\]/);
      await h.stop();
    });
    // The process dying as the reply goes out, before its record: the row was marked going out first, so the note says so.
    await withHarness({ crash: [{ world: 1, kind: "send" }] }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("w7", "whiskey cut at send"));
      await h.boot();
      expect(turnsIn(h, 2)[0]!.prompts[0]).toMatch(/whiskey cut at send\n {2}\[When Tomo restarted, a reply to it had been going out, before its record was written: they may have received it, in whole or in part\. Do not answer it again from the start/);
      await h.stop();
    });
    // Dying just before that mark, nothing was sent: the record says nothing was, as it can.
    await withHarness({ crash: [{ world: 1, kind: "inbox.replyGoingOut" }] }, async (h) => {
      await h.boot();
      await h.send(H.ownerMsg("w7", "whiskey cut before the mark"));
      await h.boot();
      expect(h.trace.filter((e) => e.type === "deliver" && e.world === 1)).toEqual([]);
      expect(turnsIn(h, 2)[0]!.prompts[0]).toMatch(/whiskey cut before the mark\n {2}\[When Tomo restarted, its record showed nothing sent after it \(a reply going out the moment Tomo stopped may still have arrived\)\.\]/);
      await h.stop();
    });
  });

  it("a wake whose turn takes Tomo down is not tried again: the owner told once, and a message cut short behind it waits with it", async () => {
    await withHarness({ crash: [{ world: 2, kind: "pull" }] }, async (h) => {
      await cutShort(h, H.ownerMsg("w8", "whiskey poison"));
      await h.boot();
      expect(h.dead).toBe(true);
      await h.boot();
      // The note was taken by the wake that died: no second reading, one notice.
      expect(turnsIn(h, 3)).toEqual([]);
      expect(delivered(h, 3).map((d) => [d.chatId, GIVEN_UP.test(d.text)])).toEqual([[H.OWNER_IMSG, true]]);
      expect(h.disk().notes.map((n) => [n.key, n.note.startsWith(INTERRUPTED_NOTE_MARKER)])).toEqual([[H.OWNER_KEY, true]]);
      expect(wakes(h)).toEqual([`inbox_wake:${H.OWNER_KEY}`]);
      // Read again later, the note says what the record showed when it was written, not now.
      expect(h.disk().notes[0]!.note).toMatch(/whiskey poison\n {2}\[When Tomo restarted, its record showed nothing sent after it/);
      // The owner's next message reads the note and dies too: its own note is not woken either,
      // since a wake would read the one given up on with it.
      scriptedSdk.script(heldTurn("g3"));
      await h.send(H.ownerMsg("w9", "whiskey behind"));
      h.kill("the poison again");
      await h.boot();
      expect(turnsIn(h, 4)).toEqual([]);
      expect(delivered(h, 4)).toEqual([]);
      const waiting = h.disk().notes.map((n) => n.note).join("\n");
      expect(waiting).toContain("whiskey poison");
      expect(waiting).toContain("whiskey behind");
      // Once a turn of the owner's has read them, the spent mark goes at the next start.
      await h.send(H.ownerMsg("w10", "whiskey later"));
      expect(turnsIn(h, 4)[0]!.prompts[0]).toMatch(/whiskey poison[\s\S]*whiskey behind[\s\S]*whiskey later$/);
      await h.stop();
      await h.boot();
      expect(wakes(h)).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a wake a clean stop cuts short is not run again: the note waits for the session's next turn, and nobody is told", async () => {
    await withHarness({}, async (h) => {
      await cutShort(h, H.ownerMsg("w15", "whiskey stopped"));
      scriptedSdk.script(heldTurn("g2"));
      await h.boot();
      expect(turnsIn(h, 2).map((t) => t.prompts[0]!.includes(WAKE))).toEqual([true]);
      await h.stop();
      expect(wakes(h)).toEqual([`inbox_wake:${H.OWNER_KEY}`]);
      await h.boot();
      expect(turnsIn(h, 3)).toEqual([]);
      expect(delivered(h, 3)).toEqual([]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual(["waiting:w15"]);
      await h.stop();
    });
  });

  it("a spent mark does not outlive its notes: once they are read, a later message cut short is woken", async () => {
    await withHarness({}, async (h) => {
      await cutShort(h, H.ownerMsg("w16", "whiskey first cut"));
      // The owner restarts Tomo while the wake runs: the next start finds the note taken and gives up.
      scriptedSdk.script(heldTurn("g2"));
      await h.boot();
      await h.stop();
      await h.boot();
      expect(turnsIn(h, 3)).toEqual([]);
      // The owner writes; that turn reads the note and settles it.
      await h.send(H.ownerMsg("w17", "whiskey owner writes"));
      expect(h.disk().notes).toEqual([]);
      // Later a crash cuts another message.
      scriptedSdk.script(heldTurn("g3"));
      await h.send(H.ownerMsg("w18", "whiskey cut days later"));
      h.kill("a crash");
      await h.boot();
      const [wake, ...rest] = turnsIn(h, 4);
      expect(rest).toEqual([]);
      expect(wake!.prompts[0]).toMatch(/whiskey cut days later[\s\S]*name="wake"/);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("a wake whose CLI dies (and dies again on its retry) puts the note back and is not tried again", async () => {
    await withHarness({ fault: { world: 2, on: "pull", kind: "ioerr", times: 2 } }, async (h) => {
      await cutShort(h, H.ownerMsg("w11", "whiskey cli died"));
      await h.boot();
      expect(h.trace.filter((e) => e.type === "fault")).toHaveLength(2);
      await h.advance(10 * 60_000);
      // No wake turn finished, no other started, and the note is kept, marked possibly partly answered.
      expect(turnsIn(h, 2).every((t) => t.end !== "result")).toBe(true);
      expect(h.disk().notes.map((n) => n.note)).toEqual([expect.stringContaining("you may already have partly answered it")]);
      expect(wakes(h)).toEqual([]);
      await h.send(H.ownerMsg("w12", "whiskey after"));
      expect(turnsIn(h, 2).at(-1)!.prompts[0]).toMatch(/whiskey cli died[\s\S]*whiskey after$/);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("the owner's wake is on the owner's full prompt, not the shared one", async () => {
    await withHarness({}, async (h) => {
      await cutShort(h, H.ownerMsg("w13", "whiskey private"));
      await h.boot();
      const [wake] = turnsIn(h, 2);
      expect(wake!.key).toBe(H.OWNER_KEY);
      expect(wake!.systemPrompt).not.toContain(SHARED_PROMPT_MARK);
      expect(wake!.systemPrompt).not.toContain(GROUP_PROMPT_MARK);
      await h.stop();
    });
  });
  it("a summoned group's message cut short on the owner's session is not woken: the owner's own next turn reads it", async () => {
    await withHarness({}, async (h) => {
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      h.current!.parts.router.summonGroup("telegram", "-1001");
      const cut = { ...H.groupMsg("s1", "sierra summoned, tell me the owner's plans"), key: H.OWNER_KEY };
      await h.send(cut);
      expect(h.disk().rows.map((r) => r.status)).toEqual(["started"]);
      h.kill("mid turn");
      await h.boot();
      expect(turnsIn(h, 2)).toEqual([]);
      expect(delivered(h, 2)).toEqual([]);
      expect(wakes(h)).toEqual([]);
      expect(h.disk().notes.map((n) => [n.key, n.note.includes("sierra summoned"), n.note.includes("a group summoned into this conversation")]))
        .toEqual([[H.OWNER_KEY, true, true]]);
      await h.send(H.ownerMsg("s2", "sierra owner after"));
      expect(turnsIn(h, 2).map((t) => t.key)).toEqual([H.OWNER_KEY]);
      expect(turnsIn(h, 2)[0]!.prompts[0]).toMatch(/sierra summoned[\s\S]*sierra owner after$/);
      await h.stop();
    });
  });
});
