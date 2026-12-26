import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, vi } from "vitest";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { compactSessionChecked } from "../../src/lcm/chain-check.js";
import { archiveEvents, compactSession, getCompactTriggerPath } from "../../src/lcm/compact.js";
import { pruneTools } from "../../src/lcm/prune-tools.js";
import { relinkCompactOrphans } from "../../src/lcm/relink.js";
import { capStaleUsageInFile } from "../../src/lcm/stale-usage.js";
import { sweepStaleStagingFiles, type SdkEvent } from "../../src/lcm/transcript-io.js";
import { localDateTag, resolveBlockRange } from "../../src/lcm/blocks.js";
import { repairSdkSessionForResume } from "../../src/sessions/repair.js";
import { forceCompactSession } from "../../src/lcm/force-compact.js";
import { getSdkSessionPath } from "../../src/sessions/index.js";
import { compactionArchivePath } from "../../src/sessions/transcript-names.js";
import { sweepStaleTempFiles } from "../../src/fs-utils.js";
import { sdkSessionsDirForWorkspace } from "../../src/runtime-paths.js";
import { archiveLockPath } from "../../src/sessions/archive-lock.js";
import { isFileLockHeldSync } from "../../src/file-lock.js";
import { checkRewrite, type RewriteFacts, type RewriteMode } from "./rewrite-checker.js";
import { fsSeam, Killed, type FaultCode, type Plan, type Point } from "./rewrite-fs-seam.js";
import { deadPid } from "./lock-fixtures.js";

/**
 * The transcript-rewrite harness (`docs/transcript-rewrite-invariants.md`):
 * the real rewriters of `src/lcm/` and `src/sessions/` on a real temp
 * directory, with the SDK's real loader, under the fs seam
 * (`rewrite-fs-seam.ts`). A test file mocks `node:fs` and `src/sleep.js`
 * with the seam and fakes `Date`.
 *
 * Actors: `cli` runs the operation (a `tomo lcm` process, so the daemon and
 * its live session outlive its death); `sdk` is the CLI child of the daemon
 * appending to the session file; `cli2` is a second rewriter. A run is one
 * operation under one plan (a kill or a fault at one point, or actions
 * placed before points), then the recovery a real install runs next (the
 * resume's relink and repair, the sweeps an hour later, a rerun of the same
 * operation), then the checker over what is on disk.
 */

export const SUMMARY = "Day one: the owner asked about the garden, Tomo read the notes file and answered, then looked at a photo of the roses. "
  + "Nothing was left open at the end of the day.";
const DEAD_PID = deadPid();

export interface World {
  root: string;
  home: string;
  workspace: string;
  projectsDir: string;
  sdkDir: string;
  sessionsDir: string;
  sid: string;
  sessionPath: string;
  archivePath: string;
  triggerPath: string;
  /** Local date tags of the fixture days: day 0 is before the range a daily rollup of day 1 takes. */
  day0: string;
  day1: string;
  day2: string;
}

let worldN = 0;

/** One directory tree per test process, emptied between runs: making and removing a fresh tree each run is most of a run's time. */
let skeleton: { root: string; home: string; workspace: string; sdkDir: string; sessionsDir: string; projectsDir: string } | null = null;

function emptyDir(dir: string, keep?: string): void {
  for (const name of safeList(dir)) if (name !== keep) rmSync(join(dir, name), { recursive: true, force: true });
}

/** A temp home with a workspace, its SDK project dir and Tomo's sessions dir (empty); the clock set to now. */
export function makeWorld(): World {
  // The real time, not the fake clock's: file mtimes are real, and a sweep or a lock judges age by both.
  const now = vi.getRealSystemTime();
  vi.setSystemTime(now);
  if (!skeleton) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-rw-")));
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const sdkDir = sdkSessionsDirForWorkspace(workspace, home);
    mkdirSync(sdkDir, { recursive: true });
    const sessionsDir = join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    skeleton = { root, home, workspace, sdkDir, sessionsDir, projectsDir: join(home, ".claude", "projects") };
    const { root: toRemove } = skeleton;
    process.once("exit", () => { rmSync(toRemove, { recursive: true, force: true }); });
  }
  const { root, home, workspace, sdkDir, sessionsDir, projectsDir } = skeleton;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  worldN++;
  const sid = `${String(worldN % 1e8).padStart(8, "0")}-0000-4000-8000-${String(Date.now() % 1e12).padStart(12, "0")}`;
  return {
    root, home, workspace, projectsDir, sdkDir, sessionsDir, sid,
    sessionPath: getSdkSessionPath(sid, sdkDir),
    archivePath: compactionArchivePath(sessionsDir, sid),
    triggerPath: getCompactTriggerPath(sid, sdkDir),
    day0: localDateTag(new Date(now - 5 * 86_400_000)),
    day1: localDateTag(new Date(now - 3 * 86_400_000)),
    day2: localDateTag(new Date(now - 86_400_000)),
  };
}

