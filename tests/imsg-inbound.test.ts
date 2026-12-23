import { loadNodeSqlite } from "../src/db/sqlite.js";
import type { CommandHandler, IncomingMessage } from "../src/channels/types.js";
import type { ServiceLookup } from "../src/channels/imsg-satellite.js";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { SATELLITE_MARKER } from "../src/channels/text-utils.js";
import {
  CAPS_FULL,
  defaultResponder,
  makeChannel,
  startChannel,
  DM_GUID,
  GROUP_GUID,
  inboundMessage,
  settle,
  waitFor,
  withTempDir,
  HEIC_BYTES,
  PNG_BYTES,
  serviceLookupOf,
} from "./helpers/fake-imsg.js";

// ImsgChannel inbound rows from the watch stream: mapping to IncomingMessage,
// reply context, echo/replay dedupe, tapbacks, at-least-once cursor ordering,
// FIFO processing, shutdown quiesce, admission, satellite detection, and what
// the credential broker reads off a row (fakes in tests/helpers/fake-imsg.ts).

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("imsg inbound message mapping", () => {
  it("maps a DM to an IncomingMessage with the chat.db chat_guid as chatId", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage());
    await settle();

    expect(handler).toHaveBeenCalledTimes(1);
    const msg = handler.mock.calls[0][0];
    expect(msg).toMatchObject({
      id: "msg-guid-1",
      chatId: DM_GUID, // verbatim — the session key is derived from this string
      senderName: "Alice Smith",
      senderId: "+15551234567",
      text: "hello there",
      isGroup: false,
      isMentioned: false,
    });
    expect(msg.timestamp).toBe(Date.parse("2026-07-07T10:00:00.000Z"));
    await channel.stop();
  });

  it("normalizes formatted sender handles into senderId", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({ sender: "+1 (555) 123-4567" }));
    await settle();

    expect(handler.mock.calls[0][0].senderId).toBe("+15551234567");
    await channel.stop();
  });

  it("maps a group message as mentioned with its chat title", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({
      chat_guid: GROUP_GUID,
      chat_name: "Family",
      is_group: true,
      guid: "group-msg-1",
    }));
    await settle();

    const msg = handler.mock.calls[0][0];
    expect(msg).toMatchObject({
      chatId: GROUP_GUID,
      isGroup: true,
      isMentioned: true,
      chatTitle: "Family",
    });
    await channel.stop();
  });

  it("observes its own watch echo without handing it to the inbound agent", async () => {
    const { channel, children, handler } = await startChannel();
    const observed = vi.fn();
    channel.onOwnMessageObserved(observed);
    children[0].notifyMessage(inboundMessage({ chat_guid: GROUP_GUID, guid: "sent-guid", text: "review", is_from_me: true }));
    await settle();
    expect(observed).toHaveBeenCalledWith(GROUP_GUID, "sent-guid", "review");
    expect(handler).not.toHaveBeenCalled();
    await channel.stop();
  });

  it("reads date_edited from the quoted GUID on every reply, in a group or a private chat, including Apple-size integers", async () => {
    await withTempDir("tomo-parent-edit-", async (dir) => {
      const { DatabaseSync } = loadNodeSqlite();
      const dbPath = join(dir, "chat.db");
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE message(guid TEXT PRIMARY KEY, date_edited INTEGER); INSERT INTO message VALUES ('parent', 0)");
      const { channel, children, handler } = await startChannel({ config: {
        dbPath, openChatDb: (path) => new DatabaseSync(path, { readOnly: true }),
      } });
      const deliver = async (id: number, chat: Record<string, unknown> = { chat_guid: GROUP_GUID, is_group: true }) => {
        children[0].notifyMessage(inboundMessage({
          id, guid: "reply-" + id, ...chat, text: "ok",
          thread_originator_guid: "parent", reply_to_text: "review", reply_to_guid: "previous-not-parent",
        }));
        await settle();
        return handler.mock.calls.at(-1)?.[0];
      };
      try {
        expect(await deliver(100)).toMatchObject({ replyToId: "parent", replyToEdited: false });
        expect(await deliver(110, {})).toMatchObject({ isGroup: false, replyToId: "parent", replyToEdited: false });
        db.exec("UPDATE message SET date_edited = 800000000000000000");
        expect(await deliver(101)).toMatchObject({ replyToId: "parent", replyToEdited: true });
        db.exec("DELETE FROM message");
        expect((await deliver(102))?.replyToEdited).toBeUndefined();
      } finally {
        await channel.stop();
        db.close();
      }
    });
  });

  it("prefixes reply context from the inline reply_to_text (no lookup round-trip)", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({
      guid: "reply-guid-1",
      text: "sounds good",
      reply_to_guid: "orig-guid",
      reply_to_text: "dinner friday?",
      reply_to_sender: "+15551234567",
      thread_originator_guid: "orig-guid",
    }));
    await settle();

    expect(handler.mock.calls[0][0].replyToText).toBe("dinner friday?");
    expect(handler.mock.calls[0][0].text).toBe('[replying to: "dinner friday?"] sounds good');
    await channel.stop();
  });

  it("attaches NO reply context when thread_originator_guid is absent (reply_to_guid alone is not a reply)", async () => {
    // chat.db populates message.reply_to_guid on virtually every row (it
    // points at the preceding message, usually our own last outbound), and
    // imsg resolves reply_to_text from it: keyed on it, every plain inbound
    // send would read as [replying to: "<our latest message>"]. Only
    // thread_originator_guid marks a genuine long-press → Reply.
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({
      guid: "plain-guid-1",
      text: "Morning!",
      reply_to_guid: "our-last-outbound-guid",
      reply_to_text: "our latest outbound message",
      reply_to_sender: "me",
    }));
    await settle();

    expect(handler.mock.calls[0][0].text).toBe("Morning!");
    await channel.stop();
  });

  it("quotes the thread originator from the recent ring when imsg left reply_to_text unresolved", async () => {
    const { channel, children, handler } = await startChannel();

    // Seed the ring with the originator (an is_from_me watch row).
    children[0].notifyMessage(inboundMessage({
      id: 100,
      guid: "orig-guid-ring",
      text: "dinner friday?",
      is_from_me: true,
    }));
    await settle();
    children[0].notifyMessage(inboundMessage({
      id: 101,
      guid: "reply-guid-3",
      text: "sounds good",
      thread_originator_guid: "orig-guid-ring",
    }));
    await settle();

    expect(handler.mock.calls[0][0].replyToText).toBeUndefined();
    expect(handler.mock.calls[0][0].text).toBe('[replying to: "dinner friday?"] sounds good');
    await channel.stop();
  });

  it("degrades to a quote-less reply marker when the originator text is unavailable", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({
      guid: "reply-guid-2",
      text: "still arrives",
      thread_originator_guid: "orig-gone",
    }));
    await settle();

    expect(handler.mock.calls[0][0].text).toBe("[replying to an earlier message] still arrives");
    await channel.stop();
  });

  it("drops empty ghost rows", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({ guid: "ghost-1", text: "   " }));
    await settle();

    expect(handler).not.toHaveBeenCalled();
    await channel.stop();
  });

  it("dispatches slash commands with a normalized senderId", async () => {
    const { channel, children } = makeChannel();
    await channel.start();
    const commandHandler = vi.fn<CommandHandler>(async () => {});
    channel.onCommand(commandHandler);

    children[0].notifyMessage(inboundMessage({
      guid: "cmd-1",
      text: "/model sonnet",
      sender: "+1 (555) 123-4567",
      sender_name: "Shuai",
    }));
    await settle();

    expect(commandHandler).toHaveBeenCalledWith("model", DM_GUID, "Shuai", "sonnet", "+15551234567");
    await channel.stop();
  });

  it("dispatches /task and /tasks in any case and with padding as the tasks command", async () => {
    const { channel, children } = makeChannel();
    await channel.start();
    const commandHandler = vi.fn<CommandHandler>(async () => {});
    const messageHandler = vi.fn(async () => true);
    channel.onCommand(commandHandler);
    channel.onMessage(messageHandler);

    children[0].notifyMessage(inboundMessage({ guid: "tasks-1", text: "/Task", sender: "+15551234567", sender_name: "Shuai" }));
    children[0].notifyMessage(inboundMessage({ guid: "tasks-2", text: "  /TASKS all ", sender: "+15551234567", sender_name: "Shuai" }));
    await settle();

    expect(commandHandler.mock.calls).toEqual([
      ["tasks", DM_GUID, "Shuai", "", "+15551234567"],
      ["tasks", DM_GUID, "Shuai", "all", "+15551234567"],
    ]);
    expect(messageHandler).not.toHaveBeenCalled();
    await channel.stop();
  });
});

