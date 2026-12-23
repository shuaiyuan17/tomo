import { describe, expect, it } from "vitest";
import { formatTaskDetail } from "../src/mcp/subsession-tools.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const at = (minutesAgo: number) => NOW - minutesAgo * 60_000;

/** Only what task_status reads; every list long enough to be cut. */
function record(o: Partial<SubsessionRecord> = {}): SubsessionRecord {
  return {
    id: "s4", title: "Plan the trip", brief: "Find flights and a hotel.", status: "active",
    createdAt: at(3000), lastActivityAt: at(5), sent: [], transitions: [],
    ...o,
  } as SubsessionRecord;
}

const full = record({
  status: "waiting", waitingOn: "external", waitingReason: "the hotel answers", model: "sonnet",
  quote: ["book it\nfor two", "by Friday"],
  plan: [{ text: "compare", status: "in_progress" }, { text: "book", status: "pending" }],
  doneSteps: Array.from({ length: 7 }, (_, i) => ({ at: at(100 - i), text: `step ${i}`, ...(i % 2 ? { result: `ok ${i}` } : {}) })),
  updates: Array.from({ length: 6 }, (_, i) => ({ at: at(90 - i), text: `update ${i}`, ...(i === 5 ? { kind: "plan" as const } : {}) })),
  checkpoint: "two options left",
  compactions: [
    { at: at(80), by: "limit", ok: true, before: 150_000, after: 40_000 },
    { at: at(70), by: "main", ok: true, before: 120_000, reason: "long" },
    { at: at(60), by: "main", ok: false },
    { at: at(50), by: "auto", ok: true },
  ],
  earlierReports: [{ seq: 1, text: "first try" }, { seq: 2, text: "second try" }],
  report: "Flights found.", reportSeq: 3,
  askViaMain: { at: at(10), text: "Window or aisle?" },
  sent: Array.from({ length: 6 }, (_, i) => ({ at: at(40 - i), kind: "reply" as const, text: `sent ${i}`, ...(i === 4 ? { via: "main" as const } : i === 5 ? { via: "panel" as const } : {}) })),
  transitions: Array.from({ length: 6 }, (_, i) => ({ at: at(30 - i), from: i === 0 ? null : "active" as const, to: "waiting" as const, event: `e${i}`, ...(i === 3 ? { reason: "asked" } : {}) })),
});

describe("task_status detail", () => {
  it("says every part of a task as before", () => {
    expect(formatTaskDetail(full, NOW)).toMatchSnapshot("every part");
    expect(formatTaskDetail(full, NOW, true, true)).toMatchSnapshot("with its brief, background work running");
    expect(formatTaskDetail({ ...full, status: "finished", ownerAction: "sign the form", plan: full.plan }, NOW)).toMatchSnapshot("finished, needing the owner");
    expect(formatTaskDetail(record({ report: "Done.", compactions: [{ at: at(80), by: "limit", ok: true, before: 150_000, after: 40_000 }] }), NOW, false, true)).toMatchSnapshot("a bare task with a report and its brief");
    expect(formatTaskDetail(record(), NOW)).toMatchSnapshot("a bare task");
  });
});
