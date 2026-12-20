import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquirePidFile, pidClaimRefusal, releasePidFile, isPidAlive, processIdentity, readPidFileRecord,
  isRecordedProcessLive, readLivePidFileRecord, stopRecordedDaemon, waitForExit, DAEMON_STOP_TIMEOUT_MS,
} from "../src/cli/pidfile.js";
import { getRunningPid } from "../src/cli/status-info.js";
import { acquireRestoreLock, RestoreLockHeldError } from "../src/cli/backup-restore.js";
import { listRotated, RotatingLogFile } from "../src/log-rotation.js";
import { deadPid } from "./helpers/lock-fixtures.js";

/**
 * A pid no process can have: above what either system hands out (macOS stops
 * at 99,998, Linux at 4,194,304). A small made-up one belongs to a real process now
 * and then, such as the `ps` that looks it up, and then has an identity.
 */
const NO_PROCESS = 2_147_483_647;

let dir: string;
let pidFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-pidfile-"));
  pidFile = join(dir, "tomo.pid");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("acquirePidFile", () => {
  it("creates the pid file and records our pid on the first line", () => {
    const result = acquirePidFile(pidFile, NO_PROCESS);
    expect(result).toEqual({ ok: true, tookOverStale: null });
    // Line 1 is the bare pid on purpose: a reader doing `Number(firstLine)`
    // (an earlier version of the CLI) still parses it.
    expect(readFileSync(pidFile, "utf-8").split("\n")[0]).toBe(String(NO_PROCESS));
    expect(readPidFileRecord(pidFile)).toEqual({ pid: NO_PROCESS, identity: null });
  });

  it("records this process's identity when claiming for a live pid", () => {
    acquirePidFile(pidFile, process.pid);
    const record = readPidFileRecord(pidFile)!;
    expect(record.pid).toBe(process.pid);
    expect(record.identity).toBe(processIdentity(process.pid));
    expect(record.identity).not.toBeNull();
  });

  it("creates the containing directory", () => {
    const nested = join(dir, "a", "b", "tomo.pid");
    expect(acquirePidFile(nested, 7).ok).toBe(true);
    expect(existsSync(nested)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("refuses, and neither removes nor replaces, a pid file it cannot read", () => {
    writeFileSync(pidFile, `${process.pid}\n`);
    chmodSync(pidFile, 0o000);
    try {
      expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: false, holder: null, unreadable: true });
      expect(readLivePidFileRecord(pidFile)).toBeNull();
      expect(existsSync(pidFile)).toBe(true);
    } finally {
      chmodSync(pidFile, 0o600);
    }
    expect(readFileSync(pidFile, "utf-8")).toBe(`${process.pid}\n`);
  });

  it("tells the person to fix or remove an unreadable pid file, not to retry", () => {
    const unreadable = pidClaimRefusal({ holder: null, unreadable: true }, "/x/tomo.pid");
    expect(unreadable).toContain("/x/tomo.pid could not be read");
    expect(unreadable).toMatch(/Fix its permissions or remove it/);
    expect(unreadable).not.toMatch(/retry/);
    expect(pidClaimRefusal({ holder: null }, "/x/tomo.pid")).toMatch(/stayed busy.*retry/);
    expect(pidClaimRefusal({ holder: 42 }, "/x/tomo.pid")).toBe("Tomo is already running (PID 42). Refusing to start a second instance.");
  });

  it("refuses when a LIVE process already holds the file", () => {
    // Our own pid is the most reliably-live pid available.
    writeFileSync(pidFile, String(process.pid));
    const result = acquirePidFile(pidFile, NO_PROCESS);
    expect(result).toEqual({ ok: false, holder: process.pid });
    expect(readFileSync(pidFile, "utf-8")).toBe(String(process.pid));
  });

  it("takes over a stale pid file, reporting the dead pid", () => {
    const dead = deadPid();
    expect(isPidAlive(dead)).toBe(false);
    writeFileSync(pidFile, String(dead));

    const result = acquirePidFile(pidFile, NO_PROCESS);
    expect(result).toEqual({ ok: true, tookOverStale: dead });
    expect(readPidFileRecord(pidFile)).toEqual({ pid: NO_PROCESS, identity: null });
  });

  it("takes over an unparseable pid file", () => {
    writeFileSync(pidFile, "not-a-pid\n");
    const result = acquirePidFile(pidFile, NO_PROCESS);
    expect(result).toEqual({ ok: true, tookOverStale: null });
    expect(readPidFileRecord(pidFile)).toEqual({ pid: NO_PROCESS, identity: null });
  });

  it("takes over a file that already names us WITHOUT calling it a stale takeover", () => {
    // Reporting `tookOverStale: <our own pid>` would make startup print
    // "Removed a stale PID file left by PID <ourselves>".
    writeFileSync(pidFile, String(process.pid));
    expect(acquirePidFile(pidFile, process.pid)).toEqual({ ok: true, tookOverStale: null });
  });

  it("reads a legacy single-line pid file written before the identity format", () => {
    writeFileSync(pidFile, String(process.pid));
    expect(readPidFileRecord(pidFile)).toEqual({ pid: process.pid, identity: null });
    // No identity recorded: plain liveness decides.
    expect(isRecordedProcessLive({ pid: process.pid, identity: null })).toBe(true);
    expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: false, holder: process.pid });
  });

  it("sweeps staging files abandoned by dead processes, keeping live ones", () => {
    const dead = deadPid();
    const abandoned = `${pidFile}.${dead}.deadbeef`;
    const live = `${pidFile}.${process.pid}.cafebabe`;
    writeFileSync(abandoned, "junk");
    writeFileSync(live, "junk");

    acquirePidFile(pidFile, NO_PROCESS);

    // A daemon SIGKILLed inside the microseconds its staging file exists
    // leaves one behind, and without the sweep they pile up in ~/.tomo.
    expect(existsSync(abandoned)).toBe(false);
    expect(existsSync(live)).toBe(true);
    rmSync(live, { force: true });
  });
});

