/**
 * What a task writes on its own record as it works: task_progress
 * and task_checkpoint. Each is one write under the table's lock, and a change
 * counts as progress in the turn's tally. Nothing is kept here.
 */
import type { ProgressSnapshot } from "./types.js";
import { type SubsessionStore } from "./store.js";
import { CHECKPOINT_MAX, PLAN_MAX_STEPS, PLAN_STEP_MAX, PROGRESS_TEXT_MAX, STEP_RESULT_MAX, joinedLine, oneLine, standingPlan, type SubsessionPlanStep, type SubsessionRecord } from "./types.js";
import type { PlanOutcome } from "./service-types.js";
import { planNeedsReason } from "./record-helpers.js";
import type { ServiceHost } from "./service-host.js";
import { type TurnTally } from "./turn-plan.js";

/** What the task's record tools need from the service. All read at call time. */
export interface TaskProgressHost extends ServiceHost {
  /** The task's tally of its turn, started if it has none (see TurnTally). */
  tallyOf(id: string): TurnTally;
}

export class TaskProgress {
  constructor(private readonly host: TaskProgressHost) {}

  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /**
   * task_progress: a decision or change the owner should know about (a choice
   * and why, a finding that changes the plan, scope, blocked or unblocked),
   * kept with its time. Lines are joined into one, so a reason written on the
   * next line is kept. The same line twice in a row is kept once. Counts as
   * progress.
   */
  postUpdate(key: string, line: string): SubsessionRecord | undefined {
    const record = this.store.byKey(key);
    if (!record) return undefined;
    const value = joinedLine(line, PROGRESS_TEXT_MAX);
    if (!value) return record;
    let changed = false;
    const at = this.host.now();
    const updated = this.store.update(record.id, (r) => {
      const last = r.updates?.at(-1);
      if (last && !last.kind && last.text === value) return;
      (r.updates ??= []).push({ at, text: value });
      changed = true;
    });
    if (updated && changed) this.host.tallyOf(record.id).progressChanged = true;
    return updated;
  }

  /**
   * task_progress: replace the steps ahead and file those done with results (any
   * change counts as progress). Dropping, rewording or reordering a step ahead
   * needs a `reason`, filed as a plan-change update (else `reason_required`,
   * nothing written); steps left when the task finished are not ahead, and
   * give way to a new plan freely.
   */
  setPlan(key: string, steps: ReadonlyArray<{ step: string; status?: "pending" | "in_progress" }>, done: ReadonlyArray<{ step: string; result?: string }> = [], reason?: string): PlanOutcome {
    const record = this.store.byKey(key);
    if (!record) return { ok: false, error: "no_record" };
    const finished = done.flatMap((d) => {
      const text = oneLine(d.step, PLAN_STEP_MAX);
      const result = d.result ? joinedLine(d.result, STEP_RESULT_MAX) : "";
      return text ? [{ text, ...(result ? { result } : {}) }] : [];
    });
    const finishedTexts = new Set(finished.map((f) => f.text));
    const sent: SubsessionPlanStep[] = steps.flatMap((s): SubsessionPlanStep[] => {
      const text = oneLine(s.step, PLAN_STEP_MAX);
      return text ? [{ text, status: s.status === "in_progress" ? "in_progress" : "pending" }] : [];
    });
    // Every step ahead reads differently ("Run the tests again", not a second
    // "Run the tests"): a step is known by its words, and with two alike a
    // call that finishes one could not say which.
    if (new Set(sent.map((step) => step.text)).size < sent.length) return { ok: false, error: "duplicate_step" };
    // A step sent as done and still in `steps` is done: it is not also shown ahead.
    const next = sent.filter((step) => !finishedTexts.has(step.text)).slice(0, PLAN_MAX_STEPS);
    const why = reason ? joinedLine(reason, PROGRESS_TEXT_MAX) : "";
    let changed = false;
    let refused = false;
    let missing: string[] = [];
    const at = this.host.now();
    // Checked inside the lock, against the plan on disk.
    const updated = this.store.update(record.id, (r) => {
      const planChanged = JSON.stringify(r.plan ?? []) !== JSON.stringify(next);
      const before = standingPlan(r).filter((step) => step.status !== "left");
      if (planChanged && !why && planNeedsReason(before, next, [...finishedTexts])) {
        refused = true;
        const kept = new Set(next.map((step) => step.text));
        missing = before.map((step) => step.text).filter((text) => !finishedTexts.has(text) && !kept.has(text));
        return;
      }
      if (r.status === "finished") r.planRenewed = true;
      const ahead = new Set((r.plan ?? []).map((step) => step.text));
      if (planChanged) {
        changed = true;
        if (next.length > 0) r.plan = next;
        else delete r.plan;
      }
      for (const step of finished) {
        // A step that was still ahead is filed done, even one done before
        // (it was added again). One that was not (a retried call, the whole
        // done list sent again) is not filed twice: a new result for it
        // replaces the one it had.
        const filed = ahead.has(step.text) ? undefined : [...(r.doneSteps ?? [])].reverse().find((d) => d.text === step.text);
        if (filed) {
          if (step.result !== undefined && filed.result !== step.result) { filed.result = step.result; changed = true; }
          continue;
        }
        r.stepsDone = (r.stepsDone ?? r.doneSteps?.length ?? 0) + 1;
        (r.doneSteps ??= []).push({ at, ...step });
        ahead.delete(step.text);
        changed = true;
      }
      if (planChanged && why) (r.updates ??= []).push({ at, kind: "plan", text: why });
    });
    if (!updated) return { ok: false, error: "no_record" };
    if (refused) return { ok: false, error: "reason_required", missing };
    if (changed) this.host.tallyOf(record.id).progressChanged = true;
    return { ok: true, record: updated };
  }

