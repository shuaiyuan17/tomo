import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseTable, readSubsessionTitles, SubsessionStore, SubsessionStoreError } from "../src/agent/subsessions/store.js";
import { sharedTomoDb } from "../src/db/index.js";
import { metaValue } from "../src/db/legacy.js";
import { log } from "../src/logger.js";
import { TRANSITION_LOG_KEEP, appendInput, HARNESS } from "../src/agent/subsessions/types.js";

let dir = "";
let path = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-substore-"));
  path = join(dir, "data", "subsessions.json");
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

/** A table in the old file's format, as a live install left it: `n` tasks with every field an older Tomo wrote. */
function legacyTable(n: number, extra: (i: number) => Record<string, unknown> = () => ({})): Record<string, unknown> {
  const tasks = Array.from({ length: n }, (_, k) => {
    const i = k + 1;
    return {
      id: `s${i}`, sessionKey: `task:s${i}`, parentKey: i % 2 ? "dm:owner" : "telegram:-100", title: `Task ${i}`, brief: `Brief ${i}`,
      status: i === 1 ? "active" : i === 2 ? "waiting" : "finished", ...(i === 2 ? { waitingOn: "owner", waitingReason: "asked" } : {}),
      createdAt: 1_000 * i, lastActivityAt: 2_000 * i, activeMs: 5 * i, resumeNeeded: false, startDelivered: true, interruptStreak: 0, failStreak: 0,
      turnsWithoutProgress: 0, restartRequested: false, reportDelivered: i > 2, compactPending: false, postCompactReminder: false,
      pendingInput: i === 1 ? [{ seq: 4, text: "hello", from: "harness" }] : [], nextInputSeq: 5, seenThrough: 3,
      ownerMessageIds: [], conversation: [{ seq: 1, at: 3, from: "task", text: `said ${i}` }], conversationSeq: 1, mirrorSeenSeq: 1,
      sent: [], transitions: [{ at: 1_000 * i, from: null, to: "queued", event: "spawn" }],
      ...(i > 2 ? { report: `Report ${i}`, reportSeq: 1, endedAt: 9_000 } : {}),
      ...extra(i),
    };
  });
  return { version: 1, nextId: n + 3, tasks };
}
const filesLike = (prefix: string) => readdirSync(join(dir, "data")).filter((f) => f.startsWith(prefix));
function writeLegacy(table: unknown, file = path): string {
  mkdirSync(join(dir, "data"), { recursive: true });
  const text = JSON.stringify(table, null, 2);
  writeFileSync(file, text);
  return text;
}

