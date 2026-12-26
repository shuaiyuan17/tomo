import { describe, expect, it } from "vitest";
import { checkIngress, type RunFacts } from "./helpers/ingress-checker.js";
import { groupMsg, OWNER_IMSG, ownerMsg, strangerMsg } from "./helpers/ingress-harness.js";
import type { TurnRecord } from "./helpers/ingress-harness.js";

/** The ingress checker on hand-made traces: each code fires on its violation, and not on the allowed shapes. */

const a = ownerMsg("a", "alpha text");
const b = ownerMsg("b", "bravo text");
let n = 0;
const turn = (prompts: string[], over: Partial<TurnRecord> = {}): TurnRecord => ({ n: ++n, world: 1, key: "dm:owner", query: 0, prompts, end: "result", systemPrompt: "", ...over });
const reply = (text: string, world = 1) => ({ type: "deliver" as const, world, chatId: OWNER_IMSG, text: `re:${text}` });
const facts = (over: Partial<RunFacts>): RunFacts => ({ sent: [], turns: [], trace: [], disk: { rows: [], notes: [], transcripts: new Map() }, divergence: [], rejections: [], ...over });

describe("checkIngress", () => {
  it("an answered message is clean", () => {
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text")] }))).toEqual([]);
  });

  it("lost: neither answered, told, nor recorded as not processed", () => {
    expect(checkIngress(facts({ sent: [a] }))).toEqual(["lost:a"]);
  });

  it("waiting: told only in a note no turn has read", () => {
    expect(checkIngress(facts({ sent: [a], disk: { rows: [], notes: [{ key: "dm:owner", note: "<tomo-event>alpha text</tomo-event>" }], transcripts: new Map() } }))).toEqual(["waiting:a"]);
  });

  it("an interrupted note a turn read counts as telling", () => {
    const t = turn(['<tomo-event type="inbox" name="interrupted">alpha text</tomo-event>\n\nbravo text']);
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace: [reply("bravo text")] }))).toEqual([]);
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
    expect(checkIngress(facts({ ...base, trace: [{ type: "ack", world: 1, id: "t", durable: false }, reply("tango text")] }))).toEqual(["acked-undurable-untold:t"]);
    expect(checkIngress(facts({ ...base, trace: [{ type: "ack", world: 1, id: "t", durable: false }, { type: "deliver", world: 1, chatId: "777", text: "Tomo could not save an incoming message" }, reply("tango text")] }))).toEqual([]);
  });

  it("stored-unadmitted: anything of a refused sender on disk or in a prompt", () => {
    const x = strangerMsg("x", "xray text");
    expect(checkIngress(facts({ sent: [x] }))).toEqual([]);
    expect(checkIngress(facts({ sent: [x], disk: { rows: [{ id: "i", msgId: "x", status: "done", record: null }], notes: [], transcripts: new Map() } }))).toEqual(["stored-unadmitted:x"]);
  });

  it("stuck: an open row once recovery is over; transcript-twice: the user entry written twice", () => {
    const disk = { rows: [{ id: "i", msgId: "a", status: "received", record: null }], notes: [], transcripts: new Map([["dm_owner", [{ role: "user", content: "alpha text" }, { role: "user", content: "alpha text" }]]]) };
    expect(checkIngress(facts({ sent: [a], turns: [turn(["alpha text"])], trace: [reply("alpha text")], disk }), { final: true })).toEqual(["stuck:a:received", "transcript-twice:a"]);
  });

  it("late-note-misplaced: the answered-late note on a turn of a message that was not replayed", () => {
    const t = turn(['<tomo-event type="inbox" name="replay">being answered late</tomo-event>\n\nbravo text'], { world: 2 });
    const trace = [{ type: "boot" as const, world: 2, replayed: ["a"], rows: [] }, reply("bravo text", 2)];
    expect(checkIngress(facts({ sent: [b], turns: [t], trace }))).toEqual(["late-note-misplaced:b"]);
  });

  it("told-twice: two interrupted notes for one message; late-note-left: an answered-late note nobody read", () => {
    const note = '<tomo-event type="inbox" name="interrupted">Message 1 — alpha text</tomo-event>';
    const t = turn([`${note}\n\nbravo text`]);
    const disk = { rows: [], notes: [{ key: "dm:owner", note }, { key: "dm:owner", note: "<tomo-event>being answered late</tomo-event>" }], transcripts: new Map() };
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace: [reply("bravo text")], disk }), { final: true })).toEqual(["late-note-left:dm:owner", "told-twice:a"]);
  });

  it("split: a batch whose rows a restart finds in different states", () => {
    const t = turn(["1. alpha text\n2. bravo text"], { end: undefined });
    const trace = [{ type: "boot" as const, world: 2, replayed: ["b"], rows: [["a", "done"], ["b", "started"]] as Array<[string, string]> }];
    expect(checkIngress(facts({ sent: [a, b], turns: [t], trace }))).toContain("split:a+b");
  });

  it("audience: a group's message on the owner's session", () => {
    const g = groupMsg("g", "golf text");
    expect(checkIngress(facts({ sent: [g], turns: [turn(["golf text"])], trace: [reply("golf text")] }))).toEqual(["audience:g"]);
  });

  it("nondeterministic and unhandled are reported", () => {
    expect(checkIngress(facts({ divergence: ["w1#3 x where the dry run had y"], rejections: [new Error("boom")] }))).toEqual(["nondeterministic:w1#3 x where the dry run had y", "unhandled:boom"]);
  });
});
