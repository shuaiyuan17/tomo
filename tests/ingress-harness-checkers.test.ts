import { describe, expect, it } from "vitest";
import { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { checkIngress, type RunFacts } from "./helpers/ingress-checker.js";
import { GROUP_KEY, groupMsg, OWNER_IMSG, ownerMsg, strangerMsg } from "./helpers/ingress-harness.js";
import type { TurnRecord } from "./helpers/ingress-harness.js";
import { INTERRUPTED_NOTE_MARKER } from "../src/agent/pending-notes-queue.js";

/** The ingress checker on hand-made traces: each code fires on its violation, and not on the allowed shapes. */

const a = ownerMsg("a", "alpha text");
const b = ownerMsg("b", "bravo text");
let n = 0;
const turn = (prompts: string[], over: Partial<TurnRecord> = {}): TurnRecord => ({ n: ++n, world: 1, key: "dm:owner", query: 0, prompts, end: "result", systemPrompt: "", ...over });
const reply = (text: string, world = 1, chatId = OWNER_IMSG) => ({ type: "deliver" as const, world, chatId, text: `re:${text}` });
const NOTE = (text: string) => `<tomo-event type="inbox" name="interrupted">Message 1 — ${text}</tomo-event>`;
const transcript = (lines: Array<[string, string]>) => new Map([["dm_owner", lines.map(([role, content]) => ({ role, content }))]]);
const facts = (over: Partial<RunFacts>): RunFacts => ({ sent: [], turns: [], trace: [], disk: { rows: [], notes: [], transcripts: new Map() }, divergence: [], rejections: [], ...over });

describe("checkIngress", () => {
  it("an answered message is clean", () => {
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text")] }))).toEqual([]);
  });

  it("lost: neither answered, told, nor recorded as not processed", () => {
    expect(checkIngress(facts({ sent: [a] }))).toEqual(["lost:a"]);
  });

  it("lost: a turn that took it ended with a result but delivered nothing", () => {
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])] }))).toEqual(["lost:a"]);
  });

  it("recorded as not processed excuses the message the marker closes, not an earlier one a reply closed", () => {
    const own = transcript([["user", "alpha text"], ["assistant", "[not processed — shutting down]"]]);
    expect(checkIngress(facts({ sent: [a], disk: { rows: [], notes: [], transcripts: own } }))).toEqual([]);
    const later = transcript([["user", "alpha text"], ["assistant", "something else"], ["user", "bravo text"], ["assistant", "[not processed — shutting down]"]]);
    expect(checkIngress(facts({ sent: [a, b], disk: { rows: [], notes: [], transcripts: later } }))).toEqual(["lost:a"]);
    // Lines written before their markers, in one block, are each closed.
    const block = transcript([["user", "alpha text"], ["user", "bravo text"], ["assistant", "[not processed — shutting down]"], ["assistant", "[not processed — shutting down]"]]);
    expect(checkIngress(facts({ sent: [a, b], disk: { rows: [], notes: [], transcripts: block } }))).toEqual([]);
  });

  it("a cancel excuses what was open on its key when the owner sent it, not a later message", () => {
    const cancel = (ids: string[]) => ({ type: "ownerCancel" as const, world: 1, key: "dm:owner", what: "stop", ids });
    expect(checkIngress(facts({ sent: [a], trace: [cancel(["a"])] }))).toEqual([]);
    expect(checkIngress(facts({ sent: [a, b], trace: [cancel(["a"])] }))).toEqual(["lost:b"]);
  });

  it("waiting: told only in a note no turn has read", () => {
    expect(checkIngress(facts({ sent: [a], disk: { rows: [], notes: [{ key: "dm:owner", note: "<tomo-event>alpha text</tomo-event>" }], transcripts: new Map() } }))).toEqual(["waiting:a"]);
  });

  it("an interrupted note a turn read counts as telling", () => {
    const t = turn(['<tomo-event type="inbox" name="interrupted">alpha text</tomo-event>\n\nbravo text']);
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace: [reply("bravo text")] }))).toEqual([]);
  });

  it("told-elsewhere: the owner's note read on another session, on the shared prompt, or left on another session", () => {
    const g = groupMsg("g", "golf text");
    const onGroup = turn([`${NOTE("alpha text")}\n\ngolf text`], { key: GROUP_KEY, systemPrompt: GROUP_PROMPT_MARK });
    expect(checkIngress(facts({ sent: [a, g], turns: [onGroup], trace: [reply("golf text", 1, g.chatId)] }))).toEqual(["lost:a", "told-elsewhere:a"]);
    const shared = turn([`${NOTE("alpha text")}\n\nbravo text`], { systemPrompt: SHARED_PROMPT_MARK });
    expect(checkIngress(facts({ sent: [a, b], turns: [shared], trace: [reply("bravo text")] }))).toEqual(["lost:a", "told-elsewhere:a"]);
    expect(checkIngress(facts({ sent: [a], disk: { rows: [], notes: [{ key: GROUP_KEY, note: NOTE("alpha text") }], transcripts: new Map() } }))).toEqual(["lost:a", "told-elsewhere:a"]);
    // A group's own note on the group's prompt is its own.
    const own = turn([`${NOTE("golf text")}\n\nhotel text`], { key: GROUP_KEY, systemPrompt: GROUP_PROMPT_MARK });
    const h = groupMsg("h", "hotel text");
    expect(checkIngress(facts({ sent: [g, h], turns: [own], trace: [reply("hotel text", 1, g.chatId)] }))).toEqual([]);
  });

  it("told-answered: told as cut short although its reply reached the person, unless the process was killed", () => {
    const answered = { sent: [a], turns: [turn(["alpha text"])], disk: { rows: [], notes: [{ key: "dm:owner", note: NOTE("alpha text") }], transcripts: new Map() } };
    expect(checkIngress(facts({ ...answered, trace: [reply("alpha text")] }))).toEqual(["told-answered:a"]);
    expect(checkIngress(facts({ ...answered, trace: [reply("alpha text"), { type: "kill", world: 1 }] }))).toEqual([]);
  });

  it("misdelivered: a reply in another chat than its message's; delivered-twice: one turn's reply sent twice", () => {
    const g = groupMsg("g", "golf text");
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text", 1, g.chatId)] }))).toEqual(["misdelivered:a"]);
    expect(checkIngress(facts({ sent: [g], turns: [turn(["golf text"], { key: GROUP_KEY, systemPrompt: GROUP_PROMPT_MARK })], trace: [reply("golf text")] }))).toEqual(["misdelivered:g"]);
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text"), reply("alpha text", 2)] }))).toEqual(["delivered-twice:a"]);
    // A retry after the CLI died is a second turn, with its own reply.
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"], { end: "exit" }), turn(["alpha text"])], trace: [reply("alpha text"), reply("alpha text")] }))).toEqual([]);
  });

  it("misdelivered: the reply of a turn that read its interrupted note (a wake turn) in another chat than its message's", () => {
    const g = groupMsg("g", "golf text");
    const wake = (key: string, text: string) => turn([`${NOTE(text)}\n\n<tomo-event type="inbox" name="wake">answer it</tomo-event>`], { key, systemPrompt: key === GROUP_KEY ? GROUP_PROMPT_MARK : "" });
    const woke = (m: typeof a, key: string, chatId: string, warned = false) => checkIngress(facts({
      sent: [m], turns: [wake(key, m.text)],
      trace: [{ type: "deliver", world: 1, chatId, text: `${warned ? "⚠️ [harness: …]\n" : ""}re:${NOTE(m.text)}` }],
    }));
    // Told, and answered where the message's reply would go: clean.
    expect(woke(a, "dm:owner", OWNER_IMSG)).toEqual([]);
    expect(woke(g, GROUP_KEY, g.chatId)).toEqual([]);
    // In another chat: misdelivered, a harness warning ahead of it or not.
    expect(woke(a, "dm:owner", g.chatId)).toEqual(["misdelivered:a"]);
    expect(woke(a, "dm:owner", g.chatId, true)).toEqual(["misdelivered:a"]);
    expect(woke(g, GROUP_KEY, OWNER_IMSG)).toEqual(["misdelivered:g"]);
    // A delivery quoting the note but not a turn's reply is not one.
    expect(checkIngress(facts({ sent: [a], turns: [wake("dm:owner", a.text)], trace: [{ type: "deliver", world: 1, chatId: g.chatId, text: NOTE(a.text) }] }))).toEqual([]);
  });

  it("delivered-twice: a wake's answer after an earlier answer, unless its note warned the model it may be answered", () => {
    const wakeOn = (note: string) => turn([`${note}\n\n<tomo-event type="inbox" name="wake">answer it</tomo-event>`], { world: 2 });
    const run = (note: string, earlier: Array<ReturnType<typeof reply>>) => checkIngress(facts({
      sent: [a], turns: [turn(["alpha text"], { end: undefined }), wakeOn(note)],
      trace: [...earlier, { type: "deliver", world: 2, chatId: OWNER_IMSG, text: `re:${note}` }],
    }));
    const blind = NOTE("alpha text\n  [When Tomo restarted, its record showed nothing sent after it.]");
    const sent = NOTE("alpha text\n  [When Tomo restarted, its record showed something sent in this conversation after it: check it before answering again.]");
    const tried = `${INTERRUPTED_NOTE_MARKER}\n${blind}`;
    // The reply reached the chat, and a wake whose note could not show it answers again.
    expect(run(blind, [reply("alpha text")])).toContain("delivered-twice:a");
    // Warned: the record showed the reply, or the note was read before.
    expect(run(sent, [reply("alpha text")])).not.toContain("delivered-twice:a");
    expect(run(tried, [reply("alpha text")])).not.toContain("delivered-twice:a");
    // The wake's answer alone is one answer.
    expect(run(blind, [])).not.toContain("delivered-twice:a");
    // Two wakes, the second blind, answer twice.
    const twice = checkIngress(facts({
      sent: [a], turns: [turn(["alpha text"], { end: undefined }), wakeOn(blind), wakeOn(blind)],
      trace: [{ type: "deliver", world: 2, chatId: OWNER_IMSG, text: `re:${blind}` }, { type: "deliver", world: 3, chatId: OWNER_IMSG, text: `re:${blind}` }],
    }));
    expect(twice).toContain("delivered-twice:a");
  });

  it("twice in one process, rerun across processes; a retry after the CLI died is allowed", () => {
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"]), turn(["alpha text"])], trace: [reply("alpha text")] }))).toEqual(["twice:a"]);
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"], { end: undefined }), turn(["alpha text"], { world: 2 })], trace: [reply("alpha text", 2)] }))).toEqual(["rerun:a"]);
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"], { end: "exit" }), turn(["alpha text"])], trace: [reply("alpha text")] }))).toEqual([]);
  });

  it("order: a later message reached the model first, across turns or within one", () => {
    expect(checkIngress(facts({ sent: [a, b], turns: [turn(["bravo text"]), turn(["alpha text"])], trace: [reply("bravo text"), reply("alpha text")] }))).toEqual(["order:a:b"]);
    expect(checkIngress(facts({ sent: [a, b], turns: [turn(["bravo text", "alpha text"])], trace: [reply("bravo text")] }))).toEqual(["order:a:b"]);
  });

  it("acked-undurable for imsg; for Telegram only when the owner was not told", () => {
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [{ type: "ack", world: 1, id: "a", durable: false }, reply("alpha text")] }))).toEqual(["acked-undurable:a"]);
    const t = ownerMsg("t", "tango text", "telegram");
    const base = { sent: [t], turns: [turn(["tango text"])] };
    expect(checkIngress(facts({ ...base, trace: [{ type: "ack", world: 1, id: "t", durable: false }, reply("tango text", 1, "777")] }))).toEqual(["acked-undurable-untold:t"]);
    expect(checkIngress(facts({ ...base, trace: [{ type: "ack", world: 1, id: "t", durable: false }, { type: "deliver", world: 1, chatId: "777", text: "Tomo could not save an incoming message" }, reply("tango text", 1, "777")] }))).toEqual([]);
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [{ type: "ack", world: 1, id: "a", durable: true }, reply("alpha text")] }))).toEqual([]);
  });

  it("stored-unadmitted: anything of a refused sender on disk or in a prompt", () => {
    const x = strangerMsg("x", "xray text");
    expect(checkIngress(facts({ sent: [x] }))).toEqual([]);
    expect(checkIngress(facts({ sent: [x], disk: { rows: [{ id: "i", msgId: "x", status: "done", record: null }], notes: [], transcripts: new Map() } }))).toEqual(["stored-unadmitted:x"]);
  });

  it("stuck: an open row once recovery is over; transcript-twice: the user entry written twice", () => {
    const disk = { rows: [{ id: "i", msgId: "a", status: "received", record: null }], notes: [], transcripts: new Map([["dm_owner", [{ role: "user", content: "alpha text" }, { role: "user", content: "alpha text" }]]]) };
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text")], disk }), { final: true })).toEqual(["stuck:a:received", "transcript-twice:a"]);
    // Not stuck while recovery may still run, nor once done.
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text")], disk: { ...disk, transcripts: new Map() } }))).toEqual([]);
    const done = { rows: [{ id: "i", msgId: "a", status: "done", record: null }], notes: [], transcripts: new Map() };
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text")], disk: done }), { final: true })).toEqual([]);
  });

  it("late-note-misplaced: the answered-late note on a turn of a message that was not replayed", () => {
    const t = turn(['<tomo-event type="inbox" name="replay">being answered late</tomo-event>\n\nbravo text'], { world: 2 });
    const trace = [{ type: "boot" as const, world: 2, replayed: ["a"], rows: [] }, reply("bravo text", 2)];
    expect(checkIngress(facts({ sent: [b], turns: [t], trace }))).toEqual(["late-note-misplaced:b"]);
    const own = turn(['<tomo-event type="inbox" name="replay">being answered late</tomo-event>\n\nalpha text'], { world: 2 });
    expect(checkIngress(facts({ sent: [a], turns: [own], trace: [trace[0]!, reply("alpha text", 2)] }))).toEqual([]);
  });

  it("told-twice: two interrupted notes for one message; late-note-left: an answered-late note nobody read", () => {
    const note = '<tomo-event type="inbox" name="interrupted">Message 1 — alpha text</tomo-event>';
    const t = turn([`${note}\n\nbravo text`]);
    const disk = { rows: [], notes: [{ key: "dm:owner", note }, { key: "dm:owner", note: "<tomo-event>being answered late</tomo-event>" }], transcripts: new Map() };
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace: [reply("bravo text")], disk }), { final: true })).toEqual(["late-note-left:dm:owner", "told-twice:a"]);
    // Read once, nothing left over: neither.
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace: [reply("bravo text")] }), { final: true })).toEqual([]);
    // An answered-late note still waiting is not left over while recovery may still run.
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text")], disk: { rows: [], notes: [disk.notes[1]!], transcripts: new Map() } }))).toEqual([]);
  });

  it("split: a batch whose rows a restart finds in different states", () => {
    const t = turn(["1. alpha text\n2. bravo text"], { end: undefined });
    const trace = [{ type: "boot" as const, world: 2, replayed: ["b"], rows: [["a", "done"], ["b", "started"]] as Array<[string, string]> }];
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace }))).toContain("split:a+b");
    const same = [{ type: "boot" as const, world: 2, replayed: ["a", "b"], rows: [["a", "started"], ["b", "started"]] as Array<[string, string]> }];
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace: same })).filter((c) => c.startsWith("split"))).toEqual([]);
  });

  it("audience: a group's message on the owner's session", () => {
    const g = groupMsg("g", "golf text");
    expect(checkIngress(facts({ sent: [g], turns: [turn(["golf text"])], trace: [reply("golf text", 1, g.chatId)] }))).toEqual(["audience:g"]);
  });

  it("audience-prompt: a group's message on its own session without the group's prompt", () => {
    const g = groupMsg("g", "golf text");
    const on = (systemPrompt: string) => facts({ sent: [g], turns: [turn(["golf text"], { key: GROUP_KEY, systemPrompt })], trace: [reply("golf text", 1, g.chatId)] });
    expect(checkIngress(on(""))).toEqual(["audience-prompt:g"]);
    expect(checkIngress(on(GROUP_PROMPT_MARK))).toEqual([]);
  });

  it("nondeterministic and unhandled are reported", () => {
    expect(checkIngress(facts({ divergence: ["w1#3 x where the dry run had y"], rejections: [new Error("boom")] }))).toEqual(["nondeterministic:w1#3 x where the dry run had y", "unhandled:boom"]);
  });
});
