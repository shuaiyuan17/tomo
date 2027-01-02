import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendInput } from "../src/agent/subsessions/types.js";
import type { SubsessionConfig } from "../src/config/subsessions.js";
import { buildTaskOwnerTools } from "../src/mcp/subsession-tools.js";
import { flush, spawnTask, subsessionHarness, type SubsessionHarness, type TurnHandler } from "./helpers/subsession-harness.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-project-limit-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const PROJECT = "space:c1";
const OTHER_PROJECT = "space:c2";

/** Every task's turn runs until `end(id)`, which finishes it. */
function world(cfg: Partial<SubsessionConfig>, started = true) {
  const ends = new Map<string, () => void>();
  const onTurn: TurnHandler = (turn, hh) => new Promise((resolve) => {
    ends.set(turn.key, () => {
      hh.service.noteToolUse(turn.key);
      if (hh.store.byKey(turn.key)?.status === "active") hh.service.finish(turn.key, "done");
      resolve({ ok: true });
    });
  });
  const h: SubsessionHarness = subsessionHarness({
    path: join(dir, "subsessions.json"), cfg, onTurn,
    deps: { projectOf: (key) => (key === PROJECT || key === OTHER_PROJECT ? { title: "Trip" } : undefined) },
  });
  if (started) h.service.start();
  return {
    h,
    spawn: (parentKey: string) => spawnTask(h, { parentKey }).id,
    status: (id: string) => h.store.get(id)?.status,
    end: async (id: string) => { ends.get(`task:${id}`)!(); ends.delete(`task:${id}`); await flush(); },
  };
}

describe("a project's tasks working at once", () => {
  it("are limited below maxRunning: the next one waits queued, and starts when one of its own ends", async () => {
    const w = world({ maxRunning: 4, maxRunningPerProject: 2 });
    const [a, b, c] = [w.spawn(PROJECT), w.spawn(PROJECT), w.spawn(PROJECT)];
    await flush();
    expect([a, b, c].map(w.status)).toEqual(["active", "active", "queued"]);
    await w.end(a);
    expect(w.status(c)).toBe("active");
  });

  it("each project has its own count, and the owner's main conversation has none", async () => {
    const w = world({ maxRunning: 6, maxRunningPerProject: 1 });
    const ids = [w.spawn(PROJECT), w.spawn(PROJECT), w.spawn(OTHER_PROJECT), w.spawn("dm:owner"), w.spawn("dm:owner")];
    await flush();
    expect(ids.map(w.status)).toEqual(["active", "queued", "active", "active", "active"]);
  });

  it("a held-back project task does not block the queue: a later task of another conversation takes the free slot", async () => {
    const w = world({ maxRunning: 3, maxRunningPerProject: 2 });
    const [p1, p2, p3] = [w.spawn(PROJECT), w.spawn(PROJECT), w.spawn(PROJECT)];
    const d1 = w.spawn("dm:owner");
    const d2 = w.spawn("dm:owner");
    await flush();
    expect([p1, p2, p3, d1, d2].map(w.status)).toEqual(["active", "active", "queued", "active", "queued"]);
    await w.end(d1);
    expect([p3, d2].map(w.status)).toEqual(["queued", "active"]);
  });

  it("one pass over the queue counts the tasks it has just started", async () => {
    const w = world({ maxRunning: 4, maxRunningPerProject: 2 }, false);
    // Queued from before a restart, the last one holding the owner's message.
    const ids = [1, 2, 3].map(() => {
      const { id, sessionKey } = w.h.store.create({ parentKey: PROJECT, title: "t", brief: "b" });
      w.h.registry.add(sessionKey);
      return id;
    });
    w.h.store.update(ids[2], (r) => { appendInput(r, "this one first", { from: "owner", words: "this one first" }); });
    w.h.service.start();
    await flush();
    expect(ids.map(w.status)).toEqual(["active", "queued", "active"]);
  });

  it("the owner's own message starts a queued one past the project's limit, and it counts from then on", async () => {
    const w = world({ maxRunning: 4, maxRunningPerProject: 1 });
    const [a, b, c] = [w.spawn(PROJECT), w.spawn(PROJECT), w.spawn(PROJECT)];
    await flush();
    expect(w.h.service.ownerMessage(PROJECT, b, "start now").ok).toBe(true);
    await flush();
    expect([a, b, c].map(w.status)).toEqual(["active", "active", "queued"]);
    await w.end(a);
    // b still fills the project's one place.
    expect(w.status(c)).toBe("queued");
    await w.end(b);
    expect(w.status(c)).toBe("active");
  });

  it("a finished task's turn for its coordinator's note waits the same way, and says what it waits for", async () => {
    const w = world({ maxRunning: 4, maxRunningPerProject: 1 });
    const a = w.spawn(PROJECT);
    await flush();
    await w.end(a);
    expect(w.status(a)).toBe("finished");
    const b = w.spawn(PROJECT);
    await flush();
    expect(w.status(b)).toBe("active");
    const turns = w.h.turns.length;
    expect(w.h.service.relay(a, "one more thing").ok).toBe(true);
    await flush();
    expect(w.h.turns).toHaveLength(turns);
    expect(w.h.service.unread(a)?.wait).toEqual({ on: "slot", holders: { ids: [b], others: 0, project: true } });
    // Its coordinator is told which limit, and whose it is to change.
    const status = buildTaskOwnerTools({ service: () => w.h.service, scope: () => PROJECT }).find((t) => t.name === "task_progress")!;
    const told = await (status.handler({ id: a } as never, undefined as never) as Promise<{ content: Array<{ text: string }> }>);
    expect(told.content[0]!.text).toContain(`its project already runs as many tasks at once as it may (${b}; subsessions.maxRunningPerProject, which the owner can change in the web UI, Study, Settings, or by asking Tomo in their main conversation)`);
    await w.end(b);
    expect(w.h.turns.at(-1)).toMatchObject({ key: `task:${a}` });
    expect(w.h.turns.at(-1)!.prompt).toContain("one more thing");
  });

  it("two finished tasks holding notes are not both woken by the one place that came free", async () => {
    const w = world({ maxRunning: 4, maxRunningPerProject: 1 });
    const [a, b] = [w.spawn(PROJECT), w.spawn(PROJECT)];
    await flush();
    await w.end(a);
    await w.end(b);
    const c = w.spawn(PROJECT);
    await flush();
    expect([a, b, c].map(w.status)).toEqual(["finished", "finished", "active"]);
    expect(w.h.service.relay(a, "note for a").ok).toBe(true);
    expect(w.h.service.relay(b, "note for b").ok).toBe(true);
    await flush();
    const turns = w.h.turns.length;
    await w.end(c);
    expect(w.h.turns.slice(turns).map((t) => t.key)).toEqual([`task:${a}`]);
    await w.end(a);
    expect(w.h.turns.slice(turns).map((t) => t.key)).toEqual([`task:${a}`, `task:${b}`]);
  });
});