/** Empty the world for the next run (the tree itself is removed when the process exits). */
export function disposeWorld(w: World): void {
  emptyDir(w.sdkDir);
  emptyDir(w.sessionsDir);
  emptyDir(w.workspace);
  emptyDir(w.projectsDir, basename(w.sdkDir));
  emptyDir(join(w.home, ".claude"), "projects");
}

// ---------------------------------------------------------------------------
// The session fixture

export interface FixtureOpts {
  /** A summary at the head whose `compactedTail` names a record gone from the file, and one record parented on it (relink). */
  orphan?: boolean;
  /** An assistant record with an empty text block (repair). */
  emptyText?: boolean;
}

export interface Fixture {
  text: string;
  /** Every record of day 1 a daily rollup takes out (conversation and metadata between). */
  day1: string[];
}

const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00`).toISOString();

/**
 * One session as the SDK writes it, with what each rewriter must carry: day 0
 * (two records before any range a test compacts), day 1
 * (a tool round with a bulky result, an image, a tomo-event envelope, an
 * attachment and an unparseable line between them), day 2 (the fresh tail,
 * with a high usage reading, another unparseable line, bookkeeping records
 * with no uuid).
 */
export function sessionFixture(w: World, opts: FixtureOpts = {}): Fixture {
  const lines: string[] = [];
  const day1: string[] = [];
  let parent: string | null = null;
  let n = 0;
  const base = { isSidechain: false, sessionId: w.sid, cwd: w.workspace, version: "2.1.94", userType: "external", entrypoint: "cli", gitBranch: "HEAD" };
  const rec = (day: string, hhmm: string, fields: Record<string, unknown>, chain = true): string => {
    const uuid = `${day === w.day0 ? "d0" : day === w.day1 ? "d1" : "d2"}-${String(n++).padStart(2, "0")}-0000-0000-000000000000`;
    lines.push(JSON.stringify({ ...base, parentUuid: parent, uuid, timestamp: at(day, hhmm), ...fields }));
    if (day === w.day1) day1.push(uuid);
    if (chain) parent = uuid;
    return uuid;
  };
  const raw = (text: string) => { lines.push(text); };
  const user = (content: unknown, extra: Record<string, unknown> = {}) => ({ type: "user", message: { role: "user", content }, ...extra });
  const assistant = (content: unknown, extra: Record<string, unknown> = {}, id?: string) =>
    ({ type: "assistant", message: { role: "assistant", content, ...(id ? { id } : {}), model: "claude-test", usage: { input_tokens: 10, output_tokens: 5 } }, ...extra });

  if (opts.orphan) {
    lines.push(JSON.stringify({
      ...base, parentUuid: null, uuid: "s0-00-0000-0000-000000000000", timestamp: at(w.day1, "08:00"), type: "user",
      isCompactSummary: true, blockTag: "daily 2000-01-01", compactedTail: ["gone-0000-0000-0000-000000000000"],
      message: { role: "user", content: "[Summary of 3 events]\nAn older day." },
    }));
    parent = "s0-00-0000-0000-000000000000";
  }
  rec(w.day0, "18:00", user([{ type: "text", text: "Remind me to water the roses" }]));
  rec(w.day0, "18:01", assistant([{ type: "text", text: "I will." }]));
  rec(w.day1, "09:00", user([{ type: "text", text: "How are the roses doing?" }]));
  rec(w.day1, "09:01", assistant([{ type: "text", text: "Let me look at the garden notes." }]));
  rec(w.day1, "09:01", { type: "attachment", attachment: { type: "todo_reminder", content: [] } }, false);
  rec(w.day1, "09:02", user([{ type: "text", text: "<tomo-event kind=\"cron\">water check</tomo-event>" }], { origin: { kind: "tomo-event" }, promptId: "p-1" }));
  rec(w.day1, "09:03", assistant([{ type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "/notes/garden.md" } }], {}, "msg-1"));
  rec(w.day1, "09:04", user([{ type: "tool_result", tool_use_id: "tu-1", content: "notes ".repeat(400) }], { toolUseResult: { type: "text", file: { filePath: "/notes/garden.md" } } }));
  raw("{\"type\":\"assistant\",\"uuid\":\"half-writ");
  rec(w.day1, "09:05", assistant([{ type: "text", text: "The notes say they were watered on Monday." }]));
  rec(w.day1, "09:06", user([{ type: "text", text: "Here is a photo" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR".repeat(300) } }]));
  rec(w.day1, "09:07", assistant(opts.emptyText ? [{ type: "text", text: "" }] : [{ type: "text", text: "They look healthy." }]));
  lines.push(JSON.stringify({ type: "queue-operation", operation: "dequeue", timestamp: at(w.day1, "09:08"), sessionId: w.sid }));

  rec(w.day2, "10:00", user([{ type: "text", text: "Good morning" }], { promptId: "p-2" }));
  rec(w.day2, "10:01", assistant([{ type: "text", text: "Morning! The roses are fine." }], { requestId: "req-2" }));
  lines.push(JSON.stringify({ ...base, parentUuid: parent, uuid: "d2-u9-0000-0000-000000000000", timestamp: at(w.day2, "10:01"), type: "assistant", message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: "(usage reading)" }], usage: { input_tokens: 900_000, cache_read_input_tokens: 50_000, output_tokens: 100 } } }));
  parent = "d2-u9-0000-0000-000000000000";
  raw("not json at all");
  lines.push(JSON.stringify({ type: "last-prompt", lastPrompt: "Good morning", timestamp: at(w.day2, "10:02"), sessionId: w.sid }));
  rec(w.day2, "10:03", user([{ type: "text", text: "Thanks" }]));
  const leaf = rec(w.day2, "10:04", assistant([{ type: "text", text: "Any time." }]));
  if (opts.orphan) {
    // A block a compact wrote whose replaced tail an open CLI still named as a parent.
    lines.push(JSON.stringify({
      ...base, parentUuid: leaf, uuid: "s1-00-0000-0000-000000000000", timestamp: at(w.day2, "10:05"), type: "user",
      isCompactSummary: true, blockTag: "daily 2000-01-02", compactedTail: ["gone-1111-0000-0000-000000000000"],
      message: { role: "user", content: "[Summary of 2 events]\nThe end of the morning." },
    }));
    lines.push(JSON.stringify({ ...base, parentUuid: "gone-1111-0000-0000-000000000000", uuid: "d2-or-0000-0000-000000000000", timestamp: at(w.day2, "10:06"), ...user([{ type: "text", text: "Written by an open CLI after the compact" }]) }));
  }
  const text = `${lines.join("\n")}\n`;
  writeFileSync(w.sessionPath, text);
  return { text, day1 };
}

// ---------------------------------------------------------------------------
// Scenarios

type Outcome = "ok" | "refused" | "threw" | "killed";

export interface Scenario {
  name: string;
  mode: RewriteMode;
  fixture?: FixtureOpts;
  /** The operation, run by `cli`. */
  op(w: World): Promise<boolean> | boolean;
  /** What a real install runs next; see `recover`. */
  rerun(w: World): Promise<unknown> | unknown;
  /** The day-1 records the clean run takes out (a compact's range). */
  range?: (f: Fixture) => string[];
  tag?: (w: World) => string;
  /** Other rewriters the operation itself runs (forced compaction prunes and caps). */
  others?: RewriteMode[];
  /** Several rewrites in one operation that clears the reload trigger itself (forced compaction): no trigger or outcome checks. */
  compound?: true;
  /** Its contract says it never throws: a throw is a violation (`threw`). */
  neverThrows?: true;
  /** Run on the fixture before the operation, with no actor (what an earlier run left). */
  prepare?: (w: World) => Promise<unknown>;
}

/** The chain loader as compactSessionChecked calls it, with an await point the harness can place async actions at. */
function seamLoader(): (sid: string, dir: string) => ReturnType<typeof getSessionMessages> {
  return async (sid, dir) => {
    const seam = fsSeam();
    seam.call("load", "loader", () => undefined);
    const hook = asyncHooks.get(`${seam.current ?? ""}#${seam.points.filter((p) => p.actor === seam.current).length - 1}`);
    if (hook) {
      const actor = seam.current;
      await hook();
      seam.current = actor;
    }
    return getSessionMessages(sid, { dir });
  };
}

