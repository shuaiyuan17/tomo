import type { TFunction } from "i18next";
import type { ToolActivity, ToolOutcome, WebSubsession } from "../../src/web/protocol.js";
import type { WebProjectRef } from "../../src/web/space-protocol.js";
import type { ActivityEnv } from "./activity-env.js";
import { knownActivity } from "./activity.js";
import { i18n } from "./i18n/index.js";
import { formatDate } from "./i18n/format.js";
import { quoteWords } from "./quote-words.js";
import type { ToolRow } from "./subagent.js";
import { isOpenSubsession, type SubsessionShownState } from "./subsessions.js";

/** What a row under a reply says and what it opens to, told apart: opened, it adds what the row does not say (docs/web-ui.md, "What a turn left behind"). */

// i18n-dynamic: activity:card.todoWaiting.*
// i18n-dynamic: activity:card.via.*
// i18n-dynamic: activity:row.todo.*

type T = TFunction<["activity", "common"]>;
/** `unknown`: no result and the turn is over (interrupted, or not loaded): no claim either way. */
export type CallState = "running" | "done" | "error" | "unknown";
export const stateOf = (row: ToolRow, running: boolean): CallState => row.result?.isError ? "error" : row.result ? "done" : running ? "running" : "unknown";

const WAITING = { me: "activity:card.todoWaiting.me", owner: "activity:card.todoWaiting.owner", external: "activity:card.todoWaiting.external" } as const;
const RESOLVED = { done: "activity:row.todo.done", drop: "activity:row.todo.drop", snooze: "activity:row.todo.snooze", handoff: "activity:row.todo.handoff" } as const;

