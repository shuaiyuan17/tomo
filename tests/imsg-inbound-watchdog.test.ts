// The inbound stall watchdog (src/channels/imsg-inbound-watchdog.ts) and the
// bounded command hand-off (src/agent/command-handoff.ts). Without them a
// command that never settles (a `/login` whose CLI never prints its link)
// holds the iMessage watch FIFO: the owner's next messages sit in chat.db,
// unseen, while the channel still reports itself started.
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "../src/channels/types.js";
import { ImsgInboundWatchdog, newestInboundRowAfter } from "../src/channels/imsg-inbound-watchdog.js";
import { boundCommandHandoff } from "../src/agent/command-handoff.js";
import { loadNodeSqlite } from "../src/db/sqlite.js";
import { log } from "../src/logger.js";
import { inboundMessage, makeChannel, settle, waitFor, withTempDir, type FakeChild } from "./helpers/fake-imsg.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A chat.db stand-in: the received rows it holds, by ROWID. */
function fakeChatDb(inbound: number[]) {
  return {
    rows: inbound,
    open() {
      return {
        prepare: () => ({
          get: (after: unknown) => {
            const newer = this.rows.filter((r) => r > Number(after));
            return { rowId: newer.length ? Math.max(...newer) : null };
          },
          all: () => [],
        }),
        close: () => {},
      };
    },
  };
}

function checkWatchdog(channel: unknown): void {
  (channel as { inboundWatchdog: ImsgInboundWatchdog }).inboundWatchdog.check();
}

function cursorOf(channel: unknown): number {
  return (channel as { rpc: { committedRowId: number } }).rpc.committedRowId;
}

const subscribes = (children: FakeChild[]) => children
  .flatMap((c) => c.stdin.lines.map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> }))
  .filter((r) => r.method === "watch.subscribe");

describe("imsg inbound watchdog, through the channel", () => {
  it("notices a stream that stopped delivering, resubscribes from the cursor and fetches the missed rows once", async () => {
    await withTempDir("tomo-imsg-watchdog-", async (dir) => {
      const chatDb = fakeChatDb([]);
      const warn = vi.spyOn(log, "warn");
      const { channel, children } = makeChannel({
        config: {
          cursorStorePath: join(dir, "cursor.json"),
          restartDelaysMs: [1],
          inboundWatchdogIntervalMs: 0, // driven by hand below
          openChatDb: () => chatDb.open(),
        },
      });
      await channel.start();
      const seen: string[] = [];
      channel.onMessage(async (m: IncomingMessage) => { seen.push(m.id); return true; });

      // A normal row: delivered, cursor at 101.
      chatDb.rows.push(101);
      children[0].notifyMessage(inboundMessage({ id: 101, guid: "g-101", text: "nice" }));
      await waitFor(() => expect(seen).toEqual(["g-101"]));
      checkWatchdog(channel);

      // Then the stream goes quiet while two messages land in chat.db.
      chatDb.rows.push(102, 103);
      checkWatchdog(channel); // first sighting: could still be on its way
      expect(subscribes(children)).toHaveLength(1);
      checkWatchdog(channel); // a whole interval later, still not handled
      await waitFor(() => expect(subscribes(children)).toHaveLength(2));
      expect(subscribes(children)[1].params.since_rowid).toBe(101);
      expect(warn.mock.calls.some(([, msg]) => typeof msg === "string" && msg.startsWith("imsg inbound stalled"))).toBe(true);

      // The new subscription replays from the cursor: 102 and 103 arrive, a
      // re-sent 101 (already handled) is not dispatched again.
      const fresh = children[children.length - 1];
      fresh.notifyMessage(inboundMessage({ id: 101, guid: "g-101", text: "nice" }));
      fresh.notifyMessage(inboundMessage({ id: 102, guid: "g-102", text: "/login-ish" }));
      fresh.notifyMessage(inboundMessage({ id: 103, guid: "g-103", text: "yoo yoo" }));
      await waitFor(() => expect(seen).toEqual(["g-101", "g-102", "g-103"]));

      // Caught up: nothing more to do.
      checkWatchdog(channel);
      checkWatchdog(channel);
      await settle();
      expect(subscribes(children)).toHaveLength(2);
      await channel.stop();
    });
  });

  it("does nothing while the stream keeps up, and nothing before the first row is handled", async () => {
    await withTempDir("tomo-imsg-watchdog-quiet-", async (dir) => {
      const chatDb = fakeChatDb([5, 6]);
      const { channel, children } = makeChannel({
        config: { cursorStorePath: join(dir, "cursor.json"), restartDelaysMs: [1], inboundWatchdogIntervalMs: 0, openChatDb: () => chatDb.open() },
      });
      await channel.start();
      channel.onMessage(async () => true);
      // No cursor yet: a resubscribe would start from "now" and prove nothing.
      checkWatchdog(channel);
      checkWatchdog(channel);
      expect(subscribes(children)).toHaveLength(1);

      children[0].notifyMessage(inboundMessage({ id: 6, guid: "g-6" }));
      await waitFor(() => expect(cursorOf(channel)).toBe(6));
      for (let i = 0; i < 3; i++) {
        chatDb.rows.push(7 + i);
        children[0].notifyMessage(inboundMessage({ id: 7 + i, guid: `g-${7 + i}` }));
        await waitFor(() => expect(cursorOf(channel)).toBe(7 + i));
        checkWatchdog(channel);
      }
      expect(subscribes(children)).toHaveLength(1);
      await channel.stop();
    });
  });
});

