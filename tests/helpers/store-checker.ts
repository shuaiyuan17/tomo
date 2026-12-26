import type { SessionEntry } from "../../src/sessions/types.js";
import type { CronJob } from "../../src/cron/types.js";

/**
 * The store harness's checkers (`docs/store-invariants.md`): pure functions
 * over what a run left, each violation named by a stable code.
 * `tests/store-checker.test.ts` tests each code both ways.
 */

// ---------------------------------------------------------------------------
// The session registry

/** The registry's entries, or why not: `null` when the file is absent. */
export function parseRegistry(text: string | null): SessionEntry[] | null | "torn" {
  if (text === null) return null;
  try {
    const data = JSON.parse(text) as { sessions?: unknown };
    return Array.isArray(data?.sessions) ? data.sessions as SessionEntry[] : "torn";
  } catch {
    return "torn";
  }
}

function parkedIds(e: SessionEntry): string[] {
  const parked = (e as { parked?: Record<string, { id?: string }> }).parked;
  return parked ? Object.entries(parked).map(([rt, l]) => `${rt}=${l?.id ?? "?"}`).sort() : [];
}

function linkTuples(entries: SessionEntry[]): string[] {
  return entries
    .map((e) => JSON.stringify([e.channelKey, e.sdkSessionId, e.unlinkedAt === null ? "active" : "retired", (e as { runtime?: string }).runtime ?? "claude", parkedIds(e), e.migratedFrom ?? null]))
    .sort();
}

/** Which key holds which session, active or retired, on which runtime, parked links too. Stats, titles and timestamps are not in it. */
export function linkSignature(entries: SessionEntry[]): string {
  return JSON.stringify(linkTuples(entries));
}

/**
 * Restoring the backup would lose or change a link: an entry of the registry
 * is not in it, or it holds an active link the registry does not. An extra
 * retired entry (one an expiry removed since) restores harmlessly: the next
 * cleanup removes it again.
 */
export function backupBehind(registry: SessionEntry[], bak: SessionEntry[]): boolean {
  const b = new Set(linkTuples(bak));
  const r = new Set(linkTuples(registry));
  return [...r].some((t) => !b.has(t)) || [...b].some((t) => t.includes('"active"') && !r.has(t));
}

/** Every session id an entry names, active, retired or parked. */
function namedIds(entries: SessionEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const e of entries) {
    if (e.sdkSessionId) ids.add(e.sdkSessionId);
    for (const p of parkedIds(e)) ids.add(p.slice(p.indexOf("=") + 1));
  }
  return ids;
}

export interface RegistryFacts {
  /** `_sessions.json` before the operation, right after it, and after recovery (null: absent). */
  before: string | null;
  afterOp: string | null;
  after: string | null;
  /** `_sessions.json.bak` after recovery. */
  bak: string | null;
  /** Link signatures the registry may hold after recovery: the old state's and the new one's (a retried operation: the new one's only). */
  allowed: string[];
  /** The new state's signature: the operation run whole. */
  expected: string;
  out: { ok: boolean; killed: boolean; threw: boolean };
  /** A read of the registry failed and the operation replaced the file before reading it again. */
  rewroteUnreadable: boolean;
  /** Session ids whose SDK file exists, before the operation and after recovery. */
  sdkBefore: string[];
  sdkAfter: string[];
  /** After a throw: the link the same process answers for the key, and the one on disk at that moment. */
  memory?: { key: string; answered: string | undefined; onDisk: string | undefined };
  /** The sessions directory after recovery. */
  dirNames: string[];
  /** Another process's changes that must be on disk after recovery. */
  mustHold?: Array<{ what: string; holds: (entries: SessionEntry[]) => boolean }>;
  /** The time recovery ended at (expiry is judged against it). */
  now: number;
}