  /** One durable write for the model snapshot and the projections used by existing clients. */
  replace(key: string, input: ProgressSnapshot): SubsessionRecord | undefined {
    const record = this.store.byKey(key);
    if (!record) return undefined;
    let changed = false;
    const at = this.host.now();
    const updated = this.store.update(record.id, r => {
      const previous = r.stepProgress;
      const decisions = [...(previous?.decisions ?? [])];
      for (const d of input.decisions) {
        if (decisions.some(old => old.what === d.what && old.why === d.why)) continue;
        decisions.push(d);
        (r.updates ??= []).push({ at, text: joinedLine(`${d.what} — ${d.why}`, PROGRESS_TEXT_MAX) });
      }
      const steps = input.steps;
      if (JSON.stringify(previous) === JSON.stringify({ steps, decisions })) return;
      changed = true;
      const doneAt = new Map(previous?.steps.filter(s => s.status === "done").map((s, i) => [s.id, r.doneSteps?.[i]?.at]));
      r.stepProgress = { steps, decisions };
      r.lastActivityAt = at;
      r.plan = steps.flatMap((s): SubsessionPlanStep[] => s.status === "done" ? [] : [{
        text: s.label, status: s.status === "active" ? "in_progress" : s.status === "skipped" ? "left" : "pending",
      }]);
      r.doneSteps = steps.filter(s => s.status === "done").map(s => ({
        at: doneAt.get(s.id) ?? at, text: s.label, ...(s.note ? { result: s.note } : {}),
      }));
      r.stepsDone = r.doneSteps.length;
      if (r.status === "finished") r.planRenewed = true;
    });
    if (changed) this.host.tallyOf(record.id).progressChanged = true;
    return updated;
  }

  checkpoint(key: string, summary: string): SubsessionRecord | undefined {
    const record = this.store.byKey(key);
    if (!record) return undefined;
    this.host.tallyOf(record.id).progressChanged = true;
    return this.store.update(record.id, (r) => { r.checkpoint = Array.from(summary.trim()).slice(0, CHECKPOINT_MAX).join(""); });
  }
}
