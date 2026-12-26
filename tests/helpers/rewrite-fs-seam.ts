/**
 * The file-system seam of the transcript-rewrite harness
 * (`docs/transcript-rewrite-invariants.md`). A test file mocks `node:fs` with
 * `seamFs` and `src/sleep.js` with `seamSleep`; every synchronous call the
 * code under test makes then passes through the seam (`fsSeam()`), which:
 *
 * - names it as a point (`<op>:<role>`, the role read off the path or fd);
 * - records it for the actor that made it (an actor is one process: the CLI
 *   running a rewrite, the SDK appending, a second rewriter);
 * - at a planned point, kills the actor just before or just after the call,
 *   or fails it with an errno (a torn write writes half its bytes first);
 * - runs an interleaved action (another actor's whole step) just before it.
 *
 * A killed actor is dead: every later call of its throws `Killed` and does
 * nothing, so no cleanup a dead process could not run happens (a `catch` that
 * unlinks a temp file, a lock release). Its fds are closed, as the OS would.
 * Calls made with no current actor (fixtures, checks) pass straight through.
 *
 * This module imports nothing from `node:fs` itself: the real module comes in
 * through `seamFs`, so it can be loaded from inside the mock factory.
 */

import type * as Fs from "node:fs";

type RealFs = typeof Fs;

/** An fs call the seam has no wrapper of its own for, by name: does it change the disk? Unknown calls are points too. */
const WRITE_LIKE = /write|append|trunc|rename|unlink|^rm|mkdir|mkdtemp|chmod|chown|copy|^cp$|link|utimes|sync$/i;

/** Ops the seam names that only read. `sql.*` are the SQLite statements the store harness's database seam names (`store-db-seam.ts`). */
const READ_OPS = new Set([
  "open-r", "read", "fstat", "stat", "lstat", "readdir", "readFile", "exists", "sleep", "load",
  "sql.open", "sql.select", "sql.pragma", "sql.begin", "sql.savepoint", "sql.rollback", "turn",
]);

/** Ops that change what is on disk. */
const WRITE_OPS = new Set([
  "open-w", "write", "writeFile", "appendFile", "fsync", "rename", "unlink", "link", "mkdir", "rm", "rmdir", "chmod", "copyFile", "utimes",
  "sql.insert", "sql.update", "sql.delete", "sql.commit", "sql.exec",
]);

/** An errno, or a SQLite result code (thrown as node:sqlite throws it, with `errcode`). */
export type FaultCode = "ENOSPC" | "EIO" | "EACCES" | "SQLITE_BUSY" | "SQLITE_IOERR" | "SQLITE_FULL";

const SQLITE_CODES: Partial<Record<FaultCode, number>> = { SQLITE_BUSY: 5, SQLITE_IOERR: 10, SQLITE_FULL: 13 };

export interface Point {
  actor: string;
  /** Position among this actor's points, from 0. */
  index: number;
  op: string;
  role: string;
  /** `op:role`. */
  label: string;
  write: boolean;
}

export type Plan =
  | { kind: "kill"; actor: string; index: number; when: "before" | "after" }
  | { kind: "fault"; actor: string; index: number; code: FaultCode; torn?: boolean };

/** The death of the process the seam was told to kill. */
export class Killed extends Error {
  constructor(readonly at: string) {
    super(`killed at ${at}`);
    this.name = "Killed";
  }
}

function errnoError(code: FaultCode, op: string, path: string): NodeJS.ErrnoException {
  const messages: Record<FaultCode, string> = {
    ENOSPC: "no space left on device", EIO: "i/o error", EACCES: "permission denied",
    SQLITE_BUSY: "database is locked", SQLITE_IOERR: "disk I/O error", SQLITE_FULL: "database or disk is full",
  };
  const errcode = SQLITE_CODES[code];
  if (errcode !== undefined) {
    return Object.assign(new Error(`${messages[code]} (${op} ${path})`), { code: "ERR_SQLITE_ERROR", errcode, errstr: messages[code] });
  }
  return Object.assign(new Error(`${code}: ${messages[code]}, ${op} '${path}'`), { code, syscall: op, path });
}

/** What a path is to the harness. Ordered: the first match wins. */
type RoleRule = [RegExp, string];