const asyncHooks = new Map<string, () => Promise<void>>();

/** Run `fn` (async, as another actor) at `actor`'s load point `index`; only a load point awaits it. */
function atAwait(actor: string, index: number, fn: () => Promise<void>): void {
  asyncHooks.set(`${actor}#${index}`, fn);
}

async function rollup(w: World, loadChain = seamLoader()): Promise<boolean> {
  const resolved = resolveBlockRange(w.sid, "daily", w.day1, w.sdkDir);
  if (!resolved) return false;
  const r = await compactSessionChecked({
    sdkSessionId: w.sid, sdkSessionsDir: w.sdkDir,
    fromIdx: resolved.fromIdx, toIdx: resolved.toIdx,
    expectedFirstUuid: resolved.firstUuid, expectedLastUuid: resolved.lastUuid,
    summary: SUMMARY, transcriptPath: w.archivePath, blockTag: resolved.blockTag, dropUnparseable: false,
  }, { workspaceDir: w.workspace, loadChain });
  return r.success;
}

/** The unchecked compact, synchronous: a second rewriter placed inside another one's call. */
export function syncRollup(w: World): boolean {
  const resolved = resolveBlockRange(w.sid, "daily", w.day1, w.sdkDir);
  if (!resolved) return false;
  return compactSession({
    sdkSessionId: w.sid, sdkSessionsDir: w.sdkDir, fromIdx: resolved.fromIdx, toIdx: resolved.toIdx,
    expectedFirstUuid: resolved.firstUuid, expectedLastUuid: resolved.lastUuid,
    summary: SUMMARY, transcriptPath: w.archivePath, blockTag: resolved.blockTag,
  }).success;
}

