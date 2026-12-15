import type { WebMachine, WebMachineProcess } from "../../src/web/protocol.js";

const GIB = 1024 ** 3, MIB = 1024 ** 2, GB = 1000 ** 3;
const MINUTE = 60_000;

/** A machine answering everything, an hour into its curve: busy a while ago, calm now, its memory tight. Synthetic. */
export function machineFixture(now: number): WebMachine {
  const process = (pid: number, name: string, cpuPercent: number, memoryMib: number, kind: WebMachineProcess["kind"] = null, session: WebMachineProcess["session"] = null): WebMachineProcess =>
    ({ pid, name, cpuPercent, memoryBytes: memoryMib * MIB, kind, session });
  const build = { kind: "task", taskId: "s12", title: "Garden app: bike shed page" } as const;
  return {
    sampledAt: now, platform: "macos",
    cpu: { percent: 41.6, cores: 10 },
    memory: { totalBytes: 16 * GIB, usedBytes: 12.6 * GIB, pressure: "warning" },
    swap: { totalBytes: 6 * GIB, usedBytes: 4.3 * GIB },
    load: [4.1, 9.6, 12.3], uptimeSeconds: 15 * 86_400 + 23 * 3_600,
    volumes: [
      { name: null, roles: ["system", "data", "workspace"], totalBytes: 245 * GB, usedBytes: 224 * GB, freeBytes: 21 * GB },
      { name: "Archive", roles: ["backup"], totalBytes: 2_000 * GB, usedBytes: 633 * GB, freeBytes: 1_367 * GB },
    ],
    tomo: { cpuPercent: 24.3, memoryBytes: 3.4 * GIB, count: 31 },
    processes: [
      process(812, "swift-frontend", 14.2, 612, "helper", build),
      process(301, "WindowServer", 6.1, 188),
      process(640, "claude", 4.8, 402, "claude", build),
      process(455, "Photos", 3.9, 530),
      process(702, "codex", 2.6, 148, "codex", { kind: "owner", taskId: null, title: null }),
      process(612, "claude", 1.2, 356, "claude", { kind: "owner", taskId: null, title: null }),
      process(600, "node", 0.9, 314, "daemon"),
      process(655, "claude", 0.4, 228, "claude", { kind: "group", taskId: null, title: "Book club" }),
      process(605, "node", 0.2, 82, "web"),
      process(610, "imsg", 0.1, 18, "channel"),
      process(118, "mds_stores", 0, 240),
    ],
    history: { stepMs: MINUTE, spanMs: 60 * MINUTE, points: Array.from({ length: 59 }, (_, i) => ({
      at: now - (59 - i) * MINUTE,
      // A build twenty minutes ago, over a low, uneven floor.
      cpuPercent: Math.round((18 + 7 * Math.sin(i / 2.3) + 4 * Math.sin(i * 1.7) + (i > 28 && i < 43 ? 62 * Math.sin(((i - 28) / 15) * Math.PI) : 0)) * 10) / 10,
      memoryPercent: Math.round((64 + 9 * Math.sin(i / 14) + (i > 30 ? 8 : 0) + 1.5 * Math.sin(i * 1.3)) * 10) / 10,
    })) },
  };
}
