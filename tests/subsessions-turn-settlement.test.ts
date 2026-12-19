import { describe, expect, it } from "vitest";
import { appendInput } from "../src/agent/subsessions/types.js";
import type { PlannedTurn } from "../src/agent/subsessions/turn-plan.js";
import { compactResult, settleTurn, turnProgress, turnResult } from "../src/agent/subsessions/turn-settlement.js";
import { taskRecord } from "./helpers/subsession-record.js";

const turn: PlannedTurn = {
  kind: "wake", prompt: "first", throughSeq: 1, afterCompact: false,
  fromOwner: true, ownerMessage: true, start: false, resume: false,
};

function withLateInput() {
  const task = taskRecord();
  appendInput(task, "first", { from: "owner", words: "first" });
  appendInput(task, "later", { from: "harness" });
  return task;
}

describe("settling a task turn", () => {
  it("consumes only the delivered batch without mutating the locked record", () => {
    const task = withLateInput();
    const before = structuredClone(task);
    const { changes } = settleTurn(task, turnResult(turn, { ok: true }, [], undefined), 10);
    expect(changes.pendingInput).toEqual([before.pendingInput[1]]);
    expect(task).toEqual(before);
  });

  it.each([
    { outcome: { ok: true }, failed: ["lost reply"] },
    { outcome: { ok: true, answerUndelivered: true }, failed: [] },
  ])("acknowledges the brief but replays input after a lost answer ($failed)", ({ outcome, failed }) => {
    const task = withLateInput();
    task.startDelivered = false;
    task.resumeNeeded = true;
    const result = turnResult({ ...turn, start: true, resume: true }, outcome, failed, undefined);
    expect(result.lost).toBe(true);
    expect(settleTurn(task, result, 10).changes).toMatchObject({
      startDelivered: true, resumeNeeded: false, seenThrough: 1, pendingInput: task.pendingInput,
      failStreak: 1, lastFailure: { at: 10, category: "answer_undelivered" },
    });
  });

  it("does not replay later input for an undelivered message from a turn carrying none", () => {
    const result = turnResult({ ...turn, throughSeq: 0 }, { ok: true }, ["lost"], undefined);
    expect(result).toMatchObject({ keep: false, lost: false });
  });

  it("replays an interrupted batch without charging a failure", () => {
    const task = withLateInput();
    const result = turnResult(turn, { ok: false, interrupted: true }, [], undefined);
    expect(settleTurn(task, result, 10).changes).toMatchObject({
      pendingInput: task.pendingInput, seenThrough: 1, failStreak: 0, lastFailure: undefined,
    });
  });

  it.each([
    { failures: 1, outcome: { ok: false } },
    { failures: 0, outcome: { ok: false, stopped: true } },
    { failures: 0, outcome: { ok: false, failure: { refusal: "reasoning_extraction" } } },
  ])("hands over only the failed batch on a finished task ($outcome)", ({ failures, outcome }) => {
    const task = withLateInput();
    task.status = "finished";
    task.failStreak = failures;
    const { changes, held } = settleTurn(task, turnResult(turn, outcome, [], undefined), 10);
    expect(held).toEqual(["first"]);
    expect(changes).toMatchObject({ pendingInput: task.pendingInput, heldThrough: 1, failStreak: 0 });
  });

  it.each([true, false])("holds later notes while waiting for the owner (ok=%s)", (ok) => {
    const task = withLateInput();
    task.status = "waiting";
    task.waitingOn = "owner";
    const { changes } = settleTurn(task, turnResult(turn, { ok }, [], undefined), 10);
    expect(changes.heldThrough).toBe(2);
    expect(changes.pendingInput.map((i) => i.seq)).toEqual(ok ? [2] : [1, 2]);
  });

  it.each([
    { ok: true, count: 1, owed: false },
    { ok: true, count: 2, owed: true },
    { ok: false, count: 1, owed: true },
  ])("settles only the reminder that was delivered (ok=$ok, count=$count)", ({ ok, count, owed }) => {
    const result = turnResult({ ...turn, afterCompact: true, autoCompactsSeen: 1 }, { ok }, [], count);
    expect(settleTurn(withLateInput(), result, 10).changes.postCompactReminder).toBe(owed);
  });

  it("counts tools and progress changes but excludes reminder turns from the streak", () => {
    const tally = { tools: 0, progressChanged: false, spoke: true, undelivered: new Set<string>() };
    expect(turnProgress(turn, tally)).toBe(false);
    expect(turnProgress(turn, { ...tally, tools: 1 })).toBe(true);
    expect(turnProgress(turn, { ...tally, progressChanged: true })).toBe(true);
    expect(turnProgress({ ...turn, afterCompact: true }, tally)).toBeUndefined();
  });

  it("records a compact size only for a confirmed reduction", () => {
    const asked = { before: 100, reason: "idle" };
    const usage = { used: 70, estimated: false };
    expect(compactResult(10, true, 60, usage, asked)).toEqual({ at: 10, ok: true, by: "main", before: 100, after: 70, reason: "idle" });
    expect(compactResult(10, false, 100, usage, undefined).after).toBeUndefined();
    expect(compactResult(10, true, 70, usage, undefined).after).toBeUndefined();
    expect(compactResult(10, true, 100, { ...usage, estimated: true }, undefined).after).toBeUndefined();
  });
});