export const prune = (w: World): boolean => pruneTools({ sdkSessionId: w.sid, sdkSessionsDir: w.sdkDir, archivePath: w.archivePath }).success;
export const relink = (w: World): boolean => { relinkCompactOrphans(w.sid, w.sdkDir); return true; };
export const cap = (w: World): boolean => capStaleUsageInFile({ sdkSessionId: w.sid, sdkSessionsDir: w.sdkDir, overhead: 1000 }).success;
const repair = (w: World): boolean => !repairSdkSessionForResume(w.sid, [], w.sdkDir).error;

export const COMPACT: Scenario = {
  name: "compact",
  mode: "compact",
  op: (w) => rollup(w),
  rerun: (w) => rollup(w, (sid, dir) => getSessionMessages(sid, { dir })),
  range: (f) => f.day1,
  tag: (w) => `daily ${w.day1}`,
};
/** Forced compaction's disk half (prune, summary rewrites, usage cap), with a summary call that answers at once. */
async function force(w: World, loadChain = seamLoader()): Promise<boolean> {
  const report = await forceCompactSession({
    sdkSessionId: w.sid, sdkSessionsDir: w.sdkDir, sessionsDir: w.sessionsDir, workspaceDir: w.workspace,
    contextUsed: 90, contextMax: 100, freshTail: 4,
    summarize: () => Promise.resolve(SUMMARY),
    loadChain,
  });
  return report.ok;
}

export const FORCE: Scenario = {
  name: "force",
  mode: "compact",
  others: ["prune", "cap"],
  compound: true,
  op: (w) => force(w),
  rerun: (w) => force(w, (sid, dir) => getSessionMessages(sid, { dir })),
  range: (f) => f.day1,
  tag: (w) => `daily ${w.day1}`,
};

export const PRUNE: Scenario = { name: "prune", mode: "prune", op: prune, rerun: prune };
/**
 * A prune over an archive that already holds the original of the tool result
 * it stubs, as a try killed between its archive append and its rename leaves
 * it: the dedupe read runs under the lock, that record is skipped, the image
 * archived.
 */
export const PRUNE_OVER_ARCHIVE: Scenario = {
  ...PRUNE,
  name: "prune over an archive",
  prepare: (w) => {
    const lines = readFileSync(w.sessionPath, "utf8").split("\n");
    const idx = lines.findIndex((l) => l.includes("\"tool_result\""));
    archiveEvents(w.archivePath, new Map([[idx, JSON.parse(lines[idx]!) as SdkEvent]]));
    return Promise.resolve();
  },
};
// Relink and repair run in `prepareResume`, whose contract is that it never throws ("a repair that failed" is logged).
export const RELINK: Scenario = { name: "relink", mode: "relink", fixture: { orphan: true }, op: relink, rerun: relink, neverThrows: true };
export const CAP: Scenario = { name: "cap", mode: "cap", op: cap, rerun: cap };
export const REPAIR: Scenario = { name: "repair", mode: "repair", fixture: { emptyText: true }, op: repair, rerun: repair, neverThrows: true };

/** The day's rollup run again over the block an earlier run left: the block is rebuilt, the old one archived as superseded. */
export const REBUILD: Scenario = {
  ...COMPACT,
  name: "rebuild",
  prepare: (w) => rollup(w, (sid, dir) => getSessionMessages(sid, { dir })),
  range: () => [],
};

// ---------------------------------------------------------------------------
// Appenders

export interface Appender {
  /** Complete lines it wrote, in order. */
  lines: string[];
  partial?: string;
  /** Its open fds, closed when the run ends. */
  fds: number[];
}

