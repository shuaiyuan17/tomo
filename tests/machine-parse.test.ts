import { describe, expect, it } from "vitest";
import { btrfsSource, cleanName, parseCpuTime, parseMeminfo, parsePageSize, parsePs, parseProcStat, parsePsi, parseStat, parseSysctl, parseVmStat } from "../src/machine/parse.js";

describe("macOS readers", () => {
  it("reads ps, names with spaces included, and skips what is not a row", () => {
    expect(parsePs([
      "    1     0   1:02.50  23360 launchd         ",
      "  487     1  12:00.05 204800 Activity Monitor",
      "  500   487 1-02:03:04  1024 long-runner",
      "garbage", "",
    ].join("\n"))).toEqual([
      { pid: 1, ppid: 0, cpuMs: 62_500, rssBytes: 23360 * 1024, name: "launchd" },
      { pid: 487, ppid: 1, cpuMs: 720_050, rssBytes: 204800 * 1024, name: "Activity Monitor" },
      { pid: 500, ppid: 487, cpuMs: ((26 * 60 + 3) * 60 + 4) * 1000, rssBytes: 1024 * 1024, name: "long-runner" },
    ]);
  });

  it("reads minutes past an hour as ps writes them", () => {
    expect(parseCpuTime("1234:56.78")).toBe(1234 * 60_000 + 56_780);
    expect(parseCpuTime("-")).toBeNull();
  });

  it("counts memory in use as app + wired + compressed, not the file cache", () => {
    const text = ["Mach Virtual Memory Statistics: (page size of 16384 bytes)", "Pages free:        100.", "Pages wired down:    200.",
      "Pages purgeable:     50.", "File-backed pages:  900.", "Anonymous pages:    400.", "Pages stored in compressor: 999.", "Pages occupied by compressor: 300."].join("\n");
    expect(parseVmStat(text, 16384 * 2000)).toEqual({ totalBytes: 16384 * 2000, usedBytes: (400 - 50 + 200 + 300) * 16384 });
    expect(parseVmStat(text.replace("Anonymous", "Other"), 16384 * 2000)).toBeNull();
  });

  it("takes swap and pressure each on its own", () => {
    const swap = "vm.swapusage: total = 2048.00M  used = 512.50M  free = 1535.50M  (encrypted)";
    expect(parseSysctl(`${swap}\nkern.memorystatus_vm_pressure_level: 2\n`)).toEqual({ swap: { totalBytes: 2048 * 1024 ** 2, usedBytes: 512.5 * 1024 ** 2 }, pressure: "warning" });
    expect(parseSysctl(swap).pressure).toBeNull();
    expect(parseSysctl("kern.memorystatus_vm_pressure_level: 4")).toEqual({ swap: null, pressure: "critical" });
  });
});

describe("Linux readers", () => {
  const stat = (name: string) => `42 (${name}) S 7 42 42 0 -1 4194304 1 0 0 0 150 50 9 9 20 0 11 0 98765 1000000 250 18446744073709551615 1 1`;
  it("reads /proc/<pid>/stat, whatever the name holds", () => {
    expect(parseProcStat(stat("node"), 4096)).toEqual({ pid: 42, ppid: 7, name: "node", cpuMs: 2000, rssBytes: 250 * 4096, startedAt: "98765" });
    expect(parseProcStat(stat("a) R 1 (b"), 4096)).toMatchObject({ ppid: 7, name: "a) R 1 (b" });
    expect(parseProcStat("42 (cut", 4096)).toBeNull();
  });
  it("counts waiting for a disk as idle, and guests once", () => {
    expect(parseStat("cpu  10 0 5 50 800 1 2 2 10 0\ncpu0 5 0 2 25 400 0 1 1 5 0\ncpu1 5 0 3 25 400 1 1 1 5 0\nintr 1\n")).toEqual({ busy: 20, total: 870, cores: 2 });
    expect(parseStat("intr 1")).toBeNull();
  });
  it("knows two btrfs subvolumes for one disk, and leaves other file systems alone", () => {
    const info = ["22 1 0:30 /root / rw - btrfs /dev/sda2 rw", "23 22 0:30 /home /home rw shared:1 - btrfs /dev/sda2 rw", "24 22 8:1 / /mnt/my\\040disk rw - ext4 /dev/sdb1 rw"].join("\n");
    expect([btrfsSource(info, "/"), btrfsSource(info, "/home/a"), btrfsSource(info, "/homestead"), btrfsSource(info, "/mnt/my disk/x")]).toEqual(["/dev/sda2", "/dev/sda2", "/dev/sda2", null]);
  });
  it("reads meminfo, pressure and the page size", () => {
    expect(parseMeminfo("MemTotal:       1000 kB\nMemFree: 10 kB\nMemAvailable:    400 kB\nSwapTotal:       0 kB\nSwapFree:        0 kB\n"))
      .toEqual({ memory: { totalBytes: 1000 * 1024, usedBytes: 600 * 1024 }, swap: { totalBytes: 0, usedBytes: 0 } });
    expect(parseMeminfo("MemTotal: 1000 kB")).toEqual({ memory: null, swap: null });
    const psi = (some: number, full: number) => `some avg10=${some}.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=${full}.00 avg60=0.00 avg300=0.00 total=1\n`;
    expect([parsePsi(psi(0, 0)), parsePsi(psi(12, 3)), parsePsi(psi(40, 15)), parsePsi("")]).toEqual(["normal", "warning", "critical", null]);
    expect(parsePageSize("5500-5600 r-xp\nSize: 4 kB\nKernelPageSize:       16 kB\n")).toBe(16384);
    expect(parsePageSize("")).toBe(4096);
  });
});

it("keeps a name to one clean line, without a path", () => {
  expect(cleanName("/Users/someone/private/tool")).toBe("tool");
  expect(cleanName("kworker/0:1")).toBe("kworker/0:1");
  expect(["private/key", "private/123", "--token=secret", "tool --key abc", "TOKEN=abc", "ksoftirqd/3", "kworker/u8:2-events", "swift-frontend", "Code - Insiders"].map(cleanName))
    .toEqual(["key", "123", "?", "tool", "?", "ksoftirqd/3", "kworker/u8:2-events", "swift-frontend", "Code - Insiders"]);
  expect(cleanName("a\u0000b‮c")).toBe("a b c");
  expect(cleanName("x".repeat(500))).toHaveLength(64);
});
