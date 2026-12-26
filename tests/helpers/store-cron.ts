import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Agent } from "../../src/agent.js";
import { CronScheduler } from "../../src/cron/scheduler.js";
import { CRON_IMPORTED_KEY, CronStore, importLegacyCronJobs, legacyCronJobsPath } from "../../src/cron/store.js";
import type { CronJob } from "../../src/cron/types.js";
import { sharedTomoDb } from "../../src/db/index.js";
import { digestOf, isPlaceholder, metaValue } from "../../src/db/legacy.js";
import { SessionStore } from "../../src/sessions/store.js";
import { dmSessionKeyForIdentity } from "../../src/sessions/keys.js";
import { fsSeam } from "./rewrite-fs-seam.js";
import { advance, bury, type OpOutcome, type Scenario, type StoreWorld } from "./store-harness.js";
import { checkCron, checkImport, checkTable, type CronRun } from "./store-checker.js";

/**
 * The cron scenarios (`docs/store-invariants.md`): each store mutation as one
 * transaction, the scheduler over a stretch of time with a kill or a fault
 * anywhere in its first tick and a restart after it, another process editing
 * the jobs meanwhile, and the import of the old jobs file at start.
 */

const OWNER = dmSessionKeyForIdentity("alex");
const MIN = 60_000;
const HOUR = 60 * MIN;

/** A store with no actor: what a check reads. */
function quietStore(w: StoreWorld): CronStore {
  return new CronStore(w.dbPath);
}

function quiet<T>(fn: () => T): T {
  return fsSeam().as(null, fn);
}

/** Jobs by name. */
export function jobsByName(w: StoreWorld): Map<string, CronJob> {
  return quiet(() => new Map(quietStore(w).list().map((j) => [j.name, j])));
}

/**
 * At start (the placeholder written over the absent jobs file, as the daemon
 * does), four jobs: `hourly` (every hour) and `reminder` (a one-shot) due a
 * second ago, `daily` (9:00) and `later` (a one-shot tomorrow) not due.
 */
export function cronFixture(w: StoreWorld): CronStore {
  importLegacyCronJobs(w.dbPath);
  const store = quietStore(w);
  const now = Date.now();
  store.add({ name: "hourly", schedule: { kind: "every", everyMs: HOUR }, message: "check the garden", sessionKey: OWNER });
  store.add({ name: "reminder", schedule: { kind: "at", at: new Date(now + 10 * MIN).toISOString() }, message: "water the roses", sessionKey: OWNER });
  store.add({ name: "daily", schedule: { kind: "cron", expr: "0 9 * * *" }, message: "morning brief", sessionKey: OWNER });
  store.add({ name: "later", schedule: { kind: "at", at: new Date(now + 24 * HOUR).toISOString() }, message: "call Bea", sessionKey: OWNER });
  const db = sharedTomoDb(w.dbPath);
  db.transaction(() => {
    for (const r of db.all<{ id: string; job: string }>("SELECT id, job FROM cron_jobs")) {
      const job = JSON.parse(r.job) as CronJob;
      if (job.name === "hourly" || job.name === "reminder") {
        job.nextRunAt = now - 1_000;
        db.run("UPDATE cron_jobs SET job = ? WHERE id = ?", JSON.stringify(job), r.id);
      }
    }
  });
  return store;
}

/** The jobs as a checker compares them: by name, without the random ids, run tokens as what they say. */
function canonicalJobs(w: StoreWorld): string {
  const jobs = [...jobsByName(w).values()].map((j) => {
    const { lastRunId, lastCompletedRunId, ...rest } = j;
    delete (rest as Partial<typeof rest>).id;
    return { ...rest, token: lastRunId == null ? "none" : lastCompletedRunId === lastRunId ? "acked" : "open" };
  });
  return JSON.stringify(jobs.sort((a, b) => (a.name < b.name ? -1 : 1)));
}

function canonicalNotes(w: StoreWorld): string {
  return quiet(() => JSON.stringify(sharedTomoDb(w.dbPath).all("SELECT session_key, position, note FROM pending_notes ORDER BY session_key, position")));
}

// ---------------------------------------------------------------------------
// One transaction

