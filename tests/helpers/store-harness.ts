import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { closeSharedTomoDbs, relaxDurabilityForTests, sharedTomoDb } from "../../src/db/index.js";
import { isFileLockHeldSync } from "../../src/file-lock.js";
import { sdkSessionsDirForWorkspace } from "../../src/runtime-paths.js";
import { fsSeam, Killed, type FaultCode, type Plan, type Point } from "./rewrite-fs-seam.js";
import { deadPid } from "./lock-fixtures.js";

/**
 * The store harness (`docs/store-invariants.md`): the real stores that say
 * what exists and what is scheduled (the session registry and its side files,
 * the cron table and its scheduler, the pending notes) on a real temp
 * directory and a real SQLite database, under the fs seam
 * (`rewrite-fs-seam.ts`) and its SQLite half (`store-db-seam.ts`). A test file
 * mocks `node:fs`, `src/sleep.js` and `src/db/sqlite.js` with them and fakes
 * `Date`.
 *
 * A scenario is a fixture, one operation run as one process (the actor
 * `daemon`, or `cli`), the recovery a real install runs next (a restart, the
 * next tick, a retry), and a checker over what the stores hold. `enumerate`
 * runs it once per point of a dry run (none sampled) with a kill before or
 * after the point, or a fault in it; `interleave` runs another process's
 * whole operation just before each point.
 */

const DEAD_PID = deadPid();
const HOUR = 3_600_000;

/**
 * The harness clock: the real time when the process started, moved by
 * `TOMO_STORE_HARNESS_OFFSET_DAYS` (the far-date run). Fixtures take every
 * time from it, never from a fixed date. Not before the real time: file
 * mtimes are real, and the temp sweep judges age by both.
 */
const OFFSET_DAYS = Number(process.env.TOMO_STORE_HARNESS_OFFSET_DAYS ?? "0");
if (!Number.isFinite(OFFSET_DAYS) || OFFSET_DAYS < 0) throw new Error("TOMO_STORE_HARNESS_OFFSET_DAYS must be a whole number of days, 0 or more");
const BASE = Math.floor((vi.getRealSystemTime() + OFFSET_DAYS * 86_400_000) / 60_000) * 60_000;

/** The time each run starts at: a whole minute, the same for every run of the process. */
export function harnessStart(): number {
  return BASE;
}

/** Move the fake clock forward. */
export function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

export interface StoreWorld {
  root: string;
  home: string;
  workspace: string;
  /** Tomo's sessions directory (`_sessions.json`, transcripts, the ledger). */
  sessionsDir: string;
  /** The SDK's session files (`<id>.jsonl`). */
  sdkDir: string;
  /** `~/.tomo/data`: `tomo.db`, `pauses.json`, `summons.json`, `cron/jobs.json`. */
  dataDir: string;
  dbPath: string;
}

let skeleton: StoreWorld | null = null;

/** A temp home, emptied for each run (one tree per test process: making a fresh one is most of a run's time). The clock is set to the run's start. */
export function makeStoreWorld(): StoreWorld {
  relaxDurabilityForTests();
  closeSharedTomoDbs();
  vi.setSystemTime(BASE);
  if (!skeleton) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-st-")));
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const dataDir = join(root, "data");
    skeleton = {
      root, home, workspace,
      sessionsDir: join(root, "sessions"),
      sdkDir: sdkSessionsDirForWorkspace(workspace, home),
      dataDir,
      dbPath: join(dataDir, "tomo.db"),
    };
    const toRemove = root;
    process.once("exit", () => { rmSync(toRemove, { recursive: true, force: true }); });
  }
  const w = skeleton;
  for (const dir of [w.sessionsDir, w.sdkDir, w.dataDir, w.workspace]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  return w;
}