/** What was read lately, by the text: the task list is drawn anew at every update, and a cut text with links and code takes some ms. */
const read = new Map<string, string>();
const READ_KEPT = 200;
/** Markdown as the words it reads as, on one line; the marks that begin a line go before the lines do. */
export function plainWords(text: string): string {
  const known = read.get(text);
  if (known !== undefined) return known;
  const words = quoteWords(text.replace(/^[ \t]*(?:[-*+]|#{1,6}|>)[ \t]+/gm, "").replace(/\s+/g, " ").trim());
  if (read.size >= READ_KEPT) read.clear();
  read.set(text, words);
  return words;
}
export const joined = (t: T, ...list: Array<string | false | undefined>) => list.filter(Boolean).join(t("common:format.separator"));

/** What a task asks reaches the owner through the main session already: no second alert in the chat. */
export function quietState(state: SubsessionShownState): Exclude<SubsessionShownState, "waitingOwner" | "needsYou"> {
  return state === "waitingOwner" ? "waiting" : state === "needsYou" ? "finished" : state;
}
/** The latest of a task worth a line: the step it is on, or what came of it. */
export const taskLatest = (task: WebSubsession): string | undefined => task.status === "finished" ? task.result : isOpenSubsession(task) ? task.step : undefined;

const CHANNELS = ["telegram", "imessage", "web"] as const;
export type SendActivity = Extract<ToolActivity, { kind: "send_message" }>;
/** Where a send went, by the conversation's title when it has one, else the target as the tool wrote it. */
export function sendName(activity: SendActivity, env: ActivityEnv): string {
  const session = activity.targetId ? env.sessions.find((s) => s.id === activity.targetId) : undefined;
  return session?.title || activity.target;
}
export type NoteActivity = Extract<ToolActivity, { kind: "task_message" | "main_notify" | "project_message" }>;
/** Left to another conversation of the owner's: a task, a project, the main one. */
export const isNote = (activity: ToolActivity | undefined): activity is NoteActivity =>
  activity?.kind === "task_message" || activity?.kind === "main_notify" || activity?.kind === "project_message";
/** A project by its title in the sidebar now, else by the one it went by; none when neither is known. */
export const projectName = (ref: Partial<WebProjectRef> | undefined, env: ActivityEnv): string | undefined =>
  env.sessions.find((s) => s.id === ref?.sessionId)?.title || ref?.title || undefined;
/** The channel a send to someone else went by, in words; none for one to the owner, or to a target on no channel the page names. */
export function sendChannel(activity: SendActivity, t: T): string | undefined {
  const [prefix] = activity.target.split(":");
  const via = CHANNELS.find((c) => c === prefix);
  return !activity.toOwner && via ? t(`activity:card.via.${via}`) : undefined;
}

const MINUTE_MS = 60_000;
/** An interval in the largest whole unit: "every 2 hours", "every day", "every 90 minutes", "every 30 seconds". */
function every(ms: number): string {
  if (ms % (1440 * MINUTE_MS) === 0) return i18n.t("activity:card.everyDays", { count: ms / (1440 * MINUTE_MS) });
  if (ms % (60 * MINUTE_MS) === 0) return i18n.t("activity:card.everyHours", { count: ms / (60 * MINUTE_MS) });
  if (ms % MINUTE_MS === 0) return i18n.t("activity:card.everyMinutes", { count: ms / MINUTE_MS });
  return i18n.t("activity:card.everySeconds", { count: Math.max(1, Math.round(ms / 1000)) });
}
/** A time the page names in the reader's own zone and language: "Nov 15, 8:30 AM". */
const when = (at: number) => formatDate(at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export type ScheduleActivity = Extract<ToolActivity, { kind: "schedule_create" }>;
/** A date (even kept after it ran), or any job deleted after its first run (`once: true`, also with a cron or an interval). */
export const runsOnce = (activity: ScheduleActivity, outcome: ToolOutcome | undefined) => outcome ? !!outcome.firesOnce || outcome.lifecycle === "once" : !!activity.once;
/** When a job runs: a one-off's time, else the interval in words or the cron (in its zone) with its next run; as it was asked while nothing better is known. */
export function timing(activity: ScheduleActivity, outcome: ToolOutcome | undefined, t: T): string {
  const next = outcome?.nextRunAt ? when(outcome.nextRunAt) : undefined;
  if (runsOnce(activity, outcome)) return joined(t, next ?? activity.schedule, t("activity:row.once"));
  const how = outcome?.everyMs ? every(outcome.everyMs) : outcome?.cron ? `${outcome.cron}${outcome.tz ? ` (${outcome.tz})` : ""}` : activity.schedule;
  return joined(t, how, next && t("activity:card.nextRun", { when: next }));
}
/** Where a job delivers when not here: the conversation's title when it has one, else as the tool wrote it. */
export function scheduleTarget(activity: ScheduleActivity, env: ActivityEnv): string | undefined {
  if (!activity.session) return undefined;
  return env.sessions.find((s) => s.id === activity.sessionId)?.title || activity.session;
}

export type TodoActivity = Extract<ToolActivity, { kind: "todo_add" | "todo_resolve" }>;
/** What a to-do call says on its row: an add's next step and who it waits on; what became of a closed one, once it did, and why. */
export function todoSays(activity: TodoActivity, outcome: ToolOutcome | undefined, state: CallState, t: T): string[] {
  if (activity.kind === "todo_add") return [t("activity:card.todoNext", { next: activity.next }), t(WAITING[activity.waitingOn])];
  if (state !== "done") return [];
  const until = activity.action === "snooze" ? outcome?.review ?? activity.until : undefined;
  // An action from a newer daemon has no word here.
  return [Object.hasOwn(RESOLVED, activity.action) ? t(RESOLVED[activity.action]) : "", until ? t("activity:card.todoUntil", { date: until }) : "",
    activity.evidence ?? activity.reason ?? activity.next ?? ""].filter(Boolean);
}
/** And what the row leaves out: when an add comes up for review, how often it was put off. */
export function todoAlso(activity: TodoActivity, outcome: ToolOutcome | undefined, state: CallState, t: T): string[] {
  if (activity.kind === "todo_add") {
    const date = outcome?.review ?? activity.reviewIn;
    return date && state !== "error" ? [outcome?.due ? t("activity:card.todoDue", { date }) : t("activity:card.todoReview", { date })] : [];
  }
  return state === "done" && activity.action === "snooze" && outcome?.snoozes && outcome.maxSnoozes
    ? [t("activity:card.todoSnoozes", { count: outcome.snoozes, max: outcome.maxSnoozes })] : [];
}

/** The lines a memory write put in or took out, once it did and when the call holds them. */
export function memoryLines(activity: ToolActivity | undefined, state: CallState): { removed?: string; added?: string; whole?: true; truncated?: true } | undefined {
  if (state !== "done" || (activity?.kind !== "memory_write" && activity?.kind !== "memory_str_replace" && activity?.kind !== "memory_append")) return undefined;
  const removed = activity.kind === "memory_str_replace" ? activity.removed : undefined;
  if (!removed && !activity.added) return undefined;
  // Rewritten whole: what it says now is known, which of it is new is not.
  return { ...(removed ? { removed } : {}), ...(activity.added ? { added: activity.added } : {}), ...(activity.kind === "memory_write" && !activity.created ? { whole: true } : {}),
    ...(activity.linesTruncated ? { truncated: true } : {}) };
}

/** Each side of an edit on its row: enough to tell it by, short enough that both show. */
const SIDE_CHARS = 80;
const side = (text: string | undefined) => { const words = plainWords(text ?? ""); return words.length > SIDE_CHARS ? `${words.slice(0, SIDE_CHARS).trimEnd()}…` : words; };
/** What an edit took out and put in, from the lines that changed; from an older Tomo, from the start of what was replaced. */
export function editSides(activity: Extract<ToolActivity, { kind: "memory_str_replace" }>): { removed: string; added: string } {
  const lines = activity.removed !== undefined || activity.added !== undefined;
  return { removed: side(lines ? activity.removed : activity.old), added: side(lines ? activity.added : activity.new) };
}

/** Longer than this is cut on a row, however wide (quote-words.ts). */
const ROW_CHARS = 400;
/** Words a row cannot give whole: too long for it, or with a link, which only leads somewhere opened. */
const fuller = (text: string | undefined) => !!text && (text.length > ROW_CHARS || /\]\([^)\s]|https?:\/\/\S/.test(text));

/** A note of several lines opens however short: a table or code run into one line is not read there. */
export const noteFuller = (text: string) => fuller(text) || text.trim().includes("\n");
const noteAdds = (text: string, outcome: ToolOutcome | undefined) => noteFuller(text) || outcome?.delivery === "queued" || outcome?.delivery === "released";
/** Without words the row names what it carries; with them, those are left out. */
const sendAdds = (activity: SendActivity) => !!activity.replyTo || !!activity.effect || (!!activity.text && (fuller(activity.text) || !!activity.media?.length || !!activity.stickers));

/**
 * Whether opening the row adds anything. A row whose line the column cut also opens, to the whole of it: that is
 * measured (left-behind.tsx). `task`: the one the call names, when it is listed.
 */
export function addsMore(row: ToolRow, state: CallState, t: T): boolean {
  const activity = knownActivity(row), outcome = row.result?.outcome;
  if (outcome?.noop || outcome?.note) return true;
  switch (activity?.kind) {
    // Failed too: what did not go through is not in its reason.
    case "task_spawn": case "schedule_create": return true;
    case "task_message": case "main_notify": case "project_message": return state === "error" || noteAdds(activity.text, outcome);
    case "task_cancel": return state !== "error" && fuller(activity.reason);
    case "send_message": return (state === "error" && !!activity.text) || sendAdds(activity);
    case "todo_add": case "todo_resolve": return state !== "error" && (todoAlso(activity, outcome, state, t).length > 0 || todoSays(activity, outcome, state, t).some(fuller));
    default: return !!memoryLines(activity, state);
  }
}
