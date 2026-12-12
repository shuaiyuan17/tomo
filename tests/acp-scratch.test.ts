/**
 * An agent CLI task's scratch directory (backend acp, no cwd given): Tomo
 * made it, so Tomo deletes it when the task is archived or forgotten. Only
 * that directory, only on a cleanup mayCleanUp allows, never a cwd the owner
 * gave.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUBSESSIONS } from "../src/config.js";
import { ENDED_KEEP_MS, FINISHED_KEEP_MS, SubsessionService } from "../src/agent/subsessions/service.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { removeAcpScratch } from "../src/agent/acp/wiring.js";

const DAY = 24 * 60 * 60 * 1000;
let dir = "";
let ws = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-acp-scratch-"));
  ws = join(dir, "ws");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const storePath = () => join(dir, "subsessions.json");

function service(removed: string[]): SubsessionService {
  return new SubsessionService({
    store: new SubsessionStore(storePath(), { strictTransitions: true }),
    config: () => ({ ...DEFAULT_SUBSESSIONS, enabled: true }),
    runTaskTurn: async () => ({ ok: true }),
    noticeToScope: async () => {},
    noticeOwner: async () => {},
    queuePendingNote: () => true,
    queuePendingNoteWith: (_key, _note, also) => { try { also(); } catch { return false; } return true; },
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
    acpRemoveScratch: (record) => { if (removeAcpScratch(ws, record)) removed.push(record.id); },
  });
}

/** An acp task that ran and ended: `scratch` in its own directory, else in `cwd`. */
function seed(store: SubsessionStore, end: "finish" | "fail", cwd?: string): { id: string; cwd: string } {
  const t = store.create({ parentKey: "dm:owner", title: "t", brief: "b", acp: cwd ? { agent: "codex", cwd } : { agent: "codex", cwd: join(ws, "tmp", "tasks"), scratch: true } });
  const at = t.acp!.cwd;
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, "work.txt"), "x");
  store.transition(t.id, "start");
  store.update(t.id, (r) => { r.startDelivered = true; });
  if (end === "finish") {
    store.transition(t.id, "finish", { patch: (r) => { r.report = "R"; r.reportDelivered = true; r.endedAt = Date.now() - FINISHED_KEEP_MS - DAY; } });
  } else {
    store.transition(t.id, "fail", { reason: "x", patch: (r) => { r.endedAt = Date.now() - ENDED_KEEP_MS - DAY; } });
  }
  return { id: t.id, cwd: at };
}

describe("an acp task's scratch directory", () => {
  it("is deleted when the task is archived, and when an ended one is forgotten", () => {
    const store = new SubsessionStore(storePath(), { strictTransitions: true });
    const finished = seed(store, "finish");
    const failed = seed(store, "fail");
    expect(existsSync(finished.cwd) && existsSync(failed.cwd)).toBe(true);
    const removed: string[] = [];
    const s = service(removed);
    s.recoverAtStartup(); // the sweep runs here
    expect(s.get(finished.id)?.status).toBe("archived");
    expect(s.get(failed.id)).toBeUndefined();
    expect(existsSync(finished.cwd)).toBe(false);
    expect(existsSync(failed.cwd)).toBe(false);
    expect(removed.sort()).toEqual([finished.id, failed.id].sort());
  });

  it("never touches a working directory the owner gave", () => {
    const own = join(dir, "repo");
    const store = new SubsessionStore(storePath(), { strictTransitions: true });
    const t = seed(store, "finish", own);
    const removed: string[] = [];
    const s = service(removed);
    s.recoverAtStartup();
    expect(s.get(t.id)?.status).toBe("archived");
    expect(existsSync(join(own, "work.txt"))).toBe(true);
    expect(removed).toEqual([]);
  });

  it("is kept while the table is restored from a backup (no destructive cleanup then)", () => {
    const store = new SubsessionStore(storePath(), { strictTransitions: true });
    const t = seed(store, "finish");
    store.update(t.id, (r) => { r.restored = true; });
    const removed: string[] = [];
    service(removed).recoverAtStartup();
    expect(existsSync(t.cwd)).toBe(true);
    expect(removed).toEqual([]);
  });
});

describe("removeAcpScratch", () => {
  const rec = (id: string, cwd: string, scratch = true) => ({ id, backend: "acp" as const, acp: { agent: "codex", cwd, ...(scratch ? { scratch: true } : {}) } });

  it("deletes only <workspace>/tmp/tasks/<id>, and only when the record says Tomo made it", () => {
    const own = join(ws, "tmp", "tasks", "s1");
    mkdirSync(own, { recursive: true });
    expect(removeAcpScratch(ws, rec("s1", own, false))).toBe(false);
    expect(existsSync(own)).toBe(true);
    // A scratch record whose cwd is not its own directory (another id, a parent): left alone.
    expect(removeAcpScratch(ws, rec("s2", own))).toBe(false);
    expect(removeAcpScratch(ws, rec("s1", join(ws, "tmp", "tasks")))).toBe(false);
    expect(existsSync(own)).toBe(true);
    // Not an acp record: nothing.
    expect(removeAcpScratch(ws, { id: "s1", acp: { agent: "codex", cwd: own, scratch: true } })).toBe(false);
    expect(removeAcpScratch(ws, rec("s1", own))).toBe(true);
    expect(existsSync(own)).toBe(false);
    // Gone already: nothing to do.
    expect(removeAcpScratch(ws, rec("s1", own))).toBe(false);
  });

  it("does not follow a link put where the directory was", () => {
    const target = join(dir, "elsewhere");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.txt"), "x");
    mkdirSync(join(ws, "tmp", "tasks"), { recursive: true });
    const link = join(ws, "tmp", "tasks", "s3");
    symlinkSync(target, link);
    expect(removeAcpScratch(ws, rec("s3", link))).toBe(false);
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
  });
});
