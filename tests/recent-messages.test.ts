import { describe, expect, it } from "vitest";
import { RECENT_MESSAGES_PER_CHAT, RecentMessageRing } from "../src/channels/recent-messages.js";

const msg = (id: string, text = `text ${id}`) => ({ id, text, timestamp: 0, fromMe: false });

describe("RecentMessageRing", () => {
  it("keeps the newest 50 per chat, newest first, and records an id once", () => {
    expect(RECENT_MESSAGES_PER_CHAT).toBe(50);
    const ring = new RecentMessageRing();
    for (let i = 0; i < 60; i++) ring.record("c", msg(String(i)));
    ring.record("c", msg("59", "again"));
    const kept = ring.messages("c")!;
    expect(kept).toHaveLength(50);
    expect(kept[0]).toMatchObject({ id: "59", text: "text 59" });
    expect(kept[49].id).toBe("10");
  });

  it("keeps chats apart", () => {
    const ring = new RecentMessageRing();
    ring.record("a", msg("1"));
    ring.record("b", msg("2"));
    expect(ring.messages("a")!.map((m) => m.id)).toEqual(["1"]);
    expect(ring.find("a", "2")).toBeUndefined();
    expect(ring.findAnywhere("2")?.id).toBe("2");
    expect([...ring.chatIds()]).toEqual(["a", "b"]);
    expect(ring.messages("c")).toBeUndefined();
  });

  it("forget drops the message from that chat only, and leaves an emptied ring in place", () => {
    const ring = new RecentMessageRing();
    ring.record("a", msg("1"));
    ring.record("b", msg("1"));
    ring.forget("a", "1");
    expect(ring.messages("a")).toEqual([]);
    expect(ring.messages("b")!.map((m) => m.id)).toEqual(["1"]);
    ring.forget("missing", "1");
    expect(ring.messages("missing")).toBeUndefined();
  });

  it("forgetAnywhere drops the message from the first chat that holds it", () => {
    const ring = new RecentMessageRing();
    ring.record("a", msg("1"));
    ring.record("b", msg("2"));
    ring.forgetAnywhere("2");
    expect(ring.messages("b")).toEqual([]);
    expect(ring.messages("a")!.map((m) => m.id)).toEqual(["1"]);
  });

  it("hands out copies of the list, and the recorded entry itself from find", () => {
    const ring = new RecentMessageRing();
    ring.record("a", msg("1"));
    ring.messages("a")!.pop();
    expect(ring.messages("a")).toHaveLength(1);
    ring.find("a", "1")!.text = "edited";
    expect(ring.messages("a")![0].text).toBe("edited");
  });
});
