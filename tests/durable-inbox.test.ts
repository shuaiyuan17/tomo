import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Root-safe read failure (chmod does not stop root): a test names the path
// whose readFileSync throws EACCES.
const fail = vi.hoisted(() => ({ read: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  return {
    ...orig,
    readFileSync: ((...args: Parameters<typeof orig.readFileSync>) => {
      if (fail.read !== null && args[0] === fail.read) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return orig.readFileSync(...args);
    }) as typeof orig.readFileSync,
  };
});

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  ATTACHMENT_NOT_RESTORED,
  DurableInbox,
  INBOX_IMPORTED_KEY,
  exportInboxToFile,
  persistableMessage,
  restoreMessage,
  type InboxWrite,
} from "../src/agent/durable-inbox.js";
import { closeSharedTomoDbs, relaxDurabilityForTests, sharedTomoDb } from "../src/db/index.js";
import { metaValue } from "../src/db/legacy.js";
import type { IncomingMessage } from "../src/channels/types.js";
import type { SessionResolution } from "../src/router.js";

relaxDurabilityForTests();

let dir: string;
let dbPath: string;
/** The pre-database log, imported on first use. */
let path: string;

beforeEach(() => {
  dir = join(tmpdir(), `tomo-inbox-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(join(dir, "data"), { recursive: true });
  dbPath = join(dir, "data", "tomo.db");
  path = join(dir, "data", "inbox.jsonl");
});

afterEach(() => {
  fail.read = null;
  closeSharedTomoDbs();
  rmSync(dir, { recursive: true, force: true });
});

function msg(id: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return { id, chatId: "+15550001", senderName: "Owner", text: `text ${id}`, timestamp: 1_000, ...overrides };
}

const resolution: SessionResolution = {
  sessionKey: "dm:owner",
  replyTarget: { channelName: "imessage", chatId: "+15550001" },
  identityName: "owner",
};

/**
 * A fresh instance over the same database — what the next daemon start sees.
 * The connection is reopened too: nothing carries over in memory.
 */
function reopen(opts: Partial<ConstructorParameters<typeof DurableInbox>[0]> = {}): DurableInbox {
  closeSharedTomoDbs();
  return new DurableInbox({ dbPath, legacyPath: path, ...opts });
}

/** A fault seam that fails the named writes while `on()` says so. */
function failing(writes: InboxWrite[], on: () => boolean = () => true): (w: InboxWrite) => void {
  return (w) => {
    if (on() && writes.includes(w)) throw Object.assign(new Error("SQLITE_IOERR"), { code: "ERR_SQLITE_ERROR" });
  };
}

/** Each row's message id and status, read on disk through the shared connection. */
function statuses(): Array<[string, string]> {
  return sharedTomoDb(dbPath).all<{ id: string; status: string }>("SELECT id, status FROM inbox ORDER BY seq").map((r) => [(JSON.parse(r.id) as string[])[2]!, r.status]);
}

/** Accept `id` on iMessage, failing the test unless it was accepted; returns the record id. */
function acceptOk(inbox: DurableInbox, id: string, channel = "imessage"): string {
  const res = inbox.accept(channel, msg(id), resolution);
  if (res.status !== "accepted") throw new Error(`expected ${id} to be accepted, got ${res.status}`);
  return res.id;
}

describe("DurableInbox: crash and replay", () => {
  it("a message accepted and never consumed is pending after a crash", () => {
    const first = reopen();
    expect(first.accept("imessage", msg("a"), resolution).status).toBe("accepted");
    // No close(), no markDone: the process just dies.

    const next = reopen();
    const pending = next.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      channel: "imessage",
      status: "received",
      resolution,
      message: { id: "a", chatId: "+15550001", text: "text a" },
    });
  });

  it("a consumed message is not pending again", () => {
    const first = reopen();
    const id = acceptOk(first, "a");
    first.markStarted([id]);
    first.markDone([id]);

    expect(reopen().pending()).toEqual([]);
  });

  it("a message whose turn started is reported as started, never as received", () => {
    const first = reopen();
    first.markStarted([acceptOk(first, "7", "telegram")]);

    const next = reopen();
    const [rec] = next.pending();
    expect(rec.status).toBe("started");
    expect(rec.startedAt).toEqual(expect.any(Number));
    expect(next.isPending(rec.id)).toBe(false);
  });

  it("keeps a started record's self-restart mark across restarts", () => {
    const first = reopen();
    const a = first.accept("imessage", msg("a"), resolution);
    const b = first.accept("imessage", msg("b"), resolution);
    if (a.status !== "accepted" || b.status !== "accepted") throw new Error("expected accepted");
    first.markStarted([a.id]);
    // Only a started record can have been cut short by its own turn's restart.
    first.markSelfRestart([a.id, b.id], "deploy");

    const next = reopen();
    expect(next.pending().map((r) => [r.message.id, r.status, r.selfRestart])).toEqual([
      ["a", "started", { reason: "deploy" }],
      ["b", "received", undefined],
    ]);
    expect(reopen().pending()[0].selfRestart).toEqual({ reason: "deploy" });
  });

  it("marks the started records on a session as having a reply going out, once, and keeps the mark across restarts", () => {
    const writes: InboxWrite[] = [];
    const inbox = reopen({ fault: (w) => { writes.push(w); } });
    const a = acceptOk(inbox, "a");
    const b = acceptOk(inbox, "b");
    const other = inbox.accept("imessage", msg("o"), { ...resolution, sessionKey: "imessage:-100" });
    if (other.status !== "accepted") throw new Error("expected accepted");
    inbox.markStarted([a, other.id]);
    writes.length = 0;
    inbox.markReplyGoingOut("dm:owner");
    // Only a started record on that session: not one still received, not another session's.
    expect(inbox.pending().map((r) => [r.message.id, r.status, r.replyGoingOut])).toEqual([
      ["a", "started", true],
      ["b", "received", undefined],
      ["o", "started", undefined],
    ]);
    expect(writes).toEqual(["replyGoingOut"]);
    // Each later block of the turn finds nothing new to mark: no write.
    inbox.markReplyGoingOut("dm:owner");
    expect(writes).toEqual(["replyGoingOut"]);
    // A message that joins the turn later is marked at the next send.
    inbox.markStarted([b]);
    inbox.markReplyGoingOut("dm:owner");
    expect(writes).toEqual(["replyGoingOut", "start", "replyGoingOut"]);
    expect(reopen().pending().filter((r) => r.replyGoingOut).map((r) => r.message.id)).toEqual(["a", "b"]);
  });

  it("a start held in memory is written first, so its record is marked going out too", () => {
    let startFails = 0;
    // Both tries of the start fail; it is held in memory.
    const inbox = reopen({ fault: (w) => { if (w === "start" && startFails++ < 2) throw new Error("SQLITE_IOERR"); } });
    const a = acceptOk(inbox, "a");
    inbox.markStarted([a]);
    expect(statuses()).toEqual([["a", "received"]]);
    inbox.markReplyGoingOut("dm:owner");
    expect(reopen().pending().map((r) => [r.status, r.replyGoingOut])).toEqual([["started", true]]);
  });

  it("a going-out mark that cannot be written is logged and dropped: no throw, and no retry", () => {
    let tries = 0;
    const inbox = reopen({ fault: (w) => { if (w === "replyGoingOut") { tries++; throw new Error("SQLITE_IOERR"); } } });
    const a = acceptOk(inbox, "a");
    inbox.markStarted([a]);
    expect(() => inbox.markReplyGoingOut("dm:owner")).not.toThrow();
    expect(tries).toBe(1);
    expect(reopen().pending()[0]!.replyGoingOut).toBeUndefined();
  });

  it("the going-out mark goes with the record's done, and a closed inbox writes none", () => {
    const inbox = reopen();
    const a = acceptOk(inbox, "a");
    inbox.markStarted([a]);
    inbox.markReplyGoingOut("dm:owner");
    inbox.markDone([a]);
    expect(sharedTomoDb(dbPath).all<{ record: string | null }>("SELECT record FROM inbox")).toEqual([{ record: null }]);
    const closing = reopen();
    const b = acceptOk(closing, "b");
    closing.markStarted([b]);
    closing.close();
    closing.markReplyGoingOut("dm:owner");
    expect(reopen().pending()[0]!.replyGoingOut).toBeUndefined();
  });

  it("returns pending records oldest first", () => {
    let t = 100;
    const first = reopen({ now: () => t });
    first.accept("imessage", msg("one"), resolution);
    t = 200;
    first.accept("imessage", msg("two"), resolution);
    t = 300;
    first.accept("telegram", msg("three"), resolution);

    expect(reopen().pending().map((r) => r.message.id)).toEqual(["one", "two", "three"]);
  });
});

describe("DurableInbox: dedup on (channel, chat, message id)", () => {
  it("refuses the same message twice while it is pending", () => {
    const inbox = reopen();
    expect(inbox.accept("imessage", msg("a"), resolution).status).toBe("accepted");
    expect(inbox.accept("imessage", msg("a"), resolution).status).toBe("duplicate");
    expect(inbox.pending()).toHaveLength(1);
  });

  it("remembers consumed ids across a restart (a channel redelivering an un-acked row)", () => {
    const first = reopen();
    first.markDone([acceptOk(first, "a")]);

    expect(reopen().accept("imessage", msg("a"), resolution).status).toBe("duplicate");
  });

  it("scopes ids by channel and chat: Telegram ids are only unique per chat", () => {
    const inbox = reopen();
    expect(inbox.accept("telegram", msg("42", { chatId: "1" }), resolution).status).toBe("accepted");
    expect(inbox.accept("telegram", msg("42", { chatId: "2" }), resolution).status).toBe("accepted");
    expect(inbox.accept("imessage", msg("42", { chatId: "1" }), resolution).status).toBe("accepted");
  });

  it("tells apart two hand-offs that share a provider id (attachment follow-ups)", () => {
    const inbox = reopen();
    expect(inbox.accept("imessage", msg("guid-1"), resolution).status).toBe("accepted");
    expect(inbox.accept("imessage", msg("guid-1", { inboxKey: "attachments:0" }), resolution).status).toBe("accepted");
    expect(inbox.accept("imessage", msg("guid-1", { inboxKey: "attachments:1,2" }), resolution).status).toBe("accepted");
    expect(inbox.accept("imessage", msg("guid-1", { inboxKey: "attachments:0" }), resolution).status).toBe("duplicate");
    // The key survives a restart, so the replayed follow-up keeps its identity.
    expect(reopen().pending().map((r) => r.message.inboxKey)).toEqual([undefined, "attachments:0", "attachments:1,2"]);
  });

  it("forgets consumed ids after the retention window", () => {
    let t = 1_000;
    const first = reopen({ now: () => t, dedupRetentionMs: 500 });
    first.markDone([acceptOk(first, "a")]);

    t = 2_000;
    expect(reopen({ now: () => t, dedupRetentionMs: 500 }).accept("imessage", msg("a"), resolution).status).toBe("accepted");
  });

  it("keeps a consumed id through the last instant of the retention window", () => {
    let t = 1_000;
    const first = reopen({ now: () => t, dedupRetentionMs: 500 });
    first.markDone([acceptOk(first, "a")]);

    // Exactly `retention` old: still remembered.
    t = 1_500;
    expect(reopen({ now: () => t, dedupRetentionMs: 500 }).accept("imessage", msg("a"), resolution).status).toBe("duplicate");
    // One millisecond past it: forgotten.
    t = 1_501;
    expect(reopen({ now: () => t, dedupRetentionMs: 500 }).accept("imessage", msg("a"), resolution).status).toBe("accepted");
  });

  it("keeps every id when exactly at the cap", () => {
    const first = reopen({ maxSeen: 3 });
    for (const id of ["a", "b", "c"]) first.markDone([acceptOk(first, id)]);
    const next = reopen({ maxSeen: 3 });
    for (const id of ["a", "b", "c"]) expect(next.has(DurableInbox.idFor("imessage", "+15550001", id)), id).toBe(true);
  });

  it("caps remembered ids, keeping the newest", () => {
    const first = reopen({ maxSeen: 2 });
    for (const id of ["a", "b", "c"]) {
      first.markDone([acceptOk(first, id)]);
    }
    const next = reopen({ maxSeen: 2 });
    expect(next.has(DurableInbox.idFor("imessage", "+15550001", "a"))).toBe(false);
    expect(next.has(DurableInbox.idFor("imessage", "+15550001", "c"))).toBe(true);
  });
});

describe("DurableInbox: what is written", () => {
  it("keeps a consumed message only as its id (a dedup tombstone)", () => {
    const inbox = reopen();
    const ids = ["a", "b", "c"].map((id) => acceptOk(inbox, id));
    inbox.markStarted(ids.slice(0, 2));
    inbox.markDone(ids.slice(0, 2));

    const rows = sharedTomoDb(dbPath).all<{ status: string; record: string | null }>("SELECT status, record FROM inbox ORDER BY seq");
    expect(rows.map((r) => [r.status, r.record === null])).toEqual([["done", true], ["done", true], ["received", false]]);
    expect(reopen().pending().map((r) => r.message.id)).toEqual(["c"]);
  });

  it("reports a write it cannot make instead of pretending it persisted", () => {
    const inbox = reopen({ fault: failing(["accept"]) });
    expect(inbox.accept("imessage", msg("a"), resolution)).toEqual({ status: "unpersisted", reason: "failed" });
    expect(reopen().pending()).toEqual([]);
  });

  it("a consumed mark that cannot be written leaves the record waiting (replayed, never lost)", () => {
    const inbox = reopen({ fault: failing(["done"]) });
    const id = acceptOk(inbox, "a");
    inbox.markDone([id]);
    expect(reopen().pending().map((r) => r.id)).toEqual([id]);
  });

  it("a consumed mark that cannot be written is held: consumed for this process, and written by the next write that lands", () => {
    let broken = true;
    let doneWrites = 0;
    const inbox = reopen({ fault: (w) => { if (w === "done") { doneWrites++; if (broken) throw new Error("SQLITE_IOERR"); } } });
    const id = acceptOk(inbox, "a");
    inbox.markStarted([id]);
    inbox.markDone([id]);
    expect(doneWrites).toBe(1); // not retried in a loop
    expect(inbox.isPending(id)).toBe(false);
    expect(inbox.get(id)).toBeUndefined();
    expect(inbox.pending()).toEqual([]);
    expect(statuses()).toEqual([["a", "started"]]);
    // A write that fails again keeps it held; the next one that lands writes it first.
    acceptOk(inbox, "b");
    expect(doneWrites).toBe(2);
    broken = false;
    acceptOk(inbox, "c");
    expect(doneWrites).toBe(3);
    expect(statuses()).toEqual([["a", "done"], ["b", "received"], ["c", "received"]]);
  });

  it("a held consumed mark is written at the clean stop, or at the close", () => {
    let broken = true;
    const inbox = reopen({ fault: (w) => { if (w === "done" && broken) throw new Error("SQLITE_IOERR"); } });
    const [a, b] = [acceptOk(inbox, "a"), acceptOk(inbox, "b")];
    inbox.markDone([a]);
    broken = false;
    inbox.markCleanStop();
    expect(statuses()).toEqual([["a", "done"], ["b", "received"]]);
    broken = true;
    inbox.markDone([b]);
    broken = false;
    inbox.close();
    expect(statuses()).toEqual([["a", "done"], ["b", "done"]]);
  });

  it("markDoneOrThrow inside a transaction that rolls back leaves the record waiting", () => {
    const inbox = reopen();
    const id = acceptOk(inbox, "a");
    const db = sharedTomoDb(dbPath);
    expect(() => db.transaction(() => {
      inbox.markDoneOrThrow([id]);
      throw new Error("the other half failed");
    })).toThrow("the other half failed");
    expect(reopen().pending().map((r) => r.id)).toEqual([id]);
  });

  it("a read-only instance neither imports nor writes", () => {
    writeFileSync(path, `${JSON.stringify({ op: "recv", v: 1, rec: { id: "x", channel: "imessage", resolution, message: msg("x"), receivedAt: 1 } })}\n`);
    const reader = new DurableInbox({ dbPath, legacyPath: path, readOnly: true });
    expect(reader.pending()).toEqual([]);
    expect(reader.accept("imessage", msg("b"), resolution)).toEqual({ status: "unpersisted", reason: "closed" });
    expect(existsSync(path)).toBe(true);
  });

  it("refuses new writes once closed", () => {
    const inbox = reopen();
    inbox.close();
    expect(inbox.accept("imessage", msg("a"), resolution)).toEqual({ status: "unpersisted", reason: "closed" });
  });
});

describe("DurableInbox: attachments", () => {
  it("never persists attachment bytes, only where to reload them", () => {
    const imgPath = join(dir, "img.jpg");
    writeFileSync(imgPath, Buffer.from("jpeg-bytes"));
    const inbox = reopen();
    inbox.accept("imessage", msg("a", {
      images: [{ data: Buffer.from("jpeg-bytes").toString("base64"), mediaType: "image/jpeg", savedPath: imgPath }],
    }), resolution);

    const row = sharedTomoDb(dbPath).get<{ record: string }>("SELECT record FROM inbox");
    expect(row?.record).toContain(imgPath);
    expect(row?.record).not.toContain(Buffer.from("jpeg-bytes").toString("base64"));
    const [rec] = reopen().pending();
    const restored = restoreMessage(rec.message);
    expect(restored.images).toEqual([{ data: Buffer.from("jpeg-bytes").toString("base64"), mediaType: "image/jpeg", savedPath: imgPath }]);
    expect(restored.text).toBe("text a");
  });

  it("says so in the text when an attachment cannot be restored", () => {
    const persisted = persistableMessage(msg("a", {
      images: [{ data: "AAAA", mediaType: "image/png" }],
      documents: [{ data: "BBBB", mediaType: "application/pdf", savedPath: join(dir, "gone.pdf") }],
    }));
    const restored = restoreMessage(persisted);
    expect(restored.images).toBeUndefined();
    expect(restored.documents).toBeUndefined();
    expect(restored.text).toBe(`text a\n${ATTACHMENT_NOT_RESTORED}`);
  });
});

describe("DurableInbox: a start that cannot be written", () => {
  it("retries once, so a single failure leaves nothing replayable", () => {
    let startFails = 0;
    const inbox = reopen({ fault: (w) => { if (w === "start" && startFails++ === 0) throw new Error("SQLITE_IOERR"); } });
    const id = acceptOk(inbox, "s");
    expect(inbox.markStarted([id])).toEqual([]);
    expect(startFails).toBe(2);
    expect(reopen().pending()[0]).toMatchObject({ id, status: "started" });
  });

  it("when nothing can be written, marks it unreplayable and records it started once the disk is back", () => {
    let broken = false;
    const inbox = reopen({ fault: failing(["start", "done"], () => broken) });
    const id = acceptOk(inbox, "u");
    const other = acceptOk(inbox, "v");
    broken = true;
    expect(inbox.markStarted([id])).toEqual([id]);
    expect(inbox.get(id)).toMatchObject({ status: "started", unreplayable: true });
    expect(inbox.isPending(id)).toBe(false);
    expect(inbox.pending().find((r) => r.id === id)).toMatchObject({ status: "started", unreplayable: true });

    broken = false;
    inbox.markDone([other]); // the next write that lands records the start too
    expect(inbox.get(id)?.unreplayable).toBeUndefined();
    closeSharedTomoDbs();
    expect(new DurableInbox({ dbPath, legacyPath: path, readOnly: true }).pending()).toEqual([expect.objectContaining({ id, status: "started" })]);
  });
});

/** One line of the old log. */
const line = (l: unknown): string => `${JSON.stringify(l)}\n`;
const recv = (id: string, receivedAt = 10) => line({
  op: "recv", v: 1,
  rec: { id: DurableInbox.idFor("imessage", "+15550001", id), channel: "imessage", resolution, message: msg(id), receivedAt },
});
const mark = (op: string, id: string, at = 20, extra: Record<string, unknown> = {}) => line({ op, id: DurableInbox.idFor("imessage", "+15550001", id), at, ...extra });

function migratedFiles(): string[] {
  return readdirSync(join(dir, "data")).filter((f) => f.startsWith("inbox.jsonl.migrated-"));
}

describe("DurableInbox: the old inbox.jsonl", () => {
  it("is imported on first start (waiting, started, self-restart, consumed) and renamed aside", () => {
    const now = Date.now();
    const log = recv("w", now - 3) + recv("s", now - 2) + mark("start", "s", now - 1) + mark("selfRestart", "s", now - 1, { reason: "deploy" })
      + recv("d", now - 2) + mark("done", "d", now - 1) + mark("seen", "old", now - 5);
    writeFileSync(path, log);

    const inbox = reopen();
    expect(inbox.pending().map((r) => [r.message.id, r.status, r.selfRestart])).toEqual([
      ["w", "received", undefined],
      ["s", "started", { reason: "deploy" }],
    ]);
    // Consumed ones are remembered for dedup.
    expect(inbox.accept("imessage", msg("d"), resolution).status).toBe("duplicate");
    expect(inbox.accept("imessage", msg("old"), resolution).status).toBe("duplicate");
    // The file is gone from its path, kept byte for byte beside it.
    expect(existsSync(path)).toBe(false);
    const aside = migratedFiles();
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, "data", aside[0]), "utf8")).toBe(log);
  });

  it("a start that stopped between the import's commit and the rename only renames it next time", () => {
    const now = Date.now();
    writeFileSync(path, recv("a", now) + recv("b", now));
    reopen().markDone([DurableInbox.idFor("imessage", "+15550001", "a")]);
    // Put the very file back, as a crash before the rename would have left it.
    const aside = migratedFiles()[0];
    writeFileSync(path, readFileSync(join(dir, "data", aside)));
    rmSync(join(dir, "data", aside));

    const next = reopen();
    // Not imported again: "a" stays consumed.
    expect(next.pending().map((r) => r.message.id)).toEqual(["b"]);
    expect(existsSync(path)).toBe(false);
    expect(migratedFiles()).toHaveLength(1);
  });

  it("a start that stopped before the import committed imports it again", () => {
    const now = Date.now();
    writeFileSync(path, recv("a", now));
    // The import's transaction fails: nothing committed, the file stays.
    const db = sharedTomoDb(dbPath);
    db.exec("CREATE TEMP TRIGGER no_import BEFORE INSERT ON inbox BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const first = new DurableInbox({ dbPath, legacyPath: path });
    expect(first.pending()).toEqual([]);
    expect(existsSync(path)).toBe(true);
    expect(metaValue(db, INBOX_IMPORTED_KEY)).toBeUndefined();

    expect(reopen().pending().map((r) => r.message.id)).toEqual(["a"]);
    expect(existsSync(path)).toBe(false);
  });

  it("an unreadable file is left in place and tried again", () => {
    writeFileSync(path, recv("a", Date.now()));
    fail.read = path;
    expect(reopen().pending()).toEqual([]);
    fail.read = null;
    expect(existsSync(path)).toBe(true);
    expect(reopen().pending().map((r) => r.message.id)).toEqual(["a"]);
  });

  it("skips a torn tail line (the copy aside keeps it)", () => {
    const torn = "{\"op\":\"recv\",\"v\":1,\"rec\":{\"id\":";
    writeFileSync(path, recv("a", Date.now()) + torn);
    expect(reopen().pending().map((r) => r.message.id)).toEqual(["a"]);
    expect(readFileSync(join(dir, "data", migratedFiles()[0]), "utf8")).toContain(torn);
  });

  it("merges forward only: a file never brings a consumed message back", () => {
    const now = Date.now();
    const inbox = reopen();
    const a = acceptOk(inbox, "a");
    inbox.markDone([a]);
    const b = acceptOk(inbox, "b");
    // An older Tomo's file (after a rollback) that still has both waiting, and a new one.
    writeFileSync(path, recv("a", now) + recv("b", now) + mark("start", "b", now) + recv("c", now));
    const next = reopen();
    expect(next.pending().map((r) => [r.message.id, r.status]).sort()).toEqual([["b", "started"], ["c", "received"]]);
    expect(next.has(a)).toBe(true);
    expect(next.isPending(b)).toBe(false);
  });

  it("removes a compaction temp file the old log left behind", () => {
    const stale = `${path}.123.abc.tmp`;
    writeFileSync(stale, "partial");
    reopen();
    expect(existsSync(stale)).toBe(false);
  });

  it("round-trips through the rollback export", () => {
    const inbox = reopen();
    const w = acceptOk(inbox, "w");
    const s = acceptOk(inbox, "s");
    const d = acceptOk(inbox, "d");
    inbox.markStarted([s]);
    inbox.markSelfRestart([s], "deploy");
    inbox.markDone([d]);
    const out = join(dir, "export.jsonl");
    expect(exportInboxToFile(sharedTomoDb(dbPath), out)).toBe(2);

    // A fresh install that only has the exported file.
    const other = join(dir, "other");
    mkdirSync(other);
    writeFileSync(join(other, "inbox.jsonl"), readFileSync(out));
    closeSharedTomoDbs();
    const fresh = new DurableInbox({ dbPath: join(other, "tomo.db"), legacyPath: join(other, "inbox.jsonl") });
    expect(fresh.pending().map((r) => [r.id, r.status, r.selfRestart])).toEqual([[w, "received", undefined], [s, "started", { reason: "deploy" }]]);
    expect(fresh.has(d)).toBe(true);
  });

  it("without the file, a rollback export's mark is dropped and its messages stay waiting", () => {
    const inbox = reopen();
    const w = acceptOk(inbox, "w");
    exportInboxToFile(sharedTomoDb(dbPath), path, { mark: true });
    rmSync(path);
    expect(reopen().pending().map((r) => r.id)).toEqual([w]);
    // A later file that does not mention it does not consume it either.
    writeFileSync(path, "");
    expect(reopen().pending().map((r) => r.id)).toEqual([w]);
  });

  it("takes a rollback file as the truth, even when it is byte for byte one imported before", () => {
    writeFileSync(path, "");
    const inbox = reopen();
    acceptOk(inbox, "a");
    exportInboxToFile(sharedTomoDb(dbPath), path, { mark: true });
    // The older Tomo consumed "a" and forgot it: its log is empty again.
    writeFileSync(path, "");
    expect(reopen().pending()).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it("after a rollback, a message the older Tomo took again (its tombstone pruned there) is replayed", () => {
    const inbox = reopen();
    const a = acceptOk(inbox, "a");
    inbox.markDone([a]);
    exportInboxToFile(sharedTomoDb(dbPath), path, { mark: true });
    // The older Tomo pruned the tombstone, then accepted a redelivery of "a".
    writeFileSync(path, recv("a", Date.now()));
    expect(reopen().pending().map((r) => [r.id, r.status])).toEqual([[a, "received"]]);
  });

  it("after a rollback, a file that cannot be read makes the inbox unavailable instead of replaying the old table", () => {
    const inbox = reopen();
    acceptOk(inbox, "a");
    exportInboxToFile(sharedTomoDb(dbPath), path, { mark: true });
    // The older Tomo started "a" (it may have run tools); its file is unreadable now.
    writeFileSync(path, recv("a", Date.now()) + mark("start", "a"));
    fail.read = path;
    expect(() => reopen()).toThrow(/exported for a rollback/);
    fail.read = null;
    expect(reopen().pending().map((r) => r.status)).toEqual(["started"]);
  });

  it("keeps every dedup id while the old file could not be imported", () => {
    let t = 1_000;
    writeFileSync(path, recv("a", 1_000));
    fail.read = path;
    const blind = reopen({ now: () => t, dedupRetentionMs: 500, pruneEvery: 1 });
    // "a" arrives again (redelivered) and is consumed here.
    const a = acceptOk(blind, "a");
    blind.markDone([a]);
    t = 10_000;
    reopen({ now: () => t, dedupRetentionMs: 500 });
    fail.read = null;
    // Readable at last: the file's "received" does not bring it back.
    expect(reopen({ now: () => t, dedupRetentionMs: 500 }).pending()).toEqual([]);
  });

  it("an export that stopped before publishing its file leaves no mark behind for a file it did not write", async () => {
    const inbox = reopen();
    const w = acceptOk(inbox, "w");
    // The rename that publishes the file fails, as a crash right before it would leave things.
    mkdirSync(path);
    expect(() => exportInboxToFile(sharedTomoDb(dbPath), path, { mark: true })).toThrow();
    rmSync(path, { recursive: true });
    expect(existsSync(`${path}.export-staged`)).toBe(false);
    expect(metaValue(sharedTomoDb(dbPath), "legacy_inbox_exported")).toBeUndefined();
    // An older Tomo that ran meanwhile wrote a log of its own: merged, never a replacement.
    writeFileSync(path, recv("n", Date.now()));
    expect(reopen().pending().map((r) => r.message.id).sort()).toEqual(["n", "w"]);
    expect(reopen().has(w)).toBe(true);
  });

  it("writes tombstones oldest consumed first (the order the old log caps by)", () => {
    let t = 100;
    const inbox = reopen({ now: () => t });
    const a = acceptOk(inbox, "a");
    t = 200;
    const b = acceptOk(inbox, "b");
    inbox.markDone([b]);
    t = 300;
    inbox.markDone([a]);
    const out = join(dir, "export.jsonl");
    exportInboxToFile(sharedTomoDb(dbPath), out);
    const ids = readFileSync(out, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { id: string }).id);
    expect(ids).toEqual([b, a]);
  });
});

describe("DurableInbox: wake marks (agent/interrupted-wakes.ts)", () => {
  const due = { replyTarget: { channelName: "imessage", chatId: "+15550001" }, inbound: { channel: "imessage", chatId: "+15550001", isGroup: false }, receivedAt: 5, mentioned: false };

  it("a mark is written in its caller's transaction: rolled back with it, kept across a restart when committed", () => {
    const inbox = reopen();
    const db = sharedTomoDb(dbPath);
    expect(() => db.transaction(() => { inbox.markWakeDueOrThrow("dm:owner", due, false); throw new Error("the note write failed"); })).toThrow();
    expect(inbox.wakes().size).toBe(0);
    db.transaction(() => { inbox.markWakeDueOrThrow("dm:owner", due, false); });
    expect([...reopen().wakes()]).toEqual([["dm:owner", { ...due, attempts: 0 }]]);
  });

  it("counts dispatches, keeps the count when a note joins one still pending, starts afresh otherwise, and clears", () => {
    let inbox = reopen();
    inbox.markWakeDueOrThrow("dm:owner", due, false);
    expect(inbox.countWake("dm:owner")).toBe(true);
    expect(inbox.countWake("dm:owner", 7)).toBe(true);
    expect(inbox.wakes().get("dm:owner")?.attempts).toBe(7);
    expect(inbox.countWake("dm:owner", 1)).toBe(true);
    inbox = reopen();
    inbox.markWakeDueOrThrow("dm:owner", { ...due, receivedAt: 9 }, true);
    expect(inbox.wakes().get("dm:owner")).toEqual({ ...due, receivedAt: 9, attempts: 1 });
    // Addressed once, addressed: a later batch that did not mention Tomo does not take it back.
    inbox.markWakeDueOrThrow("dm:owner", { ...due, mentioned: true }, true);
    inbox.markWakeDueOrThrow("dm:owner", due, true);
    expect(inbox.wakes().get("dm:owner")?.mentioned).toBe(true);
    // Nothing of the old mark's pending any more: a new note starts its own count.
    inbox.markWakeDueOrThrow("dm:owner", due, false);
    expect(inbox.wakes().get("dm:owner")).toEqual({ ...due, attempts: 0 });
    // Another session's mark is its own.
    inbox.markWakeDueOrThrow("telegram:-1001", due, false);
    expect(inbox.clearWake("dm:owner")).toBe(true);
    expect([...reopen().wakes().keys()]).toEqual(["telegram:-1001"]);
  });

  it("a write that fails says so and changes nothing; a mark that does not parse is read as none and left", () => {
    const inbox = reopen();
    inbox.markWakeDueOrThrow("dm:owner", due, false);
    const broken = reopen({ fault: failing(["wake"]) });
    expect(broken.countWake("dm:owner")).toBe(false);
    expect(broken.clearWake("dm:owner")).toBe(false);
    expect(broken.wakes().get("dm:owner")?.attempts).toBe(0);
    expect(() => broken.markWakeDueOrThrow("dm:other", due, false)).toThrow();
    sharedTomoDb(dbPath).run("INSERT INTO meta (key, value) VALUES ('inbox_wake:telegram:-1002', 'not json')");
    expect([...reopen().wakes().keys()]).toEqual(["dm:owner"]);
    expect(metaValue(sharedTomoDb(dbPath), "inbox_wake:telegram:-1002")).toBe("not json");
  });
});