let appendN = 0;

/** A record the SDK appends: the next turn's record, chained on the newest one at write time. */
export function appendRecord(w: World): string {
  const uuid = `ap-${String(appendN++).padStart(2, "0")}-0000-0000-000000000000`;
  // The real fs: another process's read is no point of the operation's.
  const lines = String(fsSeam().real.readFileSync(w.sessionPath, "utf8")).split("\n").filter(Boolean);
  let parent: string | null = null;
  for (const l of lines.reverse()) {
    try {
      const r = JSON.parse(l) as { uuid?: string; type?: string };
      if (r.uuid && (r.type === "user" || r.type === "assistant")) { parent = r.uuid; break; }
    } catch { /* unparseable */ }
  }
  return JSON.stringify({
    parentUuid: parent, isSidechain: false, uuid, type: "user", sessionId: w.sid, cwd: w.workspace,
    timestamp: new Date(Date.now()).toISOString(), message: { role: "user", content: [{ type: "text", text: `appended ${uuid}` }] },
  });
}

/** A whole line appended by path: open, write, close (the real fs, so not a point). */
export function pathAppend(path: string, line: string, app: Appender): void {
  fsSeam().real.appendFileSync(path, `${line}\n`);
  app.lines.push(line);
}

/** A write that opened the path at one point and writes at a later one: it may land on a replaced inode. */
export function heldAppend(path: string, line: string, app: Appender): { write: () => void } {
  const fs = fsSeam().real;
  const fd = fs.openSync(path, "a");
  app.fds.push(fd);
  return {
    write: () => {
      fs.writeSync(fd, `${line}\n`);
      app.lines.push(line);
    },
  };
}

/** Half a line now, the rest later through the same fd (or never: the writer died): a write in flight. */
export function partialAppend(path: string, line: string, app: Appender): { finish: () => void } {
  const fs = fsSeam().real;
  const fd = fs.openSync(path, "a");
  app.fds.push(fd);
  const half = Math.floor(line.length / 2);
  fs.writeSync(fd, line.slice(0, half));
  app.partial = line.slice(0, half);
  return {
    finish: () => {
      fs.writeSync(fd, `${line.slice(half)}\n`);
      app.lines.push(line);
      delete app.partial;
    },
  };
}

// ---------------------------------------------------------------------------
// Runs

export interface RunOptions {
  plan?: Plan;
  /** Before the operation starts, with the world built: place actions. */
  setup?: (w: World, app: Appender) => void;
  /** Right after the operation returns, before anything is read: the last placement. */
  after?: (w: World, app: Appender) => void;
  /** Other rewriters placed in the run (their own changes are allowed). */
  others?: RewriteMode[];
  /** A plan for the first rerun in recovery: a crash there too, then a clean rerun. */
  rerunPlan?: Plan;
}

export interface RunResult {
  violations: string[];
  /** The operation's own points (`cli`), in order. */
  points: Point[];
  fired?: string;
  outcome: Outcome;
}

/** What `enumerate` and `interleave` drive: one kind of operation on one kind of file. */
export interface Runnable {
  name: string;
  /** The role of the file other writers append to. */
  role: string;
  target(w: World): string;
  /** The next line another writer appends. */
  line(w: World): string;
  run(opts?: RunOptions): Promise<RunResult>;
}

/** Locks a killed process held: its pid is dead now, as it is for a real dead process. */
function releaseDeadLocks(dir: string): void {
  for (const name of safeList(dir)) {
    if (!/^\..*\.lock$/.test(name)) continue;
    const lock = join(dir, name);
    for (const owner of safeList(lock)) {
      const p = join(lock, owner);
      try {
        const o = JSON.parse(readFileSync(p, "utf8")) as { pid?: number };
        if (o.pid === process.pid) writeFileSync(p, `${JSON.stringify({ ...o, pid: DEAD_PID })}\n`);
      } catch { /* not an owner record */ }
    }
  }
}

