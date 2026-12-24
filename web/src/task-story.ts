import type { WebSubsessionAttachment, WebSubsessionDetail, WebSubsessionDoneStep, WebSubsessionPlanStep } from "../../src/web/protocol.js";

/**
 * What one visit to a task's page shows of its conversation, reports and plans, top to bottom. What is
 * folded away is decided once, by the first reading of the visit; after that a reading only adds at the
 * end and brings what is there up to date, so nothing on the page changes place under its reader.
 */

type StoryEntry = WebSubsessionDetail["conversation"][number];
export interface StoryReport { round?: number; at?: number; text: string; truncated: boolean; attachments?: WebSubsessionAttachment[] }
export type StoryLine = { kind: "entry"; key: string; entry: StoryEntry } | { kind: "report"; key: string; report: StoryReport };
/** `action`: what it asked of the owner, as report `asked`; it stays once done. `folded`: an earlier round's when the page was opened. */
type ReportItem = Extract<StoryLine, { kind: "report" }> & { action?: string; asked?: number; folded?: true };
/** One round's plan. `live`: the round is under way; else it ended while the page was open. `since`: the report the task had when the round began. */
export interface PlanItem { kind: "plan"; key: string; done: WebSubsessionDoneStep[]; ahead: WebSubsessionPlanStep[]; live: boolean; since: number | undefined }
export type StoryItem = Extract<StoryLine, { kind: "entry" }> | ReportItem | PlanItem;
export interface TaskStory {
  /** Said before what the page is about when it was opened: folded away. */
  before: StoryLine[];
  items: StoryItem[];
  /** The task had ended when the page was opened. */
  openedEnded: boolean;
  /** Nothing but the folded line when it was opened: that line is open, or the page would say nothing. */
  bare: boolean;
  /** The latest report's key, when it is on the page. */
  latestReport?: string;
}

const ENDED = new Set<string>(["finished", "failed", "cancelled"]);
const storyEnded = (detail: Pick<WebSubsessionDetail, "status">): boolean => ENDED.has(detail.status);

const reportKey = (report: StoryReport) => report.round !== undefined ? `r${report.round}` : `r:${report.text}`;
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

function lastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  let i = items.length - 1;
  while (i >= 0 && !test(items[i]!)) i--;
  return i;
}
const entryOf = (line: StoryItem | StoryLine | undefined) => line?.kind === "entry" ? line.entry : undefined;
const isAsk = (line: StoryItem | StoryLine) => { const entry = entryOf(line); return entry?.from === "task" && entry.kind === "ask"; };
const waitsOnOwner = (detail: WebSubsessionDetail) => detail.status === "waiting" && detail.waitingOn === "owner";
/** The page ends on a question the owner is waited on for. */
export const endsWithQuestion = (detail: WebSubsessionDetail, story: TaskStory): boolean => waitsOnOwner(detail) && !!story.items.at(-1) && isAsk(story.items.at(-1)!);
/** The owner wrote last. */
export const ownerWroteLast = (story: TaskStory): boolean => entryOf(story.items.at(-1))?.from === "owner";

/** An ended task's page is about its report and what follows it; an open one's, about the owner's last message and what follows that, or the question it asks. */
function open(detail: WebSubsessionDetail, lines: StoryLine[]): Pick<TaskStory, "before" | "items"> {
  const latest = latestLine(detail);
  const at = latest ? lines.findIndex((line) => line.key === latest.key) : -1;
  if (storyEnded(detail) && latest && at >= 0) {
    if (detail.reportAfter !== undefined) return { before: lines.slice(0, at), items: lines.slice(at) };
    // Not known where it was said: it comes first, and everything said stays in sight under it.
    return { before: lines.filter((line) => line.kind === "report" && line !== lines[at]), items: [lines[at]!, ...lines.filter((line) => line.kind === "entry")] };
  }
  let start = lastIndex(lines, (line) => entryOf(line)?.from === "owner");
  if (start < 0) start = Math.max(0, lastIndex(lines, (line) => line.kind === "entry"));
  if (waitsOnOwner(detail)) { const ask = lastIndex(lines, isAsk); if (ask >= 0) start = Math.min(start, ask); }
  if (!latest || at < 0) return { before: lines.slice(0, start), items: lines.slice(start) };
  // Reported, and at work again: where the report was said is where this round began.
  if (detail.reportAfter !== undefined) start = Math.max(start, at);
  const shown = lines.filter((line, i) => i >= start && line.kind === "entry");
  return { before: lines.filter((line) => line !== lines[at] && !shown.includes(line)), items: [{ ...latest, folded: true }, ...shown] };
}

