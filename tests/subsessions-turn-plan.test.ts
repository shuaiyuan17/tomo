import { describe, expect, it } from "vitest";
import { formatTomoEvent, isoTimestampWithOffset } from "../src/tomo-event.js";
import { planNextTurn } from "../src/agent/subsessions/turn-plan.js";
import { appendInput, type SubsessionRecord } from "../src/agent/subsessions/types.js";

const now = new Date("2026-01-02T03:04:05Z");
const context = { now, compactRequested: false, continueOwed: false, lastTurnFailed: false };

function task(overrides: Partial<SubsessionRecord> = {}): SubsessionRecord {
  return {
    id: "s1", sessionKey: "task:s1", parentKey: "dm:owner", title: "Review", brief: "Read the diff.", status: "active",
    createdAt: 1, lastActivityAt: 1, activeMs: 0, resumeNeeded: false, startDelivered: true,
    interruptStreak: 0, failStreak: 0, turnsWithoutProgress: 0, restartRequested: false, reportDelivered: false,
    compactPending: false, postCompactReminder: false, pendingInput: [], nextInputSeq: 1, ownerMessageIds: [],
    conversation: [], conversationSeq: 0, mirrorSeenSeq: 0, seenThrough: 0, sent: [], transitions: [], ...overrides,
  };
}

describe("planNextTurn", () => {
  it.each(["queued", "cancelled", "failed", "archived"] as const)("never runs a %s task", (status) => {
    expect(planNextTurn(task({ status }), { ...context, compactRequested: true, continueOwed: true })).toBeUndefined();
  });

  it.each(["waiting", "finished", "active"] as const)("only explicit compaction runs on an idle %s task", (status) => {
    const record = task({ status, compactPending: true });
    expect(planNextTurn(record, context)).toBeUndefined();
    expect(planNextTurn(record, { ...context, compactRequested: true })).toMatchObject({ kind: "compact", throughSeq: 0 });
  });

  it("compacts before continuing and includes the reminder on the next turn", () => {
    const owed = { ...context, continueOwed: true };
    expect(planNextTurn(task({ compactPending: true }), owed)?.kind).toBe("compact");
    const turn = planNextTurn(task(), { ...owed, autoCompactsSeen: 1, lastTurnFailed: true });
    expect(turn).toMatchObject({ kind: "continue", afterCompact: true, autoCompactsSeen: 1, retry: true });
    expect(turn?.prompt).toMatch(/subsession-record.*subsession-continue/s);
  });

  it("resumes a cut-off first turn with both events stamped at planning time", () => {
    const turn = planNextTurn(task({ startDelivered: false, resumeNeeded: true }), context);
    expect(turn).toMatchObject({ kind: "wake", start: true, resume: true, retry: true });
    expect(turn?.prompt).toMatch(/subsession-start.*subsession-resume/s);
    expect(turn?.prompt.match(/ts="[^"]+"/g)).toEqual(Array(2).fill(`ts="${isoTimestampWithOffset(now)}"`));
  });

  it("separates unsaved redelivery from new input and includes the lost reply without consuming either input", () => {
    const record = task();
    appendInput(record, "old input", { from: "harness" });
    appendInput(record, "new input", { from: "main", words: "new input" });
    const before = structuredClone(record);
    const turn = planNextTurn(record, { ...context, unsavedSeen: 1, lostAnswer: ["lost reply"] });
    expect(turn).toMatchObject({ retry: true, throughSeq: 2, fromOwner: false });
    expect(turn?.prompt).toMatch(/subsession-redelivery.*old input.*name="new".*new input.*lost reply/s);
    expect(record).toEqual(before);
  });

  it("keeps finished inputs held until another message arrives", () => {
    const record = task({ status: "finished", heldThrough: 1 });
    appendInput(record, "held", { from: "harness" });
    expect(planNextTurn(record, context)).toBeUndefined();
    appendInput(record, "follow up", { from: "owner", words: "follow up" });
    expect(planNextTurn(record, context)).toMatchObject({ prompt: "held\n\nfollow up", fromOwner: true, ownerMessage: false });
  });

  it("resumes remote work without repeating its brief or already delivered owner input", () => {
    const record = task({ backend: "managed", startDelivered: false, resumeNeeded: true,
      remote: { budgetCents: 100, startSent: true, deliveredThrough: 1, budgetToldAt: 10 } });
    appendInput(record, "sent", { from: "owner", words: "sent", saidAt: 11 });
    const turn = planNextTurn(record, context);
    expect(turn).toMatchObject({ kind: "wake", resumeOnly: true, prompt: "", throughSeq: 1, fromOwner: false });
    expect(turn?.approvalSeq).toBeUndefined();

    appendInput(record, "new instructions", { from: "owner", words: "new instructions", saidAt: 12 });
    expect(planNextTurn(record, context)).toMatchObject({
      prompt: "new instructions", throughSeq: 2, resumeOnly: false, approvalSeq: 2,
    });
  });

  it.each([
    { heldThrough: 1, saidAt: 11, budgetToldAt: 10, approval: undefined },
    { heldThrough: 0, saidAt: 9, budgetToldAt: 10, approval: undefined },
    { heldThrough: 0, saidAt: 11, budgetToldAt: undefined, approval: undefined },
    { heldThrough: 0, saidAt: 11, budgetToldAt: 10, approval: 1 },
  ])("checks remote budget approval against the notice and held inputs ($heldThrough, $saidAt, $budgetToldAt)", ({ heldThrough, saidAt, budgetToldAt, approval }) => {
    const record = task({ backend: "managed", heldThrough, remote: { budgetCents: 100, budgetToldAt } });
    const message = formatTomoEvent("subsession-owner-message", "go ahead", { ts: now });
    appendInput(record, message, { from: "owner", words: "go ahead", saidAt });
    appendInput(record, message, { from: "main", words: "go ahead" });
    const turn = planNextTurn(record, context);
    expect(turn).toMatchObject({ throughSeq: 2, ownerMessage: heldThrough === 0, resumeOnly: false });
    expect(turn?.approvalSeq).toBe(approval);
  });
});
