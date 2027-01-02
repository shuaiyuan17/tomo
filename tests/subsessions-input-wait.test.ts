import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../src/logger.js";
import { SETTLE_RETRY_MS } from "../src/agent/subsessions/turn-plan.js";
import type { TaskTurnOutcome } from "../src/agent/subsessions/service-types.js";
import { buildTaskOwnerTools, buildTaskSelfTools } from "../src/mcp/subsession-tools.js";
import { flush, spawnTask, subsessionHarness, type TurnHandler } from "./helpers/subsession-harness.js";

/** A message a finished task can't read yet (a slot, a compact) is told as it is. */

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-subwait-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

const finish: TurnHandler = (turn, h) => {
  if (turn.bare) return { ok: true };
  h.service.noteToolUse(turn.key);
  if (h.store.byKey(turn.key)?.status === "active") h.service.finish(turn.key, "done");
  return { ok: true };
};

/** s1 finished; `busy` more tasks then hold every slot until `free()`. `compact()` starts one that runs until `endCompact()`. */
async function world(o: { busy?: boolean; parentKey?: string; busyParents?: string[] } = {}) {
  const parentKey = o.parentKey ?? "dm:owner";
  const holders = o.busy ? o.busyParents ?? [parentKey] : [];
  const held: Array<() => void> = [];
  let endCompact: (outcome?: TaskTurnOutcome) => void = () => {};
  const h = subsessionHarness({ path: join(dir, "subsessions.json"), cfg: { maxRunning: Math.max(1, holders.length) }, onTurn: finish });
  h.service.start();
  const t = spawnTask(h, { parentKey, title: "Ship the fix" });
  await flush();
  expect(h.store.get(t.id)?.status).toBe("finished");
  h.onTurn = (turn, hh) => {
    if (turn.bare) return new Promise((r) => { endCompact = (outcome = { ok: true }) => r(outcome); });
    if (turn.key === t.sessionKey) return finish(turn, hh);
    return new Promise((r) => { held.push(() => r(finish(turn, hh) as TaskTurnOutcome)); });
  };
  for (const parent of holders) spawnTask(h, { parentKey: parent, title: "busy" });
  await flush();
  const tools = (scope: string) => buildTaskOwnerTools({ service: () => h.service, scope: () => scope });
  const call = async (name: string, args: Record<string, unknown>, scope = parentKey) => {
    const r = await (tools(scope).find((x) => x.name === name)!.handler(args as never, undefined as never) as Promise<{ content: Array<{ text: string }> }>);
    const text = r.content[0].text;
    return name === "task_progress" && text.startsWith("{") ? (JSON.parse(text) as { detail: string }).detail : text;
  };
  return {
    h, t, call,
    send: (text: string, more: Record<string, unknown> = {}) => call("task_message", { id: t.id, text, ...more }),
    detail: () => call("task_progress", { id: t.id }),
    list: () => call("task_progress", {}),
    compact: async () => { expect(h.service.compactNow(parentKey, t.id)).toMatchObject({ ok: true }); await flush(); },
    endCompact: async (outcome?: TaskTurnOutcome) => { endCompact(outcome); await flush(); },
    free: async () => { for (const f of held.splice(0)) f(); await flush(); },
    /** The owner's own message to the task (`/s <id> …`). */
    ownerWrites: (text: string) => { expect(h.service.ownerMessage(parentKey, t.id, text)).toMatchObject({ ok: true }); },
    /** The turns of s1 that carried `text`. */
    read: (text: string) => h.turns.filter((x) => x.key === t.sessionKey && !x.bare && x.prompt.includes(text)).length,
  };
}

const line = (text: string, start: string) => text.split("\n").find((l) => l.startsWith(start)) ?? "";

