import { activeTotalMs, CHECKPOINT_MAX, currentStep, isTimestamp, joinedLine, needsOwner, OWNER_ACTION_MAX, PAST_REPORT_MAX, PAST_REPORTS_KEEP, PLAN_STEP_MAX, PROGRESS_TEXT_MAX, reportNumber, standingPlan, STEP_RESULT_MAX, TRANSITION_LOG_KEEP, UPDATES_KEEP, type SubsessionAttachment, type SubsessionPastReport, type SubsessionRecord } from "../agent/subsessions/types.js";
import { reportPlace, reportTime } from "../agent/subsessions/record-helpers.js";
import type { SubsessionEvent } from "../agent/subsessions/state-machine.js";
import type { HomeSubsession } from "../home/status-reducer.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import type { WebDecision } from "./decision-protocol.js";
import { clipSearchQuery, type WebPullRequest, type WebSubsessionGroup, type WebSubsessionParent, type WebSubsession, type WebSubsessionAttachment, type WebSubsessionCompaction, type WebSubsessionDetail, type WebSubsessionDoneStep, type WebSubsessionEarlierReport, type WebSubsessionPastReport, type WebSubsessionMilestone, type WebSubsessionStatus, type WebSubsessionUpdate } from "./protocol.js";

/**
 * Pure: the caller says who looks (`SubsessionViewer`), so another session's
 * task never reaches the browser.
 */

/**
 * Whose tasks a view shows: those `scope` owns, and, only when `groups` is
 * given (the owner's view, never a group's), a group's own tasks, each named
 * by what `groups` says of its group. `groups` answers undefined for a key it
 * does not show. `projects`, the same for the tasks of the owner's projects.
 */
export interface SubsessionViewer {
  scope: string;
  groups?: (parentKey: string) => WebSubsessionGroup | undefined;
  projects?: (parentKey: string) => Omit<WebSubsessionParent, "kind"> | undefined;
}
/** A plain scope sees its own tasks only. */
const viewerOf = (viewer: string | SubsessionViewer): SubsessionViewer => (typeof viewer === "string" ? { scope: viewer } : viewer);

/** An ended task (finished, cancelled, failed) stays in the rail this long. It can still be opened by id until it is archived. */
export const SUBSESSION_ENDED_VISIBLE_MS = 72 * 60 * 60 * 1000;
/** Every open task is listed (their number is bounded by `subsessions.maxOpen`); ended ones fill up to this many rows. */
export const MAX_RAIL_SUBSESSIONS = 24;
const TITLE_LIMIT = 120;
export const BRIEF_LIMIT = 8_000;
const REPORT_LIMIT = 20_000;
/** Earlier reports a detail carries at most (the newest), each clipped to BRIEF_LIMIT. */
export const EARLIER_REPORTS_LIMIT = 2;
const QUOTE_LIMIT = 2_000;
/** Update entries a detail carries at most: every update the record keeps, plus a milestone for each status change it keeps. */
export const UPDATES_LIMIT = UPDATES_KEEP + TRANSITION_LOG_KEEP;
/** A full detail is about 1.7 MB escaped, under the shared 2 MiB IPC budget: keep any new field small. */
export const ENTRY_LIMIT = 4_000;

const OPEN = new Set<WebSubsessionStatus>(["queued", "active", "waiting"]);
const WRITABLE = new Set<WebSubsessionStatus>(["queued", "active", "waiting", "finished"]);

interface Clipped { text: string; cut: boolean }

function clip(text: string, limit: number): Clipped {
  const points = Array.from(text);
  return points.length > limit ? { text: `${points.slice(0, limit).join("")}…`, cut: true } : { text, cut: false };
}

/** `background`: only a waiting(external) task carries it. `model`: resolved. `agent`: an acp task's label. */
export interface SubsessionLive { background?: boolean; answering?: boolean; /** Its question with options, for its own page. */ question?: { decision: WebDecision; asksOwner: boolean }; model?: string; agent?: string; pullRequests?: WebPullRequest[] }

/** An acp agent's label is the owner's config text: kept short in the rail. */
const AGENT_LABEL_LIMIT = 40;

const tokenCount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** The last turn's context reading, with the model's window when the record has it. */
function contextOf(record: SubsessionRecord): WebSubsession["context"] {
  if (!tokenCount(record.lastContextTokens)) return undefined;
  const max = record.lastContextMax;
  return { used: Math.round(record.lastContextTokens), ...(tokenCount(max) && max > 0 ? { max: Math.round(max) } : {}) };
}