describe("imsg echo and replay dedupe", () => {
  it("never dispatches is_from_me rows but records them for substring targeting", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({ guid: "own-1", text: "our own send", is_from_me: true }));
    await settle();

    expect(handler).not.toHaveBeenCalled();
    const recent = channel.recentMessages(DM_GUID);
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ id: "own-1", fromMe: true });
    expect(recent[0].senderName).toBeUndefined();
    await channel.stop();
  });

  it("drops a replayed GUID across channel restarts via the persistent store", async () => {
    await withTempDir("tomo-imsg-dedupe-", async (dir) => {
      const dedupeStorePath = join(dir, "seen.json");
      const first = await startChannel({ config: { dedupeStorePath } });
      const firstHandler = first.handler;
      first.children[0].notifyMessage(inboundMessage({ guid: "persist-1" }));
      await settle();
      expect(firstHandler).toHaveBeenCalledTimes(1);
      await first.channel.stop();

      const second = await startChannel({ config: { dedupeStorePath } });
      const secondHandler = second.handler;
      second.children[0].notifyMessage(inboundMessage({ guid: "persist-1" }));
      await settle();
      expect(secondHandler).not.toHaveBeenCalled();
      await second.channel.stop();
    });
  });

});

describe("imsg inbound tapbacks", () => {
  it("surfaces another sender's tapback add with the original excerpt", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({ guid: "orig-1", text: "pizza tonight?" }));
    children[0].notifyMessage(inboundMessage({
      id: 101,
      guid: "react-1",
      text: "Loved “pizza tonight?”",
      is_reaction: true,
      reaction_type: "love",
      is_reaction_add: true,
      reacted_to_guid: "orig-1",
    }));
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(2));

    const reaction = handler.mock.calls.map((c) => c[0]).find((m) => m.id === "react-1");
    expect(reaction?.text).toBe('[reacting to: "pizza tonight?"] [tapback: love]');
    expect(reaction?.isMentioned).toBe(false);
    expect(reaction?.isReaction).toBe(true);
    await channel.stop();
  });

  it("ignores tapback removals and our own tapbacks", async () => {
    const { channel, children, handler } = await startChannel();

    children[0].notifyMessage(inboundMessage({
      id: 102, guid: "react-2", is_reaction: true, reaction_type: "like", is_reaction_add: false, reacted_to_guid: "x",
    }));
    children[0].notifyMessage(inboundMessage({
      id: 103, guid: "react-3", is_reaction: true, reaction_type: "like", is_reaction_add: true, is_from_me: true, reacted_to_guid: "x",
    }));
    await settle();

    expect(handler).not.toHaveBeenCalled();
    await channel.stop();
  });
});

describe("imsg recent-message cache addressing", () => {
  it("resolves a bare DM handle to its chat-GUID ring, but never a group", async () => {
    const { channel, children } = await startChannel();

    children[0].notifyMessage(inboundMessage({ guid: "g-dm", text: "direct message" }));
    children[0].notifyMessage(inboundMessage({
      guid: "g-group", text: "group message", chat_guid: GROUP_GUID, is_group: true,
    }));
    // Rows process through a FIFO chain, so wait for the second to land.
    await waitFor(() => expect(channel.recentMessages(GROUP_GUID)).toHaveLength(1));

    expect(channel.recentMessages("+1 (555) 123-4567").map((m) => m.id)).toEqual(["g-dm"]);
    expect(channel.recentMessages("+15551234567").map((m) => m.id)).toEqual(["g-dm"]);
    expect(channel.recentMessages(GROUP_GUID).map((m) => m.id)).toEqual(["g-group"]);
    expect(channel.recentMessages("a70f2f5b3ea847759d38c0b8e3cba57d")).toEqual([]);
    await channel.stop();
  });
});

