import type { WebDecision, WebSubsessionAttachment, WebSubsessionDetail, WebSubsessionDoneStep, WebSubsessionPlanStep } from "../../src/web/protocol.js";
import { DONE_STEPS_KEEP } from "../../src/agent/subsessions/types.js";
import { plainWords } from "./left-facts.js";

/**
 * What an opened task's page is drawn from. The page has two parts. What the task is *now* (what it
 * asks, its reports, its plan, what it decided, its brief) is brought up to date in place. What was
 * *said* is the conversation alone, in order, with one small line (a marker) where a report was made,
 * the plan changed or the task was reopened; the report and the plan themselves are in the first part.
 */

type StoryEntry = WebSubsessionDetail["conversation"][number];
export interface StoryReport { round?: number; at?: number; text: string; truncated: boolean; attachments?: WebSubsessionAttachment[] }
export type StoryLine = { kind: "entry"; key: string; entry: StoryEntry } | { kind: "report"; key: string; report: StoryReport };
/** A place in the conversation where something of the other part happened. */
export type Marker = { kind: "report"; report: StoryReport } | { kind: "plan"; at: number; reason: string } | { kind: "reopened"; at: number };
export type TalkLine = Extract<StoryLine, { kind: "entry" }> | { kind: "marker"; key: string; marker: Marker };
/**
 * The task's plan. `live`: a round of it is under way. `done`: the steps done in this round (an ended task's last
 * one). The server lists only the latest steps done, over all rounds: `doneCount` is how many this round has, or
 * undefined when that is not known (an ended task whose whole list is this round's). `earlier`: the rounds before,
 * with what they left undone, unless the task has ended: then `left` is what it left itself.
 */
export interface Plan { live: boolean; done: WebSubsessionDoneStep[]; doneCount: number | undefined; ahead: WebSubsessionPlanStep[]; left: string[]; earlier: { done: WebSubsessionDoneStep[]; left: string[] } }

const ENDED = new Set<string>(["finished", "failed", "cancelled"]);
export const storyEnded = (detail: Pick<WebSubsessionDetail, "status">): boolean => ENDED.has(detail.status);

export const reportKey = (report: StoryReport) => report.round !== undefined ? `r${report.round}` : `r:${report.text}`;
const reportLine = (report: StoryReport) => ({ kind: "report" as const, key: reportKey(report), report });
function latestLine(detail: WebSubsessionDetail) {
  return detail.report ? reportLine({ text: detail.report, truncated: !!detail.reportTruncated,
    ...(detail.reportRound !== undefined ? { round: detail.reportRound } : {}), ...(detail.reportAt !== undefined ? { at: detail.reportAt } : {}),
    ...(detail.attachments?.length ? { attachments: detail.attachments } : {}) }) : undefined;
}

/**
 * Everything said, in the order it was said: each report after the entry the server says it comes after.
 * One whose place it does not say comes right before the next report, or last: nothing is worked out from times.
 */
export function storyLines(detail: WebSubsessionDetail): StoryLine[] {
  const reports: { after: number | undefined; line: StoryLine }[] = detail.pastReports
    ? detail.pastReports.map((past) => ({ after: past.after, line: reportLine({ round: past.round, text: past.text, truncated: !!past.truncated, ...(past.at !== undefined ? { at: past.at } : {}),
      ...(past.attachments?.length ? { attachments: past.attachments } : {}) }) }))
    : (detail.earlierReports ?? []).map((past) => ({ after: undefined, line: reportLine({ round: past.seq, text: past.text, truncated: !!past.truncated }) }));
  const latest = latestLine(detail);
  if (latest) reports.push({ after: detail.reportAfter, line: latest });
  const lines: StoryLine[] = detail.conversation.map((entry) => ({ kind: "entry", key: `e${entry.seq}`, entry }));
  let next = lines.length;
  for (const { after, line } of reports.reverse()) {
    if (after !== undefined) {
      const at = detail.conversation.findIndex((entry) => entry.seq > after);
      next = Math.min(next, at < 0 ? detail.conversation.length : at);
    }
    lines.splice(next, 0, line);
  }
  return lines;
}

/**
 * The same as the page shows it. The latest report's place not known (an older record): the reports that
 * stand at the end only for want of a place lead instead, so nothing said reads as said before them.
 */
function shownLines(detail: WebSubsessionDetail): StoryLine[] {
  const lines = storyLines(detail);
  if (!detail.report || detail.reportAfter !== undefined) return lines;
  let from = lines.length;
  while (from > 0 && lines[from - 1]!.kind === "report") from--;
  return [...lines.slice(from), ...lines.slice(0, from)];
}

