/**
 * A local task whose model the OpenCode runtime serves: what the service
 * asks of it (`deps.opencode`), and what follows from its traits
 * (OPENCODE_TRAITS: no Claude quota gate, no `task_compact`, no idle compact
 * reminder). The runtime itself is not here: the Agent's wiring and the fake
 * host are in tests/opencode-subsession.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flush, subsessionHarness, type SubsessionHarness, type TurnHandler } from "./helpers/subsession-harness.js";
import type { SubsessionServiceDeps, TaskOpencodeDeps } from "../src/agent/subsessions/service-types.js";
import { messageNoteNameOf } from "../src/agent/subsessions/notes.js";
import { LOCAL_TRAITS, OPENCODE_TRAITS } from "../src/agent/subsessions/backend.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T10:00:00Z");
const GPT = "openai/gpt-6.1-sol";
const OWNER = "dm:owner";
const GROUP = "telegram:-100270";

let dir = "";
let path = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-subopencode-"));
  path = join(dir, "subsessions.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The selector as the Agent wires it, reduced to what these tests need: the owner's task on GPT runs on OpenCode. */
function fakeOpencode(enabled: boolean, asked: string[] = [], opts: { loaded?: boolean; sessions?: Set<string> } = {}): TaskOpencodeDeps {
  return {
    enabled: () => enabled,
    runsTask: ({ parentKey, model }) => { asked.push(`runs ${parentKey} ${model}`); return enabled && parentKey === OWNER && model === GPT; },
    spawnRefusal: (parentKey, model) => {
      asked.push(`spawn ${parentKey} ${model}`);
      if (model !== GPT) return { reason: `"${model}" is not listed in runtimes.opencode.models`, claude: true };
      if (parentKey !== OWNER) return { reason: "the task works for a group", claude: true };
      return opts.loaded === false ? { reason: "the OpenCode runtime was not loaded when Tomo started", claude: false } : null;
    },
    hasSession: (key) => { asked.push(`session ${key}`); return opts.sessions?.has(key) === true; },
    strandedWhileOff: (key) => !enabled && opts.sessions?.has(key) === true,
  };
}

/** A turn that works, reads a large context, and finishes. */
const bigTurn: TurnHandler = (turn, h) => {
  if (turn.bare) return { ok: true };
  h.service.noteToolUse(turn.key);
  h.context.set(turn.key, { used: 312_000, estimated: false });
  h.service.finish(turn.key, "done");
  return { ok: true };
};

function harness(opencode: TaskOpencodeDeps | undefined, deps: Partial<SubsessionServiceDeps> = {}, onTurn: TurnHandler = bigTurn): SubsessionHarness {
  return subsessionHarness({ path, clock: T0, onTurn, deps: { ...(opencode ? { opencode } : {}), ...deps } });
}

const traitsOf = (h: SubsessionHarness, id: string) =>
  (h.service as unknown as { traitsOf(r: unknown): unknown }).traitsOf(h.store.get(id)!);
const idleNotes = (h: SubsessionHarness) => (h.notes.get(OWNER) ?? []).filter((n) => /^s\d+:idle:/.test(messageNoteNameOf(n) ?? ""));

function spawn(h: SubsessionHarness, parentKey: string, model?: string) {
  return h.service.spawn(parentKey, { title: "Write a file", brief: "b", ...(model ? { model } : {}) });
}

