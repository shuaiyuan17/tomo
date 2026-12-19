// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebMachine, WebMachineSession } from "../src/web/protocol.js";
import { MachineSessions } from "../src/web/machine-sessions.js";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { machineFixture } from "./helpers/machine-fixture.js";

let answer: (signal?: AbortSignal) => Promise<WebMachine>;
let asked = 0;
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  api: (_path: string, init?: { signal?: AbortSignal }) => { asked++; return answer(init?.signal); },
}));
const { Machine } = await import("../web/src/study-machine.js");
const { POLL_DEADLINE_MS } = await import("../web/src/study-data.js");
const { bytes, duration, sortProcesses, traces, volumePercent } = await import("../web/src/machine.js");
const { i18n } = await import("../web/src/i18n/index.js");

const NOW = Date.UTC(2026, 10, 14, 18, 30);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the Machine page", () => {
  let root: Root, host: HTMLElement;
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); asked = 0; host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
  afterEach(async () => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); Object.defineProperty(document, "hidden", { configurable: true, value: false }); await i18n.changeLanguage("en"); });
  const show = async (view: WebMachine) => { answer = async () => view; await act(async () => { root.render(<Machine reload={0} />); }); return host.textContent!; };

  it("says what each process is to Tomo, and for whom it works", async () => {
    const text = await show(machineFixture(NOW));
    for (const part of ["42%", "12.6 GB", "Pressure high", "Nearly full", "Archive", "Backups", "31 processes", "Up 15d 23h"]) expect(text).toContain(part);
    const build = host.querySelector('[data-pid="812"]')!.textContent;
    expect(build).toContain("Started by Tomo");
    expect(build).toContain("s12 · Garden app: bike shed page");
    expect(host.querySelector('[data-pid="301"]')!.textContent).toBe("WindowServer6.1%188 MB");
  });

  it("says so where a figure is missing, and shows the rest", async () => {
    const full = machineFixture(NOW);
    const text = await show({ ...full, cpu: { percent: null, cores: null }, memory: { totalBytes: null, usedBytes: null, pressure: null }, swap: null, load: null, uptimeSeconds: null,
      processes: null, tomo: null, history: { ...full.history, points: [] },
      volumes: [full.volumes[0]!, { name: null, roles: ["backup"], totalBytes: null, usedBytes: null, freeBytes: null }] });
    for (const part of ["Not available", "Load not available", "Swap not available", "Pressure not available", "Uptime not available", "Disk could not be read", "process list is not available", "System disk"]) expect(text).toContain(part);
  });

  it("is in Chinese too", async () => {
    await i18n.changeLanguage("zh-Hans");
    const text = await show(machineFixture(NOW));
    for (const part of ["压力偏高", "快满了", "系统盘", "Tomo 启动的", "已开机"]) expect(text).toContain(part);
  });

  it("asks every few seconds while visible, keeps the last figures when that fails, and says they are old", async () => {
    await show(machineFixture(NOW));
    expect(asked).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(asked).toBe(2);
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(asked).toBe(2);
    answer = async () => { throw new Error("down"); };
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(25_000); });
    expect(asked).toBeGreaterThan(3);
    expect(host.textContent).toContain("42%");
    expect(host.textContent).toContain("Not updating");
  });

  it("gives up on a request that never comes back, and goes on asking", async () => {
    await show(machineFixture(NOW));
    answer = (signal) => new Promise((_, reject) => { signal!.addEventListener("abort", () => reject(new Error("aborted"))); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(asked).toBe(2);
    answer = async () => ({ ...machineFixture(NOW), cpu: { percent: 7, cores: 10 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_DEADLINE_MS + 5_000); });
    expect(host.querySelector('[data-testid="machine-cpu"]')!.textContent).toBe("7%");
  });

  it("does not call the figures old the moment a hidden tab comes back", async () => {
    await show(machineFixture(NOW));
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    answer = () => new Promise(() => {});
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).not.toContain("Not updating");
  });
});

