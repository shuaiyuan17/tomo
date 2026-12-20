import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebMachineSession } from "../src/web/protocol.js";
import { MachineSessions } from "../src/web/machine-sessions.js";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";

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