describe("a task on an OpenCode model: spawn", () => {
  it("is started from the owner's conversation on a model the runtime serves, and keeps the model as given", () => {
    const h = harness(fakeOpencode(true));
    h.service.start();
    const r = spawn(h, OWNER, GPT);
    expect(r).toMatchObject({ ok: true, record: { model: GPT } });
  });

  it("is refused with the runtime's reason for a group's task, and nothing is created", () => {
    const h = harness(fakeOpencode(true));
    h.service.start();
    const r = spawn(h, GROUP, GPT);
    expect(r).toEqual({ ok: false, error: `${GPT} can't run this task: the task works for a group. Use opus, sonnet or fable.` });
    expect(h.store.list()).toEqual([]);
  });

  it("is refused with the runtime's reason for an id it does not serve", () => {
    const h = harness(fakeOpencode(true));
    h.service.start();
    expect(spawn(h, OWNER, "openai/other")).toEqual({ ok: false, error: "openai/other can't run this task: \"openai/other\" is not listed in runtimes.opencode.models. Use opus, sonnet or fable." });
  });

  it("is refused for a cloud task: only a local task can run on OpenCode", () => {
    const asked: string[] = [];
    const h = harness(fakeOpencode(true, asked), { managedBackend: () => undefined });
    h.service.start();
    const r = h.service.spawn(OWNER, { title: "t", brief: "b", model: GPT, backend: "managed" });
    expect(r).toEqual({ ok: false, error: `unknown model "${GPT}"; use opus, sonnet or fable` });
    expect(asked.filter((a) => a.startsWith("spawn"))).toEqual([]);
  });

  it("answers as before there was a second runtime while the switch is off: an unknown model, and nothing asked", () => {
    const asked: string[] = [];
    for (const opencode of [undefined, fakeOpencode(false, asked)]) {
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), "tomo-subopencode-"));
      path = join(dir, "subsessions.json");
      const h = harness(opencode);
      h.service.start();
      expect(spawn(h, OWNER, GPT)).toEqual({ ok: false, error: `unknown model "${GPT}"; use opus, sonnet or fable` });
      expect(spawn(h, OWNER, "sonnet")).toMatchObject({ ok: true });
      expect(spawn(h, OWNER, "haiku")).toMatchObject({ ok: false, error: expect.stringContaining("Haiku is not offered") });
    }
    expect(asked).toEqual([]);
  });

  it("still applies the Claude rules to a Claude model with the switch on", () => {
    const h = harness(fakeOpencode(true));
    h.service.start();
    expect(spawn(h, OWNER, "haiku")).toMatchObject({ ok: false, error: expect.stringContaining("Haiku is not offered") });
    expect(spawn(h, OWNER, "gpt-4")).toEqual({ ok: false, error: 'unknown model "gpt-4"; use opus, sonnet or fable' });
    expect(spawn(h, OWNER, "sonnet")).toMatchObject({ ok: true });
  });
});

describe("a task on an OpenCode model: traits", () => {
  it("has OpenCode's traits while the selector says OpenCode, and Claude's otherwise", async () => {
    const on = harness(fakeOpencode(true));
    on.service.start();
    const gpt = spawn(on, OWNER, GPT);
    const sonnet = spawn(on, OWNER, "sonnet");
    if (!gpt.ok || !sonnet.ok) throw new Error("spawn failed");
    expect(traitsOf(on, gpt.record.id)).toBe(OPENCODE_TRAITS);
    expect(traitsOf(on, sonnet.record.id)).toBe(LOCAL_TRAITS);
    // A record passed without its parent (a narrow pick) is looked up.
    const narrow = (on.service as unknown as { traitsOf(r: unknown): unknown }).traitsOf({ id: gpt.record.id, sessionKey: gpt.record.sessionKey });
    expect(narrow).toBe(OPENCODE_TRAITS);
    await flush();
  });

  it("is not held by the Claude quota gate", async () => {
    const quota = { quotaReading: () => ({ window: "five_hour" as const, percent: 99 }) };
    const on = harness(fakeOpencode(true), quota);
    on.service.start();
    const r = spawn(on, OWNER, GPT);
    if (!r.ok) throw new Error(r.error);
    await flush();
    expect(on.turns.map((t) => t.key)).toEqual([r.record.sessionKey]);
    expect(on.store.get(r.record.id)).toMatchObject({ status: "finished" });
    expect(on.store.get(r.record.id)?.pausedBy).toBeUndefined();

    // The same task on Claude is held.
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "tomo-subopencode-"));
    path = join(dir, "subsessions.json");
    const claude = harness(fakeOpencode(true), quota);
    claude.service.start();
    const c = spawn(claude, OWNER, "sonnet");
    if (!c.ok) throw new Error(c.error);
    await flush();
    expect(claude.turns).toEqual([]);
    expect(claude.store.get(c.record.id)?.pausedBy?.kind).toBe("quota");
  });

  it("is not offered task_compact, and no idle compact reminder is sent for it", async () => {
    const h = harness(fakeOpencode(true));
    h.service.start();
    const r = spawn(h, OWNER, GPT);
    if (!r.ok) throw new Error(r.error);
    await flush();
    expect(h.store.get(r.record.id)).toMatchObject({ status: "finished", lastContextTokens: 312_000 });
    expect(h.service.compactNow(OWNER, r.record.id)).toEqual({ ok: false, error: `${r.record.id}'s session compacts on its own; task_compact is for Claude sessions on this machine.` });
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toEqual([]);
    expect(h.turns.filter((t) => t.bare)).toEqual([]);
  });

  it("with the switch off a task has Claude's traits, its record is not read for it, and it gets the idle reminder", async () => {
    const asked: string[] = [];
    const h = harness(fakeOpencode(false, asked));
    h.service.start();
    const r = spawn(h, OWNER, "sonnet");
    if (!r.ok) throw new Error(r.error);
    await flush();
    expect(traitsOf(h, r.record.id)).toBe(LOCAL_TRAITS);
    h.clock = T0 + 56 * MIN;
    h.service.checkIdleTasks();
    expect(idleNotes(h)).toHaveLength(1);
    expect(asked).toEqual([]);
  });
});