describe("SubsessionStore", () => {
  it("hands out global ids s1, s2… and keys task:<id>, never reused", () => {
    const store = new SubsessionStore(path, { strictTransitions: true });
    const a = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    const b = store.create({ parentKey: "telegram:-100", title: "c", brief: "d" });
    expect([a.id, a.sessionKey, b.id, b.sessionKey]).toEqual(["s1", "task:s1", "s2", "task:s2"]);
    store.remove([b.id]);
    expect(store.create({ parentKey: "dm:owner", title: "e", brief: "f" }).id).toBe("s3");
  });

  it("keeps the owning scope on the record only", () => {
    const store = new SubsessionStore(path);
    const t = store.create({ parentKey: "telegram:-100", title: "a", brief: "b", quote: ["do it"] });
    expect(store.get(t.id)).toMatchObject({ parentKey: "telegram:-100", status: "queued", quote: ["do it"], startDelivered: false, pendingInput: [] });
  });

  it("persists across instances, in the database beside the old file's path", () => {
    new SubsessionStore(path).create({ parentKey: "dm:owner", title: "a", brief: "b" });
    expect(existsSync(join(dir, "data", "tomo.db"))).toBe(true);
    expect(new SubsessionStore(path).list()).toHaveLength(1);
    expect(new SubsessionStore(path).state()).toBe(null);
  });

  it("reads a table never written as empty (missing), and an emptied one as ok", () => {
    const store = new SubsessionStore(path);
    expect(store.list()).toEqual([]);
    expect(store.state()).toBe("missing");
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    store.remove([t.id]);
    const again = new SubsessionStore(path);
    expect(again.list()).toEqual([]);
    expect(again.state()).toBe("ok");
  });

  it("keeps the pull requests a task opened, and drops a stored entry that is not one", () => {
    const store = new SubsessionStore(path);
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    const good = { url: "https://github.com/acme/app/pull/1", at: 5 };
    store.update(t.id, (r) => { r.openedPullRequests = [good, { ...good, url: "https://github.com/acme/app/pull/2", unsure: true }, { url: "https://github.com/acme/app", at: 5 }, { url: good.url, at: NaN }, null as never]; });
    expect(new SubsessionStore(path).get(t.id)!.openedPullRequests).toEqual([good, { ...good, url: "https://github.com/acme/app/pull/2", unsure: true }]);
  });

  it("writes only the rows that changed", () => {
    const store = new SubsessionStore(path);
    const a = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    store.create({ parentKey: "dm:owner", title: "c", brief: "d" });
    const db = sharedTomoDb(join(dir, "data", "tomo.db"));
    const before = db.get<{ n: number }>("SELECT total_changes() AS n")!.n;
    store.update(a.id, (r) => { r.activeMs += 1; });
    expect(db.get<{ n: number }>("SELECT total_changes() AS n")!.n - before).toBe(1);
  });

  it("refuses every read and write when a stored row does not parse, instead of reading it as empty", () => {
    const store = new SubsessionStore(path);
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    sharedTomoDb(join(dir, "data", "tomo.db")).run("UPDATE subsessions SET record = json_set(record, '$.status', 'bogus') WHERE id = ?", t.id);
    const again = new SubsessionStore(path);
    expect(() => again.list()).toThrow(SubsessionStoreError);
    expect(again.state()).toBe("unreadable");
    expect(() => again.create({ parentKey: "dm:owner", title: "x", brief: "y" })).toThrow(SubsessionStoreError);
  });

  it("refuses every read and write when the database is damaged, and leaves an old file alone", () => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "tomo.db"), "garbage ".repeat(600));
    writeFileSync(path, JSON.stringify(legacyTable(2)));
    const store = new SubsessionStore(path);
    expect(() => store.list()).toThrow(SubsessionStoreError);
    expect(store.state()).toBe("unreadable");
    expect(JSON.parse(readFileSync(path, "utf8")).tasks).toHaveLength(2);
  });

  it("never drops accepted input, and a guard refuses a transition without writing", () => {
    const store = new SubsessionStore(path, { strictTransitions: true });
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    for (let i = 0; i < 30; i++) store.transition(t.id, "note", { patch: (r) => { appendInput(r, `m${i}`, HARNESS); } });
    expect(store.get(t.id)?.pendingInput).toHaveLength(30);
    const refused = store.transition(t.id, "note", { guard: () => "full", patch: (r) => { appendInput(r, "x", HARNESS); } });
    expect(refused).toMatchObject({ ok: false, refused: "full" });
    expect(store.get(t.id)?.pendingInput).toHaveLength(30);
  });

  it("reserves ids so a new task never reuses one the registry still holds", () => {
    const store = new SubsessionStore(path);
    store.reserveIdsThrough(4);
    expect(store.create({ parentKey: "dm:owner", title: "a", brief: "b" }).id).toBe("s5");
    store.reserveIdsThrough(2);
    expect(store.create({ parentKey: "dm:owner", title: "a", brief: "b" }).id).toBe("s6");
  });

  it("update() may not change the lifecycle", () => {
    const store = new SubsessionStore(path);
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    expect(() => store.update(t.id, (r) => { r.status = "active"; })).toThrow(/transition/);
    expect(store.get(t.id)?.status).toBe("queued");
  });

  it("a transition patch may not change the status", () => {
    const store = new SubsessionStore(path);
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    expect(() => store.transition(t.id, "start", { patch: (r) => { r.status = "finished"; } })).toThrow(/patch/);
    expect(store.get(t.id)?.status).toBe("queued");
  });

  it("banks active time when a task leaves active", () => {
    let now = 1_000;
    const store = new SubsessionStore(path, { now: () => now });
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    store.transition(t.id, "start");
    now += 5_000;
    store.transition(t.id, "stuck");
    expect(store.get(t.id)).toMatchObject({ activeMs: 5_000 });
    expect(store.get(t.id)?.activeSince).toBeUndefined();
  });

  // 81 locked, fsynced writes: seconds on a slow disk under a full parallel run.
  it("caps the transition log", { timeout: 30_000 }, () => {
    const store = new SubsessionStore(path);
    const t = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    store.transition(t.id, "start");
    for (let i = 0; i < 40; i++) {
      store.transition(t.id, "stuck");
      store.transition(t.id, "owner_message");
    }
    expect(store.get(t.id)?.transitions).toHaveLength(TRANSITION_LOG_KEEP);
  });

  it("parseTable keeps the replaced reports it can read and drops the rest", () => {
    const pastReports = [null, { seq: 1, text: "a" }, { seq: 2, at: 1e20, text: "b" }, { seq: "3", text: "c" }, { seq: 4 }, { seq: 5, at: 9, after: 0, text: "e", cut: true }, { seq: 6, after: -1, text: "f" }];
    const task = { id: "s1", sessionKey: "task:s1", parentKey: "dm:o", title: "t", brief: "b", status: "finished", pastReports, reportAt: "x", reportAfter: 1.5, reportThrough: -1 };
    const [read] = parseTable({ version: 1, nextId: 2, tasks: [task] }).tasks;
    expect(read.pastReports).toEqual([{ seq: 1, text: "a" }, { seq: 2, text: "b" }, { seq: 5, at: 9, after: 0, text: "e", cut: true }, { seq: 6, text: "f" }]);
    expect(read.reportAt).toBeUndefined();
    expect(read.reportAfter).toBeUndefined();
    expect(read.reportThrough).toBeUndefined();
  });

  it("parseTable defaults fields a newer version added and rejects a bad core field", () => {
    const parsed = parseTable({ version: 1, nextId: 2, tasks: [{ id: "s1", sessionKey: "task:s1", parentKey: "dm:o", title: "t", brief: "b", status: "active" }] });
    expect(parsed.tasks[0]).toMatchObject({ resumeNeeded: false, startDelivered: false, pendingInput: [], transitions: [] });
    expect(() => parseTable({ version: 1, nextId: 2, tasks: [{ id: "s1", status: "interrupted" }] })).toThrow();
    expect(() => parseTable({ version: 2, nextId: 1, tasks: [] })).toThrow();
  });

  it("parseTable drops a pause reason beside a question, as transition does (L3)", () => {
    const task = (extra: Record<string, unknown>) => parseTable({ version: 1, nextId: 2, tasks: [{
      id: "s1", sessionKey: "task:s1", parentKey: "dm:o", title: "t", brief: "b", status: "waiting", waitingOn: "owner", pausedBy: { kind: "turns_failing" }, ...extra,
    }] }).tasks[0];
    const asked = task({ askViaMain: { at: 1, text: "Which branch?" } });
    expect(asked.askViaMain).toEqual({ at: 1, text: "Which branch?" });
    expect(asked.pausedBy).toBeUndefined();
    expect(task({}).pausedBy).toEqual({ kind: "turns_failing" });
    // A question that is not one (no text) is dropped first, and the pause stays.
    expect(task({ askViaMain: { at: 1, text: " " } }).pausedBy).toEqual({ kind: "turns_failing" });
  });

  it.each(["cron_wake", "owner_message", "ask", "finish", "cancel"] as const)("%s ends an external wait and takes its background-work mark with it", (event) => {
    const store = new SubsessionStore(path);
    const { id } = store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    store.transition(id, "start");
    const waited = store.transition(id, "wait_external", { patch: (r) => { r.waitingWithBackgroundWork = true; } });
    expect(waited.ok && waited.record.waitingWithBackgroundWork).toBe(true);
    const left = store.transition(id, event);
    expect(left.ok && left.changed).toBe(true);
    expect(left.ok && left.record).not.toHaveProperty("waitingWithBackgroundWork");
  });

  it("parseTable keeps the background-work mark only on an external wait, and only as a plain true", () => {
    const mark = (extra: Record<string, unknown>) => parseTable({ version: 1, nextId: 2, tasks: [{
      id: "s1", sessionKey: "task:s1", parentKey: "dm:o", title: "t", brief: "b", status: "waiting", waitingOn: "external", waitingWithBackgroundWork: true, ...extra,
    }] }).tasks[0].waitingWithBackgroundWork;
    expect(mark({})).toBe(true);
    expect(mark({ waitingOn: "owner" })).toBeUndefined();
    expect(mark({ status: "active", waitingOn: undefined })).toBeUndefined();
    expect(mark({ waitingWithBackgroundWork: "yes" })).toBeUndefined();
  });
});

