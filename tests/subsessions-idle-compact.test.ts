import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SubsessionConfig } from "../src/config/subsessions.js";
import { flush, spawnTask, subsessionHarness, type SubsessionHarness, type TurnHandler } from "./helpers/subsession-harness.js";
import { PROMPT_CACHE_TTL_MS } from "../src/agent/subsessions/idle-reminder.js";
import { SETTLE_RETRY_MS } from "../src/agent/subsessions/turn-plan.js";
import { type SubsessionServiceDeps } from "../src/agent/subsessions/service-types.js";
import { messageNoteNameOf } from "../src/agent/subsessions/notes.js";
import { buildTaskOwnerTools } from "../src/mcp/subsession-tools.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T10:00:00Z");

let dir = "";
let path = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-subidle-"));
  path = join(dir, "subsessions.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function harness(onTurn: TurnHandler, cfg: Partial<SubsessionConfig> = {}, extra: { disk?: Map<string, string[]>; sdk?: Set<string>; deps?: Partial<SubsessionServiceDeps> } = {}): SubsessionHarness {
  return subsessionHarness({ path, clock: T0, cfg, onTurn, ...extra });
}

/** A turn that works, reads `tokens` of context, saves a checkpoint and finishes. */
function bigTurn(tokens: number, estimated = false): TurnHandler {
  return (turn, h) => {
    if (turn.bare) { h.context.set(turn.key, { used: 40_000, estimated: false }); return { ok: true }; }
    h.service.noteToolUse(turn.key);
    h.context.set(turn.key, { used: tokens, estimated });
    h.service.checkpoint(turn.key, "PR #12 open; CI running. Next: merge when green.");
    h.service.finish(turn.key, "PR #12 is open.", "Merge PR #12");
    return { ok: true };
  };
}