const ROLE_RULES: RoleRule[] = [
  [/-lcm-verify-/, "verify"],
  [/\.jsonl\.\d+\.[0-9a-f-]{36}\.tmp$/, "session.tmp"],
  [/\.jsonl\.repair\.bak$/, "session.bak"],
  [/\.compact-trigger$/, "trigger"],
  [/\/\.[^/]*\.lock(\/|\.|$)/, "archive.lock"],
  [/\.rotate-lock/, "rotation.lock"],
  [/\.rotate-tmp\./, "transcript.tmp"],
  [/\/sessions\/_archive_[0-9a-f-]{36}\.jsonl$/, "archive"],
  [/\/sessions\/_archive_.*_\d{4}-\d{2}\.jsonl$/, "transcript.archive"],
  [/\/sessions\/[^/]*\.jsonl$/, "transcript"],
  [/\/projects\/[^/]+\/[^/]+\.jsonl$/, "session"],
  [/\/projects\/[^/]+$/, "dir"],
  [/\/projects$/, "projects"],
  [/\/sessions$/, "dir"],
  // The stores of docs/store-invariants.md. None of these names occurs in a rewrite scenario.
  [/_sessions\.json\.lock/, "registry.lock"],
  [/_sessions\.json\.bak\.\d+\.[0-9a-f-]{36}\.tmp$/, "registry.bak.tmp"],
  [/_sessions\.json\.bak$/, "registry.bak"],
  [/_sessions\.json\.\d+\.[0-9a-f-]{36}\.tmp$/, "registry.tmp"],
  [/_sessions\.json\.corrupt-/, "registry.corrupt"],
  [/_sessions\.json$/, "registry"],
  [/_legacy_stems\.json\.lock/, "ledger.lock"],
  [/_legacy_stems\.json\.\d+\.[0-9a-f-]{36}\.tmp$/, "ledger.tmp"],
  [/_legacy_stems\.json$/, "ledger"],
  [/_transcripts\.lock/, "transcripts.lock"],
  [/\/(pauses|summons)\.json\.\d+\.[0-9a-f-]{36}\.tmp$/, "keyed.tmp"],
  [/\/pauses\.json$/, "pauses"],
  [/\/summons\.json$/, "summons"],
  [/\/cron\/jobs\.json\.migrated-/, "cron.aside"],
  [/\/cron\/jobs\.json\.\d+\.[0-9a-f-]{36}\.tmp$/, "cron.tmp"],
  [/\/cron\/jobs\.json$/, "cron.legacy"],
  [/\/tomo\.db(-wal|-shm|-journal)?$/, "db"],
];

function roleOf(path: string): string {
  for (const [re, role] of ROLE_RULES) if (re.test(path)) return role;
  return "other";
}

function pathArg(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v instanceof URL) return v.pathname;
  if (Buffer.isBuffer(v)) return v.toString();
  return undefined;
}

function isWriteFlag(flags: unknown): boolean {
  if (flags === undefined) return false;
  if (typeof flags === "number") return (flags & 3) !== 0 || (flags & 0o100) !== 0 || (flags & 0x200) !== 0 || (flags & 8) !== 0;
  return typeof flags === "string" && flags !== "r" && flags !== "rs" && flags !== "sr";
}

type Hook = () => void;

class FsSeamImpl {
  real!: RealFs;
  /** The actor whose calls are being made, or none (passthrough). */
  current: string | null = null;
  readonly points: Point[] = [];
  private counts = new Map<string, number>();
  private plans: Plan[] = [];
  private dead = new Set<string>();
  /** Actions to run just before an actor's point, by `actor#index`. */
  private before = new Map<string, Hook[]>();
  /** Any point: called with each point before it runs (after planned actions). */
  onPoint: ((p: Point) => void) | null = null;
  private fdRoles = new Map<number, { role: string; actor: string | null; path: string }>();
  /** Where the plan fired, if it did. */
  fired: { plan: Plan; point: Point } | null = null;
  /** Points whose call returned, by `actor#index`. */
  readonly completed = new Set<string>();
  /** What a `sleepSync` does with its milliseconds (the harness moves the fake clock). */
  sleepHook: ((ms: number) => void) | null = null;
  /** A lasting fault: every write `actor` makes to a file of `role` fails (a full disk for that file). */
  failing: { actor: string; role: string; code: FaultCode } | null = null;
  /** Calls `failing` failed. */
  failed = 0;

  reset(): void {
    this.current = null;
    this.points.length = 0;
    this.counts.clear();
    this.plans = [];
    this.dead.clear();
    this.before.clear();
    this.onPoint = null;
    this.fired = null;
    this.completed.clear();
    this.sleepHook = null;
    this.failing = null;
    this.failed = 0;
    for (const [fd, info] of this.fdRoles) {
      if (info.actor !== null) { try { this.real.closeSync(fd); } catch { /* already closed */ } }
    }
    this.fdRoles.clear();
  }

  plan(p: Plan): void { this.plans.push(p); }