export function checkRegistry(f: RegistryFacts): string[] {
  const v: string[] = [];
  const before = parseRegistry(f.before);
  const after = parseRegistry(f.after);
  if (f.rewroteUnreadable) v.push("rewrote-unreadable");
  if (after === null) {
    if (before !== null) v.push("missing-registry");
    return v;
  }
  if (after === "torn") { v.push("torn-registry"); return v; }
  const sig = linkSignature(after);
  if (!f.allowed.includes(sig)) v.push("mixed");
  if (f.out.ok && sig !== f.expected) v.push("false-ok");
  if (f.out.threw && sig === f.expected && f.allowed.length > 1 && sig !== f.allowed[0]) v.push("false-fail");
  const active = new Map<string, number>();
  for (const e of after) if (e.unlinkedAt === null) active.set(e.channelKey, (active.get(e.channelKey) ?? 0) + 1);
  for (const [key, n] of active) if (n > 1) v.push(`two-active:${key}`);
  const named = namedIds(after);
  const beforeNamed = before && before !== "torn" ? namedIds(before) : new Set<string>();
  for (const id of beforeNamed) if (!named.has(id) && f.sdkAfter.includes(id)) v.push(`forgot:${id}`);
  for (const e of after) {
    const live = e.expiresAt === null || e.expiresAt > f.now;
    for (const id of [e.sdkSessionId, ...parkedIds(e).map((p) => p.slice(p.indexOf("=") + 1))]) {
      if (id && live && f.sdkBefore.includes(id) && !f.sdkAfter.includes(id)) v.push(`deleted-live:${id}`);
    }
  }
  if (f.memory && f.memory.answered !== f.memory.onDisk) v.push("memory-ahead");
  const bak = parseRegistry(f.bak);
  if (bak === "torn") v.push("bak-torn");
  else if (bak !== null && after.some((e) => e.sdkSessionId) && backupBehind(after, bak)) v.push("bak-stale");
  if (f.dirNames.includes("_sessions.json.lock")) v.push("lock-left");
  if (f.dirNames.some((n) => /^_sessions\.json(\.bak)?\.\d+\.[0-9a-f-]{36}\.tmp$/.test(n))) v.push("orphan-tmp");
  if (f.dirNames.filter((n) => n.startsWith("_sessions.json.corrupt-")).length > 1) v.push("corrupt-pileup");
  for (const m of f.mustHold ?? []) if (!m.holds(after)) v.push(`lost-update:${m.what}`);
  return v;
}

// ---------------------------------------------------------------------------
// A whole-file store (`pauses.json`, `summons.json`, `_legacy_stems.json`)

export interface WholeFileFacts {
  before: string | null;
  afterOp: string | null;
  after: string | null;
  /** What the file may parse to after recovery (canonical JSON of the rows). */
  allowed: string[];
  expected: string;
  out: { ok: boolean; killed: boolean };
  /** A read of the file failed and it was then replaced before a later read. */
  unreadable: boolean;
  /** The file could not be read at load: the store refuses every save (by design, logged), so a returned change is not a false one. */
  refused?: boolean;
  /** Rows the file must still hold (a row of the wrong shape carried verbatim). */
  keep?: string[];
  dirNames: string[];
  tmpPattern: RegExp;
}

export function checkWholeFile(f: WholeFileFacts, rowsOf: (text: string) => string): string[] {
  const v: string[] = [];
  if (f.unreadable) v.push("rewrote-unreadable");
  if (f.after === null) {
    if (f.before !== null) v.push("missing-file");
    else if (!f.allowed.includes("absent")) v.push("mixed");
    return v;
  }
  let rows: string;
  try { rows = rowsOf(f.after); } catch { v.push("torn-file"); return v; }
  if (!f.allowed.includes(rows)) v.push("mixed");
  if (f.out.ok && rows !== f.expected && !f.refused) v.push("false-ok");
  for (const k of f.keep ?? []) if (!rows.includes(k)) v.push(`dropped-row:${k}`);
  if (f.dirNames.some((n) => f.tmpPattern.test(n))) v.push("orphan-tmp");
  return v;
}

// ---------------------------------------------------------------------------
// One SQLite transaction (a cron store mutation, a pending-notes write)

export interface TableFacts {
  /** The rows (canonical JSON) before, as the operation run whole leaves them, and after recovery. */
  before: string;
  expected: string;
  after: string;
  out: { ok: boolean; killed: boolean; threw: boolean };
}

export function checkTable(f: TableFacts): string[] {
  const v: string[] = [];
  if (f.after !== f.before && f.after !== f.expected) v.push("mixed");
  if (f.out.ok && f.after !== f.expected) v.push("false-ok");
  if (f.out.threw && f.after === f.expected && f.expected !== f.before) v.push("false-fail");
  return v;
}