describe("the takeover lock", () => {
  const lock = () => `${pidFile}.lock`;
  /** Plant a lock as a holder would have left it: an `owner.<token>` entry naming pid + identity. */
  function plantLock(owner: number, identity: string | null, ageMs = 0): void {
    mkdirSync(lock());
    writeFileSync(join(lock(), "owner.planted"), `${owner}\n${identity ?? ""}\n`);
    if (ageMs > 0) {
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(lock(), t, t);
    }
  }
  const noLockLeft = () => expect(readdirSync(dir).filter((n) => n.includes(".lock"))).toEqual([]);

  it("reclaims a lock whose owner is dead, at once", () => {
    plantLock(deadPid(), null);
    expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: true, tookOverStale: null });
    noLockLeft();
  });

  it("reclaims an aged lock whose pid now belongs to a different process", () => {
    plantLock(process.pid, "some other process's identity", 60_000);
    expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: true, tookOverStale: null });
    noLockLeft();
  });

  it("takes over a lock left empty by a reclaim that died mid-flight", () => {
    mkdirSync(lock());
    expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: true, tookOverStale: null });
    noLockLeft();
  });

  it("never steals from a live owner, however old the lock: refuses and names the lock", () => {
    // Old AND the owner is alive and still the recorded process — a slow
    // holder, not an abandoned one. Stealing here is what reopens the race.
    // The wait is shortened from the 5 s default; the refusal is the same.
    plantLock(process.pid, processIdentity(process.pid), 60_000);
    const started = Date.now();
    expect(acquirePidFile(pidFile, NO_PROCESS, { lockWaitMs: 300 })).toEqual({ ok: false, holder: null });
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect(existsSync(join(lock(), "owner.planted"))).toBe(true);
    expect(existsSync(pidFile)).toBe(false);
  });

  it("does not leave the lock behind after any outcome", () => {
    writeFileSync(pidFile, `${process.pid}\n${processIdentity(process.pid)}\n`);
    expect(acquirePidFile(pidFile, NO_PROCESS).ok).toBe(false);
    noLockLeft();
    releasePidFile(pidFile, process.pid);
    noLockLeft();
    expect(readLivePidFileRecord(pidFile)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("lets readers answer without creating the runtime directory", () => {
    const missing = join(dir, "no-such-dir", "tomo.pid");
    expect(readLivePidFileRecord(missing)).toBeNull();
    expect(() => releasePidFile(missing, process.pid)).not.toThrow();
    expect(existsSync(join(dir, "no-such-dir"))).toBe(false);
  });

  it("sweeps prepared locks abandoned by dead processes, keeping a live one", () => {
    mkdirSync(`${lock()}.${deadPid()}.abandoned`);
    mkdirSync(`${lock()}.${process.pid}.inflight`);
    expect(acquirePidFile(pidFile, NO_PROCESS).ok).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["tomo.pid", `tomo.pid.lock.${process.pid}.inflight`]);
  });
});