function add(story: TaskStory, lines: StoryLine[]): StoryItem[] {
  const folded = new Set(story.before.map((line) => line.key));
  const items = [...story.items];
  for (const line of lines) {
    if (folded.has(line.key)) continue;
    let at = items.findIndex((item) => item.key === line.key);
    // An older tomo numbers a report only once a later one has replaced it.
    if (at < 0 && line.kind === "report") at = items.findIndex((item) => item.kind === "report" && item.report.round === undefined && item.report.text === line.report.text);
    const known = items[at];
    if (!known) items.push(line);
    else if (known.kind === "report" && line.kind === "report") {
      if (known.key !== line.key || known.report.text !== line.report.text || known.report.truncated !== line.report.truncated) items[at] = { ...known, key: line.key, report: line.report };
    } else if (known.kind === "entry" && line.kind === "entry" && known.entry.text !== line.entry.text) items[at] = line;
  }
  return items;
}

const sameStep = (a: WebSubsessionDoneStep, b: WebSubsessionDoneStep) => a.at === b.at && a.text === b.text;
const plansOf = (items: readonly StoryItem[]) => items.filter((item): item is PlanItem => item.kind === "plan");
const onPlan = (plans: readonly PlanItem[], step: WebSubsessionDoneStep) => plans.some((plan) => plan.done.some((done) => sameStep(done, step)));
const sameSteps = (a: PlanItem, b: PlanItem) => a.live === b.live && JSON.stringify([a.done, a.ahead]) === JSON.stringify([b.done, b.ahead]);

/** The round's plan is brought up to date where it stands; a round that begins while the page is open adds its own at the end. */
function readPlan(items: StoryItem[], detail: WebSubsessionDetail, known: number): StoryItem[] {
  const plans = plansOf(items);
  const last = plans.at(-1);
  const put = (plan: PlanItem) => items.map((item) => item === last ? (sameSteps(last, plan) ? last : plan) : item);
  const steps = (others: PlanItem[]) => (detail.doneSteps ?? []).filter((step) => !step.earlier && !onPlan(others, step));
  if (storyEnded(detail)) {
    if (!last?.live) return items;
    const done = steps(plans.slice(0, -1));
    return put({ ...last, live: false, done: done.length ? done : last.done, ahead: detail.plan ?? last.ahead });
  }
  const ahead = (detail.plan ?? []).filter((step) => step.status !== "left");
  if (last?.live) {
    if (last.since === detail.reportRound) {
      const done = steps(plans.slice(0, -1));
      return done.length || ahead.length ? put({ ...last, done, ahead }) : items.filter((item) => item !== last);
    }
    items = put({ ...last, live: false });
  }
  const done = steps(plans);
  if (!done.length && !ahead.length) return items;
  const plan: PlanItem = { kind: "plan", key: `plan${plans.length ? Number(last!.key.slice(4)) + 1 : 1}`, done, ahead, live: true, since: detail.reportRound };
  // A question is the last thing on the page, but one already there stays where it is.
  const ask = waitsOnOwner(detail) ? lastIndex(items, isAsk) : -1;
  return ask >= known ? [...items.slice(0, ask), plan, ...items.slice(ask)] : [...items, plan];
}

/** The story with `detail` read as well. `ask`: what report `ask.round` asks of the owner now. */
export function readStory(story: TaskStory | undefined, detail: WebSubsessionDetail, ask?: { text: string; round?: number }): TaskStory {
  const lines = storyLines(detail);
  const opened = story ? { before: story.before, items: add(story, lines) } : open(detail, lines);
  let items = readPlan(opened.items, detail, story?.items.length ?? 0);
  const latest = latestLine(detail);
  const latestReport = latest && items.some((item) => item.key === latest.key) ? latest.key : undefined;
  if (ask && latestReport && (ask.round === undefined || detail.reportRound === undefined || ask.round === detail.reportRound))
    items = items.map((item) => item.kind === "report" && item.key === latestReport && (item.action !== ask.text || item.asked !== ask.round) ? { ...item, action: ask.text, ...(ask.round !== undefined ? { asked: ask.round } : {}) } : item);
  return { before: opened.before, items, openedEnded: story?.openedEnded ?? storyEnded(detail), bare: story?.bare ?? items.length === 0, ...(latestReport ? { latestReport } : {}) };
}

/** The steps no plan on the page shows: earlier rounds', and those of a task that had ended, or was reopened with no new plan, when the page was opened. */
export function otherSteps(story: TaskStory, detail: Pick<WebSubsessionDetail, "doneSteps" | "plan">): { done: WebSubsessionDoneStep[]; left: string[] } {
  const plans = plansOf(story.items);
  return { done: (detail.doneSteps ?? []).filter((step) => !onPlan(plans, step)),
    left: (detail.plan ?? []).filter((step) => step.status === "left" && !plans.some((plan) => plan.ahead.some((ahead) => ahead.text === step.text))).map((step) => step.text) };
}