/** Names in a directory, [] when it is not there. */
export function list(dir: string): string[] {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

/**
 * What the OS does when a process dies, and what the harness cannot do by
 * itself because every actor shares one pid: its database connections close
 * (SQLite rolls back what it did not commit), and a lock it held names a dead
 * owner, so the next process reclaims it at once.
 */
export function bury(w: StoreWorld): void {
  closeSharedTomoDbs();
  for (const dir of [w.sessionsDir, w.dataDir, join(w.dataDir, "cron")]) {
    for (const name of list(dir)) {
      if (!name.endsWith(".lock")) continue;
      for (const owner of list(join(dir, name))) {
        if (!owner.startsWith("owner.")) continue;
        writeFileSync(join(dir, name, owner), `${JSON.stringify({ pid: DEAD_PID, ts: Date.now() - HOUR, host: hostname() })}\n`);
      }
    }
  }
}


// ---------------------------------------------------------------------------
// Runs

export type Injection =
  | { kind: "kill"; when: "before" | "after" }
  | { kind: "fault"; code: FaultCode; torn?: boolean };

export const KILL_BEFORE: Injection = { kind: "kill", when: "before" };
export const KILL_AFTER: Injection = { kind: "kill", when: "after" };
export const ENOSPC: Injection = { kind: "fault", code: "ENOSPC" };
export const ENOSPC_TORN: Injection = { kind: "fault", code: "ENOSPC", torn: true };
export const EIO: Injection = { kind: "fault", code: "EIO" };
export const EACCES: Injection = { kind: "fault", code: "EACCES" };
export const SQLITE_BUSY: Injection = { kind: "fault", code: "SQLITE_BUSY" };
export const SQLITE_IOERR: Injection = { kind: "fault", code: "SQLITE_IOERR" };
export const SQLITE_FULL: Injection = { kind: "fault", code: "SQLITE_FULL" };

/** What the operation did, as the checker sees it. */
export interface OpOutcome {
  /** Returned (resolved) without a throw. */
  ok: boolean;
  /** The actor died (a planned kill fired). */
  killed: boolean;
  /** What it threw, when it did and was not killed. */
  error: unknown;
  result: unknown;
  /** A plan was given (false: a dry run, which records the reference state). */
  planned: boolean;
  /** Where the plan fired, if it did. */
  fired: { plan: Plan; point: Point } | null;
  /** The actor's points. */
  points: Point[];
}

/** The planned fault fired on a read of a file of this role (the store could not read it). */
export function readFailed(out: OpOutcome, ...roles: string[]): boolean {
  const f = out.fired;
  return f !== null && f.plan.kind === "fault" && !f.point.write && roles.includes(f.point.role);
}

/**
 * A file of `role` was replaced after a read of its content failed, before a
 * later read of it: written from what was not read. A write after a later
 * read is the store reading again, not a violation. Only `readFile` counts:
 * a `stat` of the same file is also how an atomic write takes the mode to
 * keep, and a failure there changes nothing that is written.
 */
export function wroteAfterFailedRead(out: OpOutcome, role: string): boolean {
  if (!readFailed(out, role) || out.fired!.point.op !== "readFile") return false;
  const at = out.fired!.point.index;
  const isRead = (p: Point) => p.role === role && p.op === "readFile";
  for (const p of out.points.filter((q) => q.index > at)) {
    if (isRead(p)) return false;
    if (p.role === role && (p.op === "rename" || p.op === "writeFile")) return true;
  }
  return false;
}

export interface Scenario<C> {
  name: string;
  /** The process the operation runs as. */
  actor?: string;
  /** The fixture, with no actor (no points). */
  setup(w: StoreWorld): C;
  /** The operation, as the actor. */
  op(c: C, w: StoreWorld): unknown;
  /** What a real install runs next, with no actor; the actor was buried first if it died. */
  recover(c: C, w: StoreWorld, out: OpOutcome): void | Promise<void>;
  /** Violations, by stable code. */
  check(c: C, w: StoreWorld, out: OpOutcome): string[];
}

export interface RunResult {
  violations: string[];
  points: Point[];
  fired: { plan: Plan; point: Point } | null;
  out: OpOutcome;
}

export interface RunOptions<C = unknown> {
  plan?: Plan;
  /** Before the operation, with the seam reset: place other actors' work (`seam.at`). */
  place?: (w: StoreWorld, c: C) => void;
  /** Right after the operation (before a dead actor is buried): work placed past its last point. */
  afterOp?: (w: StoreWorld, c: C) => void;
}

/** Let the operation's detached promises (an owner report started with `void`) settle while it is still the current actor. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export async function runScenario<C>(s: Scenario<C>, opts: RunOptions<C> = {}): Promise<RunResult> {
  const seam = fsSeam();
  seam.reset();
  const w = makeStoreWorld();
  const c = s.setup(w);
  seam.sleepHook = (ms) => advance(ms);
  const actor = s.actor ?? "daemon";
  if (opts.plan) seam.plan(opts.plan);
  opts.place?.(w, c);
  const out: OpOutcome = { ok: false, killed: false, error: undefined, result: undefined, planned: opts.plan !== undefined || opts.place !== undefined, fired: null, points: [] };
  // Current for the whole operation, its awaits included: nothing else runs meanwhile but what `seam.at` placed, which switches and restores.
  seam.current = actor;
  try {
    out.result = await s.op(c, w);
    out.ok = true;
  } catch (err) {
    if (!(err instanceof Killed)) out.error = err;
  }
  await settle();
  seam.current = null;
  opts.afterOp?.(w, c);
  out.killed = seam.isDead(actor);
  if (out.killed) { out.ok = false; out.error = undefined; }
  const points = seam.points.filter((p) => p.actor === actor);
  const fired = seam.fired;
  out.fired = fired;
  out.points = points;
  if (out.killed) bury(w);
  // Recovery and checks see the disk as it is: no actor, no plan.
  const sleepHook = seam.sleepHook;
  seam.reset();
  seam.sleepHook = sleepHook;
  await s.recover(c, w, out);
  const violations = s.check(c, w, out);
  return { violations, points, fired, out };
}

/** Violations by code, each with the labels of the runs that showed it. */
export type Tally = Map<string, string[]>;

function addTo(t: Tally, codes: string[], where: string): void {
  for (const code of codes.length === 0 ? ["none"] : codes) {
    const list = t.get(code) ?? [];
    list.push(where);
    t.set(code, list);
  }
}

export type PointFilter = (p: Point) => boolean;

/** The points a kill or a fault is planned at by default: those that change the disk. */
export const writePoints: PointFilter = (p) => p.write;
/** Reads, for an I/O error (the transaction's `BEGIN` is a point of its own, for `SQLITE_BUSY`). */
export const readPoints: PointFilter = (p) => !p.write && p.op !== "sleep" && p.op !== "turn" && p.op !== "sql.rollback" && p.op !== "sql.savepoint";
export const beginPoints: PointFilter = (p) => p.op === "sql.begin";
/** SQLite statements that write (a SQLite fault code only ever comes from one). */
export const sqlWritePoints: PointFilter = (p) => p.write && p.op.startsWith("sql.");
/** SQLite reads, and the open. */
export const sqlReadPoints: PointFilter = (p) => p.op === "sql.select" || p.op === "sql.open";
/** Writes, and the turn's start and end (a kill there is a turn that never ran, or one cut short). */
export const killPoints: PointFilter = (p) => p.write || p.op === "turn";
/** File-system writes only (an errno never comes from a SQLite statement). */
export const fsWritePoints: PointFilter = (p) => p.write && !p.op.startsWith("sql.");
/** File-system reads only. */
export const fsReadPoints: PointFilter = (p) => readPoints(p) && !p.op.startsWith("sql.");

/**
 * A dry run, then one run per point the filter keeps, with the injection
 * there. Every point, none sampled. A run that fires at another point than the
 * dry run reached there is a violation of its own (`nondeterministic:<i>`).
 */
export async function enumerate<C>(s: Scenario<C>, inj: Injection, filter: PointFilter = inj.kind === "kill" ? killPoints : inj.code.startsWith("SQLITE") ? sqlWritePoints : fsWritePoints): Promise<{ tally: Tally; runs: number; dry: RunResult }> {
  const dry = await runScenario(s);
  const actor = s.actor ?? "daemon";
  const tally: Tally = new Map();
  let runs = 0;
  for (const p of dry.points.filter(filter)) {
    const plan: Plan = inj.kind === "kill"
      ? { kind: "kill", actor, index: p.index, when: inj.when }
      : { kind: "fault", actor, index: p.index, code: inj.code, ...(inj.torn ? { torn: true } : {}) };
    const res = await runScenario(s, { plan });
    const codes = [...res.violations];
    if (res.fired?.point.label !== p.label) codes.push(`nondeterministic:${p.index}`);
    addTo(tally, codes, `${p.index} ${p.label}`);
    runs++;
  }
  return { tally, runs, dry };
}

/**
 * Another process's whole operation placed just before each point of the
 * operation (every point, none sampled), deferred while the operation holds
 * one of `locks` or a database transaction: it would wait there, so the
 * lock's own exclusion is assumed, not tested (docs: fidelity).
 */
export async function interleave<C>(
  s: Scenario<C>,
  other: { actor: string; run: (c: C, w: StoreWorld) => void },
  locks: (w: StoreWorld) => string[],
): Promise<{ tally: Tally; runs: number }> {
  const dry = await runScenario(s);
  const actor = s.actor ?? "daemon";
  const tally: Tally = new Map();
  const seam = fsSeam();
  let runs = 0;
  for (const p of dry.points) {
    let placedAt = "";
    const runOther = (c: C, w: StoreWorld) => seam.as(other.actor, () => {
      try { other.run(c, w); } catch (err) { if (err instanceof Killed) throw err; }
    });
    const res = await runScenario(s, {
      afterOp: (w, c) => { if (!placedAt) { placedAt = "end"; runOther(c, w); } },
      place: (w, c) => {
        const placeAt = (index: number): void => {
          seam.at(actor, index, () => {
            // On disk too: between its release's bookkeeping and the lock dir's removal the daemon no longer holds it in memory.
            const held = locks(w).some((l) => isFileLockHeldSync(l) || seam.real.existsSync(l)) || inTransaction(w);
            if (held) { placeAt(index + 1); return; }
            placedAt = String(index);
            runOther(c, w);
          });
        };
        placeAt(p.index);
      },
    });
    // Labelled by where the other process actually ran: a placement deferred out of a lock or a transaction lands later.
    const at = placedAt === "end" || placedAt === "" ? "end" : `${placedAt} ${dry.points[Number(placedAt)]?.label ?? "?"}`;
    addTo(tally, res.violations, at);
    runs++;
  }
  return { tally, runs };
}

/** Is the operation inside a write transaction on the shared connection? Asked with no actor (no point). */
function inTransaction(w: StoreWorld): boolean {
  if (!fsSeam().real.existsSync(w.dbPath)) return false;
  return fsSeam().as(null, () => sharedTomoDb(w.dbPath).inWriteTransaction());
}

/** Each code but `none`, with the labels of its runs (the point's index dropped, so an unrelated extra call does not move a pin). */
export function codesOf(t: Tally): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [code, where] of t) {
    if (code === "none") continue;
    out[code] = [...new Set(where.map((w) => w.replace(/^\d+ /, "")))].sort();
  }
  return out;
}

