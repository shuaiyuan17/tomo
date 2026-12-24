import { describe, expect, it } from "vitest";
import { compactButton, COMPACT_DONE_MS, compactError } from "../web/src/compact.js";

describe("compact button state", () => {
  const req = (state: "accepted" | "declined" | "done" | "unverified" | "failed") => ({ requestId: "r", state, at: 0 });
  it("follows the server's request state", () => {
    expect(compactButton({ ownerSession: false, running: 0, seenAt: 0, now: 0 }).state).toBe("hidden");
    expect(compactButton({ ownerSession: true, running: 0, seenAt: 0, now: 0 })).toEqual({ state: "ready", label: "Compact context" });
    expect(compactButton({ ownerSession: true, running: 2, seenAt: 0, now: 0 })).toEqual({ state: "busy", label: "2 tasks running. Wait for them to finish." });
    expect(compactButton({ ownerSession: true, running: 0, request: req("accepted"), seenAt: 0, now: 999_999 }).state).toBe("requested");
    expect(compactButton({ ownerSession: true, running: 0, request: req("done"), seenAt: 0, now: COMPACT_DONE_MS - 1 })).toEqual({ state: "done", label: "Compacted" });
    expect(compactButton({ ownerSession: true, running: 0, request: req("done"), seenAt: 0, now: COMPACT_DONE_MS }).state).toBe("ready");
    expect(compactButton({ ownerSession: true, running: 0, request: req("failed"), seenAt: 0, now: 1 })).toMatchObject({ state: "ready", note: expect.stringContaining("didn't finish") });
    expect(compactButton({ ownerSession: true, running: 0, request: req("declined"), seenAt: 0, now: 1 })).toMatchObject({ note: expect.stringContaining("Tasks were running") });
    expect(compactButton({ ownerSession: true, running: 0, request: req("unverified"), seenAt: 0, now: 1 })).toMatchObject({ state: "ready", note: expect.stringContaining("may have skipped") });
    expect(compactError("tasks_running")).toContain("Tasks are still running");
  });
});
