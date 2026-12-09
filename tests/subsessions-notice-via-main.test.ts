import { mkdtempSync, rmSync } from "node:fs";
import { writeTableFile } from "./helpers/subsession-table.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_INTERRUPT_STREAK, MESSAGE_NOTE_MARKER, type TaskTurnOutcome } from "../src/agent/subsessions/service.js";
import { HARNESS, PENDING_INPUT_MAX, appendInput } from "../src/agent/subsessions/types.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { classifyFailure, failureCategory, failureHint } from "../src/agent/subsessions/failure.js";
import { type SubsessionConfig } from "../src/config.js";
import { flush, spawnTask, subsessionHarness, type SubsessionHarness } from "./helpers/subsession-harness.js";

// ---------------------------------------------------------------------------
// The harness's own notices about sub-sessions (paused: no progress, failing,
// stopped, the active-hours cap, the quota; failed; dropped check-back; the
// sub-session list itself): with ownerMessages "via-main" (the default) they
// go to the owning session as a pinned note with a wake, never straight to
// the chat; "direct" keeps sending them to the chat.
// ---------------------------------------------------------------------------

type H = SubsessionHarness;
type OnTurn = (key: string, prompt: string, h: H) => TaskTurnOutcome | Promise<TaskTurnOutcome>;

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-notice-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const noTool: OnTurn = () => ({ ok: true });

/** `shared`: the notes on disk, and the registry and SDK sessions (one set), outlive a restart. */
function harness(cfg: Partial<SubsessionConfig> = {}, onTurn: OnTurn = noTool, shared?: { disk: Map<string, string[]>; sdk: Set<string> }): H {
  const sdk = shared?.sdk ?? new Set<string>();
  return subsessionHarness({
    path: join(dir, "subsessions.json"),
    cfg,
    onTurn: (turn, h) => onTurn(turn.key, turn.prompt, h),
    clock: Date.parse("2026-11-25T12:00:00Z"),
    disk: shared?.disk,
    sdk,
    registry: sdk,
    deps: { ownerKey: () => "dm:owner" },
  });
}

/** A task notice sent to its scope's chat (noticeToScope). */
const chat = (h: H) => h.notices.filter((n) => n.to !== "owner");
/** A notice sent to the owner's DM (noticeOwner). */
const dm = (h: H) => h.notices.filter((n) => n.to === "owner").map((n) => n.text);

const isNotice = (n: string) => n.includes(MESSAGE_NOTE_MARKER) && /name="[^"]*:notice:/.test(n);
const notices = (h: H, key: string) => (h.notes.get(key) ?? []).filter(isNotice);
const allNoticeKeys = (h: H) => [...h.notes.entries()].filter(([, v]) => v.some(isNotice)).map(([k]) => k);

const spawn = (h: H, parentKey = "dm:owner") => spawnTask(h, { parentKey });

/** A started task, as a restart finds it. */
function seedActive(h: H, patch?: (r: ReturnType<SubsessionStore["get"]> & object) => void): string {
  const t = h.store.create({ parentKey: "dm:owner", title: "Fix CI", brief: "b" });
  h.store.transition(t.id, "start");
  h.store.update(t.id, (r) => { r.startDelivered = true; patch?.(r); });
  h.sdk.add(t.sessionKey);
  return t.id;
}