  /** Run `fn` just before `actor`'s point `index`, as that actor's interleaved neighbour. */
  at(actor: string, index: number, fn: Hook): void {
    const k = `${actor}#${index}`;
    const list = this.before.get(k) ?? [];
    list.push(fn);
    this.before.set(k, list);
  }

  isDead(actor: string): boolean { return this.dead.has(actor); }

  /** Run `fn` as `actor`, restoring the previous one after (also on a throw). */
  as<T>(actor: string | null, fn: () => T): T {
    const prev = this.current;
    this.current = actor;
    try { return fn(); } finally { this.current = prev; }
  }

  /** Close every fd a dead actor still holds: the OS does that when a process dies. */
  private reap(actor: string): void {
    for (const [fd, info] of this.fdRoles) {
      if (info.actor === actor) {
        try { this.real.closeSync(fd); } catch { /* already closed */ }
        this.fdRoles.delete(fd);
      }
    }
  }

  /**
   * One call: name it, run the actions planned before it, then kill, fail or
   * perform it. `perform` does the real call.
   */
  call<T>(op: string, role: string, perform: () => T, tornWrite?: () => void): T {
    const actor = this.current;
    if (actor === null) return perform();
    if (this.dead.has(actor)) {
      throw new Killed(`${op}:${role} (after death)`);
    }
    const label = `${op}:${role}`;
    const index = this.counts.get(actor) ?? 0;
    this.counts.set(actor, index + 1);
    const point: Point = { actor, index, op, role, label, write: WRITE_OPS.has(op) || (!READ_OPS.has(op) && WRITE_LIKE.test(op)) };
    this.points.push(point);
    for (const fn of this.before.get(`${actor}#${index}`) ?? []) fn();
    this.onPoint?.(point);
    const plan = this.plans.find((p) => p.actor === actor && p.index === index);
    if (!plan && this.failing && this.failing.actor === actor && this.failing.role === role && point.write) {
      this.failed++;
      throw errnoError(this.failing.code, op, role);
    }
    if (!plan) {
      const result = perform();
      this.completed.add(`${actor}#${index}`);
      return result;
    }
    this.fired = { plan, point };
    if (plan.kind === "fault") {
      if (plan.torn && tornWrite) tornWrite();
      throw errnoError(plan.code, op, role);
    }
    if (plan.when === "before") {
      this.dead.add(actor);
      this.reap(actor);
      throw new Killed(label);
    }
    perform();
    this.completed.add(`${actor}#${index}`);
    this.dead.add(actor);
    this.reap(actor);
    throw new Killed(label);
  }

  fdRole(fd: unknown): string {
    return typeof fd === "number" ? this.fdRoles.get(fd)?.role ?? "fd?" : "fd?";
  }

  rememberFd(fd: number, path: string): void {
    this.fdRoles.set(fd, { role: roleOf(path), actor: this.current, path });
  }

  forgetFd(fd: unknown): void {
    if (typeof fd === "number") this.fdRoles.delete(fd);
  }

  /** The real path behind an fd the seam saw opened (torn writes need it). */
  fdPath(fd: unknown): string | undefined {
    return typeof fd === "number" ? this.fdRoles.get(fd)?.path : undefined;
  }
}

const KEY = Symbol.for("tomo.test.rewriteFsSeam");
type Holder = { [KEY]?: FsSeamImpl };

/** The one seam of this test process (shared by the mock factory and the harness). */
export function fsSeam(): FsSeamImpl {
  const g = globalThis as Holder;
  return (g[KEY] ??= new FsSeamImpl());
}