describe("readLivePidFileRecord", () => {
  it("returns the record for a live daemon and reaps a stale one", () => {
    writeFileSync(pidFile, `${process.pid}\n${processIdentity(process.pid)}\n`);
    expect(readLivePidFileRecord(pidFile)?.pid).toBe(process.pid);
    expect(existsSync(pidFile)).toBe(true);
    writeFileSync(pidFile, `${deadPid()}\n`);
    expect(readLivePidFileRecord(pidFile)).toBeNull();
    expect(existsSync(pidFile)).toBe(false);
  });
});

describe("liveness: EPERM is alive, not dead", () => {
  // A daemon owned by another uid answers the signal-0 probe with EPERM. Read
  // as dead, `tomo stop` would send no signal and report success, and
  // getRunningPid would delete a LIVE daemon's pid file.
  //
  // pid 1 stands for a process owned by another user. For a normal user
  // kill(1, 0) raises EPERM; for root (the CI container) it succeeds, which
  // would let these pass without the EPERM branch running at all. So the
  // signal-0 probe of pid 1 is made to answer EPERM on every machine.
  const realKill = process.kill.bind(process);
  beforeEach(() => {
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === 1 && (signal === 0 || signal === undefined)) {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });
      }
      return realKill(pid, signal);
    }) as typeof process.kill);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("treats a process we may not signal (pid 1) as alive", () => {
    let code: string | undefined;
    try { process.kill(1, 0); } catch (err) { code = (err as NodeJS.ErrnoException).code; }
    expect(code).toBe("EPERM");         // the precondition this test needs
    expect(isPidAlive(1)).toBe(true);
  });

  it("does not reap the pid file of a daemon owned by another user", () => {
    writeFileSync(pidFile, "1\n");
    expect(getRunningPid(pidFile)).toBe(1);
    expect(existsSync(pidFile)).toBe(true);
  });

  it("refuses to start against a cross-uid holder", () => {
    writeFileSync(pidFile, "1\n");
    expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: false, holder: 1 });
  });

  // The other pid locks use the same predicate by default.
  it("leaves a cross-uid holder's restore lock and log rotation lock alone", () => {
    writeFileSync(join(dir, "restore.lock"), "1\n");
    expect(() => acquireRestoreLock(dir, { pid: NO_PROCESS })).toThrow(RestoreLockHeldError);

    const logFile = join(dir, "tomo.log");
    writeFileSync(logFile, "x".repeat(200));
    writeFileSync(`${logFile}.rotate-lock`, "1");
    const stream = new RotatingLogFile(logFile, { write: () => true, reopen: () => {}, once: () => {} }, { checkIntervalMs: 0, report: () => {} });
    stream.configure({ maxBytes: 100, keep: 2 });
    stream.check();
    expect(listRotated(logFile)).toEqual([]);
    expect(readFileSync(`${logFile}.rotate-lock`, "utf8")).toBe("1");
  });
});

describe("pid reuse", () => {
  // Without the identity check, a SIGKILLed daemon whose pid is inherited by
  // some other long-lived process pins `acquirePidFile` into refusing forever,
  // and under launchd KeepAlive that is a relaunch loop.
  const foreignIdentity = "Thu Jan  1 00:00:00 1970 /some/other/process --that-is-not-tomo";

  it("recognises that the pid is alive but is no longer the recorded process", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isRecordedProcessLive({ pid: process.pid, identity: foreignIdentity })).toBe(false);
  });

  it("takes over a pid file whose pid was recycled", () => {
    writeFileSync(pidFile, `${process.pid}\n${foreignIdentity}\n`);
    expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: true, tookOverStale: process.pid });
  });

  it("reaps a recycled-pid file rather than reporting a running daemon", () => {
    writeFileSync(pidFile, `${process.pid}\n${foreignIdentity}\n`);
    expect(getRunningPid(pidFile)).toBeNull();
    expect(existsSync(pidFile)).toBe(false);
  });

  it("still trusts the pid when the recorded identity matches", () => {
    writeFileSync(pidFile, `${process.pid}\n${processIdentity(process.pid)}\n`);
    expect(getRunningPid(pidFile)).toBe(process.pid);
  });
});

