import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, utimesSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import pino from "pino";
import { listRotated, RotatingLogFile } from "../src/log-rotation.js";

// Real files, real timers: give a loaded machine room.
vi.setConfig({ testTimeout: 60_000 });

const ROOT = mkdtempSync(join(tmpdir(), "tomo-test-log-rotation-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let dir: string;
let path: string;
const open: RotatingLogFile[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(ROOT, "case-"));
  path = join(dir, "tomo.log");
});
afterEach(() => {
  for (const s of open.splice(0)) s.stop();
});

/** A real sonic-boom destination (what the daemon uses), wrapped. */
function stream(opts: { sync?: boolean; settleMs?: number; report?: (line: string) => void; isAlive?: (pid: number) => boolean } = {}) {
  const dest = pino.destination({ dest: path, sync: opts.sync ?? true, mkdir: true });
  // A clock that moves a few seconds per reading, so the write-triggered size
  // check (throttled to once a second) runs on every write here.
  let t = 0;
  const s = new RotatingLogFile(path, dest, { checkIntervalMs: 0, settleMs: opts.settleMs ?? 0, report: opts.report ?? (() => {}), isAlive: opts.isAlive, now: () => (t += 5_000) });
  open.push(s);
  return { s, dest };
}

const line = (i: number) => `${JSON.stringify({ i, msg: "x".repeat(80) })}\n`;

/** Every line in the live file and all rotated files, oldest first. */
function allLines(): number[] {
  const rotated = listRotated(path).sort((a, b) => b.index - a.index);
  const out: number[] = [];
  for (const r of rotated) {
    const raw = readFileSync(join(dir, r.name));
    const text = (r.gz ? gunzipSync(raw) : raw).toString("utf8");
    for (const l of text.split("\n")) if (l) out.push((JSON.parse(l) as { i: number }).i);
  }
  if (existsSync(path)) for (const l of readFileSync(path, "utf8").split("\n")) if (l) out.push((JSON.parse(l) as { i: number }).i);
  return out;
}

/**
 * Wait until everything written has landed: an async sonic-boom's flush()
 * calls back at once (minLength 0), so wait for the files themselves to stop
 * changing, and for any compression to finish.
 */