/** The `node:fs` mock: the real module with its synchronous calls routed through the seam. */
export function seamFs(real: RealFs): RealFs {
  const seam = fsSeam();
  seam.real = real;
  const r = real as unknown as Record<string, (...a: unknown[]) => unknown>;
  const byPath = (op: string, name: string) => (...a: unknown[]) => {
    const p = pathArg(a[0]);
    return seam.call(op, p === undefined ? seam.fdRole(a[0]) : roleOf(p), () => r[name]!(...a));
  };
  const wrapped: Record<string, unknown> = {
    openSync: (...a: unknown[]) => {
      const p = pathArg(a[0]) ?? "";
      const op = isWriteFlag(a[1]) ? "open-w" : "open-r";
      const fd = seam.call(op, roleOf(p), () => r.openSync!(...a)) as number;
      seam.rememberFd(fd, p);
      return fd;
    },
    closeSync: (fd: unknown) => {
      // Not a point: closing changes nothing on disk. A dead actor's fds are already closed.
      seam.forgetFd(fd);
      try { return r.closeSync!(fd); } catch (err) {
        if (seam.current !== null && seam.isDead(seam.current)) return undefined;
        throw err;
      }
    },
    readSync: (...a: unknown[]) => seam.call("read", seam.fdRole(a[0]), () => r.readSync!(...a)),
    fstatSync: (...a: unknown[]) => seam.call("fstat", seam.fdRole(a[0]), () => r.fstatSync!(...a)),
    // A point, but no real flush: the harness models no power loss, where alone an fsync shows (and each costs milliseconds).
    fsyncSync: (...a: unknown[]) => seam.call("fsync", seam.fdRole(a[0]), () => undefined),
    writeSync: (...a: unknown[]) => seam.call("write", seam.fdRole(a[0]), () => r.writeSync!(...a), () => {
      // Half the bytes reach the file before the error: a torn write.
      const buf = a[1];
      if (Buffer.isBuffer(buf)) {
        const off = typeof a[2] === "number" ? a[2] : 0;
        const len = typeof a[3] === "number" ? a[3] : buf.length - off;
        r.writeSync!(a[0], buf, off, Math.floor(len / 2));
      } else if (typeof buf === "string") {
        r.writeSync!(a[0], buf.slice(0, Math.floor(buf.length / 2)));
      }
    }),
    writeFileSync: (...a: unknown[]) => {
      const p = pathArg(a[0]);
      const role = p === undefined ? seam.fdRole(a[0]) : roleOf(p);
      return seam.call("writeFile", role, () => r.writeFileSync!(...a), () => {
        const data = String(a[1]);
        r.writeFileSync!(a[0], data.slice(0, Math.floor(data.length / 2)), a[2]);
      });
    },
    appendFileSync: (...a: unknown[]) => {
      const p = pathArg(a[0]);
      const role = p === undefined ? seam.fdRole(a[0]) : roleOf(p);
      return seam.call("appendFile", role, () => r.appendFileSync!(...a), () => {
        const data = String(a[1]);
        r.appendFileSync!(a[0], data.slice(0, Math.floor(data.length / 2)));
      });
    },
    renameSync: (...a: unknown[]) => seam.call("rename", roleOf(pathArg(a[1]) ?? ""), () => r.renameSync!(...a)),
    linkSync: (...a: unknown[]) => seam.call("link", roleOf(pathArg(a[1]) ?? ""), () => r.linkSync!(...a)),
    copyFileSync: (...a: unknown[]) => seam.call("copyFile", roleOf(pathArg(a[1]) ?? ""), () => r.copyFileSync!(...a)),
    unlinkSync: byPath("unlink", "unlinkSync"),
    mkdirSync: byPath("mkdir", "mkdirSync"),
    rmSync: byPath("rm", "rmSync"),
    rmdirSync: byPath("rmdir", "rmdirSync"),
    chmodSync: byPath("chmod", "chmodSync"),
    utimesSync: byPath("utimes", "utimesSync"),
    statSync: byPath("stat", "statSync"),
    lstatSync: byPath("lstat", "lstatSync"),
    readdirSync: byPath("readdir", "readdirSync"),
    readFileSync: byPath("readFile", "readFileSync"),
    existsSync: (...a: unknown[]) => {
      const p = pathArg(a[0]);
      // existsSync never throws: a fault here reads as "not there", as it does for EACCES.
      try { return seam.call("exists", p === undefined ? "?" : roleOf(p), () => r.existsSync!(...a)); } catch (err) {
        if (err instanceof Killed) throw err;
        return false;
      }
    },
  };
  // Every other synchronous call is a point as well, named after the call, so a call the code starts making is never invisible.
  for (const [name, fn] of Object.entries(r)) {
    if (!name.endsWith("Sync") || name in wrapped || typeof fn !== "function") continue;
    const op = name.slice(0, -"Sync".length);
    wrapped[name] = Object.assign((...a: unknown[]) => {
      const p = pathArg(a[0]);
      return seam.call(op, p === undefined ? seam.fdRole(a[0]) : roleOf(p), () => fn(...a));
    }, fn);
  }
  const out = { ...real, ...wrapped } as unknown as RealFs;
  return { ...out, default: out } as unknown as RealFs;
}

/** The `src/sleep.js` mock: `sleepSync` is a point and passes simulated time only. */
export function seamSleep<T extends Record<string, unknown>>(real: T): T {
  const seam = fsSeam();
  return {
    ...real,
    sleepSync: (ms: number) => {
      seam.call("sleep", "clock", () => { seam.sleepHook?.(ms); });
    },
  };
}