export function safeList(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

export function readOrNull(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

/** What one operation run under the seam left: its outcome, its points, the appender's lines. */
export interface OpRun {
  outcome: Outcome;
  points: Point[];
  fired?: string;
  /** Its own rename over `role` completed. */
  published: boolean;
  app: Appender;
}

/**
 * The common part of every run: a fresh seam, the plan and placements, the
 * operation as `cli`, then the seam reset for recovery with the clock two
 * hours on and the dead process's locks released.
 */
export async function runOp(w: World, role: string, op: () => Promise<boolean> | boolean, opts: RunOptions): Promise<OpRun> {
  const seam = fsSeam();
  const app: Appender = { lines: [], fds: [] };
  seam.sleepHook = (ms) => { vi.setSystemTime(Date.now() + ms); };
  if (opts.plan) seam.plan(opts.plan);
  opts.setup?.(w, app);
  let outcome: Outcome;
  seam.current = "cli";
  try {
    outcome = (await op()) ? "ok" : "refused";
  } catch (err) {
    outcome = err instanceof Killed ? "killed" : "threw";
  } finally {
    seam.current = null;
  }
  if (seam.isDead("cli")) outcome = "killed";
  opts.after?.(w, app);
  for (const fd of app.fds) seam.real.closeSync(fd);
  const points = seam.points.filter((p) => p.actor === "cli");
  const published = points.some((p) => p.op === "rename" && p.role === role && seam.completed.has(`cli#${p.index}`));
  const fired = seam.fired ? `${seam.fired.point.index} ${seam.fired.point.label}` : undefined;
  seam.reset();
  asyncHooks.clear();
  releaseDeadLocks(w.sessionsDir);
  vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
  return { outcome, points, published, app, ...(fired ? { fired } : {}) };
}

/** One run of `s`: the operation, the recovery a real install runs next (the resume's relink and repair, the sweeps, a rerun), the checks. */
export async function runOnce(s: Scenario, opts: RunOptions = {}): Promise<RunResult & { facts: RewriteFacts; rerunPoints: Point[] }> {
  fsSeam().reset();
  asyncHooks.clear();
  const w = makeWorld();
  try {
    const fixture = sessionFixture(w, s.fixture);
    if (s.prepare) {
      await s.prepare(w);
      // A resume consumed that run's trigger.
      rmSync(w.triggerPath, { force: true });
      fixture.text = readFileSync(w.sessionPath, "utf8");
      // The records it removed are in the archive already: no later run is answerable for them.
      fixture.day1 = [];
    }
    const r = await runOp(w, "session", () => s.op(w), opts);
    const afterOp = {
      session: readOrNull(w.sessionPath), triggered: existsSync(w.triggerPath), outcome: r.outcome, published: r.published,
      tmpLeft: safeList(w.sdkDir).some((n) => n.endsWith(".tmp")),
    };

    relinkCompactOrphans(w.sid, w.sdkDir);
    repairSdkSessionForResume(w.sid, [], w.sdkDir);
    sweepStaleStagingFiles(w.sdkDir);
    sweepStaleTempFiles(w.sessionsDir);
    let rerunPoints: Point[] = [];
    if (opts.rerunPlan) {
      // The rerun dies too (at its own point); the one after it runs clean.
      const again = await runOp(w, "session", () => s.rerun(w) as Promise<boolean> | boolean, { plan: opts.rerunPlan });
      rerunPoints = again.points;
    }
    await s.rerun(w);

    let chain: string[] | null = null;
    try { chain = (await getSessionMessages(w.sid, { dir: w.workspace })).map((m) => m.uuid); } catch { chain = null; }
    const facts: RewriteFacts = {
      mode: s.mode,
      others: [...(s.others ?? []), ...(opts.others ?? [])],
      ...(s.compound ? { compound: true } : {}),
      ...(s.neverThrows ? { neverThrows: true } : {}),
      original: fixture.text,
      appended: r.app.lines,
      ...(r.app.partial !== undefined ? { partialLeft: r.app.partial } : {}),
      afterOp,
      final: {
        session: readOrNull(w.sessionPath),
        archive: readOrNull(w.archivePath) ?? "",
        files: { sdk: safeList(w.sdkDir), projects: safeList(w.projectsDir), sessions: safeList(w.sessionsDir) },
        chain,
      },
      range: new Set(s.range?.(fixture) ?? []),
      ...(s.tag ? { tag: s.tag(w) } : {}),
    };
    return { violations: checkRewrite(facts), points: r.points, ...(r.fired ? { fired: r.fired } : {}), outcome: r.outcome, facts, rerunPoints };
  } finally {
    fsSeam().reset();
    disposeWorld(w);
  }
}

/** An SDK-file scenario as a `Runnable`. */
export function sdk(s: Scenario): Runnable {
  return { name: s.name, role: "session", target: (w) => w.sessionPath, line: appendRecord, run: (opts) => runOnce(s, opts) };
}

/** Where each code was seen: code → the runs (`<index> <label> <how>`). */
export type Tally = Map<string, string[]>;

/** Appended records get fresh uuids every run, and a day-1 code is the same for each of its records: one code each. */
function normalized(code: string): string {
  // A summary's uuid is random: `block*`.
  return code.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, "block*").replace(/ap-\d+-0000-0000-000000000000/g, "ap*").replace(/d[01]-\d\d-0000-0000-000000000000/g, (m) => `${m.slice(0, 2)}*`);
}

function addTo(t: Tally, codes: string[], where: string): void {
  for (const c of codes.length ? [...new Set(codes.map(normalized))] : ["none"]) {
    const list = t.get(c) ?? [];
    list.push(where);
    t.set(c, list);
  }
}

export type Injection =
  | { kind: "kill"; when: "before" | "after" }
  | { kind: "fault"; code: FaultCode; torn?: boolean; reads?: boolean };

/**
 * The dry run's points, then one run per point under `inj`: a kill before or
 * after each write point, or a fault at each write point (`reads`: at each
 * read point instead). Every point is run, none sampled. A run that fires
 * at a different label than the dry run reached there is `nondeterministic:`.
 */
export async function enumerate(r: Runnable, inj: Injection): Promise<{ tally: Tally; runs: number; dry: RunResult }> {
  const dry = await r.run();
  const tally: Tally = new Map();
  const targets = dry.points.filter((p) => (inj.kind === "fault" && inj.reads ? !p.write && p.op !== "sleep" && p.op !== "load" : p.write));
  for (const p of targets) {
    const plan: Plan = inj.kind === "kill"
      ? { kind: "kill", actor: "cli", index: p.index, when: inj.when }
      : { kind: "fault", actor: "cli", index: p.index, code: inj.code, ...(inj.torn ? { torn: true } : {}) };
    const res = await r.run({ plan });
    const codes = [...res.violations];
    if (res.fired !== `${p.index} ${p.label}`) codes.push(`nondeterministic:${p.index}`);
    addTo(tally, codes, `${p.index} ${p.label}`);
  }
  return { tally, runs: targets.length, dry };
}

/**
 * Crash depth 2: a kill just after each write point of the operation, and in
 * each of those runs a kill just after each write point of the rerun that
 * follows (the next attempt dies too), then a clean rerun. Every pair is run.
 */
export async function enumerateDepth2(s: Scenario): Promise<{ tally: Tally; runs: number }> {
  const dry = await runOnce(s);
  const tally: Tally = new Map();
  let runs = 0;
  for (const p of dry.points.filter((x) => x.write)) {
    const plan: Plan = { kind: "kill", actor: "cli", index: p.index, when: "after" };
    // A rerun planned to die past its last point runs whole and records its points.
    const probe = await runOnce(s, { plan, rerunPlan: { kind: "kill", actor: "cli", index: Number.MAX_SAFE_INTEGER, when: "after" } });
    for (const q of probe.rerunPoints.filter((x) => x.write)) {
      const r = await runOnce(s, { plan, rerunPlan: { kind: "kill", actor: "cli", index: q.index, when: "after" } });
      runs++;
      addTo(tally, r.violations, `${p.index} ${p.label} then ${q.index} ${q.label}`);
    }
  }
  return { tally, runs };
}

export type Placement =
  /** Another writer appends a whole line by path just before the point (every point). */
  | "append"
  /** Another writer opened the path just before the rename and writes just before a later point, or after the operation. */
  | "held"
  /** As `held`, with a line that does not parse (the drain must carry it as it is). */
  | "held-raw"
  /** Half a line before one point, the rest through the same fd before a later one, after the operation, or never. */
  | "partial"
  /** A second rewriter runs whole just before the point (every point; at a load point it is awaited). */
  | { rewriter: RewriteMode | "rotation"; run: (w: World) => unknown };

/** The end of the operation, as a placement index: run after it returns. */
const END = -1;

/**
 * One run per placement against the dry run's points, exhaustive at the
 * points where the placement can make a difference: `append` and rewriters
 * before every point; `held` opened just before the rename and written
 * before each later point or at the end; `partial` started before each
 * observable point (a call on the file, a sleep, a load) and finished before
 * each later observable one, at the end, or never. A second rewriter waits
 * while the first holds the archive lock (it would block on it): it runs at
 * the first point after.
 */
export async function interleave(r: Runnable, place: Placement): Promise<{ tally: Tally; runs: number }> {
  const dry = await r.run();
  const tally: Tally = new Map();
  const seam = fsSeam();
  const pts = dry.points;
  const observable = (p: Point) => p.role === r.role || p.op === "sleep" || p.op === "load";
  const at = (m: number) => (m === END ? "end" : `${m} ${pts[m]!.label}`);
  const schedule: Array<{ where: string; setup: NonNullable<RunOptions["setup"]>; after?: RunOptions["after"] }> = [];
  if (place === "append") {
    for (const p of pts) schedule.push({ where: at(p.index), setup: (w, app) => seam.at("cli", p.index, () => pathAppend(r.target(w), r.line(w), app)) });
  } else if (place === "held" || place === "held-raw") {
    const lineOf = place === "held" ? r.line : () => `{"held": unparseable ${String(Math.random()).slice(2, 8)}`;
    const rename = pts.find((p) => p.op === "rename" && p.role === r.role);
    for (const m of rename ? [...pts.filter((p) => p.index > rename.index).map((p) => p.index), END] : []) {
      let h: { write: () => void } | undefined;
      const write = () => h?.write();
      schedule.push({
        where: `held to ${at(m)}`,
        setup: (w, app) => {
          seam.at("cli", rename!.index, () => { h = heldAppend(r.target(w), lineOf(w), app); });
          if (m !== END) seam.at("cli", m, write);
        },
        ...(m === END ? { after: write } : {}),
      });
    }
  } else if (place === "partial") {
    const obs = pts.filter(observable);
    for (const k of obs) {
      for (const m of [...obs.filter((p) => p.index > k.index).map((p) => p.index), END, null]) {
        let h: { finish: () => void } | undefined;
        const finish = () => h?.finish();
        schedule.push({
          where: `${at(k.index)} to ${m === null ? "never" : at(m)}`,
          setup: (w, app) => {
            seam.at("cli", k.index, () => { h = partialAppend(r.target(w), r.line(w), app); });
            if (m !== null && m !== END) seam.at("cli", m, finish);
          },
          ...(m === END ? { after: finish } : {}),
        });
      }
    }
  } else {
    const run = place.run;
    for (const p of pts) {
      schedule.push({
        where: at(p.index),
        setup: (w) => {
          const lock = archiveLockPath(w.archivePath);
          const second = () => seam.as("cli2", () => { try { run(w); } catch { /* its own failure */ } });
          const placeAt = (index: number): void => {
            seam.at("cli", index, () => {
              if (isFileLockHeldSync(lock) || seam.real.existsSync(lock)) placeAt(index + 1);
              else second();
            });
          };
          if (p.op === "load") atAwait("cli", p.index, async () => { seam.current = "cli2"; try { await run(w); } catch { /* its own failure */ } });
          else placeAt(p.index);
        },
      });
    }
  }
  const others = typeof place === "object" && place.rewriter !== "rotation" ? [place.rewriter] : [];
  for (const sch of schedule) {
    const res = await r.run({ others, setup: sch.setup, ...(sch.after ? { after: sch.after } : {}) });
    addTo(tally, res.violations, sch.where);
  }
  return { tally, runs: schedule.length };
}

/**
 * Each code but `none`, with the labels of the runs that showed it (the
 * point's index dropped, so an unrelated extra call does not move a pin):
 * what a test compares with the codes it allows.
 */
function codesOf(t: Tally): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [code, where] of t) {
    if (code === "none") continue;
    out[code] = [...new Set(where.map((w) => w.replace(/(^|to |then )\d+ /g, "$1")))].sort();
  }
  return out;
}