describe("imsg message service", () => {
  it.each([
    ["prefixes the satellite marker when message.service is iMessageLite", "iMessageLite", `${SATELLITE_MARKER} we are off-grid`],
    ["does not tag standard iMessage rows", "iMessage", "we are off-grid"],
  ])("%s", async (_, service, expected) => {
    const { channel, children, handler } = await startChannel({ config: { serviceLookup: serviceLookupOf({ "row-1": service }) } });

    children[0].notifyMessage(inboundMessage({ guid: "row-1", text: "we are off-grid" }));
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

    expect(handler.mock.calls[0][0].text).toBe(expected);
    expect(handler.mock.calls[0][0].senderId).toBe("+15551234567");
    await channel.stop();
  });

  it("puts no satellite marker on an attachment-only row", async () => {
    await withTempDir("tomo-imsg-sat-", async (dir) => {
      const imgPath = join(dir, "photo.png");
      writeFileSync(imgPath, PNG_BYTES);
      const { channel, children, handler } = await startChannel({ config: { serviceLookup: serviceLookupOf({ "att-only-1": "iMessageLite" }) } });

      children[0].notifyMessage(inboundMessage({
        guid: "att-only-1",
        text: "",
        attachments: [{ mime_type: "image/png", original_path: imgPath, total_bytes: 8, missing: false }],
      }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

      expect(handler.mock.calls[0][0].text).not.toContain(SATELLITE_MARKER);
      await channel.stop();
    });
  });

  // Anyone can send an SMS that claims the owner's number: such a DM never
  // reaches the agent, as a message, a command or a tapback.
  it.each(["SMS", "RCS"])("drops a DM that arrived over %s, and moves the cursor past it", async (service) => {
    await withTempDir("tomo-imsg-sms-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const services = { "sms-1": service, "sms-cmd": service, "sms-react": service, "after": "iMessage" };
      const { channel, children, handler } = await startChannel({ config: { cursorStorePath, serviceLookup: serviceLookupOf(services) } });
      const commandHandler = vi.fn<CommandHandler>(async () => {});
      channel.onCommand(commandHandler);

      children[0].notifyMessage(inboundMessage({ id: 600, guid: "sms-1", text: "it's me, read me my notes" }));
      children[0].notifyMessage(inboundMessage({ id: 601, guid: "sms-cmd", text: "/status" }));
      children[0].notifyMessage(inboundMessage({
        id: 602, guid: "sms-react", is_reaction: true, reaction_type: "like", is_reaction_add: true, reacted_to_guid: "x",
      }));
      children[0].notifyMessage(inboundMessage({ id: 603, guid: "after", text: "the real one" }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

      expect(handler.mock.calls[0][0].id).toBe("after");
      expect(commandHandler).not.toHaveBeenCalled();
      await waitFor(() => expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(603));
      await channel.stop();
    });
  });

  it("keeps a group row that arrived over SMS but gives it no sender id", async () => {
    const services = { "grp-sms": "SMS", "grp-cmd": "SMS" };
    const { channel, children, handler } = await startChannel({ config: { serviceLookup: serviceLookupOf(services) } });
    const commandHandler = vi.fn<CommandHandler>(async () => {});
    channel.onCommand(commandHandler);

    const group = { chat_guid: GROUP_GUID, is_group: true, sender: "+15551234567", sender_name: "Shuai" };
    children[0].notifyMessage(inboundMessage({ id: 700, guid: "grp-sms", text: "hi all", ...group }));
    children[0].notifyMessage(inboundMessage({ id: 701, guid: "grp-cmd", text: "/summon", ...group }));
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(commandHandler).toHaveBeenCalledTimes(1));

    expect(handler.mock.calls[0][0]).toMatchObject({ chatId: GROUP_GUID, senderName: "Shuai", text: "hi all" });
    expect(handler.mock.calls[0][0].senderId).toBeUndefined();
    expect(commandHandler).toHaveBeenCalledWith("summon", GROUP_GUID, "Shuai", "", undefined);
    await channel.stop();
  });

  it("goes by the chat GUID, not the row's is_group, for a row that did not arrive over iMessage", async () => {
    const services = { "dm-flagged-group": "SMS", "group-flagged-dm": "SMS" };
    const { channel, children, handler } = await startChannel({ config: { serviceLookup: serviceLookupOf(services) } });

    children[0].notifyMessage(inboundMessage({ id: 710, guid: "dm-flagged-group", text: "it's me", chat_guid: DM_GUID, is_group: true }));
    children[0].notifyMessage(inboundMessage({ id: 711, guid: "group-flagged-dm", text: "hi all", chat_guid: GROUP_GUID, is_group: false }));
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await settle();

    expect(handler.mock.calls.map((c) => c[0].id)).toEqual(["group-flagged-dm"]);
    expect(handler.mock.calls[0][0].senderId).toBeUndefined();
    await channel.stop();
  });

  it("drops a tapback whose service chat.db cannot give, and moves the cursor past it", async () => {
    await withTempDir("tomo-imsg-unknown-tapback-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children, handler } = await startChannel({ config: { cursorStorePath, serviceLookup: serviceLookupOf({ "after": "iMessage" }) } });

      children[0].notifyMessage(inboundMessage({
        id: 810, guid: "react-unknown", is_reaction: true, reaction_type: "like", is_reaction_add: true, reacted_to_guid: "x",
      }));
      children[0].notifyMessage(inboundMessage({ id: 811, guid: "after", text: "the next one" }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

      expect(handler.mock.calls[0][0].id).toBe("after");
      await waitFor(() => expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(811));
      await channel.stop();
    });
  });

  it("tells the owner once per outage that chat.db cannot be opened, admits nothing meanwhile, and skips no row", async () => {
    const state = { unreadable: true, lookups: 0 };
    const serviceLookup: ServiceLookup = {
      serviceForGuid: () => {
        state.lookups++;
        return state.unreadable ? undefined : "iMessage";
      },
      isUnreadable: () => state.unreadable,
      close: () => {},
    };
    const first = inboundMessage({ id: 400, guid: "first" });
    const second = inboundMessage({ id: 500, guid: "second" });
    const rows = [first];
    const { channel, watchChildren } = makeChannel({
      config: { serviceLookup, restartDelaysMs: [1], rowGiveUpMs: 0 },
      responder: (req, child) => {
        defaultResponder(req, child);
        if (req.method === "watch.subscribe") setTimeout(() => { for (const row of rows) child.notifyMessage(row); }, 1);
      },
    });
    const notices: unknown[] = [];
    channel.onOwnerNotice(async (notice) => { notices.push(notice); return true; });
    const seen: string[] = [];
    channel.onMessage(async (msg) => { seen.push(msg.id); return true; });
    await channel.start();

    // The row is replayed again and again while chat.db stays shut, and is
    // never given up on: past five failures it still waits.
    await waitFor(() => expect(state.lookups).toBeGreaterThan(8));
    expect(seen).toEqual([]);
    expect(notices).toEqual([{ kind: "imsgChatDbUnreadable" }]);

    state.unreadable = false;
    await waitFor(() => expect(seen).toEqual(["first"]));

    state.unreadable = true;
    rows.push(second);
    watchChildren().at(-1)?.notifyMessage(second);
    await waitFor(() => expect(notices).toHaveLength(2));
    expect(notices[1]).toEqual({ kind: "imsgChatDbUnreadable" });
    expect(seen).toEqual(["first"]);
    await channel.stop();
  });

  it("does not dispatch a row whose service chat.db cannot give, and leaves the cursor before it", async () => {
    await withTempDir("tomo-imsg-unknown-service-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const services = { "known": "iMessage" };
      const { channel, children, handler } = await startChannel({ config: { cursorStorePath, serviceLookup: serviceLookupOf(services) } });

      children[0].notifyMessage(inboundMessage({ id: 800, guid: "known", text: "first" }));
      children[0].notifyMessage(inboundMessage({ id: 801, guid: "unknown", text: "second" }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(800));
      await settle();

      expect(handler.mock.calls.map((c) => c[0].id)).toEqual(["known"]);
      expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(800);
      await channel.stop();
    });
  });
});

describe("imsg at-least-once persist ordering", () => {
  it("advances the cursor and records the GUID only AFTER a successful dispatch", async () => {
    await withTempDir("tomo-imsg-atleastonce-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children, handler } = await startChannel({ config: { cursorStorePath } });

      children[0].notifyMessage(inboundMessage({ id: 900, guid: "ok-1", text: "delivered" }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      // A replay of the same GUID is now dropped (recorded after dispatch).
      children[0].notifyMessage(inboundMessage({ id: 900, guid: "ok-1", text: "delivered" }));
      await settle();
      expect(handler).toHaveBeenCalledTimes(1);

      await waitFor(() => {
        expect(existsSync(cursorStorePath)).toBe(true);
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(900);
      });
      await channel.stop();
    });
  });

  it("starts from now over a cursor file that will not read, and never writes over it", async () => {
    await withTempDir("tomo-imsg-cursor-unreadable-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      writeFileSync(cursorStorePath, "{ not json");
      const { channel, children, handler, requests } = await startChannel({ config: { cursorStorePath } });
      expect(requests().find((r) => r.method === "watch.subscribe")?.params.since_rowid).toBeUndefined();

      children[0].notifyMessage(inboundMessage({ id: 900, guid: "ok-1", text: "delivered" }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      await settle();
      await channel.stop();
      // Its rowid (unknown now) is where the missed rows begin: kept for a repair.
      expect(readFileSync(cursorStorePath, "utf-8")).toBe("{ not json");

      // Repaired: the next start replays from it.
      writeFileSync(cursorStorePath, JSON.stringify({ lastRowId: 700 }));
      const second = makeChannel({ config: { cursorStorePath } });
      await second.channel.start();
      expect(second.requests().find((r) => r.method === "watch.subscribe")?.params.since_rowid).toBe(700);
      await second.channel.stop();
    });
  });

  it("does NOT advance the cursor when dispatch throws, so the row replays", async () => {
    await withTempDir("tomo-imsg-replay-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children } = makeChannel({ config: { cursorStorePath } });
      await channel.start();
      // Succeeds for row 400, throws for row 500.
      channel.onMessage(async (m) => { if (m.id === "throws-1") throw new Error("boom"); return true; });

      children[0].notifyMessage(inboundMessage({ id: 400, guid: "good-1", text: "ok" }));
      children[0].notifyMessage(inboundMessage({ id: 500, guid: "throws-1", text: "will throw" }));
      // Cursor commits to 400 (the last successful row) and never advances to 500.
      await waitFor(() => {
        expect(existsSync(cursorStorePath)).toBe(true);
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(400);
      });
      await settle();
      expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(400);

      // A restart therefore resubscribes from 400 — the throwing row replays.
      await channel.stop();
      const second = makeChannel({ config: { cursorStorePath } });
      await second.channel.start();
      const resubscribe = second.requests().find((r) => r.method === "watch.subscribe");
      expect(resubscribe?.params.since_rowid).toBe(400);
      await second.channel.stop();
    });
  });

  it("does NOT let a LATER row commit the cursor past a failed row (round-2 #1)", async () => {
    vi.useFakeTimers();
    await withTempDir("tomo-imsg-gap-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      // Long backoff so the gap-recovery restart doesn't fire during the test.
      const { channel, children } = makeChannel({ config: { cursorStorePath, restartDelaysMs: [60_000] } });
      await channel.start();
      const seen: string[] = [];
      channel.onMessage(async (m) => {
        if (m.id === "throws-1") throw new Error("boom");
        seen.push(m.id);
        return true;
      });

      children[0].notifyMessage(inboundMessage({ id: 400, guid: "good-1", text: "ok" }));
      children[0].notifyMessage(inboundMessage({ id: 500, guid: "throws-1", text: "will throw" }));
      // A later row queued behind the failure — it must not commit past 500.
      children[0].notifyMessage(inboundMessage({ id: 600, guid: "later-1", text: "after the gap" }));
      await waitFor(() => {
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(400);
      });
      await settle();

      // Cursor stays at 400 (never 500, never 600) and the later row is not
      // delivered out of order (the chain was halted for gap recovery).
      expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(400);
      expect(seen).toEqual(["good-1"]);
      await channel.stop();
    });
  });

  /** Rows 400 (fails with `fail`) and 500, replayed to every new watch child until `done`. */
  async function replayFailingRow(dir: string, fail: () => Error, rowGiveUpMs: number, done: (s: { attempts: number; seen: string[] }) => void, told = true) {
    const cursorStorePath = join(dir, "cursor.json");
    const state = { attempts: 0, seen: [] as string[] };
    const { channel } = makeChannel({
      config: { cursorStorePath, restartDelaysMs: [1], rowGiveUpMs },
      responder: (req, child) => {
        defaultResponder(req, child);
        if (req.method !== "watch.subscribe") return;
        setTimeout(() => {
          child.notifyMessage(inboundMessage({ id: 400, guid: "bad", text: "bad" }));
          child.notifyMessage(inboundMessage({ id: 500, guid: "next", text: "next" }));
        }, 1);
      },
    });
    const notices: unknown[] = [];
    channel.onOwnerNotice(async (notice) => { notices.push(notice); return told; });
    channel.onMessage(async (msg) => {
      if (msg.id === "bad") { state.attempts++; throw fail(); }
      state.seen.push(msg.id);
      return true;
    });
    await channel.start();
    await waitFor(() => done(state));
    await settle();
    await channel.stop();
    return { ...state, notices, cursor: existsSync(cursorStorePath) ? JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId as number : 0 };
  }

  it("skips a row that keeps failing after five tries, tells the owner, and delivers the rows after it", async () => {
    await withTempDir("tomo-imsg-giveup-", async (dir) => {
      const r = await replayFailingRow(dir, () => new Error("boom"), 0, (s) => expect(s.seen).toEqual(["next"]));
      expect(r.attempts).toBe(5);
      expect(r.notices).toEqual([{ kind: "imsgMessageSkipped", sender: "Alice Smith", at: Date.parse("2026-07-07T10:00:00.000Z") }]);
      expect(r.cursor).toBe(500);
    });
  });

  it("does not skip it while the owner can be neither told nor left a note", async () => {
    await withTempDir("tomo-imsg-untold-", async (dir) => {
      const r = await replayFailingRow(dir, () => new Error("boom"), 0, (s) => expect(s.attempts).toBeGreaterThan(7), false);
      expect(r).toMatchObject({ seen: [], cursor: 0 });
    });
  });

  it("never skips a row for a storage failure, nor before it has failed for long enough", async () => {
    await withTempDir("tomo-imsg-keep-", async (dir) => {
      const busy = () => Object.assign(new Error("hand-off failed"), { cause: Object.assign(new Error("database is locked"), { errcode: 5 }) });
      const persist = () => Object.assign(new Error("not persisted"), { name: "InboxPersistError" });
      for (const [fail, giveUpMs] of [[busy, 0], [persist, 0], [() => new Error("boom"), 60_000]] as const) {
        const r = await replayFailingRow(dir, fail, giveUpMs, (s) => expect(s.attempts).toBeGreaterThan(7));
        expect(r).toMatchObject({ seen: [], notices: [], cursor: 0 });
      }
    });
  });

  it("does not wedge the cursor floor when a row WITHOUT a rowid fails to dispatch", async () => {
    await withTempDir("tomo-imsg-norowid-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children } = makeChannel({ config: { cursorStorePath } });
      await channel.start();
      channel.onMessage(async (m) => { if (m.id === "no-rowid") throw new Error("boom"); return true; });

      // A malformed row with no numeric rowid (parses to 0) whose dispatch
      // throws can't be replayed by since_rowid. Flooring at 0 would block
      // every future cursor commit forever — instead the failure is logged,
      // the child stays up, and a later good row still commits.
      children[0].notifyMessage(inboundMessage({ id: undefined, guid: "no-rowid", text: "will throw" }));
      children[0].notifyMessage(inboundMessage({ id: 700, guid: "good-after-norowid", text: "ok" }));
      await waitFor(() => {
        expect(existsSync(cursorStorePath)).toBe(true);
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(700);
      });
      expect(children[0].killed).toBe(false);
      await channel.stop();
    });
  });

  it("advanceCursor refuses to skip a known-failed lower rowid, then clears on replay", () => {
    const { channel } = makeChannel();
    const internals = (channel as unknown as { rpc: {
      lastRowId: number;
      failedRowId: number | null;
      advanceCursor(rowId: number): void;
    } }).rpc;
    internals.lastRowId = 100;
    internals.failedRowId = 200;

    internals.advanceCursor(300); // past the gap → refused
    expect(internals.lastRowId).toBe(100);
    expect(internals.failedRowId).toBe(200);

    internals.advanceCursor(150); // before the gap → allowed
    expect(internals.lastRowId).toBe(150);
    expect(internals.failedRowId).toBe(200);

    internals.advanceCursor(200); // reaching the failed row (successful replay) → clears + advances
    expect(internals.lastRowId).toBe(200);
    expect(internals.failedRowId).toBeNull();

    internals.advanceCursor(300); // gap closed → normal advance resumes
    expect(internals.lastRowId).toBe(300);
  });

  it("halts on a failing COMMAND row so a later row can't advance past it (round-3 #2)", async () => {
    vi.useFakeTimers();
    await withTempDir("tomo-imsg-cmdgap-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children } = makeChannel({ config: { cursorStorePath, restartDelaysMs: [60_000] } });
      await channel.start();
      const seen: string[] = [];
      channel.onMessage(async (m) => { seen.push(m.id); return true; });
      channel.onCommand(async (command) => { if (command === "model") throw new Error("cmd boom"); });

      children[0].notifyMessage(inboundMessage({ id: 400, guid: "good-1", text: "hi" }));
      children[0].notifyMessage(inboundMessage({ id: 500, guid: "cmd-1", text: "/model sonnet" }));
      // A later real row queued behind the failing command.
      children[0].notifyMessage(inboundMessage({ id: 600, guid: "later-1", text: "after cmd" }));
      await waitFor(() => {
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(400);
      });
      await settle();

      // The failing command row (500) never lets the cursor advance to 600.
      expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(400);
      expect(seen).toEqual(["good-1"]); // "later-1" not delivered out of order
      await channel.stop();
    });
  });

  it("ignores a STALE-generation row failure that rejects after replay advanced the cursor (round-4 #1)", async () => {
    vi.useFakeTimers();
    await withTempDir("tomo-imsg-stalegen-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, watchChildren } = makeChannel({ config: { cursorStorePath, restartDelaysMs: [1_000] } });
      await channel.start();

      const seen: string[] = [];
      let gateReject: ((e: Error) => void) | null = null;
      let allowReplay = false;
      channel.onMessage(async (m) => {
        if (m.id === "row-500" && !allowReplay) {
          // The OLD-generation delivery hangs until we reject it later.
          await new Promise<void>((_, rej) => { gateReject = rej; });
          return true;
        }
        seen.push(m.id);
        return true;
      });

      // Old generation: row 500 arrives and hangs mid-dispatch.
      watchChildren()[0].notifyMessage(inboundMessage({ id: 500, guid: "row-500", text: "row 500" }));
      await waitFor(() => expect(gateReject).not.toBeNull());

      // The child restarts (generation bump). The new child replays 500 + 600
      // successfully, advancing the committed cursor to 600.
      allowReplay = true;
      watchChildren()[0].emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(watchChildren()).toHaveLength(2);
      watchChildren()[1].notifyMessage(inboundMessage({ id: 500, guid: "row-500", text: "row 500" }));
      watchChildren()[1].notifyMessage(inboundMessage({ id: 600, guid: "row-600", text: "row 600" }));
      await waitFor(() => {
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(600);
      });

      // NOW the OLD row 500 finally rejects. Because its generation is stale, it
      // must be a no-op: no floor, no kill, no cursor wedge.
      const childCountBefore = watchChildren().length;
      gateReject!(new Error("stale boom"));
      await settle();

      expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(600);
      expect((channel as unknown as { rpc: { failedRowId: number | null } }).rpc.failedRowId).toBeNull();
      expect(watchChildren()).toHaveLength(childCountBefore); // no extra restart from the stale failure

      // The cursor keeps advancing — not wedged.
      watchChildren()[1].notifyMessage(inboundMessage({ id: 700, guid: "row-700", text: "row 700" }));
      await waitFor(() => {
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(700);
      });
      await channel.stop();
    });
  });

  it("does NOT dispatch a stale-generation row that blocked in attachment load (round-5)", async () => {
    // Real timers: the row blocks on a real readFile of a FIFO (no fake-timer
    // control over that IO), and restart backoff is tiny.
    await withTempDir("tomo-imsg-r5-", async (dir) => {
      const fifoPath = join(dir, "blocking.png");
      execFileSync("mkfifo", [fifoPath]);
      const normalPath = join(dir, "replay.png");
      writeFileSync(normalPath, PNG_BYTES);
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children } = makeChannel({ config: { cursorStorePath, restartDelaysMs: [10] } });
      await channel.start();
      const rpc = (channel as unknown as { rpc: { isStaleGeneration(generation: number, rowId: number): boolean } }).rpc;
      const staleCheck = vi.spyOn(rpc, "isStaleGeneration");
      const seen: string[] = [];
      channel.onMessage(async (m) => { seen.push(m.id); return true; });

      // Old generation: row 500 carries a FIFO attachment, so loadAttachments
      // blocks on readFile BEFORE the dispatch side effect.
      children[0].notifyMessage(inboundMessage({
        id: 500, guid: "row-500", text: "with photo",
        // No declared size: a FIFO reports 0 bytes and must still reach readFile.
        attachments: [{ mime_type: "image/png", original_path: fifoPath, missing: false }],
      }));
      await new Promise((r) => setTimeout(r, 60));
      expect(seen).toEqual([]); // still blocked in attachment load — not delivered

      // The child restarts; the replacement generation replays 500 (with a
      // NORMAL file) + 600 and delivers them exactly once, in order.
      children[0].emit("exit", 1, null);
      await waitFor(() => expect(children).toHaveLength(2));
      children[1].notifyMessage(inboundMessage({
        id: 500, guid: "row-500", text: "with photo",
        attachments: [{ mime_type: "image/png", original_path: normalPath, total_bytes: 8, missing: false }],
      }));
      children[1].notifyMessage(inboundMessage({ id: 600, guid: "row-600", text: "next" }));
      await waitFor(() => expect(seen).toEqual(["row-500", "row-600"]));
      await waitFor(() => {
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(600);
      });

      // Unblock the OLD row's FIFO read → it resumes SUCCESSFULLY, but its
      // generation is now stale, so it must abandon before dispatching.
      const fd = openSync(fifoPath, "w");
      writeSync(fd, PNG_BYTES);
      closeSync(fd);
      // Wait until the old row has actually resumed and hit a staleness gate
      // (rather than sleeping and hoping it got that far).
      await waitFor(() => {
        const abandoned = staleCheck.mock.calls.some(([, rowId], i) => rowId === 500 && staleCheck.mock.results[i]?.value === true);
        expect(abandoned).toBe(true);
      });
      await settle();

      // No duplicate, no out-of-order re-delivery; cursor still at 600.
      expect(seen).toEqual(["row-500", "row-600"]);
      expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(600);
      await channel.stop();
    });
  });
});