// ---------------------------------------------------------------------------
// The cron scheduler over a stretch of time

export interface CronRun {
  jobId: string;
  /** The job's `nextRunAt` when its turn started: the slot it fulfils. */
  slot: number | null;
  /** The turn returned (the model ran to the end). */
  completed: boolean;
  /** Position in the run's sequence of events, to order against another process's changes. */
  seq: number;
}

export interface CronFacts {
  /** Jobs due when the operation started. */
  dueAtStart: string[];
  runs: CronRun[];
  after: CronJob[];
  /** Another process removed, disabled or rescheduled these, at this position in the sequence. */
  removed: Map<string, number>;
  disabled: Map<string, number>;
  rescheduled?: Map<string, number>;
  /** Job names by id: codes name a job by its name (ids are random). */
  names: Map<string, string>;
  /** Jobs named in an owner report that was delivered. */
  told: Set<string>;
  /** How many delivered reports named each job: one incident is told once. */
  toldCount?: Map<string, number>;
  /** Single-fire jobs: any second turn is a duplicate, whatever slot it read. */
  oneShots?: Set<string>;
  /** The daemon died during the stretch: only then may a run read as interrupted. */
  killed?: boolean;
  /** Runs a crash before the stretch cut short, by job, with the slot each was running: never re-run automatically. */
  interrupted?: Map<string, number | null>;
  /** When the simulated stretch ended. */
  now: number;
}

/** A job the owner will hear about, or that will still fire: what a run that did not happen must leave. */
function accountedFor(job: CronJob, f: CronFacts): boolean {
  if (f.told.has(job.id)) return true;
  if (job.enabled && job.nextRunAt !== null && job.nextRunAt <= f.now) return true;
  return job.interruptNotice != null || job.skipNotice != null
    || (!job.enabled && job.lastStatus === "interrupted" && job.interruptNotifiedAt == null);
}

export function checkCron(f: CronFacts): string[] {
  const v: string[] = [];
  const n = (id: string) => f.names.get(id) ?? id;
  const bySlot = new Map<string, number>();
  for (const r of f.runs) {
    const k = f.oneShots?.has(r.jobId) ? `${r.jobId}@once` : `${r.jobId}@${r.slot}`;
    bySlot.set(k, (bySlot.get(k) ?? 0) + 1);
    const removedAt = f.removed.get(r.jobId);
    if (removedAt !== undefined && removedAt < r.seq) v.push(`ran-after-remove:${n(r.jobId)}`);
    const disabledAt = f.disabled.get(r.jobId);
    if (disabledAt !== undefined && disabledAt < r.seq) v.push(`ran-disabled:${n(r.jobId)}`);
  }
  for (const [k, count] of bySlot) if (count > 1) v.push(`ran-twice:${n(k.slice(0, k.indexOf("@")))}`);
  for (const [id, slot] of f.interrupted ?? []) {
    if (f.runs.some((r) => r.jobId === id && (f.oneShots?.has(id) || r.slot === slot))) v.push(`reran-interrupted:${n(id)}`);
  }
  const after = new Map(f.after.map((j) => [j.id, j]));
  for (const id of f.removed.keys()) if (after.has(id)) v.push(`resurrected:${n(id)}`);
  for (const id of f.dueAtStart) {
    // The owner's own change replaced the due run: not running it is what was asked.
    if (f.removed.has(id) || f.disabled.has(id) || f.rescheduled?.has(id)) continue;
    const job = after.get(id);
    const ran = f.runs.some((r) => r.jobId === id);
    if (!ran && (!job || !accountedFor(job, f))) v.push(`lost-run:${n(id)}`);
    const completed = f.runs.some((r) => r.jobId === id && r.completed);
    if (job && job.lastStatus === "ok" && !completed) v.push(`false-ok:${n(id)}`);
  }
  for (const [id, count] of f.toldCount ?? []) if (count > 1) v.push(`told-twice:${n(id)}`);
  if (f.killed === false && !f.interrupted?.size) {
    for (const job of f.after) if (job.lastStatus === "interrupted" || job.lastInterruptedAt != null) v.push(`false-interrupted:${n(job.id)}`);
  }
  for (const job of f.after) {
    if (job.enabled && job.nextRunAt === null) v.push(`dead-shape:${n(job.id)}`);
    if (!job.enabled && job.nextRunAt !== null) v.push(`ghost-next:${n(job.id)}`);
    const untold = job.interruptNotice != null || job.skipNotice != null
      || (!job.enabled && job.lastStatus === "interrupted" && job.interruptNotifiedAt == null);
    if (untold) v.push(`untold:${n(job.id)}`);
  }
  return [...new Set(v)];
}

