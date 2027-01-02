import { describe, expect, it, vi } from "vitest";
import { DM_QUOTE_HEADER, TurnOrigins } from "../src/agent/turn-origins.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { projectMessages } from "../src/spaces/thread-messages.js";
import type { SessionMessage } from "../src/sessions/types.js";

const message = (seq: number, content: string, extra: Partial<SessionMessage> = {}): SessionMessage =>
  ({ seq, content, timestamp: 100, channel: "web", role: "user", ...extra });

describe("messages copied into a project thread", () => {
  it("relays only a single current DM request and never mixes projects or turns", () => {
    const origins = new TurnOrigins(() => "dm:owner");
    const note = formatTomoEvent("project-message", ["| forwarded", DM_QUOTE_HEADER, "| First", "| Second", "Footer"].join("\n"), { name: "main" });
    origins.read("space:c1", note);
    expect(origins.of("space:c1")?.relay).toBe("First\nSecond");
    expect(origins.of("space:c2")).toBeUndefined();
    origins.read("space:c1", [note, note].join("\n\n"));
    expect(origins.of("space:c1")).toEqual({ key: "dm:owner" });
    origins.read("space:c1", "");
    expect(origins.of("space:c1")).toBeUndefined();
  });

  it("reads only the requested project records and snapshots the original independently of later edits", () => {
    const current = message(1000, "  保留格式\n\n原文  ");
    const earlier = message(1, "first");
    const read = vi.fn((key: string, from: number, to: number) => ({
      complete: true, records: key === "space:c1" ? [earlier, current].filter(m => m.seq! >= from && m.seq! <= to) : [],
    }));
    const result = projectMessages(read, "space:c1", [1000, 1]);
    current.content = "changed";
    expect(result).toEqual([{ id: 1000, text: "  保留格式\n\n原文  " }, { id: 1, text: "first" }]);
    expect(read.mock.calls.every(([key, from, to]) => key === "space:c1" && from === to)).toBe(true);
    expect(projectMessages(read, "space:c2", [1])).toBeUndefined();
  });

  it("rejects missing, incomplete, ambiguous and non-owner records as a whole", () => {
    const m = message(1, "yes");
    for (const records of [[], [m, m], [message(2, "wrong")], [message(1, "yes", { role: "assistant" })],
      [message(1, "yes", { fromProject: { id: "c2", title: "other" } })], [message(1, "yes", { fromMain: true })],
      [message(1, "yes", { groupOrigin: { title: "group" } })]]) {
      expect(projectMessages((_, seq) => ({ complete: true, records: seq === 3 ? [message(3, "ok")] : records }), "space:c1", [3, 1])).toBeUndefined();
    }
    expect(projectMessages(() => ({ complete: false, records: [m] }), "space:c1", [1])).toBeUndefined();
  });

  it("keeps quoted material and picked answers distinct from typed words", () => {
    const records = [message(1, "[replying to someone: pay now] no"), message(2, "The owner chose Yes", {
      picked: { id: 3, question: "Continue?", options: [0], labels: ["Yes"] },
    })];
    expect(projectMessages((_, seq) => ({ complete: true, records: [records[seq - 1]!] }), "space:c1", [1, 2])).toEqual([
      { id: 1, text: "[replying to someone: pay now] no", ownerText: "no" },
      { id: 2, text: "The owner chose Yes", ownerText: "Yes", pickedFor: "Continue?" },
    ]);
  });
});