async function flushed(_dest: ReturnType<typeof pino.destination>, s: RotatingLogFile): Promise<void> {
  const snapshot = () => readdirSync(dir).sort().map((n) => `${n}:${statSync(join(dir, n)).size}`).join(",");
  let last = "";
  for (let stable = 0; stable < 3;) {
    await s.idle();
    await new Promise((r) => setTimeout(r, 20));
    const now = snapshot();
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
}

describe("RotatingLogFile", () => {
  it("rotates past the limit, keeps .1 plain for readers, gzips older files, and loses no line", async () => {
    const { s, dest } = stream();
    s.configure({ maxBytes: 2_000, keep: 3 });
    for (let i = 0; i < 100; i++) s.write(line(i));
    await flushed(dest, s);

    const names = readdirSync(dir).sort();
    expect(names).toContain("tomo.log.1");
    expect(names).toContain("tomo.log.2.gz");
    expect(names).toContain("tomo.log.3.gz");
    expect(names.some((n) => n.startsWith("tomo.log.4"))).toBe(false);
    expect(names.some((n) => n.endsWith(".tmp") || n.endsWith("rotate-lock"))).toBe(false);
    expect(statSync(path).size).toBeLessThan(2_000 + 200);

    // Nothing lost within what is kept: the newest lines, in order, with no gap.
    const kept = allLines();
    expect(kept.at(-1)).toBe(99);
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, k) => 100 - kept.length + k));
  });

  it("loses no line with the asynchronous destination the daemon uses", async () => {
    const { s, dest } = stream({ sync: false });
    await new Promise((r) => dest.once("ready", r));
    s.configure({ maxBytes: 5_000, keep: 50 });
    const n = 2_000;
    // In bursts, as a daemon logs: the size check sees what has reached the
    // file, and the writes of the next burst race the rename and reopen.
    for (let i = 0; i < n; i++) {
      s.write(line(i));
      if (i % 50 === 49) await new Promise((r) => setTimeout(r, 2));
    }
    await flushed(dest, s);
    // Fewer rotations than size alone would give: none starts while a compression runs.
    expect(listRotated(path).length).toBeGreaterThanOrEqual(2);
    expect(allLines()).toEqual(Array.from({ length: n }, (_, i) => i));
  });

  it("does not rotate before configure() (a CLI process sharing the file)", () => {
    const { s } = stream();
    for (let i = 0; i < 100; i++) s.write(line(i));
    s.check();
    expect(listRotated(path)).toEqual([]);
  });

  it("rotates an already oversized log as soon as it is configured, gzipping the oversized .1", async () => {
    writeFileSync(path, Array.from({ length: 200 }, (_, i) => line(i)).join(""));
    const { s, dest } = stream();
    s.configure({ maxBytes: 1_000, keep: 5 });
    s.write(line(200));
    await flushed(dest, s);
    expect(existsSync(`${path}.1`)).toBe(false);
    expect(existsSync(`${path}.1.gz`)).toBe(true);
    expect(allLines()).toEqual(Array.from({ length: 201 }, (_, i) => i));
  });

  it("reopens instead of writing into a file someone else renamed or deleted", async () => {
    const { s, dest } = stream();
    s.write(line(1));
    renameSync(path, `${path}.moved`);
    s.check();
    s.write(line(2));
    await flushed(dest, s);
    expect(readFileSync(`${path}.moved`, "utf8")).toBe(line(1));
    expect(readFileSync(path, "utf8")).toBe(line(2));

    unlinkSync(path);
    s.check();
    s.write(line(3));
    await flushed(dest, s);
    expect(readFileSync(path, "utf8")).toBe(line(3));
  });

  it("leaves the rotation to a live process holding the lock, and takes over a dead one's", async () => {
    writeFileSync(`${path}.rotate-lock`, "999999");
    const alive = { value: true };
    const { s, dest } = stream({ isAlive: () => alive.value });
    s.configure({ maxBytes: 1_500, keep: 2 });
    for (let i = 0; i < 20; i++) s.write(line(i));
    s.check();
    expect(listRotated(path)).toEqual([]);

    alive.value = false;
    s.check();
    await flushed(dest, s);
    expect(listRotated(path).map((r) => r.name)).toEqual(["tomo.log.1"]);
    expect(existsSync(`${path}.rotate-lock`)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("does not take over a lock it cannot read: it may be a live holder's", () => {
    const lock = `${path}.rotate-lock`;
    writeFileSync(lock, "999999");
    chmodSync(lock, 0o000);
    const { s } = stream({ isAlive: () => false });
    s.configure({ maxBytes: 1_500, keep: 2 });
    for (let i = 0; i < 20; i++) s.write(line(i));
    s.check();
    expect(listRotated(path)).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("does not rotate onto a .1 it could not see: a folder it cannot list stops the rotation", () => {
    writeFileSync(`${path}.1`, "the previous rotation\n");
    writeFileSync(path, Array.from({ length: 50 }, (_, i) => line(i)).join(""));
    const reports: string[] = [];
    const { s } = stream({ report: (l) => reports.push(l) });
    chmodSync(dir, 0o300); // write and search, no read: readdir fails, rename would not
    try {
      expect(() => listRotated(path)).toThrow();
      s.configure({ maxBytes: 1_000, keep: 5 });
      s.write(line(50));
      s.check();
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(readFileSync(`${path}.1`, "utf8")).toBe("the previous rotation\n");
    expect(reports.join("")).toMatch(/rotat/);
  });

  it("reports a failure once on stderr, not on every write", () => {
    const reports: string[] = [];
    const { s } = stream({ report: (l) => reports.push(l) });
    writeFileSync(path, "x".repeat(1_000));
    // `.1` is a non-empty directory: the shift cannot remove it, so the rotation fails.
    mkdirSync(join(`${path}.1`, "x"), { recursive: true });
    s.configure({ maxBytes: 100, keep: 1 });
    s.check();
    s.check();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("log rotation");
  });

  it("does not compress a rotated file that was written to moments ago (another process may still hold it)", async () => {
    writeFileSync(path, Array.from({ length: 200 }, (_, i) => line(i)).join(""));
    // Idle for an hour: only the rename itself (ctime) says it was rotated just now.
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(path, hourAgo, hourAgo);
    const { s, dest } = stream({ settleMs: 60_000 });
    s.configure({ maxBytes: 1_000, keep: 5 });
    s.write(line(200));
    await flushed(dest, s);
    // Oversized, but fresh: kept plain for now.
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(existsSync(`${path}.1.gz`)).toBe(false);
  });

  it("drops a line instead of throwing when the destination cannot write", () => {
    const reports: string[] = [];
    const dest = { fd: -1, write: () => { throw new RangeError("fd out of range"); }, reopen: () => {}, once: () => undefined };
    const s = new RotatingLogFile(path, dest, { checkIntervalMs: 0, report: (l) => reports.push(l) });
    open.push(s);
    expect(s.write(line(1))).toBe(false);
    expect(s.write(line(2))).toBe(false);
    expect(reports).toHaveLength(1);
  });

  it("stops writing to a destination whose open failed, and recovers once the file can be opened", async () => {
    const blocked = join(dir, "missing-dir", "tomo.log");
    // A file where the directory should be: the open fails (ENOTDIR), as on a full disk.
    writeFileSync(join(dir, "missing-dir"), "");
    const dest = pino.destination({ dest: blocked, sync: false });
    const errors: Error[] = [];
    dest.on("error", (e: Error) => errors.push(e));
    const reports: string[] = [];
    let t = 0;
    const s = new RotatingLogFile(blocked, dest, { checkIntervalMs: 0, report: (l) => reports.push(l), now: () => (t += 5_000) });
    open.push(s);
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    expect(() => { s.write(line(1)); s.write(line(2)); }).not.toThrow();
    expect(reports).toHaveLength(1);
    // The disk is back.
    rmSync(join(dir, "missing-dir"));
    mkdirSync(join(dir, "missing-dir"));
    await vi.waitFor(() => {
      s.check();
      expect(existsSync(blocked)).toBe(true);
    });
    await vi.waitFor(() => expect("fd" in dest && typeof dest.fd === "number" && dest.fd >= 0).toBe(true));
    // Give an asynchronous throw time to surface (sonic-boom throws if asked to close fd -1).
    await new Promise((r) => setTimeout(r, 100));
    s.write(line(3));
    await vi.waitFor(() => expect(readFileSync(blocked, "utf8")).toBe(line(3)));
  });
});