export function describeTally(t: Tally, max = 3): string {
  return [...t].map(([code, where]) => `${code}: ${where.length} run(s), e.g. ${where.slice(0, max).join(" | ")}`).join("\n");
}

/** Label for an assertion that pins today's behaviour of a finding: a fix flips it, then update the doc and the pin. */
export function pinnedStore(id: string): string {
  return `pinned finding ${id} (docs/store-invariants.md): if this now fails because the finding was fixed, update the doc and flip the pin`;
}

/** A code a run may show, and why: the finding it belongs to, and where it shows (labels exactly, or a test each label passes). */
export interface Allowed {
  id: string;
  at: string[] | ((label: string) => boolean);
}

/**
 * The tally shows exactly the codes in `allowed`, each at exactly its runs.
 * Any other code is a broken invariant; an allowed code that is gone, or at
 * other runs, means the code changed: the doc and this pin change with it.
 */
export function expectStoreCodes(t: Tally, allowed: Record<string, Allowed> = {}): void {
  const got = codesOf(t);
  expect(Object.keys(got).sort(), `codes other than the pinned ones:\n${describeTally(t)}`).toEqual(Object.keys(allowed).sort());
  for (const [code, a] of Object.entries(allowed)) {
    if (typeof a.at === "function") {
      const test = a.at;
      expect(got[code]!.filter((l) => !test(l)), `${code}: ${pinnedStore(a.id)}`).toEqual([]);
    } else {
      expect(got[code], `${code}: ${pinnedStore(a.id)}`).toEqual([...a.at].sort());
    }
  }
}

/** A file's mtime, for a check that something was or was not rewritten. */
export function mtimeOf(path: string): number | null {
  try { return statSync(path).mtimeMs; } catch { return null; }
}