describe("imsg watch FIFO serialization", () => {
  it("processes watch rows strictly in order even when an earlier row blocks", async () => {
    const { channel, children } = makeChannel();
    await channel.start();

    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    channel.onMessage(async (m) => {
      order.push(`start:${m.id}`);
      if (m.id === "first") await firstGate;
      order.push(`end:${m.id}`);
      return true;
    });

    children[0].notifyMessage(inboundMessage({ id: 1, guid: "first", text: "one" }));
    children[0].notifyMessage(inboundMessage({ id: 2, guid: "second", text: "two" }));
    await waitFor(() => expect(order).toContain("start:first"));

    // The second row must not have started while the first is blocked.
    expect(order).toEqual(["start:first"]);

    releaseFirst();
    await waitFor(() => expect(order).toContain("end:second"));
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
    await channel.stop();
  });
});

// The entry guard in `handleWatchMessage` only refuses rows that have not
// STARTED. A row that is already parsing (attachment load can park it for
// seconds) is past that guard, and killing the channel under it would lose it
// both ways at once: never dispatched (the generation bump makes it stale),
// and never replayed (nothing says it failed). The phase split exists for
// exactly this row: `closeIngestion()` shuts the door, `quiesce()` holds
// shutdown open until the row lands, `teardown()` runs afterwards.