interface TableCtx {
  store: CronStore;
  ids: Map<string, string>;
  before: string;
  notes?: SessionStore;
}

const tableRefs = new Map<string, string>();

/** One store mutation: a kill anywhere leaves the rows as they were or as the whole operation leaves them. */
function tableScenario(name: string, op: (c: TableCtx) => unknown, opts: { notes?: boolean; prepare?: (c: TableCtx) => void } = {}): Scenario<TableCtx> {
  const snapshot = (w: StoreWorld) => (opts.notes ? canonicalNotes(w) : canonicalJobs(w));
  return {
    name,
    setup(w) {
      const store = cronFixture(w);
      const ids = new Map(store.list().map((j) => [j.name, j.id]));
      let notes: SessionStore | undefined;
      if (opts.notes) {
        notes = new SessionStore(w.sessionsDir, 20, w.sdkDir, { dbPath: w.dbPath, dbMaintenance: true });
        notes.setPendingNotes(OWNER, ["first", "second"]);
        notes.setPendingNotes("telegram:-100", ["group note"]);
      }
      const c: TableCtx = { store, ids, before: "", ...(notes ? { notes } : {}) };
      opts.prepare?.(c);
      c.before = snapshot(w);
      return c;
    },
    op: (c) => op(c),
    recover() {},
    check(c, w, out) {
      const after = snapshot(w);
      if (!out.planned) tableRefs.set(name, after);
      const expected = tableRefs.get(name);
      if (expected === undefined) throw new Error(`${name}: run it once without a plan first`);
      return checkTable({ before: c.before, expected, after, out: { ok: out.ok, killed: out.killed, threw: out.error !== undefined } });
    },
  };
}

const id = (c: TableCtx, name: string) => c.ids.get(name)!;

export const TABLE_SCENARIOS = {
  add: tableScenario("add", (c) => c.store.add({ name: "new", schedule: { kind: "every", everyMs: HOUR }, message: "new job", sessionKey: OWNER })),
  update: tableScenario("update", (c) => c.store.update(id(c, "daily"), { message: "evening brief", schedule: { kind: "cron", expr: "0 18 * * *" } })),
  disable: tableScenario("disable", (c) => c.store.setEnabled(id(c, "hourly"), false)),
  remove: tableScenario("remove", (c) => c.store.remove(id(c, "later"))),
  markStarted: tableScenario("markStarted", (c) => c.store.markStarted(id(c, "hourly"), Date.now())),
  markRun: tableScenario("markRun", (c) => c.store.markRun(id(c, "reminder"), "ok"), { prepare: (c) => { c.store.markStarted(id(c, "reminder")); } }),
  markRunRecurring: tableScenario("markRun recurring", (c) => c.store.markRun(id(c, "hourly"), "ok"), { prepare: (c) => { c.store.markStarted(id(c, "hourly")); } }),
  recoverInterrupted: tableScenario("recoverInterrupted", (c) => c.store.recoverInterrupted(), {
    prepare: (c) => { c.store.markStarted(id(c, "hourly")); c.store.markStarted(id(c, "reminder")); },
  }),
  skipStaleRuns: tableScenario("skipStaleRuns", (c) => c.store.skipStaleRuns(new Set(), Date.now() + 5 * HOUR)),
  rewriteSessionKey: tableScenario("rewriteSessionKey", (c) => c.store.rewriteSessionKey(OWNER, dmSessionKeyForIdentity("bob"))),
  setPendingNotes: tableScenario("setPendingNotes", (c) => c.notes!.setPendingNotes(OWNER, ["first", "second", "third"]), { notes: true }),
};

// ---------------------------------------------------------------------------
// The scheduler over time

export interface SchedCtx {
  w: StoreWorld;
  store: CronStore;
  scheduler: CronScheduler;
  runs: CronRun[];
  seq: { n: number };
  told: Set<string>;
  toldCount: Map<string, number>;
  reports: string[];
  ids: Map<string, string>;
  dueAtStart: string[];
  removed: Map<string, number>;
  disabled: Map<string, number>;
  rescheduled: Map<string, number>;
  interrupted: Map<string, number | null>;
  start: number;
}