/** Each per-task notice, how to bring it about, and the text it says. */
/** `atStart`: brought about by restart recovery, so `run` starts the service itself. */
const KINDS: Array<{ name: string; kind: string; says: string; atStart?: boolean; cfg?: Partial<SubsessionConfig>; run: (h: H) => Promise<void> }> = [
  {
    name: "no progress (stuck)", kind: "no_progress", says: "turns in a row with no progress",
    run: async (h) => { spawn(h); await flush(); },
  },
  {
    name: "failing turns", kind: "turns_failing", says: "its last turns failed",
    run: async (h) => { h.onTurn = () => ({ ok: false, failure: { refusal: "reasoning_extraction" } }); spawn(h); await flush(); },
  },
  {
    name: "stopped by the owner", kind: "stopped_by_owner", says: "Stopped.",
    run: async (h) => { h.onTurn = () => ({ ok: false, stopped: true }); spawn(h); await flush(); },
  },
  {
    name: "the 5-hour quota", kind: "quota", atStart: true, says: "of the 5-hour usage window is used",
    run: async (h) => { h.quota = 95; seedActive(h); h.service.start(); await flush(); },
  },
  {
    name: "the active-hours cap", kind: "active_hours_cap", atStart: true, says: "subsessions.maxActiveHours", cfg: { maxActiveHours: 1 },
    run: async (h) => { seedActive(h, (r) => { r.activeMs = 2 * 3_600_000; }); h.service.start(); await flush(); },
  },
  {
    name: "a self-requested restart", kind: "self_restart", atStart: true, says: "restarted at this task's own request",
    run: async (h) => { seedActive(h, (r) => { r.restartRequested = true; }); h.service.start(); await flush(); },
  },
  {
    name: "gave up after restarts", kind: "interrupted_by_restarts", atStart: true, says: "restarts cut it short",
    run: async (h) => { seedActive(h, (r) => { r.interruptStreak = MAX_INTERRUPT_STREAK; }); h.service.start(); await flush(); },
  },
  {
    name: "conversation lost", kind: "conversation_lost", atStart: true, says: "its conversation could not be found",
    run: async (h) => { const id = seedActive(h); h.sdk.delete(h.store.get(id)!.sessionKey); h.service.start(); await flush(); },
  },
  {
    name: "a dropped check-back (input full)", kind: "input_full", says: "A scheduled check-back was dropped",
    run: async (h) => {
      const t = spawn(h);
      await flush();
      // Parked, holding all it can take: the next check-back has no room.
      h.store.update(t.id, (r) => { for (let i = 0; i < PENDING_INPUT_MAX; i++) appendInput(r, `x${i}`, HARNESS); });
      h.service.onCronFire(t.sessionKey, "check");
      await flush();
    },
  },
];

describe("via-main (default): a task's harness notices go to the owning session, not the chat", () => {
  for (const k of KINDS) {
    it(`${k.name}: a pinned note on the owning session, a wake, nothing to the chat`, async () => {
      const h = harness(k.cfg);
      if (!k.atStart) h.service.start();
      await k.run(h);
      const mine = notices(h, "dm:owner").filter((n) => n.includes(k.says));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toContain(`(kind: ${k.kind})`);
      expect(mine[0]).toContain("Decide whether, when and how the owner hears it");
      // Who may let it go on: a harness limit is lifted by the session's own
      // task_message; a stop the owner made, or a self-restart, only by their word.
      const lifts = ["no_progress", "turns_failing", "quota", "active_hours_cap"].includes(k.kind);
      const ownerOnly = ["stopped_by_owner", "self_restart"].includes(k.kind);
      expect(mine[0].includes("lifts the pause (your own note is enough, no attach_owner_message needed")).toBe(lifts);
      expect(mine[0].includes("Only the owner's own word lets it go on")).toBe(ownerOnly);
      // On disk, so it survives a restart; and the session is woken for it.
      expect((h.disk.get("dm:owner") ?? []).filter((n) => isNotice(n) && n.includes(k.says))).toHaveLength(1);
      expect(h.messageWakes).toContain("dm:owner");
      expect(chat(h).filter((c) => c.text.includes(k.says))).toEqual([]);
      expect(dm(h)).toEqual([]);
      h.service.stop();
    });
  }
});

