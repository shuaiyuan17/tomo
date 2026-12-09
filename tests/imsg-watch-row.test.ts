import { afterEach, describe, expect, it, vi } from "vitest";
import { composeInboundText, parseWatchRowCommand, readWatchRowFields } from "../src/channels/imsg-watch-row.js";

// The pure parts of ImsgChannel.processWatchRow. The ordering and side
// effects around them are covered in tests/imsg-inbound.test.ts.

afterEach(() => {
  vi.useRealTimers();
});

describe("readWatchRowFields", () => {
  it("reads a well-formed DM row", () => {
    expect(readWatchRowFields({
      id: 7,
      guid: "g-1",
      chat_guid: "any;-;+15551234567",
      text: "hello",
      is_from_me: false,
      sender: "+1 (555) 123-4567",
      destination_caller_id: "tomo@example.com",
      sender_name: "Alice",
      created_at: "2026-07-07T10:00:00.000Z",
      chat_name: "",
    })).toEqual({
      chatGuid: "any;-;+15551234567",
      guid: "g-1",
      text: "hello",
      isFromMe: false,
      sender: "+1 (555) 123-4567", // verbatim; the channel normalizes it
      destination: "tomo@example.com",
      senderName: "Alice",
      timestampMs: Date.parse("2026-07-07T10:00:00.000Z"),
      isGroup: false,
      chatTitle: undefined,
      threadOriginatorGuid: "",
    });
  });

  it("reads wrong-typed and missing fields as absent", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));
    expect(readWatchRowFields({
      guid: 12,
      chat_guid: null,
      text: ["x"],
      is_from_me: "true",
      sender: 5,
      destination_caller_id: 7,
      sender_name: 6,
      created_at: 1700000000,
      is_group: 1,
      chat_name: {},
      thread_originator_guid: 9,
    })).toEqual({
      chatGuid: "",
      guid: "",
      text: "",
      isFromMe: false,
      sender: "",
      destination: "",
      senderName: "Unknown",
      timestampMs: Date.parse("2026-08-01T00:00:00.000Z"),
      isGroup: false,
      chatTitle: undefined,
      threadOriginatorGuid: "",
    });
  });

  it("falls back from display name to handle to Unknown", () => {
    expect(readWatchRowFields({ sender: "a@example.com", sender_name: "" }).senderName).toBe("a@example.com");
    expect(readWatchRowFields({ sender: "a@example.com" }).senderName).toBe("a@example.com");
    expect(readWatchRowFields({ sender: "", sender_name: "" }).senderName).toBe("Unknown");
    expect(readWatchRowFields({ sender: "a@example.com", sender_name: "Al" }).senderName).toBe("Al");
  });

  it("uses the current time when created_at does not parse", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));
    expect(readWatchRowFields({ created_at: "not a date" }).timestampMs).toBe(Date.parse("2026-08-01T00:00:00.000Z"));
    expect(readWatchRowFields({}).timestampMs).toBe(Date.parse("2026-08-01T00:00:00.000Z"));
  });

  it("is a group when flagged or when the GUID is a group GUID", () => {
    expect(readWatchRowFields({ chat_guid: "any;-;+15551234567", is_group: true }).isGroup).toBe(true);
    expect(readWatchRowFields({ chat_guid: "any;+;abcdef" }).isGroup).toBe(true);
    expect(readWatchRowFields({ chat_guid: "any;+;abcdef", is_group: false }).isGroup).toBe(true);
    expect(readWatchRowFields({ chat_guid: "any;-;+15551234567", is_group: false }).isGroup).toBe(false);
  });

  it("only is_from_me === true is from me", () => {
    expect(readWatchRowFields({ is_from_me: true }).isFromMe).toBe(true);
    expect(readWatchRowFields({ is_from_me: 1 }).isFromMe).toBe(false);
  });

  it("reads the chat title and the thread originator, never reply_to_guid", () => {
    const row = readWatchRowFields({ chat_name: "Family", thread_originator_guid: "g-orig", reply_to_guid: "g-prev" });
    expect(row.chatTitle).toBe("Family");
    expect(row.threadOriginatorGuid).toBe("g-orig");
    expect(readWatchRowFields({ reply_to_guid: "g-prev" }).threadOriginatorGuid).toBe("");
  });
});

describe("parseWatchRowCommand", () => {
  it.each([
    ["/new", { command: "new", args: "" }],
    ["/model opus", { command: "model", args: "opus" }],
    ["/todo buy  milk\nand eggs", { command: "todo", args: "buy milk and eggs" }],
    ["/tasks", { command: "tasks", args: "" }],
    ["/task", { command: "tasks", args: "" }],
    ["  /Tasks  stop 3  ", { command: "tasks", args: "stop 3" }],
    ["/TASK list", { command: "tasks", args: "list" }],
  ])("recognizes %j", (text, expected) => {
    expect(parseWatchRowCommand(text)).toEqual(expected);
  });

  it.each([
    "hello",
    "",
    "/",
    "/unknowncommand",
    "/New", // only /task(s) is case-insensitive
    " /new", // only /task(s) tolerates leading whitespace
    "/newer",
    "see /new",
    "/tasks@somebot", // addressed form is Telegram-only
    "/Users/me/file.txt",
  ])("does not treat %j as a command", (text) => {
    expect(parseWatchRowCommand(text)).toBeUndefined();
  });
});

describe("composeInboundText", () => {
  it("puts the non-empty markers before the text, space-joined", () => {
    expect(composeInboundText("hi", ["[a]", "", "[b]"])).toBe("[a] [b] hi");
  });

  it("returns the text alone when there is no marker", () => {
    expect(composeInboundText("hi", ["", ""])).toBe("hi");
    expect(composeInboundText("  hi ", [])).toBe("  hi ");
  });

  it("returns the markers alone when there is no text", () => {
    expect(composeInboundText("", ["[a]", "[b]", ""])).toBe("[a] [b]");
  });

  it("is empty when there is neither", () => {
    expect(composeInboundText("", ["", ""])).toBe("");
  });

  it("keeps whitespace-only text after the markers", () => {
    expect(composeInboundText(" ", ["[a]"])).toBe("[a]  ");
  });
});