describe("a CLI whose time zone, locale or width differs from the daemon's", () => {
  const elsewhere = () => {
    vi.stubEnv("TZ", process.env.TZ === "Asia/Tokyo" ? "America/New_York" : "Asia/Tokyo");
    vi.stubEnv("LC_ALL", "fr_FR.UTF-8");
    vi.stubEnv("COLUMNS", "40");
  };
  afterEach(() => { vi.unstubAllEnvs(); });

  it("still finds the running daemon", () => {
    acquirePidFile(pidFile, process.pid);
    elsewhere();
    expect(getRunningPid(pidFile)).toBe(process.pid);
    expect(acquirePidFile(pidFile, NO_PROCESS)).toEqual({ ok: false, holder: process.pid });
  });

  it("finds one that an earlier version recorded (an upgrade), and leaves its file alone", () => {
    const text = `${process.pid}\n${processIdentity(process.pid)}\n`;
    writeFileSync(pidFile, text);
    vi.stubEnv("TZ", process.env.TZ === "Asia/Tokyo" ? "America/New_York" : "Asia/Tokyo");
    expect(processIdentity(process.pid)).not.toBe(text.split("\n")[1]);
    expect(getRunningPid(pidFile)).toBe(process.pid);
    expect(readFileSync(pidFile, "utf-8")).toBe(text);
  });

  it("keeps line 2 as an earlier version reads it (a downgrade)", () => {
    acquirePidFile(pidFile, process.pid);
    expect(readFileSync(pidFile, "utf-8").split("\n")[1]).toBe(processIdentity(process.pid));
  });

  it("tells a recycled pid by the stable line", () => {
    writeFileSync(pidFile, `${process.pid}\n${processIdentity(process.pid)}\nThu Jan 1 00:00:00 1970 other\n`);
    expect(getRunningPid(pidFile)).toBeNull();
  });
});

describe("processIdentity", () => {
  it("fingerprints a live process and returns null for a dead one", () => {
    const mine = processIdentity(process.pid);
    expect(mine).toBeTruthy();
    expect(mine).toContain("node");          // our own argv
    expect(processIdentity(deadPid())).toBeNull();
  });
});

describe("the stop budget", () => {
  it("is long enough for a graceful shutdown", () => {
    // agent.stop() waits for the in-flight assistant response, which takes
    // tens of seconds. A shorter deadline reports failure on a HEALTHY stop
    // and advises `kill -9`, destroying the in-flight turn's inbound record.
    expect(DAEMON_STOP_TIMEOUT_MS).toBeGreaterThanOrEqual(33_000);
    expect(DAEMON_STOP_TIMEOUT_MS).toBe(60_000);
  });
});