describe("via-main notices: the cause, privacy, nothing lost or twice", () => {
  it("a failing task's note names the failure category, and says resuming won't help a refusal", async () => {
    const h = harness({}, () => ({ ok: false, failure: { refusal: "reasoning_extraction", detail: "API Error: 400 refused" } }));
    h.service.start();
    spawn(h);
    await flush();
    const [note] = notices(h, "dm:owner");
    expect(note).toContain("Failure category: reasoning_extraction");
    expect(note).toContain("last error: API Error: 400 refused");
    expect(note).toContain("resuming it will likely be refused again");
    expect(note).toContain("Why: the model refused its turn, so it was not tried again");
    expect(note).toContain("task_cancel s1");
    h.service.stop();
  });

  it("an API error's type is the category when no refusal says one; a passing one says resuming works", async () => {
    const h = harness({}, () => ({ ok: false, failure: { detail: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' } }));
    h.service.start();
    spawn(h);
    await flush();
    const [note] = notices(h, "dm:owner");
    expect(note).toContain("Failure category: overloaded");
    expect(note).toContain("resuming it later should work");
    h.service.stop();
  });

  it("failureCategory reads refusal, API error type, SDK kind and overflow", () => {
    expect(failureCategory({ refusal: "reasoning_extraction" })).toBe("reasoning_extraction");
    expect(failureCategory({ detail: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"x"}}' })).toBe("invalid_request");
    expect(failureCategory({ errorKind: "rate_limit" })).toBe("rate_limit");
    expect(failureCategory({ errorKind: "unknown", detail: "prompt is too long" })).toBe("prompt_too_long");
    expect(failureCategory({ detail: "boom" })).toBeUndefined();
  });

  it("failureHint: a refusal of any name or a bad request says start over; a missing model is configuration; an unknown cause is one more try", () => {
    const startOver = "resuming it will likely fail again";
    // A refusal: not tried again by the harness, and the way on is a new task from its checkpoint.
    expect(failureHint("some_new_refusal", true)).toContain("did not try it again");
    expect(failureHint("some_new_refusal", true)).toContain("task_spawn");
    expect(failureHint("some_new_refusal", true)).toContain("checkpoint");
    expect(failureHint("invalid_request")).toContain(startOver);
    expect(failureHint("prompt_too_long")).toContain(startOver);
    expect(failureHint("model_not_found")).toContain("configuration");
    expect(failureHint("model_not_found")).not.toContain(startOver);
    expect(failureHint("something_else")).toContain("one more try");
    expect(classifyFailure({ detail: '{"api_refusal_category":"cyber"}' })).toEqual({ category: "cyber", refused: true });
  });

  it("a failing task's model is missing: the note says change the model, not start over", async () => {
    const h = harness({}, () => ({ ok: false, failure: { errorKind: "model_not_found" } }));
    h.service.start();
    spawn(h);
    await flush();
    const [note] = notices(h, "dm:owner");
    expect(note).toContain("Failure category: model_not_found");
    expect(note).not.toContain("resuming it will likely fail again");
    h.service.stop();
  });

  it("a group's task: the note goes to that group's session, never the owner's DM or a chat", async () => {
    const h = harness();
    h.service.start();
    spawn(h, "telegram:-100777");
    await flush();
    expect(notices(h, "telegram:-100777").filter((n) => n.includes("no progress"))).toHaveLength(1);
    expect(h.notes.get("dm:owner") ?? []).toEqual([]);
    expect(h.messageWakes).toEqual(["telegram:-100777"]);
    expect(chat(h)).toEqual([]);
    expect(dm(h)).toEqual([]);
    h.service.stop();
  });

  it("a note that cannot be saved is taken back and the notice goes to the chat instead: never lost", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    await flush();
    // The next notice's write fails.
    h.notes.clear(); h.disk.clear(); h.messageWakes = [];
    h.noteWriteFails = 1;
    h.store.update(t.id, (r) => { for (let i = 0; i < PENDING_INPUT_MAX; i++) appendInput(r, `x${i}`, HARNESS); });
    h.service.onCronFire(t.sessionKey, "check");
    await flush();
    expect(notices(h, "dm:owner")).toEqual([]);
    expect(chat(h).filter((c) => c.text.includes("A scheduled check-back was dropped"))).toHaveLength(1);
    h.service.stop();
  });

  it("two check-backs dropped are two notes: each notice is its own event", async () => {
    const h = harness();
    h.service.start();
    const t = spawn(h);
    await flush();
    h.store.update(t.id, (r) => { for (let i = 0; i < PENDING_INPUT_MAX; i++) appendInput(r, `x${i}`, HARNESS); });
    h.service.onCronFire(t.sessionKey, "check");
    h.service.onCronFire(t.sessionKey, "check");
    await flush();
    expect(notices(h, "dm:owner").filter((n) => n.includes("check-back was dropped"))).toHaveLength(2);
    expect(chat(h)).toEqual([]);
    h.service.stop();
  });

  it("a notice about the list said again at the next start, while the first is unread, is not handed over twice", async () => {
    writeTableFile(join(dir, "subsessions.json"), { version: 1, nextId: 2, tasks: [{ id: "s1", status: "bogus" }] });
    const shared = { disk: new Map<string, string[]>(), sdk: new Set<string>() };
    const first = harness({}, noTool, shared);
    first.service.start();
    await flush();
    first.service.stop();
    const second = harness({}, noTool, shared);
    second.service.start();
    await flush();
    expect(notices(second, "dm:owner").filter((n) => n.includes("could not read its sub-session list"))).toHaveLength(1);
    expect(second.messageWakes).toContain("dm:owner");
    expect(dm(second)).toEqual([]);
    second.service.stop();
  });

  it("an unread notice note on disk is woken for again after a restart", async () => {
    const shared = { disk: new Map<string, string[]>(), sdk: new Set<string>() };
    const first = harness({}, noTool, shared);
    first.service.start();
    spawn(first);
    await flush();
    first.service.stop();
    expect((shared.disk.get("dm:owner") ?? []).filter(isNotice)).toHaveLength(1);
    const second = harness({}, noTool, shared);
    second.service.start();
    await flush();
    expect(second.messageWakes).toContain("dm:owner");
    expect(notices(second, "dm:owner")).toHaveLength(1);
    second.service.stop();
  });
});

describe("notices about the sub-session list itself", () => {
  it("an unreadable list: via-main hands it to the owner's main session", async () => {
    writeTableFile(join(dir, "subsessions.json"), { version: 1, nextId: 2, tasks: [{ id: "s1", status: "bogus" }] });
    const h = harness();
    h.service.start();
    await flush();
    expect(notices(h, "dm:owner").filter((n) => n.includes("could not read its sub-session list"))).toHaveLength(1);
    expect(h.messageWakes).toEqual(["dm:owner"]);
    expect(dm(h)).toEqual([]);
    h.service.stop();
  });

  it("an unreadable session registry stays a direct DM: the main session could not load its own conversation either", async () => {
    const h = harness();
    seedActive(h);
    h.registryReadable = false;
    h.service.start();
    await flush();
    expect(dm(h).filter((t) => t.includes("can't read its session list"))).toHaveLength(1);
    expect(allNoticeKeys(h)).toEqual([]);
    h.service.stop();
  });
});

// ---------------------------------------------------------------------------
// ownerMessages "direct" (legacy): the notices go to the chat, as before.
// Deleting "direct" deletes this block.
// ---------------------------------------------------------------------------
describe("direct mode (legacy)", () => {
  for (const k of KINDS) {
    it(`${k.name}: "direct" sends it to the chat as before, with no note to hand on`, async () => {
      const h = harness({ ...k.cfg, ownerMessages: "direct" });
      if (!k.atStart) h.service.start();
      await k.run(h);
      expect(chat(h).filter((c) => c.to === "dm:owner" && c.text.includes(k.says))).toHaveLength(1);
      expect(allNoticeKeys(h)).toEqual([]);
      h.service.stop();
    });
  }

  it("an unreadable list: direct sends it to the owner's DM", async () => {
    writeTableFile(join(dir, "subsessions.json"), { version: 1, nextId: 2, tasks: [{ id: "s1", status: "bogus" }] });
    const h = harness({ ownerMessages: "direct" });
    h.service.start();
    await flush();
    expect(dm(h).filter((t) => t.includes("could not read its sub-session list"))).toHaveLength(1);
    expect(allNoticeKeys(h)).toEqual([]);
    h.service.stop();
  });
});