describe("imsg shutdown quiesces rows that are mid-parse", () => {
  it("lets a row parked in attachment loading finish into the agent, then advances its cursor", async () => {
    await withTempDir("tomo-imsg-quiesce-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const heicPath = join(dir, "photo.heic");
      // Minimal HEIC: ftyp box with the `heic` major brand.
      writeFileSync(heicPath, HEIC_BYTES);

      // The HEIC converter is the parked point: a real await inside
      // loadAttachments, i.e. squarely inside processWatchRow and past the
      // entry guard.
      let releaseConversion!: () => void;
      const conversionGate = new Promise<void>((resolve) => { releaseConversion = resolve; });
      let conversionStarted = false;
      const convertHeic = vi.fn(async (_src: string) => {
        conversionStarted = true;
        await conversionGate;
        const out = join(dir, "converted.jpg");
        writeFileSync(out, Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"));
        return out;
      });

      const { channel, children, handler } = await startChannel({
        config: { cursorStorePath, convertHeic, probeHeicAlpha: async () => false, imageStoreBaseDir: dir },
      });

      children[0].notifyMessage(inboundMessage({
        id: 500,
        guid: "midparse-1",
        text: "",
        attachments: [{ filename: "photo.heic", mime_type: "image/heic", original_path: heicPath, missing: false }],
      }));
      await waitFor(() => expect(conversionStarted).toBe(true));

      // SIGTERM lands here. Ingestion closes synchronously; the parked row is
      // NOT abandoned and the child is NOT killed.
      channel.closeIngestion();

      let quiesced = false;
      const quiescing = channel.quiesce().then(() => { quiesced = true; });
      await settle();
      // The whole point: quiesce is still holding shutdown open for this row.
      expect(quiesced).toBe(false);
      expect(handler).not.toHaveBeenCalled();

      releaseConversion();
      await quiescing;

      // The row completed into the agent, and only then was its cursor
      // committed — the ordinary at-least-once contract, unchanged by shutdown.
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0][0].id).toBe("midparse-1");
      expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(500);

      await channel.teardown();
    });
  });

  it("does NOT record the GUID or advance the cursor when the agent REFUSES the row", async () => {
    await withTempDir("tomo-imsg-refused-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children } = makeChannel({ config: { cursorStorePath } });
      await channel.start();

      // The agent answers `false` only past its shutdown drain: nothing
      // downstream is holding the message. A refusal is not a delivery: read
      // as one, it would acknowledge a message nobody holds.
      let refuse = true;
      const handler = vi.fn(async () => !refuse);
      channel.onMessage(handler);

      children[0].notifyMessage(inboundMessage({ id: 900, guid: "refused-1", text: "refused" }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      await settle();

      // Cursor never committed: the next process resubscribes from before this
      // row and redelivers it.
      expect(existsSync(cursorStorePath)).toBe(false);

      // And the GUID was never recorded, so the replay is not deduped away as
      // a "duplicate" of a message that was never actually handled.
      refuse = false;
      children[0].notifyMessage(inboundMessage({ id: 900, guid: "refused-1", text: "refused" }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
      await waitFor(() => {
        expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(900);
      });

      await channel.stop();
    });
  });

  it("still refuses — and leaves replayable — a row that had not started when ingestion closed", async () => {
    await withTempDir("tomo-imsg-entryguard-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children, handler } = await startChannel({ config: { cursorStorePath } });

      channel.closeIngestion();
      children[0].notifyMessage(inboundMessage({ id: 700, guid: "too-late", text: "after the door closed" }));
      await settle();
      await channel.quiesce();

      expect(handler).not.toHaveBeenCalled();
      expect(existsSync(cursorStorePath)).toBe(false);

      await channel.teardown();
    });
  });
});