describe("releasePidFile", () => {
  it("removes the file when it names us", () => {
    acquirePidFile(pidFile, NO_PROCESS);
    releasePidFile(pidFile, NO_PROCESS);
    expect(existsSync(pidFile)).toBe(false);
  });

  it("leaves a successor's claim alone", () => {
    // A slow-exiting daemon must not delete the pid file its replacement has
    // already acquired — that would re-open the double-start hole.
    writeFileSync(pidFile, "999");
    releasePidFile(pidFile, NO_PROCESS);
    expect(readFileSync(pidFile, "utf-8")).toBe("999");
  });

  it("is a no-op when the directory exists but the file is gone", () => {
    // Unlike a missing directory, this one goes through the lock: the lock is
    // taken and released, and nothing is left behind.
    expect(existsSync(pidFile)).toBe(false);
    expect(() => releasePidFile(pidFile, NO_PROCESS)).not.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});

const FIXTURE = fileURLToPath(new URL("./fixtures/pidfile-race.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

interface RacerLine { pid: number; ok: boolean; holder?: number | null; tookOverStale?: number | null }

interface Racer { ready: Promise<void>; result: Promise<RacerLine>; child: ReturnType<typeof spawn> }

/** Start one racer child; `ready` settles once it is loaded and waiting for the go-time, `result` on the JSON line it prints. */
function race(): Racer {
  const child = spawn(TSX, [FIXTURE, pidFile], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let onReady!: () => void;
  let notReady!: (e: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { onReady = resolve; notReady = reject; });
  const result = new Promise<RacerLine>((resolve, reject) => {
    child.stdout.on("data", (c) => {
      out += String(c);
      if (out.split("\n").includes("ready")) onReady();
      const line = out.split("\n").find((l) => l.trim().startsWith("{"));
      if (line) resolve(JSON.parse(line));
    });
    child.stderr.on("data", (c) => { err += String(c); });
    child.on("error", (e) => { notReady(e); reject(e); });
    child.on("exit", () => {
      notReady(new Error(`racer exited before it was ready: ${err}`));
      const line = out.split("\n").find((l) => l.trim().startsWith("{"));
      if (line) resolve(JSON.parse(line));
      else reject(new Error(`racer produced no result: ${err}`));
    });
  });
  return { ready, result, child };
}

/**
 * Start six racers and, once every one is loaded, send them all the SAME
 * absolute go-time a little ahead, so they hit the call in one millisecond.
 */
async function raceSix(): Promise<Racer[]> {
  const racers = Array.from({ length: 6 }, () => race());
  // Observed here so a racer killed after another failed does not add an unhandled rejection.
  for (const r of racers) r.result.catch(() => {});
  try {
    await Promise.all(racers.map((r) => r.ready));
  } catch (err) {
    for (const r of racers) r.child.kill("SIGKILL");
    throw err;
  }
  const goAt = Date.now() + 100;
  for (const r of racers) r.child.stdin?.write(`${goAt}\n`);
  return racers;
}

describe("acquirePidFile across real processes", () => {
  // The property under test is cross-process, so it cannot be observed in a
  // single process: `acquirePidFile` is synchronous, so an in-process "race"
  // is always serialised. Six real children released at one go-time exercise
  // the actual create/EEXIST boundary in the kernel.
  it("lets exactly one of six concurrent processes win", { timeout: 60_000 }, async () => {
    const racers = await raceSix();
    try {
      const results = await Promise.all(racers.map((r) => r.result));

      const winners = results.filter((r) => r.ok);
      expect(winners).toHaveLength(1);

      // Every loser must name the winner — not 0, not each other. A loser that
      // reported a different holder would mean two daemons believed they were
      // alone.
      const winnerPid = winners[0].pid;
      for (const loser of results.filter((r) => !r.ok)) {
        expect(loser.holder).toBe(winnerPid);
      }
    } finally {
      // Only now: the winner holds the file until its stdin closes, so no
      // late-starting racer can inherit a stale file and legitimately win too.
      for (const r of racers) { r.child.stdin?.end(); r.child.kill("SIGKILL"); }
    }
  });
});

describe("acquirePidFile across real processes, over a shared STALE file", () => {
  // The dangerous case is not an empty slot but a stale file every racer
  // judges takeable at once: without the takeover lock, the second racer's
  // already-decided unlink deletes the first racer's freshly published claim
  // and both "win".
  it("lets exactly one of six concurrent processes take it over", { timeout: 60_000 }, async () => {
    const stale = deadPid();
    writeFileSync(pidFile, `${stale}\n`);
    const racers = await raceSix();
    try {
      const results = await Promise.all(racers.map((r) => r.result));
      const winners = results.filter((r) => r.ok);
      expect(winners).toHaveLength(1);
      expect(winners[0].tookOverStale).toBe(stale);
      for (const loser of results.filter((r) => !r.ok)) {
        expect(loser.holder).toBe(winners[0].pid);
      }
      expect(readPidFileRecord(pidFile)?.pid).toBe(winners[0].pid);
    } finally {
      for (const r of racers) { r.child.stdin?.end(); r.child.kill("SIGKILL"); }
    }
  });
});

describe("stopRecordedDaemon", () => {
  const children: ReturnType<typeof spawn>[] = [];
  afterEach(() => { for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } } });

  /** Spawn a child and resolve its pid only once it has printed "ready" — i.e. after its handlers are installed. */
  function child(script: string): Promise<number> {
    const c = spawn(process.execPath, ["-e", `${script}; process.stdout.write("ready\\n");`], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(c);
    return new Promise((resolve) => c.stdout!.once("data", () => resolve(c.pid!)));
  }

  it("is a no-op on a stale file and leaves it for the next acquirer", async () => {
    writeFileSync(pidFile, `${deadPid()}\n`);
    expect(await stopRecordedDaemon(pidFile)).toBeNull();
    expect(existsSync(pidFile)).toBe(true);
  });

  it("waits for a cooperative daemon and does not unlink its claim itself", async () => {
    const pid = await child(`process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300)); setInterval(() => {}, 1000)`);
    writeFileSync(pidFile, `${pid}\n${processIdentity(pid)}\n`);
    const res = await stopRecordedDaemon(pidFile, { wait: (p, t) => waitForExit(p, t, 50) });
    expect(res).toEqual({ pid, stopped: true });
    expect(isPidAlive(pid)).toBe(false);
    // Releasing the claim is the daemon's job (or the next acquirer's).
    expect(existsSync(pidFile)).toBe(true);
  });

  it("throws rather than report a daemon that ignores SIGTERM as stopped", async () => {
    const pid = await child(`process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)`);
    writeFileSync(pidFile, `${pid}\n${processIdentity(pid)}\n`);
    await expect(stopRecordedDaemon(pidFile, { timeoutMs: 500, wait: (p, t) => waitForExit(p, t, 50) }))
      .rejects.toThrow(`kill -9 ${pid}`);
    expect(isPidAlive(pid)).toBe(true);
    expect(existsSync(pidFile)).toBe(true);
  });
});
