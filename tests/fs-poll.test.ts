import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathStamp, pollForChanges } from "../src/fs-poll.js";

/**
 * `denied`: folders whose entries' lstat fails with EACCES, as a folder that
 * cannot be looked into does for any user but root. `faked`: paths whose
 * lstat returns the given stats, to change one field while the rest hold.
 */
const { denied, faked } = vi.hoisted(() => ({ denied: new Set<string>(), faked: new Map<string, object>() }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const lstatSync = ((path: string, ...rest: unknown[]) => {
    if ([...denied].some((dir) => String(path).startsWith(`${dir}/`))) throw Object.assign(new Error(`EACCES: permission denied, lstat '${String(path)}'`), { code: "EACCES" });
    const fake = faked.get(String(path));
    if (fake) return fake;
    return (real.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.lstatSync;
  return { ...real, lstatSync };
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tomo-fs-poll-")); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  denied.clear();
  faked.clear();
  rmSync(root, { recursive: true, force: true });
});

/** A fixed mtime, so two writes the test makes have the same timestamps whatever the filesystem's clock. */
const SAME_TIME = new Date("2026-01-01T00:00:00Z");

describe("pathStamp", () => {
  it("is '-' for nothing there, also under a missing folder or a file", () => {
    expect(pathStamp(join(root, "none"))).toBe("-");
    expect(pathStamp(join(root, "no-dir", "file"))).toBe("-");
    writeFileSync(join(root, "file"), "x");
    expect(pathStamp(join(root, "file", "below"))).toBe("-");
  });

  it("differs after a create, an in-place write, a replace by rename and a delete", () => {
    const path = join(root, "f");
    const missing = pathStamp(path);
    writeFileSync(path, "one");
    const created = pathStamp(path);
    expect(created).not.toBe(missing);

    writeFileSync(path, "two");
    utimesSync(path, SAME_TIME, SAME_TIME);
    const before = pathStamp(path);
    writeFileSync(path, "thr");
    utimesSync(path, SAME_TIME, new Date(SAME_TIME.getTime() + 1));
    expect(pathStamp(path)).not.toBe(before);

    const sameSize = pathStamp(path);
    writeFileSync(path, "longer");
    expect(pathStamp(path)).not.toBe(sameSize);

    const tmp = join(root, "f.tmp");
    writeFileSync(tmp, "LONGER");
    utimesSync(tmp, SAME_TIME, SAME_TIME);
    utimesSync(path, SAME_TIME, SAME_TIME);
    const old = pathStamp(path);
    renameSync(tmp, path);
    expect(pathStamp(path)).not.toBe(old);

    rmSync(path);
    expect(pathStamp(path)).toBe("-");
  });

  it("each of inode, size, mtime and ctime alone tells two stamps apart", () => {
    const path = join(root, "stubbed");
    const base = { ino: 7n, size: 3n, mtimeNs: 1_000_000_000n, ctimeNs: 1_000_000_000n, mode: 0o100644n };
    const stampOf = (stats: object) => { faked.set(path, stats); return pathStamp(path); };
    const first = stampOf(base);
    expect(stampOf({ ...base })).toBe(first);
    // A rename onto the path, same size and times.
    expect(stampOf({ ...base, ino: 8n })).not.toBe(first);
    expect(stampOf({ ...base, size: 4n })).not.toBe(first);
    // A write whose ctime the kernel's clock had not moved for, or the reverse.
    expect(stampOf({ ...base, mtimeNs: base.mtimeNs + 1n })).not.toBe(first);
    expect(stampOf({ ...base, ctimeNs: base.ctimeNs + 1n })).not.toBe(first);
  });

  it("does not follow a link", () => {
    writeFileSync(join(root, "target"), "x");
    symlinkSync(join(root, "target"), join(root, "link"));
    const link = pathStamp(join(root, "link"));
    expect(link).not.toBe(pathStamp(join(root, "target")));
    writeFileSync(join(root, "target"), "longer");
    expect(pathStamp(join(root, "link"))).toBe(link);
    rmSync(join(root, "target"));
    expect(pathStamp(join(root, "link"))).toBe(link);
  });

  it("throws, rather than saying '-', for a path it cannot look at", () => {
    const dir = join(root, "locked");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "x");
    denied.add(dir);
    try {
      expect(() => pathStamp(join(dir, "f"))).toThrow(expect.objectContaining({ code: "EACCES" }));
    } finally { denied.clear(); }
  });
});

describe("pollForChanges", () => {
  beforeEach(() => { vi.useFakeTimers(); });

  function poll(read: () => string, intervalMs = 1_000) {
    const onChange = vi.fn();
    const signature = vi.fn(read);
    const stop = pollForChanges({ intervalMs, signature, onChange });
    return { onChange, signature, stop };
  }

  it("what is there at the start is not a change; a change fires once, on the next tick", () => {
    let value = "a";
    const { onChange, stop } = poll(() => value);
    vi.advanceTimersByTime(3_000);
    expect(onChange).not.toHaveBeenCalled();
    value = "b";
    vi.advanceTimersByTime(999);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
  });

  it("a poll that cannot tell changes nothing, and the next one reads again", () => {
    let value: string | Error = "a";
    const { onChange, signature, stop } = poll(() => { if (value instanceof Error) throw value; return value; });
    value = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.advanceTimersByTime(3_000);
    expect(onChange).not.toHaveBeenCalled();
    expect(signature).toHaveBeenCalledTimes(4);
    // Readable again and as it was: nothing happened.
    value = "a";
    vi.advanceTimersByTime(1_000);
    expect(onChange).not.toHaveBeenCalled();
    // Changed while it could not be read: seen once it can.
    value = Object.assign(new Error("io"), { code: "EIO" });
    vi.advanceTimersByTime(1_000);
    value = "b";
    vi.advanceTimersByTime(1_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
  });

  it("with no baseline at all, the first read that works is a change", () => {
    let fail = true;
    const { onChange, stop } = poll(() => { if (fail) throw new Error("EIO"); return "a"; });
    vi.advanceTimersByTime(2_000);
    expect(onChange).not.toHaveBeenCalled();
    fail = false;
    vi.advanceTimersByTime(1_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
  });

  it("a handler that throws does not stop the polling", () => {
    let value = 0;
    const onChange = vi.fn(() => { throw new Error("handler"); });
    const stop = pollForChanges({ intervalMs: 1_000, signature: () => String(value), onChange });
    value = 1;
    vi.advanceTimersByTime(1_000);
    value = 2;
    vi.advanceTimersByTime(1_000);
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
  });

  it("nothing fires after stop, and no timer is left", () => {
    let value = "a";
    const { onChange, signature, stop } = poll(() => value);
    stop();
    value = "b";
    vi.advanceTimersByTime(10_000);
    expect(onChange).not.toHaveBeenCalled();
    expect(signature).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop from inside the handler ends it there", () => {
    let value = 0;
    let stop = () => {};
    const onChange = vi.fn(() => stop());
    stop = pollForChanges({ intervalMs: 1_000, signature: () => String(value), onChange });
    value = 1;
    vi.advanceTimersByTime(1_000);
    value = 2;
    vi.advanceTimersByTime(5_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a slow poll does not overlap the next: the next is armed when it ends", () => {
    let inPoll = false;
    let overlapped = false;
    let calls = 0;
    const signature = () => {
      if (inPoll) overlapped = true;
      inPoll = true;
      calls++;
      // This poll takes three intervals: any timer due meanwhile would run now.
      if (calls === 2) vi.advanceTimersByTime(3_000);
      inPoll = false;
      return "same";
    };
    const stop = pollForChanges({ intervalMs: 1_000, signature, onChange: () => {} });
    vi.advanceTimersByTime(1_000);
    expect(calls).toBe(2);
    expect(overlapped).toBe(false);
    vi.advanceTimersByTime(999);
    expect(calls).toBe(2);
    vi.advanceTimersByTime(1);
    expect(calls).toBe(3);
    stop();
  });

  it("never keeps the process alive", () => {
    vi.useRealTimers();
    const unref = vi.fn();
    vi.spyOn(globalThis, "setTimeout").mockImplementation((() => ({ unref })) as unknown as typeof setTimeout);
    const stop = pollForChanges({ intervalMs: 1_000, signature: () => "a", onChange: () => {} });
    expect(unref).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    stop();
  });

  it("on real files: a folder polled until it appears, then create, modify, delete and replace", () => {
    const dir = join(root, "later");
    const file = join(dir, "trigger");
    const onChange = vi.fn();
    const stop = pollForChanges({ intervalMs: 1_000, signature: () => pathStamp(file), onChange });
    const tick = () => vi.advanceTimersByTime(1_000);
    tick();
    expect(onChange).toHaveBeenCalledTimes(0);
    mkdirSync(dir);
    tick();
    expect(onChange).toHaveBeenCalledTimes(0);
    writeFileSync(file, "1");
    tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    writeFileSync(file, "12");
    tick();
    expect(onChange).toHaveBeenCalledTimes(2);
    writeFileSync(join(dir, "tmp"), "34");
    renameSync(join(dir, "tmp"), file);
    tick();
    expect(onChange).toHaveBeenCalledTimes(3);
    rmSync(file);
    tick();
    expect(onChange).toHaveBeenCalledTimes(4);
    rmSync(dir, { recursive: true });
    tick();
    expect(onChange).toHaveBeenCalledTimes(4);
    stop();
  });
});
