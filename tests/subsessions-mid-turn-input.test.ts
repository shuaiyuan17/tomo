/**
 * Input sent to a task while its turn runs joins that turn at its next tool
 * boundary (the session's PostToolBatch hook calls `takeMidTurnInput`), on a
 * backend whose traits say it can. Here each `take()` stands for one tool
 * batch ending. The input still leaves the record only with the turn's result,
 * so nothing is lost or delivered twice.
 */
import { describe, expect, it } from "vitest";
import { flush, said } from "./helpers/subsession-harness.js";
import { waitNote } from "../src/agent/subsessions/input-wait.js";
import { harness, spawn, useTempTable, type Harness } from "./subsessions-service-harness.js";
import type { Turn } from "./helpers/subsession-harness.js";
import type { TaskTurnOutcome } from "../src/agent/subsessions/service-types.js";

useTempTable();

/** A first turn that waits at a "tool call" until released, then runs `then`; every later turn finishes the task. */
function gatedFirstTurn(h: Harness, then: (turn: Turn, h: Harness) => TaskTurnOutcome | Promise<TaskTurnOutcome> = () => ({ ok: true })) {
  let started!: () => void;
  const startedP = new Promise<void>((r) => { started = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let n = 0;
  h.onTurn = async (turn, hh) => {
    n += 1;
    hh.service.noteToolUse(turn.key);
    if (n === 1) {
      started();
      await gate;
      return then(turn, hh);
    }
    hh.service.finish(turn.key, "done");
    return { ok: true };
  };
  return { started: startedP, release };
}

describe("input sent while a task's turn runs", () => {
  it("joins the turn at its next tool call, counts as read, and is not sent again with the next turn", async () => {
    const h = harness();
    let joined: string | undefined;
    const { started, release } = gatedFirstTurn(h, (turn, hh) => {
      joined = hh.service.takeMidTurnInput(turn.key);
      hh.service.finish(turn.key, "done with the change");
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await started;
    expect(h.service.relay(t.id, "use the other API").ok).toBe(true);
    // Before the tool call: on the record, waiting to join the turn now running.
    expect(h.service.unread(t.id)).toMatchObject({ messages: [{ from: "main" }], wait: { on: "turn", running: "joins" } });
    expect(waitNote(h.service.unread(t.id)?.wait, false)).toContain("joins it at its next tool call");
    release();
    await flush();
    expect(joined).toContain('type="subsession-mid-turn"');
    expect(joined).toContain('type="subsession-relay"');
    expect(joined).toContain("| use the other API");
    // One turn: the joined note was its, and the finish was not refused for it.
    expect(h.turns).toHaveLength(1);
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ status: "finished", report: "done with the change" });
    expect(record.pendingInput).toEqual([]);
  });

  it("is not unread once it joined, though it stays on the record until the turn's result", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let n = 0;
    let midTurn: { pending: number; unread: unknown } | undefined;
    h.onTurn = async (turn, hh) => {
      n += 1;
      hh.service.noteToolUse(turn.key);
      if (n === 1) {
        await gate;
        hh.service.takeMidTurnInput(turn.key);
        const r = hh.store.byKey(turn.key)!;
        midTurn = { pending: r.pendingInput.length, unread: hh.service.unread(r.id) };
      }
      hh.service.finish(turn.key, "done");
      return { ok: true };
    };
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "also check the logs");
    release();
    await flush();
    expect(midTurn).toEqual({ pending: 1, unread: undefined });
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
  });

  it("takes several messages at once, in order, and each only once", async () => {
    const h = harness();
    const takes: Array<string | undefined> = [];
    let step!: () => void;
    let stepP = new Promise<void>((r) => { step = r; });
    let n = 0;
    h.onTurn = async (turn, hh) => {
      n += 1;
      hh.service.noteToolUse(turn.key);
      if (n === 1) {
        await stepP;
        takes.push(hh.service.takeMidTurnInput(turn.key));
        takes.push(hh.service.takeMidTurnInput(turn.key));
        stepP = new Promise<void>((r) => { step = r; });
        await stepP;
        takes.push(hh.service.takeMidTurnInput(turn.key));
      }
      hh.service.finish(turn.key, "done");
      return { ok: true };
    };
    h.service.start();
    const t = spawn(h);
    await flush();
    h.service.relay(t.id, "first note");
    expect(h.service.ownerMessage("dm:owner", t.id, "second, from me").ok).toBe(true);
    step();
    await flush();
    h.service.relay(t.id, "third note");
    step();
    await flush();
    const [both, none, third] = takes;
    expect(both).toContain("These 2 messages");
    expect(both!.indexOf("first note")).toBeLessThan(both!.indexOf("second, from me"));
    expect(both).toContain('type="subsession-owner-message"');
    expect(none).toBeUndefined();
    expect(third).toContain("third note");
    expect(third).not.toContain("first note");
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
  });

  it("arriving after the turn's last tool call, it goes with the next turn", async () => {
    const h = harness();
    const { started, release } = gatedFirstTurn(h);
    h.service.start();
    const t = spawn(h);
    await started;
    h.service.relay(t.id, "late note");
    release(); // the turn ends with no further tool call: nothing took it
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1].prompt).toContain("| late note");
    expect(h.turns[1].prompt).not.toContain("subsession-mid-turn");
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
  });

  it("a turn that fails after it joined sends it again, marked as possibly seen", async () => {
    const h = harness();
    const { started, release } = gatedFirstTurn(h, (turn, hh) => {
      hh.service.takeMidTurnInput(turn.key);
      return { ok: false, failure: { detail: "API error" } };
    });
    h.service.start();
    const t = spawn(h);
    await started;
    h.service.relay(t.id, "switch branches");
    release();
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1].prompt).toContain('type="subsession-redelivery"');
    expect(h.turns[1].prompt).toContain("| switch branches");
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
  });

  it("the owner's words that joined are theirs: a turn that answers nothing sends its text to them", async () => {
    const h = harness();
    const { started, release } = gatedFirstTurn(h, (turn, hh) => {
      hh.service.takeMidTurnInput(turn.key);
      return { ok: true, response: "Switched to the other API." };
    });
    h.service.start();
    const t = spawn(h);
    await started;
    // A note from the main session carrying the owner's own words.
    expect(h.service.relay(t.id, "the owner says: other API", said("use the other API")).ok).toBe(true);
    release();
    await flush();
    expect(h.service.get(t.id)?.sent.filter((m) => m.kind === "fallback")).toMatchObject([{ text: "Switched to the other API." }]);
  });

  it("does not join a turn in which the task finished or asked: it waits for the next turn", async () => {
    for (const end of ["finish", "ask"] as const) {
      const h = harness();
      let joined: string | undefined = "unset";
      let started!: () => void;
      const startedP = new Promise<void>((r) => { started = r; });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      h.onTurn = async (turn, hh) => {
        hh.service.noteToolUse(turn.key);
        if (end === "finish") hh.service.finish(turn.key, "done");
        else await hh.service.ask(turn.key, "Which API?");
        started();
        await gate;
        joined = hh.service.takeMidTurnInput(turn.key);
        return { ok: true };
      };
      h.service.start();
      const t = spawn(h);
      await startedP;
      h.service.relay(t.id, "a note");
      release();
      await flush();
      expect(joined, end).toBeUndefined();
      expect(h.store.get(t.id)?.pendingInput.map((i) => i.text).join(), end).toContain("a note");
    }
  });

  it("a finish or a question refused for a waiting message: the message joins right after that call", async () => {
    for (const end of ["finish", "ask"] as const) {
      const h = harness();
      let joined: string | undefined;
      let finished: unknown;
      const { started, release } = gatedFirstTurn(h, async (turn, hh) => {
        if (end === "finish") expect(hh.service.finish(turn.key, "done")).toMatchObject({ ok: false, unread: 1 });
        else expect(await hh.service.ask(turn.key, "Which API?")).toMatchObject({ ok: true, waiting: false });
        expect(hh.service.takesMidTurnInput(hh.store.byKey(turn.key)!.id)).toBe(true);
        joined = hh.service.takeMidTurnInput(turn.key);
        finished = hh.service.finish(turn.key, "done after reading it");
        return { ok: true };
      });
      h.service.start();
      const t = spawn(h);
      await started;
      h.service.relay(t.id, "a note");
      release();
      await flush();
      expect(joined, end).toContain("| a note");
      expect(finished, end).toMatchObject({ ok: true });
      expect(h.store.get(t.id)?.pendingInput, end).toEqual([]);
    }
  });

  it("joins a finished task's turn that answers a message sent after its report", async () => {
    const h = harness();
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let joined: string | undefined;
    h.onTurn = async (turn, hh) => {
      n += 1;
      hh.service.noteToolUse(turn.key);
      if (n === 1) hh.service.finish(turn.key, "done");
      else if (n === 2) {
        await gate;
        joined = hh.service.takeMidTurnInput(turn.key);
        return { ok: true, response: "Answered both." };
      }
      return { ok: true };
    };
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.status).toBe("finished");
    h.service.ownerMessage("dm:owner", t.id, "one question");
    await flush();
    h.service.ownerMessage("dm:owner", t.id, "and another");
    release();
    await flush();
    expect(joined).toContain("and another");
    expect(h.turns).toHaveLength(2);
    expect(h.store.get(t.id)?.pendingInput).toEqual([]);
  });

  it("nothing joins a /compact turn, and nothing joins once no turn runs", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    h.cron.set(t.sessionKey, 1);
    h.onTurn = (turn, hh) => { hh.service.noteToolUse(turn.key); return { ok: true }; };
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    let joined: string | undefined = "unset";
    h.onTurn = (turn, hh) => {
      if (turn.bare) joined = hh.service.takeMidTurnInput(turn.key);
      return { ok: true };
    };
    expect(h.service.compactNow("dm:owner", t.id).ok).toBe(true);
    await flush();
    expect(h.turns.at(-1)?.bare).toBe(true);
    expect(joined).toBeUndefined();
    // Idle: a message wakes it with a turn of its own, as before.
    h.onTurn = (turn, hh) => { hh.service.finish(turn.key, "ok"); return { ok: true }; };
    expect(h.service.takeMidTurnInput(t.sessionKey)).toBeUndefined();
    h.service.relay(t.id, "wake up");
    await flush();
    expect(h.turns.at(-1)?.prompt).toContain("| wake up");
    expect(h.store.get(t.id)?.status).toBe("finished");
  });
});

describe("a backend that takes no input mid-turn", () => {
  const opencode = {
    enabled: () => true,
    runsTask: () => true,
    spawnRefusal: () => null,
    hasSession: () => true,
  };

  it("keeps it for the next turn, and says so", async () => {
    const h = harness({}, undefined, { opencode: opencode as never });
    let joined: string | undefined = "unset";
    const { started, release } = gatedFirstTurn(h, (turn, hh) => {
      joined = hh.service.takeMidTurnInput(turn.key);
      return { ok: true };
    });
    h.service.start();
    const t = spawn(h);
    await started;
    h.service.relay(t.id, "a note");
    expect(h.service.unread(t.id)?.wait).toEqual({ on: "turn", running: "next" });
    expect(waitNote(h.service.unread(t.id)?.wait, false)).toContain("It reads it with its next turn");
    release();
    await flush();
    expect(joined).toBeUndefined();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1].prompt).toContain("| a note");
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", pendingInput: [] });
  });
});