describe("ImsgInboundWatchdog", () => {
  function setup(initial: { cursor: number; newest: number | null | undefined }) {
    const state = { ...initial, stopping: false, rebuildOk: true, handling: null as { rowId: number; since: number } | null };
    const resubscribe = vi.fn(() => state.rebuildOk);
    const dog = new ImsgInboundWatchdog({
      isStopping: () => state.stopping,
      committedRowId: () => state.cursor,
      rowInHandling: () => state.handling,
      newestInboundRowAfter: () => state.newest,
      resubscribe,
    }, 0);
    return { state, resubscribe, dog };
  }

  it("rebuilds once per stuck row, then reports it once and leaves it", () => {
    const error = vi.spyOn(log, "error");
    const { state, resubscribe, dog } = setup({ cursor: 10, newest: 11 });
    dog.check();
    expect(resubscribe).not.toHaveBeenCalled();
    dog.check();
    expect(resubscribe).toHaveBeenCalledTimes(1);
    dog.check();
    dog.check();
    expect(resubscribe).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.filter(([, msg]) => typeof msg === "string" && msg.includes("still stalled"))).toHaveLength(1);

    // A newer row that also stalls gets its own rebuild.
    state.newest = 12;
    dog.check(); // 11 is still waiting: already rebuilt for, so left
    dog.check(); // 12 seen twice
    expect(resubscribe).toHaveBeenCalledTimes(2);
  });

  it("never rebuilds under a row whose handler is still running: reports it once instead", () => {
    const error = vi.spyOn(log, "error");
    const { state, resubscribe, dog } = setup({ cursor: 10, newest: 12 });
    state.handling = { rowId: 11, since: Date.now() - 300_000 };
    dog.check();
    dog.check();
    dog.check();
    expect(resubscribe).not.toHaveBeenCalled();
    expect(error.mock.calls.filter(([, msg]) => typeof msg === "string" && msg.startsWith("imsg inbound held up"))).toHaveLength(1);
    // The handler finishes but the stream still delivers nothing: now rebuild.
    state.handling = null;
    dog.check();
    expect(resubscribe).toHaveBeenCalledTimes(1);
  });

  it("forgets a row once the cursor passes it", () => {
    const { state, resubscribe, dog } = setup({ cursor: 10, newest: 11 });
    dog.check();
    state.cursor = 11;
    state.newest = null;
    dog.check();
    state.newest = 12;
    dog.check();
    state.cursor = 12;
    state.newest = 13;
    dog.check(); // 12 was handled meanwhile; 13 is new
    expect(resubscribe).not.toHaveBeenCalled();
  });

  it("keeps what it saw when chat.db cannot be read, and does nothing while stopping", () => {
    const { state, resubscribe, dog } = setup({ cursor: 10, newest: 11 });
    dog.check();
    state.newest = undefined;
    dog.check();
    expect(resubscribe).not.toHaveBeenCalled();
    state.newest = 11;
    state.stopping = true;
    dog.check();
    expect(resubscribe).not.toHaveBeenCalled();
    state.stopping = false;
    dog.check();
    expect(resubscribe).toHaveBeenCalledTimes(1);
  });

  it("tries again next time when a restart was already pending", () => {
    const { state, resubscribe, dog } = setup({ cursor: 10, newest: 11 });
    state.rebuildOk = false;
    dog.check();
    dog.check();
    state.rebuildOk = true;
    dog.check();
    expect(resubscribe).toHaveBeenCalledTimes(2);
  });

  it("runs on its interval once started, and stops", () => {
    vi.useFakeTimers();
    const state = { cursor: 10 };
    const resubscribe = vi.fn(() => true);
    const dog = new ImsgInboundWatchdog({
      isStopping: () => false,
      committedRowId: () => state.cursor,
      rowInHandling: () => null,
      newestInboundRowAfter: () => 11,
      resubscribe,
    }, 1_000);
    dog.start();
    vi.advanceTimersByTime(2_000);
    expect(resubscribe).toHaveBeenCalledTimes(1);
    dog.stop();
    state.cursor = 11;
    vi.advanceTimersByTime(10_000);
    expect(resubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("imsg inbound watchdog and a handler that hangs", () => {
  it("does not replay a row under its own running handler (no second run of the command)", async () => {
    await withTempDir("tomo-imsg-watchdog-held-", async (dir) => {
      const chatDb = fakeChatDb([]);
      const { channel, children } = makeChannel({
        config: { cursorStorePath: join(dir, "cursor.json"), restartDelaysMs: [1], inboundWatchdogIntervalMs: 0, openChatDb: () => chatDb.open() },
      });
      await channel.start();
      channel.onMessage(async () => true);
      const runs: string[] = [];
      channel.onCommand(async (command) => { runs.push(command); await new Promise(() => {}); });

      chatDb.rows.push(100);
      children[0].notifyMessage(inboundMessage({ id: 100, guid: "g-100", text: "hi" }));
      await waitFor(() => expect(cursorOf(channel)).toBe(100));
      chatDb.rows.push(101, 102);
      children[0].notifyMessage(inboundMessage({ id: 101, guid: "g-101", text: "/login" }));
      children[0].notifyMessage(inboundMessage({ id: 102, guid: "g-102", text: "yoo yoo" }));
      await waitFor(() => expect(runs).toEqual(["login"]));
      checkWatchdog(channel);
      checkWatchdog(channel);
      checkWatchdog(channel);
      // Long enough for a (1 ms backoff) rebuild to have subscribed again.
      await new Promise((r) => setTimeout(r, 30));
      expect(subscribes(children)).toHaveLength(1);
      expect(runs).toEqual(["login"]);
      // Teardown would wait on the hung row forever; kill the children instead.
      (channel as unknown as { rpc: { closeIngestion(): void; killChild(): void } }).rpc.closeIngestion();
      (channel as unknown as { rpc: { killChild(): void } }).rpc.killChild();
    });
  });
});

describe("newestInboundRowAfter", () => {
  it("reads the newest received row after the cursor from a chat.db-shaped database", async () => {
    await withTempDir("tomo-imsg-chatdb-", (dir) => {
      const { DatabaseSync } = loadNodeSqlite();
      const db = new DatabaseSync(join(dir, "chat.db"));
      db.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, is_from_me INTEGER DEFAULT 0, text TEXT)");
      const insert = db.prepare("INSERT INTO message (ROWID, is_from_me, text) VALUES (?, ?, ?)");
      insert.run(64034, 1, "sent");
      insert.run(64035, 0, "/login");
      insert.run(64036, 0, "yoo yoo");
      insert.run(64037, 1, "sent again");
      expect(newestInboundRowAfter(db, 64034)).toBe(64036);
      expect(newestInboundRowAfter(db, 64036)).toBeNull();
      db.close();
    });
  });
});

describe("boundCommandHandoff", () => {
  it("lets the watch FIFO move on when a command never settles", async () => {
    await withTempDir("tomo-imsg-cmd-handoff-", async (dir) => {
      const warn = vi.spyOn(log, "warn");
      const { channel, children } = makeChannel({ config: { cursorStorePath: join(dir, "cursor.json"), inboundWatchdogIntervalMs: 0 } });
      await channel.start();
      const seen: string[] = [];
      channel.onMessage(async (m: IncomingMessage) => { seen.push(m.text); return true; });
      // What Agent wires: a /login whose CLI never prints its link.
      channel.onCommand((command) => boundCommandHandoff(new Promise<void>(() => {}), { command, channel: "imessage" }, 20));

      children[0].notifyMessage(inboundMessage({ id: 64035, guid: "login", text: "/login" }));
      children[0].notifyMessage(inboundMessage({ id: 64036, guid: "yoo", text: "yoo yoo" }));
      await waitFor(() => expect(seen).toEqual(["yoo yoo"]), { timeout: 2_000 });
      expect(cursorOf(channel)).toBe(64036);
      expect(warn.mock.calls.some(([, msg]) => typeof msg === "string" && msg.startsWith("Chat command still running"))).toBe(true);
      await channel.stop();
    });
  });

  it("passes a command's own result and failure through when it finishes in time", async () => {
    await expect(boundCommandHandoff(Promise.resolve(), { command: "new", channel: "x" }, 1_000)).resolves.toBeUndefined();
    await expect(boundCommandHandoff(Promise.reject(new Error("cmd boom")), { command: "model", channel: "x" }, 1_000))
      .rejects.toThrow("cmd boom");
  });

  it("logs a failure that comes after the channel moved on", async () => {
    const warn = vi.spyOn(log, "warn");
    let fail!: (err: Error) => void;
    const run = new Promise<void>((_, reject) => { fail = reject; });
    await boundCommandHandoff(run, { command: "login", channel: "imessage" }, 5);
    fail(new Error("late boom"));
    await settle();
    expect(warn.mock.calls.some(([, msg]) => msg === "Chat command failed after its channel moved on")).toBe(true);
  });
});