/** A tally as lines, for a failing assertion's message. */
function describeTally(t: Tally, max = 3): string {
  return [...t].map(([code, where]) => `${code}: ${where.length} run(s), e.g. ${where.slice(0, max).join(" | ")}`).join("\n");
}

/** Label for an assertion that pins today's behaviour of a finding: a fix flips it, then update the doc and the pin. */
export function pinnedRewrite(id: string): string {
  return `pinned finding ${id} (docs/transcript-rewrite-invariants.md): if this now fails because the finding was fixed, update the doc and flip the pin`;
}

/** A code a run may show, and why: the finding or trade-off it belongs to (`F3`, `Q1`, `N1`), and where it shows. */
export interface Allowed {
  id: string;
  /** The runs' labels exactly, or a test each label must pass (long lists, as depth 2 makes). */
  at: string[] | ((label: string) => boolean);
}

/**
 * The tally shows exactly the codes in `allowed`, each at exactly its runs.
 * Any other code is a broken invariant; an allowed code that is gone, or at
 * other runs, means the code changed: the doc and this pin change with it.
 */
export function expectCodes(t: Tally, allowed: Record<string, Allowed>): void {
  const got = codesOf(t);
  expect(Object.keys(got).sort(), `codes other than the pinned ones:\n${describeTally(t)}`).toEqual(Object.keys(allowed).sort());
  for (const [code, a] of Object.entries(allowed)) {
    if (typeof a.at === "function") {
      const test = a.at;
      expect(got[code]!.filter((l) => !test(l)), `${code}: ${pinnedRewrite(a.id)}`).toEqual([]);
    } else {
      expect(got[code], `${code}: ${pinnedRewrite(a.id)}`).toEqual([...a.at].sort());
    }
  }
}