describe("a message to a finished task", () => {
  it("with a slot free: passed and read, nothing said to wait", async () => {
    const w = await world();
    expect(await w.send("new work")).toBe("Passed to s1.");
    await flush();
    expect(w.read("new work")).toBe(1);
    expect(await w.detail()).not.toContain("Messages it has not read");
    expect(await w.list()).not.toContain("unread");
  });

  it("with every slot taken: says who holds them, is listed by task_progress, and is read once one is free", async () => {
    const w = await world({ busy: true });
    const reply = await w.send("new work ONE\nwith a second line");
    expect(reply).toMatch(/^Passed to s1\. It has not read it yet: every slot is taken \(s2\)/);
    expect(reply).toContain("delivered by itself");
    expect(await w.send(`TWO ${"x".repeat(400)}`)).toContain("every slot is taken (s2)");
    await flush();
    expect(w.read("new work ONE")).toBe(0);
    const detail = await w.detail();
    expect(detail).toContain("Messages it has not read (2, oldest first; waiting for a free slot: every slot is taken (s2)):");
    expect(detail).toMatch(/^- \d{4}-\d\d-\d\dT[\d:.]+Z from the main session: new work ONE with a second line$/m);
    expect(detail).toMatch(/: TWO x{156}…$/m);
    expect(line(await w.list(), "s1 ")).toContain("2 unread, waiting for a slot");
    expect(line(await w.list(), "s2 ")).not.toContain("unread");
    await w.free();
    expect(w.read("new work ONE")).toBe(1);
    expect(w.read("TWO")).toBe(1);
    expect(await w.detail()).not.toContain("Messages it has not read");
  });

  it("with every slot taken, the owner's own message is read at once", async () => {
    const w = await world({ busy: true });
    w.ownerWrites("go ahead");
    await flush();
    // Read with the very next turn, while s2 still holds the only slot.
    expect(w.read("go ahead")).toBeGreaterThan(0);
    expect(await w.detail()).not.toContain("waiting for a free slot");
  });

  it("during a compact, with a slot free: says so, and is read when the compact ends", async () => {
    const w = await world();
    await w.compact();
    const reply = await w.send("new work");
    expect(reply).toBe("Passed to s1. It has not read it yet: it is being compacted. It is delivered by itself once the compact is done; don't send it again.");
    expect(await w.detail()).toContain("Messages it has not read (1, oldest first; waiting for the compact that is running):");
    expect(line(await w.list(), "s1 ")).toContain("1 unread, compacting");
    // No turn of its own runs: an interrupt stops nothing, and the answer still says what it waits for.
    expect(await w.send("more", { interrupt: true })).toContain("it is being compacted");
    expect(w.read("new work")).toBe(0);
    await w.endCompact();
    expect(w.read("new work")).toBe(1);
    expect(w.h.store.get("s1")?.pendingInput).toEqual([]);
  });

  it("during a compact, with every slot taken: says both, and waits for the slot after the compact", async () => {
    const w = await world({ busy: true });
    await w.compact();
    expect(await w.send("new work")).toContain("it is being compacted, and every slot is taken (s2)");
    expect(await w.detail()).toContain("waiting for the compact that is running, then for a free slot: every slot is taken (s2)");
    await w.endCompact();
    expect(w.read("new work")).toBe(0);
    expect(await w.detail()).toContain("(1, oldest first; waiting for a free slot: every slot is taken (s2)):");
    await w.free();
    expect(w.read("new work")).toBe(1);
  });

  it("during a compact that fails, it is still read", async () => {
    const w = await world();
    await w.compact();
    await w.send("new work");
    await w.endCompact({ ok: false });
    expect(w.h.store.get("s1")?.compactions?.at(-1)).toMatchObject({ ok: false });
    expect(w.read("new work")).toBe(1);
  });

  it("during a compact whose result can't be written, it is read after the retry, and says it is retried", async () => {
    const w = await world();
    await w.compact();
    await w.send("new work");
    vi.spyOn(w.h.store, "update").mockImplementationOnce(() => { throw new Error("disk full"); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await w.endCompact();
      expect(w.read("new work")).toBe(0);
      expect(await w.send("more")).toContain("tried again within a minute");
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
    } finally {
      vi.useRealTimers();
    }
    await flush();
    await w.endCompact();
    expect(w.read("new work")).toBe(1);
    expect(w.read("more")).toBe(1);
  });
});

describe("what else task_progress says of unread messages", () => {
  it("a task_message to a task waiting on its question is its answer: read with the turn it wakes, nothing left unread", async () => {
    const w = await world();
    let asked = false;
    w.h.onTurn = async (turn, hh) => {
      if (turn.key === "task:s2" && !asked) { asked = true; await hh.service.ask(turn.key, "Merge it now?"); }
      return { ok: true };
    };
    spawnTask(w.h, { title: "asks" });
    await flush();
    const waiting = await w.call("task_progress", { id: "s2" });
    expect(waiting.split("\n").filter((l) => l === "Merge it now?")).toHaveLength(1);
    expect(line(await w.list(), "s2 ")).toContain("[waiting for your answer]");
    expect(await w.call("task_message", { id: "s2", text: "yes, merge" })).toBe("Passed to s2.");
    await flush();
    expect(w.h.turns.filter((x) => x.key === "task:s2" && x.prompt.includes("| yes, merge"))).toHaveLength(1);
    expect(await w.call("task_progress", { id: "s2" })).not.toContain("Messages it has not read");
  });

  it("a queued task's note names who holds the slots", async () => {
    const w = await world({ busy: true });
    const q = spawnTask(w.h, { title: "queued" });
    expect(await w.call("task_message", { id: q.id, text: "also this" })).toMatch(/^s3 is queued; it gets the message with its first turn\. It has not read it yet: every slot is taken \(s2\)/);
  });

  it("the message of the turn now running is not unread; one sent meanwhile is", async () => {
    const w = await world();
    let end: () => void = () => {};
    w.h.onTurn = () => new Promise((r) => { end = () => r({ ok: true }); });
    w.h.service.armMidTurnInput("task:s1", "nonce"); // its session has the mid-turn hook
    await w.send("first");
    await flush();
    expect(await w.detail()).not.toContain("Messages it has not read");
    expect(await w.send("second")).toBe("Passed to s1. Its turn is running: the message joins it at its next tool call.");
    const detail = await w.detail();
    expect(detail).toContain("(1, oldest first; they join its current turn at its next tool call):");
    expect(detail).not.toContain("main session: first");
    end();
    await flush();
    end();
  });

  it("a note sent while the owner's message runs past the cap says it needs a slot after that turn", async () => {
    const w = await world({ busy: true });
    const busyTurn = w.h.onTurn;
    let end: () => void = () => {};
    w.h.onTurn = (turn, hh) => (turn.key === "task:s1" && turn.prompt.includes("go ahead") ? new Promise((r) => { end = () => r({ ok: true, response: "ok" }); }) : busyTurn(turn, hh));
    w.h.service.armMidTurnInput("task:s1", "nonce"); // its session has the mid-turn hook
    w.ownerWrites("go ahead");
    await flush();
    // It may join the turn now running, which holds a slot already…
    expect(await w.send("a note")).toContain("the message joins it at its next tool call");
    expect(await w.detail()).toContain("they join its current turn at its next tool call");
    // …but that turn reaches no tool call: it needs a turn of its own, and a slot.
    end();
    await flush();
    expect(w.read("a note")).toBe(0);
    expect(await w.detail()).toContain("waiting for a free slot: every slot is taken (s2)");
    await w.free();
    expect(w.read("a note")).toBe(1);
  });

  it("an interrupt says it needs a slot after the stopped turn, unless that turn carried the owner's message", async () => {
    for (const owner of [false, true]) {
      const w = await world();
      const ends: Array<() => void> = [];
      w.h.onStopTurn = () => { ends.shift()?.(); return true; };
      w.h.onTurn = (turn) => new Promise((r) => { if (turn.key === "task:s1") ends.push(() => r({ ok: false, stopped: true })); });
      if (owner) w.ownerWrites("first");
      else await w.send("first");
      await flush();
      // Another task starts past the cap, on the owner's word.
      const other = spawnTask(w.h, { title: "busy" });
      w.h.service.startTask(other.id, "the owner started it");
      await flush();
      const reply = await w.send("turn around", { interrupt: true });
      await flush();
      expect(reply).toContain("its current turn was asked to stop");
      if (owner) expect(reply).toContain("it reads the message as soon as that turn ends.");
      else expect(reply).toContain("every slot is taken (s2)");
      expect(w.read("turn around")).toBe(owner ? 1 : 0);
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), "tomo-subwait-"));
    }
  });

  it("a retry with every slot taken names the slots too, and a turn whose result was not written may have been seen", async () => {
    const w = await world();
    // Its turn reads the note, then the result can't be written.
    const update = w.h.store.update.bind(w.h.store);
    let fail = true;
    w.h.onTurn = (turn) => {
      if (turn.key !== "task:s1") return new Promise(() => {});
      if (fail) { fail = false; vi.spyOn(w.h.store, "update").mockImplementationOnce(() => { throw new Error("disk full"); }).mockImplementation(update); }
      return { ok: true };
    };
    await w.send("acted on");
    await flush();
    expect(await w.detail()).toMatch(/tried again within a minute\):\n- \S+ from the main session \(it may have seen it/);
    spawnTask(w.h, { title: "busy" });
    await flush();
    expect(await w.send("more")).toContain("its turn can't start right now (tried again within a minute), and every slot is taken (s2)");
  });

  it("messages kept at a pause the main session may lift, or after failed turns, don't ask for the owner's word", async () => {
    const w = await world();
    w.h.onTurn = () => ({ ok: false });
    await w.send("fails");
    await flush();
    expect(await w.detail()).toContain("(1, oldest first; kept after its turn with them failed or was stopped; it gets them again with the next message sent to it):");
    // At a cloud task's spend cap only the owner's word does, whether or not the notice went out.
    w.h.store.update("s1", (r) => { r.backend = "managed"; r.remote = { budgetCents: 100, budgetPaused: true }; });
    expect(await w.detail()).toContain("kept until the owner's own word wakes it");
    w.h.store.update("s1", (r) => { delete r.backend; delete r.remote; });
    // And it does: any newer message brings it back.
    w.h.onTurn = finish;
    await w.send("again");
    await flush();
    expect(w.h.turns.at(-1)?.prompt).toContain("fails");
    expect(w.h.store.get("s1")?.pendingInput).toEqual([]);

    // A note that comes in during a turn after which the usage gate pauses the task.
    w.h.onTurn = (turn, hh) => { hh.quota = 99; hh.service.relay("s2", "note"); return { ok: true }; };
    const q = spawnTask(w.h, { title: "paused" });
    await flush();
    expect(w.h.store.get(q.id)).toMatchObject({ status: "waiting", waitingOn: "owner", pausedBy: { kind: "quota" } });
    expect(await w.call("task_progress", { id: q.id })).toContain("a task_message of your own lets it go on");
  });

  it("a group's task counts the owner's tasks that hold the slots, without their ids", async () => {
    const group = "telegram:-100";
    const w = await world({ busy: true, parentKey: group, busyParents: [group, "dm:owner"] });
    const reply = await w.send("group work");
    expect(reply).toContain("every slot is taken (s2 and 1 from another conversation)");
    const detail = await w.detail();
    expect(detail).toContain("(s2 and 1 from another conversation)");
    expect(reply + detail + await w.list()).not.toContain("s3");
    // And what the group sent is shown to the group only.
    expect(await w.call("task_progress", { id: "s1" }, "dm:owner")).toContain("no task s1 in this conversation");
    expect(await w.call("task_progress", {}, "dm:owner")).not.toContain("unread");
  });

  it("the task's own task_progress leaves them out: it reads them whole, in a turn", async () => {
    const w = await world({ busy: true });
    await w.send("new work");
    const own = buildTaskSelfTools({ service: () => w.h.service, key: w.t.sessionKey }).find((x) => x.name === "task_progress")!;
    const r = await (own.handler({ steps: [] } as never, undefined as never) as Promise<{ content: Array<{ text: string }> }>);
    expect(r.content[0].text).not.toContain("new work");
  });

  it("a message that is on the task is passed even when what it waits for can't be read", async () => {
    const w = await world({ busy: true });
    vi.spyOn(w.h.service as unknown as { inputWait: () => unknown }, "inputWait").mockImplementation(() => { throw new Error("boom"); });
    expect(await w.send("new work")).toBe("Passed to s1.");
    expect(w.h.store.get("s1")?.pendingInput).toHaveLength(1);
  });
});

describe("the log of a wait for a slot", () => {
  it("has one line when it starts and one when it is delivered, however often the scheduler asks", async () => {
    const info = vi.spyOn(log, "info");
    const lines = () => info.mock.calls.filter((c) => /(for a free|got a) slot/.test(String(c[1]))).map((c) => c[0] as Record<string, unknown>);
    const w = await world({ busy: true });
    await w.compact();
    await w.send("ONE");
    await w.endCompact();
    await w.send("TWO");
    w.h.service.schedule();
    await flush();
    expect(lines()).toEqual([{ id: "s1", holders: ["s2"], inputs: 1 }]);
    await w.free();
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toMatchObject({ id: "s1", inputs: 2, waitedMs: expect.any(Number) });
    // Nothing waited: nothing logged.
    await w.send("THREE");
    await flush();
    expect(w.read("THREE")).toBe(1);
    expect(lines()).toHaveLength(2);
  });
});