const idleNotes = (h: SubsessionHarness, key = "dm:owner") => (h.notes.get(key) ?? []).filter((n) => /^s\d+:idle:/.test(messageNoteNameOf(n) ?? ""));
const call = (tools: ReturnType<typeof buildTaskOwnerTools>, name: string, args: Record<string, unknown>) =>
  tools.find((t) => t.name === name)!.handler(args as never, undefined as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

async function finishedTask(h: SubsessionHarness, parentKey = "dm:owner") {
  h.service.start();
  const t = spawnTask(h, { parentKey, title: "Ship the fix" });
  await flush();
  expect(h.store.get(t.id)?.status).toBe("finished");
  return t;
}

describe("idle reminder (subsessions.idleCompact)", () => {
  it("does not ask a project coordinator to use the unavailable task_compact tool", async () => {
    const h = harness(bigTurn(312_000), {}, { deps: { projectOf: () => ({ title: "Release" }) } });
    await finishedTask(h, "space:c1");
    h.clock = T0 + 55 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h, "space:c1")).toEqual([]);
    expect(h.service.nextIdleCheckAt).toBeUndefined();
  });

  it("tells the owning session once, at idleMinutes, while the cache is still warm", async () => {
    const h = harness(bigTurn(312_000));
    const t = await finishedTask(h);
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ lastTurnAt: T0, lastContextTokens: 312_000 });
    // Armed for the moment it is due, one timer.
    expect(h.service.nextIdleCheckAt).toBe(T0 + 55 * MIN);
    h.clock = T0 + 54 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    h.clock = T0 + 55 * MIN;
    const wakesBefore = h.messageWakes.length;
    h.service.checkIdleTasks();
    const notes = idleNotes(h);
    expect(notes).toHaveLength(1);
    const note = notes[0];
    expect(note.startsWith('<tomo-event type="subsession-message"')).toBe(true);
    expect(note).toContain('Sub-session s1 ("Ship the fix") has been idle for 55 minutes, with about 312k tokens of context.');
    expect(note).toContain("Status: finished; needs the owner to: Merge PR #12.");
    expect(note).toContain("expires in about 5 minutes");
    expect(note).toContain("PR #12 open; CI running.");
    expect(note).toContain("task_compact s1");
    expect(h.messageWakes.slice(wakesBefore)).toEqual(["dm:owner"]);
    expect(h.store.get(t.id)?.idleNotifiedFor).toBe(T0);
    // Once per idle stretch.
    h.clock = T0 + 58 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    expect(h.messageWakes.length).toBe(wakesBefore + 1);
    expect(h.turns.filter((x) => x.bare)).toHaveLength(0);
  });

  it("starts the count again after another turn, and takes the old reminder back", async () => {
    let n = 0;
    const h = harness((turn, hh) => {
      n += 1;
      hh.service.noteToolUse(turn.key);
      hh.context.set(turn.key, { used: n === 1 ? 200_000 : 260_000, estimated: false });
      if (n === 1) hh.service.finish(turn.key, "done");
      else void hh.service.reply(turn.key, "Here you go.");
      return { ok: true };
    });
    const t = await finishedTask(h);
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    // The owner writes to it: a turn runs, and its stretch starts again.
    h.service.ownerMessage("dm:owner", t.id, "one more thing");
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.store.get(t.id)?.lastTurnAt).toBe(T0 + 56 * MIN);
    // The reminder about the old stretch no longer holds.
    expect(idleNotes(h)).toHaveLength(0);
    h.clock = T0 + 56 * MIN + 54 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    h.clock = T0 + 56 * MIN + 55 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    expect(idleNotes(h)[0]).toContain("about 260k tokens");
  });

  it("still tells it when the SDK compacted on its own during that turn, even in the turn's last millisecond", async () => {
    const h = harness((turn, hh) => {
      // In the middle of the turn, at the very time the turn then ends.
      hh.service.noteAutoCompaction(turn.key, { before: 368_000, after: 40_000 });
      return bigTurn(312_000)(turn, hh);
    });
    const t = await finishedTask(h);
    expect(h.store.get(t.id)).toMatchObject({ lastTurnAt: T0, lastContextTokens: 312_000, compactions: [{ at: T0, by: "auto", ok: true }] });
    expect(h.service.nextIdleCheckAt).toBe(T0 + 55 * MIN);
    h.clock = T0 + 55 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
  });

  it("says nothing for a small context, or one only estimated", async () => {
    for (const [tokens, estimated] of [[149_999, false], [400_000, true]] as const) {
      const h = harness(bigTurn(tokens, estimated));
      await finishedTask(h);
      h.clock = T0 + 56 * MIN;
      h.service.checkIdleTasks();
      expect(idleNotes(h)).toHaveLength(0);
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), "tomo-subidle-"));
      path = join(dir, "subsessions.json");
    }
  });

  it("says nothing while the task runs: a turn in flight, its driver, or its own background work", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    h.clock = T0 + 56 * MIN;
    h.inFlight = true;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    h.inFlight = false;
    h.background.add(t.sessionKey);
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    h.background.clear();
    // A turn of its own running (the owner wrote to it, and it is still on it).
    let release!: () => void;
    h.onTurn = () => new Promise((r) => { release = () => r({ ok: true }); });
    h.service.ownerMessage("dm:owner", t.id, "status?");
    await flush();
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    release();
    await flush();
  });

  it("a task busy when its reminder came due is looked at again a minute later, not only by the five-minute recheck", async () => {
    const h = harness(bigTurn(300_000));
    await finishedTask(h);
    h.clock = T0 + 55 * MIN;
    h.inFlight = true;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    expect(h.service.nextIdleCheckAt).toBe(T0 + 56 * MIN);
    h.inFlight = false;
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    // Next: the moment its cache expires, to take the note back if still unread.
    expect(h.service.nextIdleCheckAt).toBe(T0 + PROMPT_CACHE_TTL_MS);
    h.clock = T0 + PROMPT_CACHE_TTL_MS;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    expect(h.service.nextIdleCheckAt).toBeUndefined();
  });

  it("other tasks re-arming the timer never push a due task's recheck back", async () => {
    const h = harness(bigTurn(300_000));
    await finishedTask(h);
    h.clock = T0 + 55 * MIN;
    h.inFlight = true;
    h.service.checkIdleTasks();
    expect(h.service.nextIdleCheckAt).toBe(T0 + 56 * MIN);
    // Another driver ends 30 s later and re-arms: the recheck stays where it was.
    h.clock = T0 + 55 * MIN + 30_000;
    h.service.checkIdleTasks();
    expect(h.service.nextIdleCheckAt).toBe(T0 + 56 * MIN);
  });

  it("takes an unread reminder back once the task is busy again (its own background work started)", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    h.clock = T0 + 55 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    h.background.add(t.sessionKey);
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    // The work ends with no turn, inside the same warm hour: it is told again.
    h.background.clear();
    h.clock = T0 + 57 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
  });

  it("says nothing for an ended, archived or cloud task", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    h.clock = T0 + 56 * MIN;
    h.store.update(t.id, (r) => { r.backend = "managed"; r.remote = { budgetCents: 100 }; });
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    h.store.update(t.id, (r) => { delete r.backend; delete r.remote; });
    h.store.transition(t.id, "archive");
    expect(h.store.get(t.id)?.status).toBe("archived");
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    // Cancelled: ended too.
    const c = spawnTask(h, { title: "other" });
    await flush();
    await h.service.cancel(c.id, "not needed");
    expect(h.store.get(c.id)?.status).toBe("cancelled");
    h.clock = T0 + 56 * MIN + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
  });

  it("says nothing once the cache has expired: a restart does not catch up on old tasks", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    h.service.stop();
    // Tomo was down past the hour: the next start finds the stretch too old.
    const again = harness(bigTurn(300_000), {}, { disk: h.disk, sdk: h.sdk });
    again.clock = T0 + PROMPT_CACHE_TTL_MS;
    again.registry.add(t.sessionKey);
    again.service.start();
    again.service.checkIdleTasks();
    expect(idleNotes(again)).toHaveLength(0);
    // Never handed over at all (not just taken back): no mark, no wake.
    expect(again.store.get(t.id)?.idleNotifiedFor).toBeUndefined();
    // A wake at start is for the unread report only.
    expect((again.notes.get("dm:owner") ?? []).every((n) => n.includes('<tomo-event type="subsession-report"'))).toBe(true);
    expect(again.service.nextIdleCheckAt).toBeUndefined();
  });

  it("after a restart inside the hour, still tells it (the cache is still warm), and takes back an unread reminder once it expires", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    h.service.stop();
    const again = harness(bigTurn(300_000), {}, { disk: h.disk, sdk: h.sdk });
    again.clock = T0 + 57 * MIN;
    again.registry.add(t.sessionKey);
    again.service.start();
    expect(idleNotes(again)).toHaveLength(1);
    again.clock = T0 + PROMPT_CACHE_TTL_MS + MIN;
    again.service.checkIdleTasks();
    expect(idleNotes(again)).toHaveLength(0);
  });

  it("goes to the session that started the task: a group's task to that group", async () => {
    const h = harness(bigTurn(300_000));
    await finishedTask(h, "telegram:-100123");
    h.clock = T0 + 55 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h, "telegram:-100123")).toHaveLength(1);
    expect(idleNotes(h, "dm:owner")).toHaveLength(0);
    expect(h.messageWakes).toContain("telegram:-100123");
  });

  it("can be turned off", async () => {
    const h = harness(bigTurn(300_000), { idleCompact: { enabled: false, idleMinutes: 55, minTokens: 150_000 } });
    await finishedTask(h);
    expect(h.service.nextIdleCheckAt).toBeUndefined();
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
  });
});

