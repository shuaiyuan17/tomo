import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadNodeSqlite } from "../src/db/sqlite.js";
import { ATTACHMENT_SEND, OwnAddressWatch, SelfEchoGuard, destinationOfMessage, readImessageChecks, recentReceivingAddresses } from "../src/channels/imsg-self-echo.js";
import { DM_GUID, inboundMessage, settle, startChannel } from "./helpers/fake-imsg.js";

const OWNER = ["+15550001111", "me@example.com"];
const TOMO = "tomo@example.com";

afterEach(() => { vi.useRealTimers(); });

describe("SelfEchoGuard", () => {
  type Row = { isFromMe: boolean; isGroup: boolean; guid: string; destination: string; text: string; timestampMs: number };
  const guard = (lookup?: (guid: string) => string | null) => new SelfEchoGuard({ ownerHandles: () => OWNER, lookupDestination: lookup });
  const row = (o: Partial<Row> = {}): Row =>
    ({ isFromMe: false, isGroup: false, guid: "m1", destination: TOMO, text: "hi", timestampMs: Date.now(), ...o });

  it("lets an ordinary message to Tomo's own address through", () => {
    expect(guard().check(row())).toBeNull();
  });

  it("drops anything received at an owner address, in any format, whoever sent it", () => {
    expect(guard().check(row({ destination: "+1 (555) 000-1111" }))).toBe("sent-to-owner-address");
    expect(guard().check(row({ destination: "e:ME@example.com" }))).toBe("sent-to-owner-address");
    // Sent from another of the account's addresses into the owner's chat: still received at the owner's address.
    expect(guard().check(row({ destination: "me@example.com", text: "a reply from tomo@example.com" }))).toBe("sent-to-owner-address");
  });

  it("reads the receiving address from chat.db when the row lacks it", () => {
    const lookup = vi.fn((guid: string) => (guid === "echo" ? "+15550001111" : TOMO));
    const g = guard(lookup);
    expect(g.check(row({ guid: "echo", destination: "" }))).toBe("sent-to-owner-address");
    expect(g.check(row({ guid: "real", destination: "" }))).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("with no address anywhere, drops Tomo's own words dated while it was sending them", () => {
    let now = 1_000_000;
    const g = new SelfEchoGuard({ ownerHandles: () => OWNER, lookupDestination: () => null, now: () => now });
    const done = g.noteOutgoing("hello");
    now += 30_000; // a slow send
    done();
    const unknown = { destination: "", text: "hello" };
    expect(g.check(row({ ...unknown, timestampMs: 1_000_000 + 20_000 }))).toBe("echo-of-own-send");
    now += 10 * 3_600_000; // the watch delivers it hours late: the row's own date still decides
    expect(g.check(row({ ...unknown, timestampMs: 1_000_000 + 29_000 }))).toBe("echo-of-own-send");
    // The owner answering with the same words well afterwards is a real message.
    expect(g.check(row({ ...unknown, timestampMs: 1_000_000 + 30_000 + 45_000 }))).toBeNull();
    // A known, non-owner destination is never second-guessed by the words.
    expect(g.check(row({ text: "hello", timestampMs: 1_000_000 + 20_000 }))).toBeNull();
  });

  it("uses the words for a row chat.db left without an address", () => {
    const g = guard(() => "");
    g.noteOutgoing("OK");
    expect(g.check(row({ destination: "", text: "OK" }))).toBe("echo-of-own-send");
    expect(g.check(row({ destination: "", text: "something else" }))).toBeNull();
  });

  it("forgets a send that is known to have put nothing on the wire", () => {
    const g = guard(() => null);
    g.noteOutgoing("refused")(false);
    expect(g.check(row({ destination: "", text: "refused" }))).toBeNull();
  });

  it("with no address anywhere, drops a textless row dated while Tomo was sending a photo", () => {
    const g = guard(() => null);
    const done = g.noteOutgoing(ATTACHMENT_SEND);
    expect(g.check(row({ destination: "", text: "" }))).toBe("echo-of-own-send");
    done();
    expect(g.check(row({ destination: "", text: "" }))).toBe("echo-of-own-send");
    expect(g.check(row({ destination: "", text: "a caption" }))).toBeNull();
  });

  it("leaves groups, our own rows, and an unbound owner alone", () => {
    expect(guard().check(row({ isGroup: true, destination: "+15550001111" }))).toBeNull();
    expect(guard().check(row({ isFromMe: true, destination: "+15550001111" }))).toBeNull();
    expect(new SelfEchoGuard({ ownerHandles: () => [] }).check(row({ destination: "+15550001111" }))).toBeNull();
  });
});

describe("destinationOfMessage", () => {
  it("reads a message's receiving address by GUID", () => {
    const { DatabaseSync } = loadNodeSqlite() as unknown as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void; get(...a: unknown[]): Record<string, unknown> | undefined; all(...a: unknown[]): Array<Record<string, unknown>> }; close(): void } };
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, destination_caller_id TEXT)");
    db.prepare("INSERT INTO message (guid, destination_caller_id) VALUES (?, ?)").run("a", "e:me@example.com");
    db.prepare("INSERT INTO message (guid, destination_caller_id) VALUES (?, ?)").run("b", null);
    expect(destinationOfMessage(db, "a")).toBe("e:me@example.com");
    expect(destinationOfMessage(db, "b")).toBe("");
    expect(destinationOfMessage(db, "missing")).toBeNull();
    db.close();
  });
});

