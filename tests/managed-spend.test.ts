import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudSpendRecorder } from "../src/agent/managed/spend.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import type { ManagedRemoteState } from "../src/agent/subsessions/types.js";
import { UsageLedger } from "../src/usage/ledger.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "managed-spend-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const task = { id: "s1", sessionKey: "task:s1" } as never;
const usage = (spentCents: number, deltaCents = 0) => ({ spentCents, deltaCents, inputTokens: 3, outputTokens: 2, cacheReadTokens: 1, cacheCreationTokens: 0 });
const rows = () => readdirSync(dir).filter((f) => f.endsWith(".ndjson")).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { costUsd: number }));
const total = () => Math.round(rows().reduce((sum, r) => sum + r.costUsd * 100, 0));

function setup(remote: Partial<ManagedRemoteState>) {
  const record = { remote: { budgetCents: 500, ...remote } as ManagedRemoteState };
  let failing = false;
  const recorder = () => cloudSpendRecorder(new UsageLedger(dir), {
    getRecord: () => record,
    updateRemote: (_id, patch) => { if (failing) throw new Error("locked"); patch(record.remote); return record.remote; },
  });
  return { record, recorder, fail: (on: boolean) => { failing = on; } };
}

describe("a cloud task's spend in the usage ledger", () => {
  it("is a marked row of the task's own, with each cent in one row only", async () => {
    const { record, recorder } = setup({ ledgerCents: 0, spentCents: 37 });
    const write = recorder();
    // Two reports of the same spend at once (a turn's end and the session's deletion).
    await Promise.all([write(task, usage(37, 37)), write(task, usage(37, 37))]);
    expect(rows()).toEqual([expect.objectContaining({ sessionKey: "task:s1", source: "task", taskId: "s1", cloud: true, costUsd: 0.37, tokens: { input: 3, output: 2, cacheRead: 1, cacheCreated: 0 } })]);
    expect(record.remote.ledgerCents).toBe(37);
    record.remote.spentCents = 50;
    await write(task, usage(50, 13));
    expect(total()).toBe(50);
  });

  it("waits while a ledger file that may hold its row can't be read", async () => {
    const { record, recorder } = setup({ ledgerCents: 0, spentCents: 40 });
    mkdirSync(join(dir, "2026-01.ndjson"));
    const write = recorder();
    await write(task, usage(40, 40));
    expect(record.remote.ledgerCents).toBe(0);
    rmSync(join(dir, "2026-01.ndjson"), { recursive: true });
    await write(task, usage(40));
    expect(total()).toBe(40);
  });

  it("a turn cut short by a restart is in the next row", async () => {
    // 20 cents were seen live before the process died; the next turn adds 5.
    const { recorder } = setup({ ledgerCents: 0, spentCents: 25 });
    await recorder()(task, usage(25, 5));
    expect(total()).toBe(25);
  });

  it("a task from before ledgerCents is recorded from now on, its past left out, even past a crash", () => {
    const path = join(dir, "tasks.json");
    const store = new SubsessionStore(path);
    const { id } = store.create({ parentKey: "dm:owner", title: "t", brief: "b", managed: { budgetCents: 500 } } as never);
    store.update(id, (r) => { r.remote!.spentCents = 300; delete r.remote!.ledgerCents; });
    expect(store.get(id)!.remote).toMatchObject({ spentCents: 300, ledgerCents: 300 });
    // A live usage event, then the process dies before anything is recorded.
    store.update(id, (r) => { r.remote!.spentCents = 310; });
    expect(new SubsessionStore(path).get(id)!.remote).toMatchObject({ spentCents: 310, ledgerCents: 300 });
  });

  it("is not counted again when the record could not be updated after the row landed", async () => {
    const { record, recorder, fail } = setup({ ledgerCents: 0, spentCents: 40 });
    const write = recorder();
    fail(true);
    await write(task, usage(40, 40));
    fail(false);
    record.remote.spentCents = 45;
    await write(task, usage(45, 5));
    expect(total()).toBe(45);
  });

  it("nor when the process died between the row and the record: the next one reads the ledger", async () => {
    const { record, recorder, fail } = setup({ ledgerCents: 0, spentCents: 40 });
    fail(true);
    await recorder()(task, usage(40, 40));
    fail(false);
    // A report with nothing new still puts the record right.
    await recorder()(task, usage(40));
    expect(record.remote.ledgerCents).toBe(40);
    record.remote.spentCents = 45;
    await recorder()(task, usage(45, 5));
    expect(total()).toBe(45);
  });

});