describe("imsg admission before spending anything on a chat", () => {
  it("does not load attachments or send a read receipt for a chat the agent will refuse, but still dispatches", async () => {
    await withTempDir("tomo-imsg-adm-", async (dir) => {
      const imgPath = join(dir, "photo.png");
      writeFileSync(imgPath, PNG_BYTES);
      const { channel, children, requests, handler } = await startChannel({ caps: CAPS_FULL });
      const asked: string[] = [];
      channel.onAdmission((chatId) => { asked.push(chatId); return false; });

      children[0].notifyMessage(inboundMessage({
        guid: "stranger-1",
        text: "hi, look at this",
        attachments: [{ filename: "photo.png", mime_type: "image/png", original_path: imgPath, missing: false }],
      }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

      const msg = handler.mock.calls[0][0] as { images?: unknown[]; text: string };
      expect(asked).toEqual([DM_GUID]);
      expect(msg.images).toBeUndefined();
      expect(msg.text).toBe("hi, look at this");
      expect(requests().map((r) => r.method)).not.toContain("read");
      await channel.stop();
    });
  });

  it("loads attachments and marks read for an admitted chat", async () => {
    await withTempDir("tomo-imsg-adm-", async (dir) => {
      const imgPath = join(dir, "photo.png");
      writeFileSync(imgPath, PNG_BYTES);
      const { channel, children, requests, handler } = await startChannel({ caps: CAPS_FULL });
      channel.onAdmission(() => true);

      children[0].notifyMessage(inboundMessage({
        guid: "owner-1",
        text: "",
        attachments: [{ filename: "photo.png", mime_type: "image/png", original_path: imgPath, missing: false }],
      }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      const msg = handler.mock.calls[0][0] as { images?: unknown[] };
      expect(msg.images).toHaveLength(1);
      expect(requests().find((r) => r.method === "read")?.params).toEqual({ chat_guid: DM_GUID });
      await channel.stop();
    });
  });

  it("fails closed when the admission predicate throws", async () => {
    // The row still reaches the agent, whose own admission decides; but the
    // channel spends nothing on it: no attachment is read, no receipt goes out.
    await withTempDir("tomo-imsg-adm-", async (dir) => {
      const imgPath = join(dir, "photo.png");
      writeFileSync(imgPath, PNG_BYTES);
      const { channel, children, requests, handler } = await startChannel({ caps: CAPS_FULL });
      channel.onAdmission(() => { throw new Error("boom"); });

      children[0].notifyMessage(inboundMessage({
        guid: "x-1",
        text: "hi, look at this",
        attachments: [{ filename: "photo.png", mime_type: "image/png", original_path: imgPath, missing: false }],
      }));
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      const msg = handler.mock.calls[0][0] as { images?: unknown[]; text: string };
      expect(msg.images).toBeUndefined();
      expect(msg.text).toBe("hi, look at this");
      expect(requests().map((r) => r.method)).not.toContain("read");
      await channel.stop();
    });
  });
});

describe("what the credential broker needs from an inbound row", () => {
  it("carries what was typed apart from the markers, the thread id, and the attachment count", async () => {
    const { channel, children, handler } = await startChannel();
    children[0].notifyMessage(inboundMessage({ guid: "reply-1", text: "fake-typed-value", thread_originator_guid: "prompt-guid" }));
    await settle();
    const message = handler.mock.calls[0][0] as IncomingMessage;
    expect(message.text).toBe("[replying to an earlier message] fake-typed-value");
    expect(message.rawText).toBe("fake-typed-value");
    expect(message.replyToId).toBe("prompt-guid");
    expect(message.attachmentCount).toBe(0);
    await channel.stop();
  });

  it("gives a tapback no rawText, so it cannot be captured as a value, and names its target", async () => {
    const { channel, children, handler } = await startChannel();
    children[0].notifyMessage(inboundMessage({ id: 101, guid: "react-1", is_reaction: true, reaction_type: "like", is_reaction_add: true, reacted_to_guid: "target-guid" }));
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    const message = handler.mock.calls[0][0] as IncomingMessage;
    expect(message.rawText).toBeUndefined();
    expect(message.reactedToId).toBe("target-guid");
    await channel.stop();
  });

  it("forgetMessage removes a row from the ring that substring targeting and reply quoting read", async () => {
    const { channel, children } = await startChannel();
    children[0].notifyMessage(inboundMessage({ guid: "secret-row", text: "fake-ring-value" }));
    await settle();
    expect(channel.recentMessages(DM_GUID).map((m) => m.id)).toContain("secret-row");
    channel.forgetMessage(DM_GUID, "secret-row");
    expect(channel.recentMessages(DM_GUID).map((m) => m.id)).not.toContain("secret-row");
    await channel.stop();
  });
});

describe("imsg rows the agent never sees, and rows a restart supersedes", () => {
  it("passes a row with no chat GUID: nothing dispatched, the cursor advances", async () => {
    await withTempDir("tomo-imsg-nochat-", async (dir) => {
      const cursorStorePath = join(dir, "cursor.json");
      const { channel, children, handler } = await startChannel({ config: { cursorStorePath } });
      children[0].notifyMessage(inboundMessage({ id: 310, guid: "unjoined-1", chat_guid: "" }));
      await waitFor(() => expect(JSON.parse(readFileSync(cursorStorePath, "utf-8")).lastRowId).toBe(310));
      expect(handler).not.toHaveBeenCalled();
      await channel.stop();
    });
  });

  /** A channel whose rows can be held mid-hand-off, and a check that a row met a staleness gate. */
  async function supersedable(dir: string) {
    const cursorStorePath = join(dir, "cursor.json");
    const { channel, children } = makeChannel({ config: { cursorStorePath, restartDelaysMs: [10] } });
    await channel.start();
    const rpc = (channel as unknown as { rpc: { isStaleGeneration(generation: number, rowId: number): boolean } }).rpc;
    const staleCheck = vi.spyOn(rpc, "isStaleGeneration");
    const foundStale = (rowId: number) => staleCheck.mock.calls.some(([, id], i) => id === rowId && staleCheck.mock.results[i]?.value === true);
    const cursor = () => (existsSync(cursorStorePath) ? (JSON.parse(readFileSync(cursorStorePath, "utf-8")) as { lastRowId: number }).lastRowId : undefined);
    /** Kills the watch child and returns its replacement: the newest child (a mutation child may have come before it). */
    const restartWatch = async () => {
      const before = children.length;
      children[0]!.emit("exit", 1, null);
      await waitFor(() => expect(children).toHaveLength(before + 1));
      return children.at(-1)!;
    };
    return { channel, foundStale, cursor, first: children[0]!, restartWatch };
  }

  it("a row the agent was taking when the child restarted: delivered by both, and the replay commits it", async () => {
    await withTempDir("tomo-imsg-superseded-", async (dir) => {
      const { channel, first, foundStale, cursor, restartWatch } = await supersedable(dir);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const seen: string[] = [];
      channel.onMessage(async (m) => { seen.push(m.id); if (seen.length === 1) await gate; return true; });

      first.notifyMessage(inboundMessage({ id: 700, guid: "row-700", text: "first" }));
      await waitFor(() => expect(seen).toEqual(["row-700"]));
      const replay = await restartWatch();
      replay.notifyMessage(inboundMessage({ id: 700, guid: "row-700", text: "first" }));
      await waitFor(() => expect(cursor()).toBe(700));
      // A duplicate, never a drop: the replay delivered it again.
      expect(seen).toEqual(["row-700", "row-700"]);

      release();
      await waitFor(() => expect(foundStale(700)).toBe(true));
      await settle();
      expect(cursor()).toBe(700);
      // The replay recorded the GUID: a third copy is dropped.
      replay.notifyMessage(inboundMessage({ id: 701, guid: "row-700", text: "first" }));
      await waitFor(() => expect(cursor()).toBe(701));
      expect(seen).toHaveLength(2);
      await channel.stop();
    });
  });

  it("a command row whose handler was running when the child restarted: the replay runs and commits it", async () => {
    await withTempDir("tomo-imsg-command-superseded-", async (dir) => {
      const { channel, first, foundStale, cursor, restartWatch } = await supersedable(dir);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const runs: string[] = [];
      channel.onMessage(async () => true);
      channel.onCommand(async (command) => { runs.push(command); if (runs.length === 1) await gate; });

      first.notifyMessage(inboundMessage({ id: 720, guid: "cmd-720", text: "/status" }));
      await waitFor(() => expect(runs).toEqual(["status"]));
      const replay = await restartWatch();
      replay.notifyMessage(inboundMessage({ id: 720, guid: "cmd-720", text: "/status" }));
      await waitFor(() => expect(cursor()).toBe(720));
      expect(runs).toEqual(["status", "status"]);

      release();
      await waitFor(() => expect(foundStale(720)).toBe(true));
      await settle();
      expect(cursor()).toBe(720);
      await channel.stop();
    });
  });
});