describe("a task on an OpenCode model: subsessions.defaultModel", () => {
  const withDefault = (opencode: TaskOpencodeDeps) => subsessionHarness({ path, clock: T0, onTurn: bigTurn, cfg: { defaultModel: GPT }, deps: { opencode } });

  it("refuses a task spawned with no model when the default would run on OpenCode and cannot", () => {
    const h = withDefault(fakeOpencode(true, [], { loaded: false }));
    h.service.start();
    expect(spawn(h, OWNER)).toEqual({ ok: false, error: `${GPT} (subsessions.defaultModel) can't run this task: the OpenCode runtime was not loaded when Tomo started. Give it model opus, sonnet or fable.` });
    expect(h.store.list()).toEqual([]);
    // Naming a Claude model still works.
    expect(spawn(h, OWNER, "sonnet")).toMatchObject({ ok: true });
  });

  it("accepts a group's task on the default: the selector turns the id down, so it runs on Claude", () => {
    const h = withDefault(fakeOpencode(true, [], { loaded: false }));
    h.service.start();
    expect(spawn(h, GROUP)).toMatchObject({ ok: true });
  });

  it("accepts the owner's task on the default when it can run there", () => {
    const h = withDefault(fakeOpencode(true));
    h.service.start();
    expect(spawn(h, OWNER)).toMatchObject({ ok: true });
  });

  it("asks nothing about the default with the switch off", () => {
    const asked: string[] = [];
    const h = withDefault(fakeOpencode(false, asked, { loaded: false }));
    h.service.start();
    expect(spawn(h, OWNER)).toMatchObject({ ok: true });
    expect(asked).toEqual([]);
  });
});

describe("a task on an OpenCode model: its conversation", () => {
  /** A task that asked the owner in its first turn: waiting, its start delivered, its turn done. */
  async function waitingTask(opencode: TaskOpencodeDeps, sdk = new Set<string>()) {
    const h = subsessionHarness({ path, clock: T0, sdk, onTurn: async (turn, hh) => {
      if (!turn.bare && hh.turns.length === 1) await hh.service.ask(turn.key, "Go on? A) yes B) no");
      return { ok: true };
    }, deps: { opencode } });
    await h.service.recoverAtStartup();
    h.service.start();
    const r = spawn(h, OWNER, GPT);
    if (!r.ok) throw new Error(r.error);
    await flush();
    expect(h.store.get(r.record.id)).toMatchObject({ status: "waiting", waitingOn: "owner", startDelivered: true });
    return { h, id: r.record.id, key: r.record.sessionKey };
  }

  it("counts the task's OpenCode conversation, not the registry's Claude links, after a restart", async () => {
    const sessions = new Set<string>();
    const { id, key, h } = await waitingTask(fakeOpencode(true, [], { sessions }));
    sessions.add(key);
    h.service.stop();
    // A restart: the registry has no Claude conversation for the key (h.sdk is empty), OpenCode has one.
    const after = subsessionHarness({ path, clock: T0, deps: { opencode: fakeOpencode(true, [], { sessions }) } });
    await after.service.recoverAtStartup();
    expect(after.store.get(id)).toMatchObject({ status: "waiting", waitingOn: "owner" });
    // The owner answers: it runs.
    after.service.start();
    expect(after.service.ownerMessage(OWNER, id, "A")).toMatchObject({ ok: true });
    await flush();
    expect(after.turns[0]).toMatchObject({ key, prompt: expect.stringContaining("A") });
    expect(after.store.get(id)?.status).not.toBe("failed");
  });

  it("fails the task after a restart when OpenCode has no conversation for it either", async () => {
    const sessions = new Set<string>();
    const { id, h } = await waitingTask(fakeOpencode(true, [], { sessions }));
    h.service.stop();
    const after = subsessionHarness({ path, clock: T0, deps: { opencode: fakeOpencode(true, [], { sessions }) } });
    await after.service.recoverAtStartup();
    expect(after.store.get(id)?.status).toBe("failed");
  });

  it("runs the owner's answer after the task's session was closed (no conversation in memory)", async () => {
    const sessions = new Set<string>();
    const { id, key, h } = await waitingTask(fakeOpencode(true, [], { sessions }));
    sessions.add(key);
    // The session is not live (hasLiveSession is false in the harness): only the link says there is a conversation.
    expect(h.service.ownerMessage(OWNER, id, "A")).toMatchObject({ ok: true });
    await flush();
    expect(h.turns.length).toBeGreaterThan(1);
    expect(h.turns[1]!.key).toBe(key);
    expect(h.store.get(id)?.status).not.toBe("failed");
  });
});