describe("the page's figures", () => {
  it("writes sizes and spans as the machine's own tools do", () => {
    expect([bytes(16 * 1024 ** 3, 1024), bytes(245e9, 1000), bytes(999.7 * 1024 ** 2, 1024), bytes(1023.8 * 1024 ** 2, 1024), bytes(0, 1024)]).toEqual(["16 GB", "245 GB", "1,000 MB", "1 GB", "0 byte"]);
    expect([duration(59), duration(3_700), duration(90_000)]).toEqual(["0m", "1h 1m", "1d 1h"]);
  });
  it("counts a disk by what is left for use", () => {
    expect(volumePercent({ name: null, roles: [], totalBytes: 100, usedBytes: 90, freeBytes: 5 })).toBe(95);
    expect(volumePercent({ name: null, roles: [], totalBytes: null, usedBytes: null, freeBytes: null })).toBeNull();
  });
  it("sorts either way", () => {
    const { processes } = machineFixture(NOW);
    expect(sortProcesses(processes!, "cpu")[0]!.name).toBe("swift-frontend");
    expect(sortProcesses(processes!, "memory").map((row) => row.name).slice(0, 2)).toEqual(["swift-frontend", "Photos"]);
  });
  it("breaks the curve where readings are missing, and ends it at the current one", () => {
    const view = machineFixture(NOW), minute = 60_000;
    const at = (n: number, cpuPercent: number | null) => ({ at: NOW - n * minute, cpuPercent, memoryPercent: 1 });
    // A failed reading, then a machine asleep for twenty minutes.
    const runs = traces({ ...view, history: { ...view.history, points: [at(40, 1), at(39, null), at(38, 2), at(37, 3), at(2, 4), at(1, 5)] } }, "cpuPercent");
    expect(runs.map((run) => run.map((point) => point.value))).toEqual([[1], [2, 3], [4, 5, 41.6]]);
  });
});

describe("which conversation a claude process runs", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tomo-machine-")); mkdirSync(join(root, "sessions")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });
  const record = (pid: number, value: unknown) => writeFileSync(join(root, "sessions", `${pid}.json`), typeof value === "string" ? value : JSON.stringify(value));

  it("goes by the CLI's own session record, asks once a minute, and has none where the record is of no use", async () => {
    record(1, { pid: 1, sessionId: "a" }); record(2, { pid: 9, sessionId: "b" }); record(3, "{"); record(4, { pid: 4, sessionId: "unknown" });
    const task: WebMachineSession = { kind: "task", taskId: "s1", title: "Build" };
    const asks: string[][] = [];
    let now = 0;
    const sessions = new MachineSessions(join(root, "projects", "ws"), (ids) => { asks.push([...ids]); return new Map(ids.has("a") ? [["a", task]] : []); }, () => now);
    expect([...await sessions.of([1, 2, 3, 4, 5])]).toEqual([[1, task]]);
    expect(asks).toEqual([["a", "unknown"]]);
    await sessions.of([1, 4]);
    expect(asks).toHaveLength(1);
    now += 60_000;
    await sessions.of([1]);
    expect(asks).toHaveLength(2);
    expect((await sessions.of([])).size).toBe(0);
  });

  it("names them as the sidebar does", () => {
    const sessionsDir = join(root, "registry"), sdkSessionsDir = join(root, "projects", "ws");
    const store = new SessionStore(sessionsDir, 20, sdkSessionsDir);
    const ids = { "dm:owner": "id-owner", "telegram:-2": "id-group", "task:s7": "id-task" };
    for (const [key, id] of Object.entries(ids)) { store.touchSession(key); store.setSdkSessionId(key, id); }
    store.setChatTitle("telegram:-2", "Book club");
    const data = new WebData({ sessionsDir, sdkSessionsDir, tomoHome: root, owner: { name: "owner", telegram: [], imessage: [] } });
    expect(Object.fromEntries(data.machineSessions(new Set([...Object.values(ids), "elsewhere"])))).toEqual({
      "id-owner": { kind: "owner", taskId: null, title: null }, "id-group": { kind: "group", taskId: null, title: "Book club" }, "id-task": { kind: "task", taskId: "s7", title: null } });
  });
});