describe("the iMessage channel and a Mac signed in with the owner's own address", () => {
  it("never answers itself: every echo of its reply is dropped, so a self-chat cannot loop", async () => {
    const { channel, children, handler } = await startChannel({ config: { ownerHandles: () => OWNER } });
    // The owner texts themselves; the Mac records the received copy.
    children[0].notifyMessage(inboundMessage({ guid: "g1", sender: "+15550001111", destination_caller_id: "+15550001111", text: "hello me" }));
    await settle();
    expect(handler).not.toHaveBeenCalled();

    // Whatever Tomo says into that chat comes back as a received message, with
    // or without a destination on the row: none of it reaches the agent.
    await channel.send({ chatId: DM_GUID, text: "a reply that would loop" });
    children[0].notifyMessage(inboundMessage({ id: 101, guid: "g2", sender: "+15550001111", destination_caller_id: "+15550001111", text: "a reply that would loop" }));
    children[0].notifyMessage(inboundMessage({ id: 102, guid: "g3", sender: "me@example.com", text: "a reply that would loop", created_at: new Date().toISOString() }));
    await settle(12);
    expect(handler).not.toHaveBeenCalled();

    // Sent from another of the account's addresses: it still arrives at the owner's address.
    await channel.send({ chatId: DM_GUID, text: "sent from the other address" });
    children[0].notifyMessage(inboundMessage({ id: 104, guid: "g5", sender: TOMO, destination_caller_id: "me@example.com", text: "sent from the other address" }));
    await settle(12);
    expect(handler).not.toHaveBeenCalled();

    // A real message to Tomo's own address still gets through.
    children[0].notifyMessage(inboundMessage({ id: 103, guid: "g4", sender: "+15550001111", destination_caller_id: TOMO, text: "real" }));
    await settle(12);
    expect(handler).toHaveBeenCalledTimes(1);
    await channel.stop();
  });

  it("looks the receiving address up in chat.db when the watch row lacks it", async () => {
    const get = vi.fn((guid: unknown) => ({ address: guid === "echo" ? "p:+15550001111" : TOMO }));
    const openChatDb = () => ({ prepare: () => ({ get, all: () => [] }), close: () => {} });
    const { channel, children, handler } = await startChannel({ config: { ownerHandles: () => OWNER, openChatDb } });
    children[0].notifyMessage(inboundMessage({ id: 201, guid: "echo", sender: "+15550001111", text: "words Tomo never logged" }));
    await settle(12);
    expect(handler).not.toHaveBeenCalled();
    children[0].notifyMessage(inboundMessage({ id: 202, guid: "real", sender: "+15550001111", text: "real" }));
    await settle(12);
    expect(handler).toHaveBeenCalledTimes(1);
    await channel.stop();
  });

  it("drops a tapback that came from the owner's address to the owner's address", async () => {
    const { channel, children, handler } = await startChannel({ config: { ownerHandles: () => OWNER } });
    children[0].notifyMessage(inboundMessage({ guid: "r1", is_reaction: true, is_reaction_add: true, reaction_type: "love",
      sender: "+15550001111", destination_caller_id: "me@example.com" }));
    await settle();
    expect(handler).not.toHaveBeenCalled();
    await channel.stop();
  });

  it("records that it receives at an owner address, for tomo status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-imsg-checks-"));
    try {
      const statePath = join(dir, "data", "imessage-checks.json");
      const { channel, children } = await startChannel({ config: { ownerHandles: () => OWNER, checksStatePath: statePath } });
      expect(readImessageChecks(statePath)?.ownerAddressOnThisMac).toBeNull();
      children[0].notifyMessage(inboundMessage({ sender: "+15559990000", destination_caller_id: "+15550001111" }));
      await settle();
      expect(readImessageChecks(statePath)?.ownerAddressOnThisMac).toMatchObject({ address: "+15550001111" });
      await channel.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recentReceivingAddresses", () => {
  it("reads where the newest received messages arrived, from chat.db", () => {
    const { DatabaseSync } = loadNodeSqlite() as unknown as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void; all(...a: unknown[]): Array<Record<string, unknown>> }; close(): void } };
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, is_from_me INTEGER, destination_caller_id TEXT, date INTEGER)");
    const apple = (ms: number) => BigInt(ms - Date.UTC(2001, 0, 1)) * 1_000_000n;
    const now = Date.now();
    const insert = db.prepare("INSERT INTO message (is_from_me, destination_caller_id, date) VALUES (?, ?, ?)");
    insert.run(0, "+15550001111", apple(now - 3_600_000));
    insert.run(0, "e:tomo@example.com", apple(now - 60_000));
    insert.run(1, "me@example.com", apple(now - 60_000));
    insert.run(0, "old@example.com", apple(now - 30 * 86_400_000));
    const found = recentReceivingAddresses(db, now - 7 * 86_400_000).map((r) => r.address).sort();
    expect(found).toEqual(["+15550001111", "e:tomo@example.com"]);
    db.close();
  });

  it("keeps the last-seen time in the checks file current under steady traffic", () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-imsg-seen-"));
    try {
      const statePath = join(dir, "checks.json");
      const watch = new OwnAddressWatch({ ownerHandles: () => OWNER, statePath });
      for (let minute = 0; minute <= 30; minute += 5) watch.noteReceivedAt("+15550001111", minute * 60_000);
      expect(readImessageChecks(statePath)?.ownerAddressOnThisMac?.lastSeenAt).toBeGreaterThanOrEqual(20 * 60_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("feeds a startup sighting into the checks", () => {
    const watch = new OwnAddressWatch({ ownerHandles: () => OWNER });
    watch.noteReceivedAt("p:+15550001111", 5);
    expect((watch as unknown as { checks: { ownerAddressOnThisMac: unknown } }).checks.ownerAddressOnThisMac).toMatchObject({ address: "+15550001111" });
  });
});
