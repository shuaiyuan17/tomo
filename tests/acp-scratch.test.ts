/**
 * An agent CLI task's scratch directory (backend acp, no cwd given): Tomo
 * made it, so Tomo deletes it when the task is archived or forgotten. Only
 * that directory, only on a cleanup mayCleanUp allows, never a cwd the owner
 * gave.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUBSESSIONS } from "../src/config/subsessions.js";
import { SubsessionService } from "../src/agent/subsessions/service.js";
import { ENDED_KEEP_MS, FINISHED_KEEP_MS } from "../src/agent/subsessions/table-upkeep.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { acpPlace, removeAcpScratch } from "../src/agent/acp/wiring.js";
import { scratchIdentity } from "../src/agent/acp/scratch.js";

const idOf = (path: string) => scratchIdentity(lstatSync(path));

const DAY = 24 * 60 * 60 * 1000;
let dir = "";
let ws = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-acp-scratch-"));
  ws = join(dir, "ws");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const storePath = () => join(dir, "subsessions.json");

type Remove = NonNullable<ConstructorParameters<typeof SubsessionService>[0]["acpRemoveScratch"]>;

function service(removed: string[], remove?: Remove): SubsessionService {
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
    acpRemoveScratch: remove ?? ((record) => { const out = removeAcpScratch(ws, record); if (out === "removed") removed.push(record.id); return out; }),
  });
}

/** An acp task that ran and ended: `scratch` in its own directory, else in `cwd`. */
function seed(store: SubsessionStore, end: "finish" | "fail", cwd?: string): { id: string; cwd: string } {
  const t = store.create({ parentKey: "dm:owner", title: "t", brief: "b", acp: cwd ? { agent: "codex", cwd } : { agent: "codex", cwd: join(ws, "tmp", "tasks"), scratch: true } });
  const at = t.acp!.cwd;
  mkdirSync(at, { recursive: true });
  // The backend made it (AcpBackend marks only a directory it created).
  if (!cwd) store.update(t.id, (r) => { r.acp!.scratchMade = idOf(at); });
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

  it("is asked for again for an agent's own directory too, when the owner gave the cwd, and keeps the record until it is gone", () => {
    const store = new SubsessionStore(storePath(), { strictTransitions: true });
    const t = seed(store, "fail", join(dir, "repo"));
    store.update(t.id, (r) => { r.acp!.home = true; r.acp!.readOnly = true; });
    expect(store.get(t.id)?.acp).toMatchObject({ home: true, readOnly: true });
    let gone = false;
    const asked: string[] = [];
    const remove: Remove = (record) => { asked.push(record.id); return gone ? "removed" : "busy"; };
    service([], remove).recoverAtStartup();
    expect(asked).toEqual([t.id]);
    expect(new SubsessionStore(storePath()).get(t.id)).toBeDefined();
    gone = true;
    service([], remove).recoverAtStartup();
    expect(new SubsessionStore(storePath()).get(t.id)).toBeUndefined();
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

describe("an acp task's scratch directory, held off", () => {
  it("waits while its agent may still be at work there, and goes at a later sweep (archived and forgotten alike)", () => {
    const store = new SubsessionStore(storePath(), { strictTransitions: true });
    const finished = seed(store, "finish");
    const failed = seed(store, "fail");
    const removed: string[] = [];
    service(removed, () => "busy").recoverAtStartup();
    // Archived, but its directory stays; the failed one is not forgotten yet (its record holds the path).
    expect(store.get(finished.id)?.status).toBe("archived");
    expect(store.get(failed.id)).toBeDefined();
    expect(existsSync(finished.cwd) && existsSync(failed.cwd)).toBe(true);
    // The next sweep, the agents gone: both directories go, and the failed record with its.
    const s = service(removed);
    s.recoverAtStartup();
    expect(existsSync(finished.cwd) || existsSync(failed.cwd)).toBe(false);
    expect(s.get(failed.id)).toBeUndefined();
    expect(removed.sort()).toEqual([finished.id, failed.id].sort());
  });

  it("keeps a forgotten task's record when the deletion fails, and tries again", () => {
    const store = new SubsessionStore(storePath(), { strictTransitions: true });
    const failed = seed(store, "fail");
    service([], () => { throw new Error("EIO"); }).recoverAtStartup();
    expect(store.get(failed.id)).toBeDefined();
    const s = service([]);
    s.recoverAtStartup();
    expect(s.get(failed.id)).toBeUndefined();
    expect(existsSync(failed.cwd)).toBe(false);
  });
});

describe("an acp task's scratch directory, used by another task", () => {
  it("is kept while another task's record works inside it", () => {
    const store = new SubsessionStore(storePath(), { strictTransitions: true });
    const t = seed(store, "finish");
    const user = store.create({ parentKey: "dm:owner", title: "u", brief: "b", acp: { agent: "codex", cwd: join(t.cwd, "sub") } });
    const removed: string[] = [];
    service(removed).recoverAtStartup();
    expect(existsSync(t.cwd)).toBe(true);
    store.remove([user.id]);
    service(removed).recoverAtStartup();
    expect(existsSync(t.cwd)).toBe(false);
  });
});

describe("removeAcpScratch", () => {
  const rec = (id: string, cwd: string, scratch = true) => ({ id, backend: "acp" as const, acp: { agent: "codex", cwd, ...(scratch ? { scratch: true, scratchMade: existsSync(cwd) ? idOf(cwd) : "0:0:0" } : {}) } });

  it("deletes only <workspace>/tmp/tasks/<id>, and only when the record says Tomo made it", () => {
    const own = join(ws, "tmp", "tasks", "s1");
    mkdirSync(own, { recursive: true });
    expect(removeAcpScratch(ws, rec("s1", own, false))).toBe("skipped");
    // Its scratch path, but a directory that was already there (not made by Tomo): kept.
    expect(removeAcpScratch(ws, { id: "s1", backend: "acp", acp: { agent: "codex", cwd: own, scratch: true } })).toBe("skipped");
    expect(existsSync(own)).toBe(true);
    // A scratch record whose cwd is not its own directory (another id, a parent): left alone.
    expect(removeAcpScratch(ws, rec("s2", own))).toBe("skipped");
    expect(removeAcpScratch(ws, rec("s1", join(ws, "tmp", "tasks")))).toBe("skipped");
    expect(existsSync(own)).toBe(true);
    // Not an acp record: nothing.
    expect(removeAcpScratch(ws, { id: "s1", acp: { agent: "codex", cwd: own, scratch: true, scratchMade: idOf(own) } })).toBe("skipped");
    const made = rec("s1", own);
    expect(removeAcpScratch(ws, made)).toBe("removed");
    expect(existsSync(own)).toBe(false);
    // Gone already: nothing to do.
    expect(removeAcpScratch(ws, made)).toBe("absent");
  });

  it("does not delete a directory put in place of the one Tomo made", () => {
    const own = join(ws, "tmp", "tasks", "s6");
    mkdirSync(own, { recursive: true });
    const made = rec("s6", own);
    renameSync(own, join(dir, "moved"));
    mkdirSync(own);
    writeFileSync(join(own, "keep.txt"), "x");
    expect(removeAcpScratch(ws, made)).toBe("skipped");
    expect(existsSync(join(own, "keep.txt"))).toBe(true);
  });

  it("does not follow a link put where the directory was", () => {
    const target = join(dir, "elsewhere");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.txt"), "x");
    mkdirSync(join(ws, "tmp", "tasks"), { recursive: true });
    const link = join(ws, "tmp", "tasks", "s3");
    symlinkSync(target, link);
    expect(removeAcpScratch(ws, rec("s3", link))).toBe("skipped");
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
  });

  it("does not follow a link in a directory between the workspace and it", () => {
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(join(elsewhere, "s5"), { recursive: true });
    writeFileSync(join(elsewhere, "s5", "keep.txt"), "x");
    mkdirSync(join(ws, "tmp"), { recursive: true });
    symlinkSync(elsewhere, join(ws, "tmp", "tasks"));
    expect(removeAcpScratch(ws, rec("s5", join(ws, "tmp", "tasks", "s5")))).toBe("skipped");
    expect(existsSync(join(elsewhere, "s5", "keep.txt"))).toBe(true);
  });
});

describe("acpPlace and the scratch directories", () => {
  it("refuses a cwd inside them, even with the workspace in acp.roots: another task's would be deleted with it", () => {
    const agents = { codex: { command: "x", args: [], env: {}, label: "Codex", sessionOptions: { mode: "workspace-write" } } };
    const other = join(ws, "tmp", "tasks", "s1");
    mkdirSync(other, { recursive: true });
    mkdirSync(join(ws, "notes"), { recursive: true });
    expect(acpPlace({ agents, roots: [ws] }, ws, "codex", other)).toMatchObject({ ok: false, error: expect.stringContaining("scratch") });
    expect(acpPlace({ agents, roots: [ws] }, ws, "codex", join(ws, "tmp", "tasks"))).toMatchObject({ ok: false });
    expect(acpPlace({ agents, roots: [ws] }, ws, "codex", join(ws, "notes"))).toMatchObject({ ok: true });
  });
});

