import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { log } = await import("../src/logger.js");
const { recordedWebRequests } = await import("../src/agent/web-requests.js");
const { WebRequestJournal } = await import("../src/web/request-journal.js");
const { restoreMessage } = await import("../src/agent/durable-inbox.js");
const { readStartupReport } = await import("../src/startup-report.js");
const { LEDGER_STARTED_FILE, readLedgerStarted } = await import("../src/usage/ledger.js");

// A read or write that fails where nothing breaks for it (the caller goes on
// with less) still says so: a silent failure is one nobody can find.

const dirs: string[] = [];
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "tomo-unreadable-said-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) { chmodSync(d, 0o700); rmSync(d, { recursive: true, force: true }); }
  vi.mocked(log.warn).mockClear();
});

describe("failures that are logged, not swallowed", () => {
  it("an owner transcript that cannot be read when matching browser requests", () => {
    const sessions = { get: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } };
    const router = { resolve: () => ({ sessionKey: "dm:owner" }) };
    expect(recordedWebRequests(router as never, sessions as never, ["r1"], "owner")).toEqual(new Set());
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringMatching(/browser requests/));
  });

  it.skipIf(process.getuid?.() === 0)("a request journal compaction that cannot be written", () => {
    const d = dir();
    const journal = new WebRequestJournal(join(d, "journal.jsonl"), { compactEvery: 1 });
    journal.load();
    writeFileSync(join(d, "journal.jsonl"), "");
    chmodSync(d, 0o500);
    journal.recordReceived("r1", "digest", "hi", Date.now());
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringMatching(/compact/i));
  });

  it("a saved attachment that is there but cannot be read back", () => {
    const d = dir();
    mkdirSync(join(d, "photo.png"));
    const message = restoreMessage({ id: "m", chatId: "c", senderName: "s", text: "see", timestamp: 1, images: [{ mediaType: "image/png", savedPath: join(d, "photo.png") }] } as never);
    expect(message.images ?? []).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringMatching(/attachment/));
  });

  it("but not an attachment that is simply gone", () => {
    restoreMessage({ id: "m", chatId: "c", senderName: "s", text: "see", timestamp: 1, images: [{ mediaType: "image/png", savedPath: join(dir(), "gone.png") }] } as never);
    expect(log.warn).not.toHaveBeenCalled();
  });

  // Without it the cost history before the ledger started drops out of /cost.
  it("a usage ledger start marker that is there but cannot be read, not one that is not there yet", () => {
    const d = dir();
    expect(readLedgerStarted(d)).toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
    mkdirSync(join(d, LEDGER_STARTED_FILE));
    expect(readLedgerStarted(d)).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringMatching(/ledger/i));
  });
});

describe("readStartupReport", () => {
  it("leaves out a previous exit it does not recognise, keeping the rest", () => {
    const path = join(dir(), "startup.json");
    const report = { pid: 5, startedAt: 1, updatedAt: 2, state: "running", channels: {} };
    for (const previousExit of ["crashed", { state: "exploded", pid: 4, at: 1 }, { state: "crashed", pid: "4", at: 1 }, { state: "crashed", pid: 4 }, { state: "crashed", pid: 4, at: 1, problem: "boom" }]) {
      writeFileSync(path, JSON.stringify({ ...report, previousExit }));
      expect(readStartupReport(path)).toEqual(report);
    }
    const good = { state: "crashed", pid: 4, at: 1, problem: { reason: "boom" } };
    writeFileSync(path, JSON.stringify({ ...report, previousExit: good }));
    expect(readStartupReport(path)).toEqual({ ...report, previousExit: good });
  });
});
