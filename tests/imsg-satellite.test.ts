import { describe, it, expect, vi } from "vitest";
import { ChatDbServiceLookup, type SqliteModule } from "../src/channels/imsg-satellite.js";

// A node:sqlite stand-in that records prepare() and get() calls, so a test can
// see the one prepared statement and the LRU cache at work.
function mockSqlite(rows: Record<string, string>) {
  const gets: string[] = [];
  let prepareCount = 0;
  let closed = false;
  const module: SqliteModule = {
    DatabaseSync: class {
      constructor(public path: string, public options?: { readOnly?: boolean }) {}
      prepare(_sql: string) {
        prepareCount++;
        return {
          get: (guid: unknown) => {
            gets.push(String(guid));
            const service = rows[String(guid)];
            return service ? { service } : undefined;
          },
        };
      }
      close() {
        closed = true;
      }
    },
  };
  return { module, gets, closed: () => closed, prepareCount: () => prepareCount };
}

describe("ChatDbServiceLookup", () => {
  it("resolves message.service by guid via one prepared statement", () => {
    const sqlite = mockSqlite({ "g-lite": "iMessageLite", "g-im": "iMessage" });
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => sqlite.module });

    expect(lookup.serviceForGuid("g-lite")).toBe("iMessageLite");
    expect(lookup.serviceForGuid("g-im")).toBe("iMessage");
    expect(lookup.serviceForGuid("g-missing")).toBeUndefined();

    expect(sqlite.prepareCount()).toBe(1);
    expect(sqlite.gets).toEqual(["g-lite", "g-im", "g-missing"]);
    lookup.close();
  });

  it("caches results so a repeated guid never re-hits sqlite", () => {
    const sqlite = mockSqlite({ "g-lite": "iMessageLite" });
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => sqlite.module });

    expect(lookup.serviceForGuid("g-lite")).toBe("iMessageLite");
    expect(lookup.serviceForGuid("g-lite")).toBe("iMessageLite");
    expect(lookup.serviceForGuid("g-lite")).toBe("iMessageLite");

    expect(sqlite.gets).toEqual(["g-lite"]); // one sqlite hit, two cache hits
    lookup.close();
  });

  it("does not cache a guid it did not find, so a replay finds the row once chat.db has it", () => {
    const rows: Record<string, string> = {};
    const sqlite = mockSqlite(rows);
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => sqlite.module });

    expect(lookup.serviceForGuid("g-x")).toBeUndefined();
    rows["g-x"] = "iMessage";
    expect(lookup.serviceForGuid("g-x")).toBe("iMessage");
    expect(sqlite.gets).toEqual(["g-x", "g-x"]);
    lookup.close();
  });

  it("evicts the least-recently-used entry past maxCache", () => {
    const sqlite = mockSqlite({ "a": "iMessage", "b": "iMessage", "c": "iMessage" });
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => sqlite.module, maxCache: 2 });

    lookup.serviceForGuid("a");
    lookup.serviceForGuid("b");
    lookup.serviceForGuid("c"); // evicts "a" (LRU)
    lookup.serviceForGuid("a"); // re-queried

    expect(sqlite.gets).toEqual(["a", "b", "c", "a"]);
    lookup.close();
  });

  it("counts a cache hit as a use, so a hot entry outlives a newer cold one", () => {
    const sqlite = mockSqlite({ "a": "iMessage", "b": "iMessage", "c": "iMessage" });
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => sqlite.module, maxCache: 2 });

    lookup.serviceForGuid("a");
    lookup.serviceForGuid("b");
    lookup.serviceForGuid("a"); // hit: "a" is now the most recent
    lookup.serviceForGuid("c"); // evicts "b", not "a"
    lookup.serviceForGuid("a"); // still cached
    lookup.serviceForGuid("b"); // re-queried

    expect(sqlite.gets).toEqual(["a", "b", "c", "b"]);
    lookup.close();
  });

  it("degrades to undefined (never throws) when the database cannot be opened, and says it is unreadable", () => {
    const loadSqlite = vi.fn((): SqliteModule => { throw new Error("no Full Disk Access"); });
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite });
    expect(lookup.isUnreadable()).toBe(false);
    expect(lookup.serviceForGuid("g-lite")).toBeUndefined();
    expect(lookup.isUnreadable()).toBe(true);
    lookup.close();
  });

  it("tries a failed open again once a minute has passed, not before, and recovers without a restart", () => {
    const sqlite = mockSqlite({ "g-im": "iMessage" });
    let clock = 1_000_000;
    let readable = false;
    const loadSqlite = vi.fn((): SqliteModule => {
      if (!readable) throw new Error("authorization denied");
      return sqlite.module;
    });
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite, now: () => clock });

    expect(lookup.serviceForGuid("g-im")).toBeUndefined();
    clock += 59_000;
    expect(lookup.serviceForGuid("g-im")).toBeUndefined();
    expect(loadSqlite).toHaveBeenCalledTimes(1);

    clock += 1_000;
    expect(lookup.serviceForGuid("g-im")).toBeUndefined();
    expect(loadSqlite).toHaveBeenCalledTimes(2);
    expect(lookup.isUnreadable()).toBe(true);

    readable = true;
    clock += 60_000;
    expect(lookup.serviceForGuid("g-im")).toBe("iMessage");
    expect(lookup.isUnreadable()).toBe(false);
    expect(loadSqlite).toHaveBeenCalledTimes(3);
    lookup.close();
  });

  it("closes the database it just opened when prepare() throws (no leaked handle)", () => {
    let closed = 0;
    const module: SqliteModule = {
      DatabaseSync: class {
        constructor(public path: string) {}
        prepare(): never { throw new Error("no such table: message"); }
        close() { closed++; }
      },
    };
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => module });
    expect(lookup.serviceForGuid("g-lite")).toBeUndefined();
    expect(closed).toBe(1);
    lookup.close(); // nothing published, so nothing to close twice
    expect(closed).toBe(1);
  });

  it("degrades to undefined when a query throws", () => {
    const module: SqliteModule = {
      DatabaseSync: class {
        constructor(public path: string) {}
        prepare() {
          return { get: () => { throw new Error("db locked"); } };
        }
        close() {}
      },
    };
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => module });
    expect(lookup.serviceForGuid("g-lite")).toBeUndefined();
    lookup.close();
  });

  it("returns undefined for an empty guid without opening the database", () => {
    const load = vi.fn();
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: load });
    expect(lookup.serviceForGuid("")).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    lookup.close();
  });

  it("closes the database and clears the cache on close(), and never reopens", () => {
    const sqlite = mockSqlite({ "g-lite": "iMessageLite" });
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite: () => sqlite.module });
    lookup.serviceForGuid("g-lite");
    lookup.close();
    expect(sqlite.closed()).toBe(true);
    expect(lookup.serviceForGuid("g-lite")).toBeUndefined();
    expect(sqlite.gets).toEqual(["g-lite"]);
    expect(sqlite.prepareCount()).toBe(1);
  });

  it("retries on the next call after a busy/locked open instead of disabling itself", () => {
    const sqlite = mockSqlite({ "g-lite": "iMessageLite" });
    let attempts = 0;
    const loadSqlite = (): SqliteModule => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error("database is locked"), { errcode: 5 });
      return sqlite.module;
    };
    const lookup = new ChatDbServiceLookup("/fake/chat.db", { loadSqlite });
    expect(lookup.serviceForGuid("g-lite")).toBeUndefined();
    expect(lookup.serviceForGuid("g-lite")).toBe("iMessageLite");
    expect(attempts).toBe(2);
    lookup.close();
  });
});