/**
 * The agent the scheduler fires into. A turn's start and end are points of
 * their own (`turn:agent`, `turn:agent-done`): a kill before the start is a
 * turn that never ran, one between them a turn cut short.
 */
function fakeAgent(c: SchedCtx): Agent {
  const seam = fsSeam();
  return {
    handleCronMessage: async (_message: string, _key: string, opts: { jobId?: string }) => {
      const jobId = opts.jobId!;
      const slot = quiet(() => quietStore(c.w).get(jobId)?.nextRunAt ?? null);
      const run: CronRun = { jobId, slot, completed: false, seq: 0 };
      seam.call("turn", "agent", () => { run.seq = ++c.seq.n; c.runs.push(run); });
      await Promise.resolve();
      seam.call("turn", "agent-done", () => { run.completed = true; });
      return true;
    },
    notifyOwner: async (text: string) => {
      seam.call("turn", "owner", () => { c.reports.push(text); });
      for (const jobId of c.ids.values()) {
        if (!text.includes(jobId)) continue;
        c.told.add(jobId);
        c.toldCount.set(jobId, (c.toldCount.get(jobId) ?? 0) + 1);
      }
      return true;
    },
  } as unknown as Agent;
}

async function tick(s: CronScheduler): Promise<void> {
  await (s as unknown as { tick(): Promise<void> }).tick();
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function newScheduler(c: SchedCtx): CronScheduler {
  return new CronScheduler(fakeAgent(c), c.store);
}

interface SchedulerOpts {
  name: string;
  /** How long the daemon is down after a kill (or before the next tick when it lives). */
  downMs?: number;
  /** A daemon died during the hourly job's and the reminder's turns before this start: recovery has their open run tokens to settle. */
  afterCrash?: boolean;
}

const POLL = 30_000;

/**
 * The daemon's first tick after a start (recovery, the staleness pass, the
 * owner report, the due-scan, the dispatches and their outcomes), with the
 * two due jobs. Then what follows: buried and restarted after `downMs` if it
 * died, ten minutes of ticks, a later restart and its tick.
 */
function schedulerScenario(opts: SchedulerOpts): Scenario<SchedCtx> {
  const downMs = opts.downMs ?? 2 * MIN;
  return {
    name: opts.name,
    setup(w) {
      const store = cronFixture(w);
      const ids = new Map(store.list().map((j) => [j.name, j.id]));
      const running = [ids.get("hourly")!, ids.get("reminder")!];
      const interrupted = new Map<string, number | null>();
      if (opts.afterCrash) {
        for (const jid of running) {
          interrupted.set(jid, store.get(jid)!.nextRunAt);
          store.markStarted(jid, Date.now());
        }
      }
      const c: SchedCtx = {
        w, store, scheduler: null as unknown as CronScheduler, runs: [], seq: { n: 0 }, told: new Set(), toldCount: new Map(), reports: [], ids,
        dueAtStart: opts.afterCrash ? [] : running, removed: new Map(), disabled: new Map(), rescheduled: new Map(), interrupted, start: Date.now(),
      };
      c.scheduler = newScheduler(c);
      return c;
    },
    op: (c) => tick(c.scheduler),
    async recover(c, w, out: OpOutcome) {
      if (out.killed) {
        bury(w);
        c.store = quietStore(w);
        c.scheduler = newScheduler(c);
      }
      advance(downMs);
      for (let t = 0; t < 20; t++) { await tick(c.scheduler); advance(POLL); }
      c.scheduler = newScheduler(c);
      await tick(c.scheduler);
    },
    check(c, w, out) {
      return checkCron({
        killed: out.killed,
        dueAtStart: c.dueAtStart,
        runs: c.runs,
        after: quiet(() => quietStore(w).list()),
        removed: c.removed,
        disabled: c.disabled,
        rescheduled: c.rescheduled,
        names: new Map([...c.ids].map(([name, jid]) => [jid, name])),
        told: c.told,
        toldCount: c.toldCount,
        oneShots: new Set([c.ids.get("reminder")!, c.ids.get("later")!]),
        interrupted: c.interrupted,
        now: Date.now(),
      });
    },
  };
}

export const SCHEDULER = schedulerScenario({ name: "scheduler" });
/** Down three hours after a kill: past the hourly job's window (30 min) and the one-shot's (2 h). */
export const SCHEDULER_DOWNTIME = schedulerScenario({ name: "scheduler, long downtime", downMs: 3 * HOUR });
/** The first tick after a crash mid-run: its recovery settles two open run tokens, under every kill and fault. */
export const SCHEDULER_AFTER_CRASH = schedulerScenario({ name: "scheduler after a crash", afterCrash: true });

/** Another process's change to the jobs, recorded for the checker. */
export interface CronEdit {
  actor: string;
  run: (c: SchedCtx, w: StoreWorld) => void;
}

export const CLI_REMOVE_REMINDER: CronEdit = {
  actor: "cli",
  run: (c, w) => { const jid = c.ids.get("reminder")!; if (new CronStore(w.dbPath).remove(jid) === true) c.removed.set(jid, ++c.seq.n); },
};

export const CLI_DISABLE_HOURLY: CronEdit = {
  actor: "cli",
  run: (c, w) => {
    const jid = c.ids.get("hourly")!;
    const r = new CronStore(w.dbPath).setEnabled(jid, false);
    if (r && typeof r === "object" && !r.enabled) c.disabled.set(jid, ++c.seq.n);
  },
};

export const CLI_EDIT_HOURLY: CronEdit = {
  actor: "cli",
  run: (c, w) => {
    const jid = c.ids.get("hourly")!;
    const r = new CronStore(w.dbPath).update(jid, { message: "check the pond", schedule: { kind: "every", everyMs: 2 * HOUR } });
    if (r && typeof r === "object") c.rescheduled.set(jid, ++c.seq.n);
  },
};

// ---------------------------------------------------------------------------
// The old jobs file, imported at start

interface ImportCtx { undigested: boolean }

/** The table holds the old file's jobs while the old file is still at its path, and its digest is not recorded: every store call refuses. */
function undigested(w: StoreWorld): boolean {
  let raw: string;
  try { raw = readFileSync(legacyCronJobsPath(w.dbPath), "utf-8"); } catch { return false; }
  try { if (isPlaceholder(JSON.parse(raw), ["jobs"])) return false; } catch { return false; }
  return quiet(() => {
    const db = sharedTomoDb(w.dbPath);
    const inTable = Number(db.get<{ n: number }>("SELECT count(*) AS n FROM cron_jobs")?.n ?? 0) > 0;
    return inTable && metaValue(db, CRON_IMPORTED_KEY) !== digestOf(raw);
  });
}

const LEGACY_JOBS = [
  { id: "aaaa0001", name: "legacy hourly", enabled: true, schedule: { kind: "every", everyMs: HOUR }, message: "m1", sessionKey: OWNER, deleteAfterRun: false, createdAt: 1, nextRunAt: null, lastRunAt: null, lastStatus: null },
  { id: "aaaa0002", name: "legacy once", enabled: true, schedule: { kind: "at", at: "2001-01-01T00:00:00.000Z" }, message: "m2", sessionKey: OWNER, deleteAfterRun: true, createdAt: 1, nextRunAt: null, lastRunAt: null, lastStatus: null },
];

/** A pre-SQLite `jobs.json` met at start: imported in one transaction, its digest recorded, a copy set aside, then the placeholder. */
export const LEGACY_IMPORT: Scenario<ImportCtx> = {
  name: "legacy import",
  setup(w) {
    const path = legacyCronJobsPath(w.dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, jobs: LEGACY_JOBS }, null, 2));
    // The database exists already (a daemon from before ran other stores on it).
    quiet(() => sharedTomoDb(w.dbPath));
    return { undigested: false };
  },
  op: (_c, w) => importLegacyCronJobs(w.dbPath),
  // What the operation left is judged first (a later start would hide it), then the next start imports again, whatever this one did.
  recover(c, w) {
    c.undigested = undigested(w);
    importLegacyCronJobs(w.dbPath);
  },
  check(c, w) {
    let listed: string[] | "refused";
    try { listed = quiet(() => quietStore(w).list()).map((j) => j.id); } catch { listed = "refused"; }
    return checkImport({ listed, expectedIds: LEGACY_JOBS.map((j) => j.id), undigested: c.undigested });
  },
};