/** Steps done in this stretch of work (a reopened task starts over), of those and the ones ahead. None while its plan is still the last stretch's. */
function progressOf(record: SubsessionRecord): WebSubsession["progress"] {
  if (record.stepProgress?.steps.length) {
    const steps = record.stepProgress.steps;
    return { done: steps.filter(s => s.status === "done").length, total: steps.length };
  }
  const ahead = standingPlan(record).filter((step) => step.status !== "left").length;
  if (!ahead) return undefined;
  const done = record.stepsDone ?? record.doneSteps?.length ?? 0;
  return { done, total: done + ahead };
}

/** The line of a finished task's report that says what came of it: its first, past a heading. Clipped; markdown as written. */
const RESULT_LIMIT = 200;
function resultOf(record: SubsessionRecord): string | undefined {
  if (record.status !== "finished" || !record.report) return undefined;
  const lines = record.report.split("\n").map((l) => l.trim()).filter((l) => /[\p{L}\p{N}]/u.test(l));
  const line = lines.find((l) => !/^#{1,6}\s/.test(l)) ?? lines[0]?.replace(/^#{1,6}\s+/, "");
  return line ? clip(line, RESULT_LIMIT).text : undefined;
}

/** Whose a task shown to `viewer` is: nothing for the viewer's own, its group or its project, undefined when the viewer may not see it. */
function placeOf(record: SubsessionRecord, viewer: SubsessionViewer): Pick<WebSubsession, "group" | "parent"> | undefined {
  if (record.parentKey === viewer.scope) return {};
  const named = (place: { sessionId: string; title?: string }) => {
    const title = place.title?.trim();
    return { sessionId: place.sessionId, ...(title ? { title: clip(title, TITLE_LIMIT).text } : {}) };
  };
  if (isGroupSessionKey(record.parentKey)) {
    const group = viewer.groups?.(record.parentKey);
    return group ? { group: named(group) } : undefined;
  }
  const project = viewer.projects?.(record.parentKey);
  return project ? { parent: { kind: "project", ...named(project) } } : undefined;
}

/** What the running task says of itself: background work under way, an answer being written, its model. */
function liveMarks(record: SubsessionRecord, status: WebSubsessionStatus, live: SubsessionLive): Pick<WebSubsession, "background" | "answering" | "model"> {
  return {
    ...(live.background && status === "waiting" && record.waitingOn === "external" ? { background: true as const } : {}),
    ...(live.answering && status === "finished" ? { answering: true as const } : {}),
    ...(live.model ? { model: live.model } : {}),
  };
}

/** Where a task runs when not here: a cloud task with its spending, or an agent by its label. */
function backendOf(record: SubsessionRecord, live: SubsessionLive): Pick<WebSubsession, "backend" | "spentUsd" | "budgetUsd" | "agent"> {
  if (record.backend === "managed") {
    return {
      backend: "managed",
      ...(record.remote?.spentCents !== undefined ? { spentUsd: record.remote.spentCents / 100 } : {}),
      ...(record.remote?.budgetCents ? { budgetUsd: record.remote.budgetCents / 100 } : {}),
    };
  }
  if (record.backend === "acp") return { backend: "acp", agent: clip(live.agent ?? record.acp?.agent ?? "agent", AGENT_LABEL_LIMIT).text };
  return {};
}

/** The browser's view of one record, or undefined when it is not one the viewer may see (another scope, archived). */
export function subsessionView(record: SubsessionRecord, viewer: string | SubsessionViewer, now: number, working: boolean, live: SubsessionLive = {}): WebSubsession | undefined {
  if (record.status === "archived") return undefined;
  const place = placeOf(record, viewerOf(viewer));
  if (place === undefined) return undefined;
  const status = record.status as WebSubsessionStatus;
  const step = currentStep(record);
  const action = needsOwner(record);
  const progress = OPEN.has(status) ? progressOf(record) : undefined;
  const result = resultOf(record);
  const context = WRITABLE.has(status) ? contextOf(record) : undefined;
  return {
    id: record.id,
    title: clip(record.title, TITLE_LIMIT).text,
    status,
    // A question is the owning session's to answer: it waits on the owner only once that session asked them.
    ...(status === "waiting" && record.waitingOn && (!record.askViaMain || live.question?.asksOwner) ? { waitingOn: record.waitingOn } : {}),
    ...(action ? { ownerAction: clip(action, OWNER_ACTION_MAX).text, reportSeq: reportNumber(record) } : {}),
    ...(step ? { step: clip(step, PLAN_STEP_MAX).text } : {}),
    ...(result ? { result } : {}),
    ...(progress ? { progress } : {}),
    // Only an open task has a turn worth showing as running.
    working: working && OPEN.has(status),
    ...liveMarks(record, status, live),
    ...backendOf(record, live),
    createdAt: record.createdAt,
    lastActivityAt: record.lastActivityAt,
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    activeMs: activeTotalMs(record, now),
    revision: record.conversationSeq,
    writable: WRITABLE.has(status),
    ...(context ? { context } : {}),
    ...(live.pullRequests?.length ? { pullRequests: live.pullRequests } : {}),
    ...place,
  };
}

/**
 * The viewer's own tasks, then the projects', then the groups' (each counted on
 * its own, so another's never pushes out one of the viewer's): open first (oldest first),
 * then recently ended, newest first, within MAX_RAIL_SUBSESSIONS. An open task
 * is never left out, nor a finished one whose report still needs the owner.
 */
export function subsessionList(records: readonly SubsessionRecord[], scope: string | SubsessionViewer, now: number, working: (key: string) => boolean, live: (record: SubsessionRecord) => SubsessionLive = () => ({})): WebSubsession[] {
  const views = records.filter(r => !r.projectTask?.resolved).flatMap((r) => { const v = subsessionView(r, scope, now, working(r.sessionKey), live(r)); return v ? [v] : []; });
  return [...railOf(views.filter((v) => !v.group && !v.parent), now), ...railOf(views.filter((v) => !!v.parent), now), ...railOf(views.filter((v) => !!v.group), now)];
}

function railOf(views: readonly WebSubsession[], now: number): WebSubsession[] {
  const kept = (v: WebSubsession) => OPEN.has(v.status) || v.ownerAction !== undefined;
  const open = views.filter(kept).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const ended = views.filter((v) => !kept(v) && now - (v.endedAt ?? v.lastActivityAt) < SUBSESSION_ENDED_VISIBLE_MS)
    .sort((a, b) => (b.endedAt ?? b.lastActivityAt) - (a.endedAt ?? a.lastActivityAt));
  return [...open, ...ended.slice(0, Math.max(0, MAX_RAIL_SUBSESSIONS - open.length))];
}

/** A search answers with at most this many tasks (the most recently active). */
export const MAX_SEARCH_SUBSESSIONS = 50;
/** Every field but the model is clipped; shares the 2 MiB IPC budget. */
export const SEARCH_ANSWER_MAX_CHARS = 256_000;

/** For comparing in any case: lower case, with the Greek final sigma as the plain one (a title ending in Σ lowers to ς, a query's σ does not). */
function folded(text: string): string {
  return text.toLowerCase().replaceAll("ς", "σ");
}

/**
 * Every task the viewer may see however old, archived excepted. Every word must
 * be found in id, title, status, brief, current step, owner action or its group's or project's name. Most
 * recently active first, within MAX_SEARCH_SUBSESSIONS and
 * SEARCH_ANSWER_MAX_CHARS. No word: nothing found.
 */
export function subsessionSearch(records: readonly SubsessionRecord[], scope: string | SubsessionViewer, now: number, query: string, working: (key: string) => boolean, live: (record: SubsessionRecord) => SubsessionLive = () => ({})): WebSubsession[] {
  const words = folded(clipSearchQuery(query)).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const found: WebSubsession[] = [];
  for (const record of records) {
    const view = subsessionView(record, scope, now, working(record.sessionKey), live(record));
    if (!view) continue;
    const text = folded([view.id, view.title, view.status, record.brief, view.step ?? "", view.ownerAction ?? "", view.group?.title ?? "", view.parent?.title ?? ""].join("\n"));
    if (words.every((word) => text.includes(word))) found.push(view);
  }
  const last = (v: WebSubsession) => Math.max(v.lastActivityAt, v.endedAt ?? 0);
  const answer: WebSubsession[] = [];
  let size = 0;
  for (const view of found.sort((a, b) => last(b) - last(a) || a.id.localeCompare(b.id)).slice(0, MAX_SEARCH_SUBSESSIONS)) {
    size += JSON.stringify(view).length;
    if (size > SEARCH_ANSWER_MAX_CHARS) break;
    answer.push(view);
  }
  return answer;
}

/** The owner's own at work now (active, a turn running, or background work running); a group's are not the owner's work. The brief never reaches the home. */
export function runningSubsessions(tasks: readonly WebSubsession[]): HomeSubsession[] {
  return tasks.filter((t) => !t.group && (t.status === "active" || t.working || t.background === true))
    .map((t) => ({ id: t.id, title: t.title, startedAt: t.createdAt, ...(t.context?.max ? { fill: t.context.used / t.context.max } : {}) }));
}

/** The status changes worth a line in the history: not the queued/active churn of every turn and check-back. */
const MILESTONES: Partial<Record<SubsessionEvent, WebSubsessionMilestone>> = {
  ask: "waitingOwner", stuck: "waitingOwner", self_restart: "waitingOwner",
  finish: "finished", reopen: "reopened",
};

/** Newest first; the first start counts only while the log still holds the spawn before it. */
export function subsessionUpdates(record: SubsessionRecord): WebSubsessionUpdate[] {
  const out: WebSubsessionUpdate[] = (record.updates ?? []).filter((u) => isTimestamp(u.at)).map((u) => ({ at: u.at, kind: "update" as const, text: clip(u.text, PROGRESS_TEXT_MAX).text, ...(u.kind === "plan" ? { plan: true as const } : {}) }));
  // A second task_ask while it is still waiting for the owner (from a
  // background report's turn) is not a new milestone.
  let waitingOwner = false;
  // The log is read as the table holds it: an entry not shaped like a transition is skipped, never thrown on.
  const log = (Array.isArray(record.transitions) ? record.transitions : []).filter((t) => !!t && typeof t === "object"
    && isTimestamp(t.at) && typeof t.event === "string" && typeof t.to === "string");
  log.forEach((t, i) => {
    const event = t.event as SubsessionEvent;
    const milestone = event === "start" ? (i > 0 && log[i - 1]?.from === null ? "started" : undefined)
      : t.to === "cancelled" || t.to === "failed" ? t.to : MILESTONES[event];
    // A cancel says why when the reason was the canceller's own words; the harness's fixed reasons are English, not shown.
    const reason = milestone === "cancelled" && t.said === true && typeof t.reason === "string" ? joinedLine(t.reason, PROGRESS_TEXT_MAX) : "";
    if (milestone && !(milestone === "waitingOwner" && waitingOwner)) out.push({ at: t.at, kind: "milestone", milestone, ...(reason ? { reason } : {}) });
    waitingOwner = milestone === "waitingOwner" || (waitingOwner && t.to === "waiting");
  });
  // Stable: at the same instant, a milestone reads as the later one (a finish lands after the task's last update).
  return out.map((e, i) => ({ e, i })).sort((a, b) => b.e.at - a.e.at || b.i - a.i).slice(0, UPDATES_LIMIT).map(({ e }) => e);
}

function detailPlan(record: SubsessionRecord): WebSubsessionDetail["plan"] {
  if (!record.plan?.length) return undefined;
  const remaining = record.stepProgress?.steps.filter(step => step.status !== "done");
  return standingPlan(record).map((step, index) => ({
    text: clip(step.text, PLAN_STEP_MAX).text,
    status: remaining?.[index]?.status === "skipped" ? "skipped" : step.status,
  }));
}

/** One task, opened: what the list shows plus its brief, the conversation and the report. */
export function subsessionDetail(record: SubsessionRecord, scope: string | SubsessionViewer, now: number, working: boolean, live: SubsessionLive = {}): WebSubsessionDetail | undefined {
  const view = subsessionView(record, scope, now, working, live);
  if (!view) return undefined;
  const brief = clip(record.brief, BRIEF_LIMIT);
  const report = record.report !== undefined ? clip(record.report, REPORT_LIMIT) : undefined;
  const updates = subsessionUpdates(record);
  const doneSteps = doneStepsOf(record);
  const unread = unreadReports(record);
  const earlierReports = unread.slice(-EARLIER_REPORTS_LIMIT)
    .map((e): WebSubsessionEarlierReport => { const c = clip(e.text, BRIEF_LIMIT); return { seq: e.seq, text: c.text, ...(c.cut ? { truncated: true as const } : {}) }; });
  const pastReports = pastReportsOf(unread, record.pastReports ?? []);
  const compactions = compactionsOf(record);
  // Not a cancelled or failed task's: it stopped, and says so.
  const plan = WRITABLE.has(view.status) ? detailPlan(record) : undefined;
  return {
    ...view,
    brief: brief.text,
    ...(brief.cut ? { briefTruncated: true } : {}),
    ...(record.quote?.length ? { quote: record.quote.map((line) => clip(line, QUOTE_LIMIT).text) } : {}),
    ...(record.waitingReason ? { waitingReason: clip(record.waitingReason, PROGRESS_TEXT_MAX).text } : {}),
    ...(live.question && view.status === "waiting" ? { decision: live.question.decision } : {}),
    conversation: record.conversation.map((entry) => ({
      seq: entry.seq, at: entry.at, from: entry.from, kind: entry.kind, text: clip(entry.text, ENTRY_LIMIT).text,
      ...(entry.files ? { files: entry.files } : {}),
    })),
    ...(plan ? { plan } : {}),
    ...(doneSteps.length > 0 ? { doneSteps } : {}),
    ...(updates.length > 0 ? { updates } : {}),
    ...(typeof record.checkpoint === "string" && record.checkpoint.trim() ? { checkpoint: clip(record.checkpoint, CHECKPOINT_MAX).text } : {}),
    ...(earlierReports.length > 0 ? { earlierReports } : {}),
    ...(report ? reportFields(record, report) : {}),
    ...(pastReports.length > 0 ? { pastReports } : {}),
    ...(compactions.length > 0 ? { compactions } : {}),
  };
}

/** The last `stepsDone` of them are this stretch's (progressOf counts the same ones); the others are marked earlier. */
function doneStepsOf(record: SubsessionRecord): WebSubsessionDoneStep[] {
  const steps = record.doneSteps ?? [];
  const earlier = steps.length - (record.stepsDone ?? steps.length);
  return steps.map((d, i) => ({ ...d, earlier: i < earlier })).filter((d) => isTimestamp(d.at)).map((d) => ({ at: d.at, text: clip(d.text, PLAN_STEP_MAX).text, ...(d.result ? { result: clip(d.result, STEP_RESULT_MAX).text } : {}), ...(d.earlier ? { earlier: true as const } : {}) }));
}

type UnreadReport = Pick<SubsessionPastReport, "seq" | "text" | "attachments">;

/** Reports the owner has not read yet that a newer one replaced, as the table holds them: an entry not shaped like one is skipped. */
function unreadReports(record: SubsessionRecord): UnreadReport[] {
  return (Array.isArray(record.earlierReports) ? record.earlierReports : []).filter((e) => !!e && typeof e.seq === "number" && typeof e.text === "string");
}

/** Every replaced report, oldest first, within PAST_REPORTS_KEEP: unread ones an older Tomo replaced are only among the unread. */
function pastReportsOf(unread: readonly UnreadReport[], kept: readonly SubsessionPastReport[]): WebSubsessionPastReport[] {
  return [...unread.filter((e) => !kept.some((p) => p.seq === e.seq)).map((e): SubsessionPastReport => ({ seq: e.seq, text: e.text, ...(e.attachments ? { attachments: e.attachments } : {}) })), ...kept]
    .sort((a, b) => a.seq - b.seq).slice(-PAST_REPORTS_KEEP).map((p) => {
      const c = clip(p.text, PAST_REPORT_MAX);
      const attachments = attachmentsOf(p.attachments);
      return { round: p.seq, ...(p.at !== undefined ? { at: p.at } : {}), ...(p.after !== undefined ? { after: p.after } : {}), text: c.text, ...(p.cut || c.cut ? { truncated: true as const } : {}), ...(attachments.length > 0 ? { attachments } : {}) };
    });
}

/** The compactions that went through, as the table holds them. */
function compactionsOf(record: SubsessionRecord): WebSubsessionCompaction[] {
  return (Array.isArray(record.compactions) ? record.compactions : []).filter((c) => !!c && c.ok === true && isTimestamp(c.at))
    .map((c): WebSubsessionCompaction => ({ at: c.at, by: c.by, ...(tokenCount(c.before) ? { before: Math.round(c.before) } : {}), ...(tokenCount(c.after) ? { after: Math.round(c.after) } : {}) }));
}

/** The current report, its round, when it was made, the conversation entry it came after, and its files. */
function reportFields(record: SubsessionRecord, report: Clipped): Pick<WebSubsessionDetail, "report" | "reportTruncated" | "reportRound" | "reportAt" | "reportAfter" | "attachments"> {
  const reportAt = reportTime(record);
  const reportAfter = reportPlace(record, reportAt);
  const attachments = attachmentsOf(record.attachments);
  return { report: report.text, ...(report.cut ? { reportTruncated: true } : {}), reportRound: reportNumber(record), ...(reportAt !== undefined ? { reportAt } : {}), ...(reportAfter !== undefined ? { reportAfter } : {}),
    ...(attachments.length > 0 ? { attachments } : {}) };
}

/** A report's files as the browser sees them: never the path the task gave. */
function attachmentsOf(files: readonly SubsessionAttachment[] | undefined): WebSubsessionAttachment[] {
  return (files ?? []).map((a) => ({ id: a.id, name: a.name, ...(a.title ? { title: a.title } : {}), size: a.size, ...(a.image ? { image: true as const } : {}) }));
}