describe("task_compact", () => {
  it("runs only a /compact: no normal turn, no input, no wake; the record keeps before and after", async () => {
    const h = harness(bigTurn(312_000));
    const t = await finishedTask(h);
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    const owner = buildTaskOwnerTools({ service: () => h.service, scope: () => "dm:owner" });
    const turnsBefore = h.turns.length;
    const out = await call(owner, "task_compact", { id: t.id, reason: "likely follow-up on the PR" });
    expect(out.isError).toBeUndefined();
    expect(out.content[0].text).toContain("Compacting s1 (about 312k tokens of context)");
    await flush();
    const ran = h.turns.slice(turnsBefore);
    expect(ran).toHaveLength(1);
    expect(ran[0].bare).toBe(true);
    expect(ran[0].prompt.startsWith("/compact ")).toBe(true);
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ status: "finished", pendingInput: [], lastContextTokens: 40_000 });
    expect(record.compactions).toEqual([{ at: T0 + 56 * MIN, by: "main", ok: true, before: 312_000, after: 40_000, reason: "likely follow-up on the PR" }]);
    // The reminder it answered is gone; no reminder again for this stretch.
    expect(idleNotes(h)).toHaveLength(0);
    h.clock = T0 + 58 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
    const status = await call(owner, "task_progress", { id: t.id });
    expect(status.content[0].text).toContain("Compactions (newest last):");
    expect(status.content[0].text).toContain("asked by the main session (likely follow-up on the PR); context 312k → 40k tokens");
    // Nothing woke it: its next turn is the owner's, with the post-compact reminder.
    h.service.ownerMessage("dm:owner", t.id, "merged?");
    await flush();
    expect(h.turns.at(-1)!.bare).toBe(false);
    expect(h.turns.at(-1)!.prompt).toContain('type="subsession-record"');
  });

  it("refuses a task that is running, ended, in the cloud, or not this conversation's", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    const owner = buildTaskOwnerTools({ service: () => h.service, scope: () => "dm:owner" });
    const group = buildTaskOwnerTools({ service: () => h.service, scope: () => "telegram:-100123" });
    expect((await call(group, "task_compact", { id: t.id })).content[0].text).toContain("no task s1 in this conversation");
    h.registryReadable = false;
    expect((await call(owner, "task_compact", { id: t.id })).content[0].text).toContain("session registry can't be read");
    h.registryReadable = true;
    h.inFlight = true;
    const busy = await call(owner, "task_compact", { id: t.id });
    expect(busy.isError).toBe(true);
    expect(busy.content[0].text).toContain("running or has a turn about to start");
    h.inFlight = false;
    // Its own driver running a turn.
    let release!: () => void;
    h.onTurn = () => new Promise((r) => { release = () => r({ ok: true }); });
    h.service.ownerMessage("dm:owner", t.id, "status?");
    await flush();
    expect((await call(owner, "task_compact", { id: t.id })).content[0].text).toContain("running or has a turn about to start");
    release();
    await flush();
    h.background.add(t.sessionKey);
    expect((await call(owner, "task_compact", { id: t.id })).content[0].text).toContain("background work is still running");
    h.background.clear();
    h.store.update(t.id, (r) => { r.backend = "managed"; r.remote = { budgetCents: 100 }; });
    expect((await call(owner, "task_compact", { id: t.id })).content[0].text).toContain("runs in the cloud");
    h.store.update(t.id, (r) => { delete r.backend; delete r.remote; });
    h.store.transition(t.id, "archive");
    expect((await call(owner, "task_compact", { id: t.id })).content[0].text).toContain("is archived and will not run again");
    expect(h.turns.some((x) => x.bare)).toBe(false);
  });

  it("compacts a waiting task too, and leaves it waiting on its check-back", async () => {
    let n = 0;
    const h = harness((turn, hh) => {
      n += 1;
      if (turn.bare) { hh.context.set(turn.key, { used: 30_000, estimated: false }); return { ok: true }; }
      hh.service.noteToolUse(turn.key);
      hh.context.set(turn.key, { used: 280_000, estimated: false });
      hh.cron.set(turn.key, 1);
      return { ok: true };
    });
    h.service.start();
    const t = spawnTask(h, { title: "Watch CI" });
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });
    h.clock = T0 + 55 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)[0]).toContain("Status: waiting on something outside");
    const before = h.turns.length;
    expect(h.service.compactNow("dm:owner", t.id, "CI takes a while")).toMatchObject({ ok: true, before: 280_000 });
    await flush();
    expect(h.turns.slice(before).map((x) => x.bare)).toEqual([true]);
    expect(n).toBe(2);
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ status: "waiting", waitingOn: "external", pendingInput: [] });
    expect(record.compactions?.at(-1)).toMatchObject({ by: "main", ok: true, before: 280_000, after: 30_000, reason: "CI takes a while" });
  });

  it("a task compacted since its last turn gets no reminder for that stretch", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    h.clock = T0 + 30 * MIN;
    expect(h.service.compactNow("dm:owner", t.id)).toMatchObject({ ok: true, before: 300_000 });
    await flush();
    expect(h.store.get(t.id)?.compactions?.at(-1)).toMatchObject({ by: "main", ok: true });
    // Its reading is unknown or small after the compact; even a big one (an unchanged reading) is not reminded about again.
    h.store.update(t.id, (r) => { r.lastContextTokens = 300_000; });
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(0);
  });

  it("does not run a requested compact if the task got busy before its driver got to it", async () => {
    let releaseQuota!: () => void;
    let held = false;
    const h = harness(bigTurn(300_000), {}, { deps: { freshenQuota: () => (held ? new Promise<void>((r) => { releaseQuota = r; }) : Promise.resolve()) } });
    const t = await finishedTask(h);
    // Over maxContextTokens too: its own compactPending does not let the asked-for compact past the check.
    h.store.update(t.id, (r) => { r.compactPending = true; });
    h.clock = T0 + 55 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    held = true;
    expect(h.service.compactNow("dm:owner", t.id)).toMatchObject({ ok: true });
    expect(idleNotes(h)).toHaveLength(0);
    await flush();
    h.background.add(t.sessionKey);
    held = false;
    releaseQuota();
    await flush();
    expect(h.turns.some((x) => x.bare)).toBe(false);
    expect(h.store.get(t.id)?.compactions).toBeUndefined();
    // Its reminder was taken back for the compact that did not run: once idle again, it is told again.
    h.background.clear();
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    // Not stuck: once idle again it can be asked again.
    h.background.clear();
    expect(h.service.compactNow("dm:owner", t.id)).toMatchObject({ ok: true });
    await flush();
    expect(h.turns.filter((x) => x.bare)).toHaveLength(1);
  });

  it("a compact whose result could not be written runs again, and its record says so once", async () => {
    const h = harness(bigTurn(300_000));
    const t = await finishedTask(h);
    const store = h.store as { update: (id: string, fn: (r: unknown) => void) => unknown };
    const real = store.update.bind(h.store);
    let failNext = false;
    h.onTurn = (turn, hh) => {
      if (turn.bare) { hh.context.set(turn.key, { used: 40_000, estimated: false }); failNext = h.turns.filter((x) => x.bare).length === 1; }
      return { ok: true };
    };
    store.update = (id, fn) => {
      if (failNext) { failNext = false; throw new Error("disk full"); }
      return real(id, fn);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(h.service.compactNow("dm:owner", t.id)).toMatchObject({ ok: true });
      await flush();
      expect(h.store.get(t.id)?.compactions).toBeUndefined();
      vi.advanceTimersByTime(SETTLE_RETRY_MS);
    } finally {
      vi.useRealTimers();
    }
    await flush();
    expect(h.turns.filter((x) => x.bare)).toHaveLength(2);
    expect(h.store.get(t.id)?.compactions).toHaveLength(1);
    expect(h.store.get(t.id)?.compactions?.[0]).toMatchObject({ by: "main", ok: true, before: 300_000 });
  });

  it("does not wait for a slot behind running tasks", async () => {
    const h = harness(bigTurn(300_000), { maxRunning: 1 });
    const t = await finishedTask(h);
    // Another task takes the only slot and keeps it.
    h.onTurn = () => new Promise(() => {});
    spawnTask(h, { title: "busy" });
    await flush();
    expect(h.store.get("s2")?.status).toBe("active");
    h.onTurn = bigTurn(300_000);
    expect(h.service.compactNow("dm:owner", t.id)).toMatchObject({ ok: true });
    await flush();
    expect(h.turns.filter((x) => x.key === t.sessionKey && x.bare)).toHaveLength(1);
  });
});