describe("an old subsessions.json left at the old path", () => {
  const placeholder = { movedToDatabase: "/x/tomo.db", note: "Tomo keeps its sub-session tasks in its database now." };

  it("is never imported nor touched: warned about once per store, and the store works from the database", () => {
    const text = writeLegacy(legacyTable(3));
    const bak = writeLegacy(legacyTable(1), `${path}.bak`);
    const warn = vi.spyOn(log, "warn");
    const store = new SubsessionStore(path);
    expect(store.list()).toEqual([]);
    expect(store.state()).toBe("missing");
    expect(store.create({ parentKey: "dm:owner", title: "a", brief: "b" }).id).toBe("s1");
    store.list();
    const warned = warn.mock.calls.filter(([, msg]) => typeof msg === "string" && msg.includes("old sub-session table file"));
    expect(warned.map(([o]) => (o as { file: string }).file)).toEqual([path, `${path}.bak`]);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(bak);
    expect(filesLike("subsessions.json").sort()).toEqual(["subsessions.json", "subsessions.json.bak"]);
  });

  it("an unreadable file does not keep sub-sessions off either", () => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(path, "{broken");
    const store = new SubsessionStore(path);
    store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    expect(store.state()).toBe("ok");
    expect(readFileSync(path, "utf8")).toBe("{broken");
  });

  it("the placeholder an earlier version left is ignored without a warning", () => {
    writeLegacy(placeholder);
    const warn = vi.spyOn(log, "warn");
    new SubsessionStore(path).create({ parentKey: "dm:owner", title: "a", brief: "b" });
    expect(warn.mock.calls.filter(([, msg]) => typeof msg === "string" && msg.includes("old sub-session table file"))).toEqual([]);
  });

  it("clears an earlier version's rollback mark, so going back to it never puts the exported tasks over newer rows", () => {
    const store = new SubsessionStore(path);
    store.create({ parentKey: "dm:owner", title: "a", brief: "b" });
    const db = sharedTomoDb(join(dir, "data", "tomo.db"));
    db.run("INSERT INTO meta (key, value) VALUES ('legacy_subsessions_exported', '2026-11-01T00:00:00.000Z')");
    writeLegacy(legacyTable(1));
    const again = new SubsessionStore(path);
    expect(again.list().map((t) => t.title)).toEqual(["a"]);
    expect(metaValue(db, "legacy_subsessions_exported")).toBeUndefined();
    again.create({ parentKey: "dm:owner", title: "c", brief: "d" });
    expect(new SubsessionStore(path).list()).toHaveLength(2);
  });

  it("a mark cleared inside a transaction that rolls back is cleared again before the next write", () => {
    new SubsessionStore(path).create({ parentKey: "dm:owner", title: "a", brief: "b" });
    const db = sharedTomoDb(join(dir, "data", "tomo.db"));
    db.run("INSERT INTO meta (key, value) VALUES ('legacy_subsessions_exported', '2026-11-01T00:00:00.000Z')");
    const store = new SubsessionStore(path);
    expect(() => db.transaction(() => { store.list(); throw new Error("rolled back"); })).toThrow("rolled back");
    expect(metaValue(db, "legacy_subsessions_exported")).toBeDefined();
    store.create({ parentKey: "dm:owner", title: "c", brief: "d" });
    expect(metaValue(db, "legacy_subsessions_exported")).toBeUndefined();
  });
});

describe("the web process's read", () => {
  it("reads titles read-only", () => {
    expect(readSubsessionTitles(join(dir, "data", "tomo.db")).size).toBe(0);
    sharedTomoDb(join(dir, "data", "tomo.db"));
    expect(readSubsessionTitles(join(dir, "data", "tomo.db")).size).toBe(0);
    const store = new SubsessionStore(path);
    store.create({ parentKey: "dm:owner", title: "Task 1", brief: "b" });
    store.create({ parentKey: "telegram:-100", title: "Task 2", brief: "b" });
    expect([...readSubsessionTitles(join(dir, "data", "tomo.db"))]).toEqual([["s1", "Task 1"], ["s2", "Task 2"]]);
  });
});
