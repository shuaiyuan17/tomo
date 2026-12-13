/**
 * The service picks a task's backend from the record (a table keyed by
 * `SubsessionRecord.backend`) and asks that backend's `traits`, not the
 * backend's name, whether the Claude quota gate holds it, whether Tomo
 * compacts it, and whether its words may name local files. A fake backend
 * stands in for `managed` here, its traits set per test.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SUBSESSIONS } from "../src/config.js";
import { SubsessionService } from "../src/agent/subsessions/service.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { ACP_TRAITS, CLOUD_TRAITS, LOCAL_TRAITS, type BackendTraits, type TaskBackend } from "../src/agent/subsessions/backend.js";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-backend-traits-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface H {
  service: SubsessionService;
  store: SubsessionStore;
  /** Session keys whose turns ran on the fake backend. */
  fakeTurns: string[];
  /** Session keys of the fake backend's `/compact` turns. */
  fakeCompacts: string[];
  /** Session keys whose turns ran on the local backend. */
  localTurns: string[];
  notes: string[];
}

function harness(traits: BackendTraits, quotaPercent = 0, policy = { known: true, enabled: true }): H {
  const store = new SubsessionStore(join(dir, "subsessions.json"), { strictTransitions: true });
  const h = { store, fakeTurns: [] as string[], fakeCompacts: [] as string[], localTurns: [] as string[], notes: [] as string[] } as H;
  const fake: TaskBackend = {
    kind: "managed",
    traits,
    // A task turn finishes the task (so it is idle after it); a `/compact` turn is only noted.
    runTurn: async (record, turn) => {
      if (turn.bare) { h.fakeCompacts.push(record.sessionKey); return { ok: true }; }
      h.fakeTurns.push(record.sessionKey);
      h.service.finish(record.sessionKey, "done");
      return { ok: true };
    },
    stop: async () => {},
    hasSession: () => true,
    hasLiveSession: () => true,
    ensureSession: () => {},
    unlinkSession: () => {},
    contextUsage: () => undefined,
  };
  h.service = new SubsessionService({
    store,
    config: () => ({ ...DEFAULT_SUBSESSIONS, enabled: true }),
    runTaskTurn: async (key) => { h.localTurns.push(key); return { ok: true }; },
    noticeToScope: async () => {},
    noticeOwner: async () => {},
    queuePendingNote: (_key, note) => { h.notes.push(note); return true; },
    queuePendingNoteWith: (_key, note, also) => {
      try { also(); } catch { return false; }
      h.notes.push(note);
      return true;
    },
    persistPendingNotes: () => true,
    hasPendingNote: () => false,
    wakeScope: () => {},
    contextUsage: () => undefined,
    cronJobCount: () => 0,
    removeCronJobs: () => {},
    stopSession: async () => {},
    registryReadable: () => true,
    hasSdkSession: () => false,
    ensureRegistryEntry: () => {},
    unlinkRegistryEntry: () => {},
    registryTaskKeys: () => [],
    isStopping: () => false,
    quotaReading: () => ({ window: "five_hour", percent: quotaPercent }),
    managedBackend: () => policy.enabled ? fake : undefined,
    managedSecretsKnown: () => policy.known,
    acpBackend: () => policy.enabled ? { ...fake, kind: "acp", traits: ACP_TRAITS } : undefined,
    acpPlace: (agent) => ({ ok: true, agent, cwd: dir }),
    managedLimits: () => ({ budgetCents: 500 }),
    managedCleanup: () => fake,
  });
  return h;
}

/** A task on the fake (`managed`) backend, and one on the local backend. */
async function twoTasks(h: H): Promise<{ fake: string; local: string }> {
  await h.service.recoverAtStartup();
  h.service.start();
  const fake = h.service.spawn("dm:owner", { title: "fake", brief: "b", backend: "managed" });
  const local = h.service.spawn("dm:owner", { title: "local", brief: "b" });
  if (!fake.ok || !local.ok) throw new Error("spawn failed");
  return { fake: fake.record.id, local: local.record.id };
}