/** The task's reports, newest first. */
export function reportsOf(detail: WebSubsessionDetail): StoryReport[] {
  return storyLines(detail).flatMap((line) => line.kind === "report" ? [line.report] : []).reverse();
}

/**
 * The conversation, with a marker where each report was made, and where the plan changed or the task was
 * reopened. Those two have only a time: each stands before the first thing said after it.
 */
export function talkLines(detail: WebSubsessionDetail): TalkLine[] {
  const lines: TalkLine[] = shownLines(detail).map((line) => line.kind === "entry" ? line : { kind: "marker", key: line.key, marker: { kind: "report", report: line.report } });
  const timed = (detail.updates ?? []).flatMap((update): Extract<Marker, { at: number }>[] => update.kind === "update" ? (update.plan ? [{ kind: "plan", at: update.at, reason: update.text }] : [])
    : update.milestone === "reopened" ? [{ kind: "reopened", at: update.at }] : []).sort((a, b) => a.at - b.at);
  const when = (line: TalkLine) => line.kind === "entry" ? line.entry.at : line.marker.kind === "report" ? line.marker.report.at : line.marker.at;
  const seen = new Map<string, number>();
  for (const marker of timed) {
    const at = lines.findIndex((line) => (when(line) ?? 0) > marker.at);
    const name = `${marker.kind}${marker.at}`, n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    lines.splice(at < 0 ? lines.length : at, 0, { kind: "marker", key: n ? `${name}.${n}` : name, marker });
  }
  return lines;
}

/** None when it never had a step. */
export function planOf(detail: WebSubsessionDetail): Plan | undefined {
  const ended = storyEnded(detail), steps = detail.doneSteps ?? [];
  const done = steps.filter((step) => !step.earlier), before = steps.filter((step) => step.earlier);
  const ahead = ended ? [] : (detail.plan ?? []).filter((step) => step.status !== "left");
  const left = (detail.plan ?? []).filter((step) => ended || step.status === "left").map((step) => step.text);
  if (steps.length + ahead.length + left.length === 0) return undefined;
  return { live: !ended && done.length + ahead.length > 0, done, ahead,
    doneCount: detail.progress ? Math.max(detail.progress.done, done.length) : done.length >= DONE_STEPS_KEEP ? undefined : done.length,
    left: ended ? left : [], earlier: { done: before, left: ended ? [] : left } };
}

/** The first line with a word in it (a rule has none), as it reads. */
const firstLine = (text: string) => { const line = text.split("\n").find((each) => /[\p{L}\p{N}]/u.test(each)); return line && plainWords(line); };
/**
 * The task in one line, for where the rest is out of sight: the question whose options its page shows
 * (`decision`); else the one it waits on its owner for (the conversation ends on it); else what its report asks of them; else the step it is on, as "step 4 of 5";
 * else its latest report's first line.
 */
export type Now = { kind: "question"; text: string } | { kind: "choice"; text: string } | { kind: "ask"; text: string } | { kind: "step"; at: number; total: number; text: string } | { kind: "report"; report: StoryReport; text: string };
export function nowOf(detail: WebSubsessionDetail, asks: string | undefined, decision?: WebDecision): Now | undefined {
  const choice = decision?.state === "open" ? firstLine(decision.question) : undefined;
  if (choice) return { kind: "choice", text: choice };
  const question = !decision && endsWithQuestion(detail) ? firstLine(detail.conversation.at(-1)!.text) : undefined;
  if (question) return { kind: "question", text: question };
  if (asks !== undefined) return { kind: "ask", text: asks };
  const plan = planOf(detail);
  const step = plan?.ahead.find((each) => each.status === "in_progress") ?? plan?.ahead[0];
  if (plan && step) { const done = plan.doneCount ?? plan.done.length; return { kind: "step", at: done + 1, total: done + plan.ahead.length, text: step.text }; }
  const report = reportsOf(detail)[0];
  const first = report && firstLine(report.text);
  return report && first ? { kind: "report", report, text: first } : undefined;
}

const waitsOnOwner = (detail: WebSubsessionDetail) => detail.status === "waiting" && detail.waitingOn === "owner";
/** The conversation ends on a question the owner is waited on for. */
export function endsWithQuestion(detail: WebSubsessionDetail): boolean {
  const last = detail.conversation.at(-1);
  return waitsOnOwner(detail) && last?.from === "task" && last.kind === "ask";
}
/** The owner wrote last: nothing was said, and no report made, after their words. */
export function ownerWroteLast(detail: WebSubsessionDetail): boolean {
  const last = shownLines(detail).at(-1);
  return last?.kind === "entry" && last.entry.from === "owner";
}