// ---------------------------------------------------------------------------
// What a registry operation does beside the registry

/** A key gone from the registry must be in the legacy-stem ledger (`_legacy_stems.json`), or its stem becomes adoptable by another key. */
export function checkStemRecorded(f: { key: string; gone: boolean; ledger: string | null }): string[] {
  return f.gone && !(f.ledger ?? "").includes(JSON.stringify(f.key)) ? [`unrecorded-stem:${f.key}`] : [];
}

/** A start must leave a `.bak` beside a registry that holds links. */
export function checkSeed(f: { holdsLinks: boolean; bak: string | null }): string[] {
  return f.holdsLinks && f.bak === null ? ["bak-missing"] : [];
}

export interface RekeyFacts {
  /** Pending notes under the new key, and the ones it had under the old key before. */
  notes: string[];
  expectedNotes: string[];
  /** Pending notes still under the old key. */
  oldNotes: string[];
  /** How many times each transcript record (by seq) is on disk, across every file of the sessions dir. */
  seqCounts: Map<number, number>;
  expectedSeqs: number[];
  /** How many records the new key's transcript reads. */
  readable: number;
}

/** A re-key moves notes and transcript records whole: none lost, none doubled, none left under the old key, all readable under the new one. */
export function checkRekey(f: RekeyFacts): string[] {
  const v: string[] = [];
  if (JSON.stringify(f.notes) !== JSON.stringify(f.expectedNotes)) v.push(f.notes.length > f.expectedNotes.length ? "dup-note" : "lost-note");
  if (f.oldNotes.length > 0) v.push("stranded-note");
  for (const seq of f.expectedSeqs) {
    const n = f.seqCounts.get(seq) ?? 0;
    if (n === 0) v.push(`lost-transcript:${seq}`);
    if (n > 1) v.push(`dup-transcript:${seq}`);
  }
  if (f.readable !== f.expectedSeqs.length) v.push("unreadable-transcript");
  return v;
}

export interface CleanupFacts {
  /** The registry could not be read during the start. */
  registryUnreadable: boolean;
  /** SDK session ids with a file before the start and after recovery. */
  sdkBefore: string[];
  sdkAfter: string[];
  /** The expired entry's id, and whether an entry still names it. */
  expiredId: string;
  expiredNamed: boolean;
}

/** An expiry cleanup deletes the expired file and entry and nothing else; with the registry unreadable it deletes nothing. */
export function checkCleanup(f: CleanupFacts): string[] {
  const v: string[] = [];
  if (f.registryUnreadable && f.sdkBefore.some((sid) => sid !== f.expiredId && !f.sdkAfter.includes(sid))) v.push("cleaned-unreadable");
  if (f.sdkAfter.includes(f.expiredId) || f.expiredNamed) v.push(`expired-kept:${f.expiredId}`);
  return v;
}

// ---------------------------------------------------------------------------
// The import of the old cron jobs file

export interface ImportFacts {
  /** The job ids the store lists after recovery, or "refused" when it would not list. */
  listed: string[] | "refused";
  expectedIds: string[];
  /** The jobs file at its path is still the old file (not the placeholder), and the table does not record its digest. */
  undigested: boolean;
}

/** After the import every job is in the table and the store answers; a real jobs file left at its path is recorded as imported. */
export function checkImport(f: ImportFacts): string[] {
  if (f.listed === "refused") return ["refused-after-import"];
  const v = f.expectedIds.filter((id) => !(f.listed as string[]).includes(id)).map((id) => `lost-job:${id}`);
  if (f.undigested) v.push("undigested-import");
  return v;
}

/** The undisturbed run is the reference every other run is judged by: it must land what the scenario expects (`landed` null: nothing to judge). */
export function checkReference(f: { undisturbed: boolean; landed: boolean | null }): string[] {
  return f.undisturbed && f.landed === false ? ["wrong-result"] : [];
}