describe("sub-session backends: lookup by record, traits by backend", () => {
  it.each(["local", "managed", "acp"] as const)("applies %s policy to the brief, relay and owner message, even if disabled later", async (backend) => {
    const policy = { known: true, enabled: true };
    const h = harness(CLOUD_TRAITS, 0, policy);
    await h.service.recoverAtStartup();
    h.service.start();
    const scope = "dm:owner";
    const external = backend !== "local";
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const input = { title: "t", brief: "b", backend, ...(backend === "acp" ? { agent: "codex" } : {}) };
    const made = h.service.spawn(scope, input);
    if (!made.ok) throw new Error(made.error);
    const id = made.record.id;
    expect(h.service.spawn(scope, { ...input, quote: [secret] }).ok).toBe(!external);
    expect(h.service.spawn(scope, { ...input, model: "gpt-6-luna" }).ok).toBe(backend === "acp");
    expect(h.service.relay(id, "ok").ok).toBe(true);
    expect(h.service.ownerMessage(scope, id, "ok").ok).toBe(true);
    policy.known = false;
    expect(h.service.spawn(scope, input).ok).toBe(!external);
    policy.enabled = false;
    // A stored task still has its own model policy with its runtime switched off.
    const existing = h.store.create({ parentKey: scope, title: "idle", brief: "b",
      ...(backend === "managed" ? { managed: { budgetCents: 500 } } : {}),
      ...(backend === "acp" ? { acp: { agent: "codex", cwd: dir, scratch: false } } : {}),
    });
    expect(h.service.setModel(scope, existing.id, "gpt-6-luna").ok).toBe(backend === "acp");
    for (const [text, known] of [["unchecked", false], [secret, true]] as const) {
      policy.known = known;
      expect(h.service.relay(id, text).ok).toBe(!external);
      expect(h.service.ownerMessage(scope, id, text).ok).toBe(!external);
    }
    h.service.stop();
  });

  it("runs each task's turns on the backend its record names", async () => {
    const h = harness(CLOUD_TRAITS);
    const { fake, local } = await twoTasks(h);
    await vi.waitFor(() => {
      expect(h.fakeTurns).toContain(`task:${fake}`);
      expect(h.localTurns).toContain(`task:${local}`);
    }, { timeout: 3_000 });
    expect(h.fakeTurns).not.toContain(`task:${local}`);
    expect(h.localTurns).not.toContain(`task:${fake}`);
  });

  it("holds a task for the Claude quota only when its backend spends it", async () => {
    const spends = harness({ ...CLOUD_TRAITS, claudeQuota: true }, 99);
    const a = await twoTasks(spends);
    await vi.waitFor(() => expect(spends.store.get(a.fake)?.pausedBy?.kind).toBe("quota"), { timeout: 3_000 });
    expect(spends.fakeTurns).toHaveLength(0);

    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "tomo-backend-traits-"));
    const free = harness(CLOUD_TRAITS, 99);
    const b = await twoTasks(free);
    await vi.waitFor(() => expect(free.fakeTurns).toContain(`task:${b.fake}`), { timeout: 3_000 });
    expect(free.store.get(b.fake)?.pausedBy).toBeUndefined();
  });

  it("compacts a task on request only when its backend is one Tomo compacts", async () => {
    for (const [traits, compacts] of [[CLOUD_TRAITS, false], [{ ...CLOUD_TRAITS, harnessCompact: true }, true]] as const) {
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), "tomo-backend-traits-"));
      const h = harness(traits);
      const { fake } = await twoTasks(h);
      await vi.waitFor(() => expect(h.store.get(fake)?.status).toBe("finished"), { timeout: 3_000 });
      // Once its driver has let go (the turn that finished it is settled).
      await vi.waitFor(() => expect(h.service.compactNow("dm:owner", fake)).not.toMatchObject({ error: expect.stringContaining("running") }), { timeout: 3_000 });
      if (compacts) {
        await vi.waitFor(() => expect(h.fakeCompacts).toEqual([`task:${fake}`]), { timeout: 3_000 });
        expect(h.store.get(fake)?.compactions?.at(-1)).toMatchObject({ by: "main", ok: true });
      } else {
        expect(h.service.compactNow("dm:owner", fake)).toMatchObject({ ok: false, error: expect.stringContaining("compact on their own") });
        expect(h.fakeCompacts).toEqual([]);
      }
    }
  });

  it("takes a MEDIA: line from a task only when its backend's files are on this machine", async () => {
    for (const [traits, allowed] of [[CLOUD_TRAITS, false], [{ ...CLOUD_TRAITS, localFiles: true }, true], [LOCAL_TRAITS, true]] as const) {
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), "tomo-backend-traits-"));
      const h = harness(traits);
      const { fake } = await twoTasks(h);
      const result = await h.service.notify(`task:${fake}`, "the chart\nMEDIA:/tmp/chart.png");
      if (allowed) expect(result).toMatchObject({ ok: true });
      else expect(result).toMatchObject({ ok: false, error: expect.stringContaining("can't be sent from the cloud sandbox") });
    }
  });
});
