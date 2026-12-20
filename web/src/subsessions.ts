import { useEffect, useState } from "react";
import type { WebSubsession, WebSubsessionCompaction, WebSubsessionDetail, WebSubsessionList, WebSubsessionMilestone, WebSubsessionUpdate } from "../../src/web/protocol.js";
import { api, SUBSESSION_GROUPS } from "./api.js";
import { i18n } from "./i18n/index.js";
import { holdReload } from "./safe-reload.js";

// i18n-dynamic: tasks:subsession.state.*
// i18n-dynamic: tasks:subsession.updates.milestone.*

/** Sub-sessions in the Tasks rail: render logic, pure where it can be so it is testable. */

const STATE_LABELS = {
  working: "tasks:subsession.state.working", background: "tasks:subsession.state.background", active: "tasks:subsession.state.active", queued: "tasks:subsession.state.queued",
  waitingOwner: "tasks:subsession.state.waitingOwner", needsYou: "tasks:subsession.state.needsYou", waiting: "tasks:subsession.state.waiting",
  finished: "tasks:subsession.state.finished", cancelled: "tasks:subsession.state.cancelled", failed: "tasks:subsession.state.failed",
} as const;

const MILESTONE_LABELS = {
  started: "tasks:subsession.updates.milestone.started", waitingOwner: "tasks:subsession.updates.milestone.waitingOwner",
  finished: "tasks:subsession.updates.milestone.finished", reopened: "tasks:subsession.updates.milestone.reopened",
  cancelled: "tasks:subsession.updates.milestone.cancelled", failed: "tasks:subsession.updates.milestone.failed",
} as const satisfies Record<WebSubsessionMilestone, string>;

/** An update's words: its line, or the milestone's name (an unknown one shows nothing). */
export function updateText(entry: WebSubsessionUpdate): string {
  if (entry.kind !== "milestone") return entry.plan ? i18n.t("tasks:subsession.updates.planChanged", { reason: entry.text }) : entry.text;
  // A daemon newer than this page may send a milestone it does not know.
  if (!Object.hasOwn(MILESTONE_LABELS, entry.milestone)) return "";
  const label = i18n.t(MILESTONE_LABELS[entry.milestone]);
  return entry.reason ? i18n.t("tasks:subsession.updates.withReason", { label, reason: entry.reason }) : label;
}

const WAITING = { owner: "waitingOwner", other: "waiting" } as const;
const NEEDS_YOU = { needsYou: "needsYou" } as const;
type ShownTask = Pick<WebSubsession, "status" | "working" | "waitingOn" | "background" | "ownerAction">;
/** Waiting on something external while its background work runs reads as working; a report that asks the owner something reads "Needs you". */
export function subsessionState(task: ShownTask): keyof typeof STATE_LABELS {
  if (task.status === "finished" && task.ownerAction) return NEEDS_YOU.needsYou;
  if (task.status === "active") return task.working ? "working" : "active";
  if (task.status === "waiting" && task.waitingOn === "external" && task.background) return "background";
  if (task.status === "waiting") return WAITING[task.waitingOn === "owner" ? "owner" : "other"];
  return task.status;
}
export function isWorkingState(state: ReturnType<typeof subsessionState>): boolean {
  return state === "working" || state === "background";
}
export function asksOwner(state: ReturnType<typeof subsessionState>): boolean {
  return state === "waitingOwner" || state === "needsYou";
}
/** Nothing for a paused task: why it waits is the harness's words, not a question of the task's. */
export function ownerAsk(task: Pick<WebSubsession, "status" | "ownerAction" | "ask">): string | undefined {
  return task.status === "finished" ? task.ownerAction : task.status === "waiting" ? task.ask : undefined;
}
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().replace(/…$/, "");
/** task_ask writes the question into the conversation whole; the opened view then leaves it out of its header rather than show it twice. */
export function askEndsConversation(ask: string | undefined, conversation: readonly Pick<WebSubsessionDetail["conversation"][number], "from" | "kind" | "text">[] | undefined): boolean {
  const last = conversation?.filter((entry) => entry.from === "task").at(-1);
  if (!ask || !last || last.kind !== "ask") return false;
  const asked = oneLine(ask);
  return asked.length > 0 && oneLine(last.text).startsWith(asked);
}
/** Nothing when the list does not carry the question (an older daemon). */
export function subsessionAsk(task: ShownTask & Pick<WebSubsession, "ask">): string | undefined {
  const state = subsessionState(task);
  return state === "needsYou" ? task.ownerAction : state === "waitingOwner" ? task.ask : undefined;
}
/** Those that ask the owner something lead the rail; each group keeps the order given. */
export function railSubsessionGroups<T extends ShownTask>(tasks: readonly T[]): { asking: T[]; rest: T[] } {
  const asks = (task: T) => asksOwner(subsessionState(task));
  return { asking: tasks.filter(asks), rest: tasks.filter((task) => !asks(task)) };
}
type GroupedTask = ShownTask & Pick<WebSubsession, "group" | "lastActivityAt" | "endedAt">;
/**
 * The rail's split of the list: the owner's own tasks (`own`, for the day split and their section),
 * every task that asks the owner something, theirs first, then the groups' (`asking`: one place to
 * look, the topbar's count), and the groups' others (`inGroups`, folded under the owner's).
 */
export function railSubsessionSplit<T extends GroupedTask>(tasks: readonly T[], today: number): { own: { shown: T[]; earlier: T[] }; asking: T[]; rest: T[]; inGroups: T[] } {
  const own = todaysSubsessions(tasks.filter((task) => !task.group), today);
  const mine = railSubsessionGroups(own.shown);
  const theirs = railSubsessionGroups(tasks.filter((task) => !!task.group));
  return { own, asking: [...mine.asking, ...theirs.asking], rest: mine.rest, inGroups: theirs.rest };
}
/** The group a group's task belongs to, by its chat's name; one with no name known is "a group conversation". */
export function subsessionGroupName(group: NonNullable<WebSubsession["group"]>): string {
  return group.title || i18n.t("tasks:subsession.groupUntitled");
}
export function askingSubsessions(tasks: readonly ShownTask[]): number {
  return tasks.filter((task) => asksOwner(subsessionState(task))).length;
}

/** The step in progress moves only while the task is working; waiting, it is held still. */
export function planStepLook(status: "pending" | "in_progress", running: boolean): "running" | "paused" | "pending" {
  if (status !== "in_progress") return "pending";
  return running ? "running" : "paused";
}

/** A stored 1e20 would throw in toISOString. */
export function showableTime(at: number): boolean {
  return Number.isFinite(new Date(at).getTime());
}

export function subsessionStateLabel(task: ShownTask): string {
  return stateLabel(subsessionState(task));
}
export type SubsessionShownState = ReturnType<typeof subsessionState>;
export function stateLabel(state: SubsessionShownState): string {
  return i18n.t(STATE_LABELS[state]);
}

/** The list is newer than the last detail read. `background` and `ownerAction` are left out (not emptied) once they stop holding, so they come from the list alone. */
export function withListBackground<D extends Partial<WebSubsession>>(detail: D | undefined, summary: WebSubsession): Omit<D, "background" | "ownerAction" | "reportSeq"> & WebSubsession {
  const rest: Partial<WebSubsession> = { ...(detail ?? {}) };
  delete rest.background;
  delete rest.ownerAction;
  delete rest.reportSeq;
  return { ...rest, ...summary } as Omit<D, "background" | "ownerAction" | "reportSeq"> & WebSubsession;
}

/** Background work starting or ending (or a report window lapsing) changes no task record, so no `subsessions` event says so. */
export const SUBSESSIONS_BACKGROUND_REFRESH_MS = 15_000;
/** For an open pull request: a read is how the daemon knows somebody is looking, and it asks the host only then. */
export const SUBSESSIONS_PULL_REQUESTS_REFRESH_MS = 60_000;
export function subsessionsRefreshMs(list: WebSubsessionList): number | undefined {
  if (!list.available) return undefined;
  if (list.tasks.some((task) => task.status === "waiting" && task.waitingOn === "external")) return SUBSESSIONS_BACKGROUND_REFRESH_MS;
  return list.tasks.some((task) => task.pullRequests?.some((pr) => pr.state !== "merged" && pr.state !== "closed")) ? SUBSESSIONS_PULL_REQUESTS_REFRESH_MS : undefined;
}

/** Returns the cancel. */
function whenVisible(fn: () => void): () => void {
  if (document.visibilityState !== "hidden") { fn(); return () => {}; }
  const look = () => { if (document.visibilityState === "hidden") return; document.removeEventListener("visibilitychange", look); fn(); };
  document.addEventListener("visibilitychange", look);
  return () => document.removeEventListener("visibilitychange", look);
}

/** The newest `keep`: from the end for done steps (oldest first), from the start for updates (newest first). */
export function folded<T>(items: readonly T[], keep: number, open: boolean, from: "start" | "end"): { shown: readonly T[]; hidden: number } {
  if (open || items.length <= keep) return { shown: items, hidden: 0 };
  return { shown: from === "end" ? items.slice(-keep) : items.slice(0, keep), hidden: items.length - keep };
}

/** A finished task that still needs the owner counts as open. */
export function isOpenSubsession(task: Pick<WebSubsession, "status" | "ownerAction">): boolean {
  return task.status === "queued" || task.status === "active" || task.status === "waiting" || (task.status === "finished" && !!task.ownerAction);
}

function lastActive(task: Pick<WebSubsession, "lastActivityAt" | "endedAt">): number {
  return task.endedAt !== undefined && task.endedAt > task.lastActivityAt ? task.endedAt : task.lastActivityAt;
}
/** In the browser's time zone. */
export function startOfLocalDay(at: number): number {
  return new Date(at).setHours(0, 0, 0, 0);
}
type DatedTask = Pick<WebSubsession, "status" | "ownerAction" | "lastActivityAt" | "endedAt">;
/** Every open one, whatever its day, and ended ones last active today; older ended ones are `earlier`. A time that cannot be read is not taken for an old one. */
export function todaysSubsessions<T extends DatedTask>(tasks: readonly T[], now: number): { shown: T[]; earlier: T[] } {
  const today = startOfLocalDay(now);
  const isEarlier = (task: T) => !isOpenSubsession(task) && lastActive(task) < today;
  return { shown: tasks.filter((task) => !isEarlier(task)), earlier: tasks.filter(isEarlier) };
}
/** In case the midnight timer is held back (a throttled tab). */
const TODAY_CHECK_MS = 60_000;
/** Never less than a moment, so a timer set for it cannot spin. */
export function msToNextLocalDay(today: number, now: number): number {
  return Math.max(250, new Date(today).setHours(24, 0, 0, 0) - now);
}
/**
 * Looks at midnight, every minute, and when the page comes back into view (a laptop woken). Each look
 * re-arms the midnight timer from the clock as it is then, so a clock or time zone that moved cannot
 * leave it set for the wrong moment.
 */
export function watchLocalDay(onDay: (today: number) => void, page: Pick<Document, "addEventListener" | "removeEventListener"> = document): () => void {
  let midnight: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    const now = Date.now();
    const today = startOfLocalDay(now);
    clearTimeout(midnight);
    midnight = setTimeout(look, msToNextLocalDay(today, now));
    onDay(today);
  };
  look();
  const timer = setInterval(look, TODAY_CHECK_MS);
  page.addEventListener("visibilitychange", look);
  return () => { clearTimeout(midnight); clearInterval(timer); page.removeEventListener("visibilitychange", look); };
}
export function useToday(): number {
  const [today, setToday] = useState(() => startOfLocalDay(Date.now()));
  useEffect(() => watchLocalDay(setToday), []);
  return today;
}

/** The owner's own at work, for the topbar: a group's task is its group's work (one that asks the owner counts as asking). */
export function activeSubsessions(tasks: readonly WebSubsession[]): number {
  return tasks.filter((task) => !task.group && (task.status === "active" || (task.status === "waiting" && task.background === true))).length;
}

/** Shown at the end of the chat until the task's conversation has it. */
export interface PendingSubsessionMessage { requestId: string; text: string; state: "sending" | "failed" | "sent"; error?: string;
  /** sent: the task's revision once it had it; the bubble goes when a read of the conversation is that new. */
  revision?: number }

/** Page-lifetime, not in the view: closing the rail must not lose a failed message or the request id a retry reuses. */
const pendingStore = new Map<string, PendingSubsessionMessage[]>();
// In memory only: a reload would drop the text of one that has not arrived.
holdReload(() => [...pendingStore.values()].some((messages) => messages.some((message) => message.state !== "sent")));
const pendingListeners = new Map<string, Set<() => void>>();
const EMPTY_PENDING: PendingSubsessionMessage[] = [];
export function pendingFor(id: string): PendingSubsessionMessage[] { return pendingStore.get(id) ?? EMPTY_PENDING; }
export function updatePending(id: string, update: (old: PendingSubsessionMessage[]) => PendingSubsessionMessage[]): void {
  const prev = pendingFor(id);
  const next = update(prev);
  if (next === prev) return;
  if (next.length) pendingStore.set(id, next); else pendingStore.delete(id);
  const listeners = pendingListeners.get(id);
  if (listeners) for (const listener of listeners) listener();
}
export function usePending(id: string): PendingSubsessionMessage[] {
  const [, bump] = useState(0);
  useEffect(() => {
    const listener = () => bump((n) => n + 1);
    let set = pendingListeners.get(id);
    if (!set) { set = new Set(); pendingListeners.set(id, set); }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) pendingListeners.delete(id);
    };
  }, [id]);
  return pendingFor(id);
}

/** Not to a task that ended or is gone, nor a message a cloud task can't be given (a secret). A retry reuses the request id, which the task drops if it already has it. */
export function canRetrySend(error: string | undefined): boolean {
  return error !== "subsession_ended" && error !== "subsession_not_found" && error !== "subsession_secret";
}

/** A compaction counts as an update. */
export function hasProgress(detail: Pick<WebSubsessionDetail, "plan" | "doneSteps" | "updates" | "checkpoint" | "compactions">): boolean {
  return !!detail.plan?.length || !!detail.doneSteps?.length || !!detail.updates?.some((u) => updateText(u)) || !!detail.checkpoint || !!detail.compactions?.length;
}

/** Once anything is said (a conversation line, the report, a message on its way), the chat leads and progress folds into one line. */
export function leadsWithChat(rows: readonly SubsessionChatRow[]): boolean {
  return rows.some((row) => row.kind !== "brief");
}

/** The report goes above the brief; earlier reports stay in the conversation. */
export function reportLeads(rows: readonly SubsessionChatRow[]): SubsessionChatRow[] {
  const report = rows.find((row) => row.kind === "report" && row.seq === undefined);
  return report ? [report, ...rows.filter((row) => row !== report)] : [...rows];
}

/** The current step, else the next, else the latest update (its line before a milestone), else the last done step. */
export interface ProgressSummary { text: string; look: "running" | "paused" | "pending" | "update" | "done"; done: number; total?: number }
export function progressSummary(detail: Pick<WebSubsessionDetail, "plan" | "doneSteps" | "updates" | "checkpoint" | "compactions">, running: boolean): ProgressSummary | undefined {
  const done = detail.doneSteps?.length ?? 0;
  const plan = detail.plan ?? [];
  const total = plan.length ? { total: done + plan.length } : {};
  const now = plan.find((step) => step.status === "in_progress");
  if (now) return { text: now.text, look: planStepLook("in_progress", running), done, ...total };
  const [next] = plan;
  if (next) return { text: i18n.t("tasks:subsession.progress.next", { step: next.text }), look: "pending", done, ...total };
  const lines = (detail.updates ?? []).filter((u) => updateText(u));
  const own = lines.find((u) => u.kind === "update");
  if (own) return { text: updateText(own), look: "update", done };
  const last = detail.doneSteps?.at(-1);
  if (last) return { text: last.text, look: "done", done };
  if (lines[0]) return { text: updateText(lines[0]), look: "update", done };
  // Only a checkpoint: the folded line names it, so it can still be opened. Only a compaction: the newest.
  if (detail.checkpoint) return { text: i18n.t("tasks:subsession.checkpoint.heading"), look: "update", done };
  const compacted = detail.compactions?.at(-1);
  return compacted ? { text: compactionText(compacted), look: "update", done } : undefined;
}

export type SubsessionChatRow =
  | { kind: "brief"; key: string; brief: string; quote?: string[]; truncated: boolean }
  | { kind: "entry"; key: string; from: "owner" | "task"; tag?: "ask" | "notify"; text: string; at: number; files?: number }
  /** `seq`: an earlier report, replaced by a later one before it was read. */
  | { kind: "report"; key: string; text: string; truncated: boolean; seq?: number }
  | { kind: "pending"; key: string; message: PendingSubsessionMessage };

export function subsessionChatRows(detail: WebSubsessionDetail | undefined, pending: readonly PendingSubsessionMessage[]): SubsessionChatRow[] {
  // Not read yet (or the read failed): what is on its way still shows, with its state and retry.
  if (!detail) return pending.filter((m) => m.state !== "sent").map((message) => ({ kind: "pending", key: `p${message.requestId}`, message }));
  const rows: SubsessionChatRow[] = [{ kind: "brief", key: "brief", brief: detail.brief, ...(detail.quote?.length ? { quote: detail.quote } : {}), truncated: !!detail.briefTruncated }];
  for (const entry of detail.conversation) {
    const tag = entry.from === "task" && (entry.kind === "ask" || entry.kind === "notify") ? entry.kind : undefined;
    rows.push({ kind: "entry", key: `e${entry.seq}`, from: entry.from, ...(tag ? { tag } : {}), text: entry.text, at: entry.at, ...(entry.files ? { files: entry.files } : {}) });
  }
  for (const earlier of detail.earlierReports ?? []) rows.push({ kind: "report", key: `report${earlier.seq}`, text: earlier.text, truncated: !!earlier.truncated, seq: earlier.seq });
  if (detail.report) rows.push({ kind: "report", key: "report", text: detail.report, truncated: !!detail.reportTruncated });
  for (const message of pending) if (!(message.state === "sent" && message.revision !== undefined && detail.revision >= message.revision)) rows.push({ kind: "pending", key: `p${message.requestId}`, message });
  return rows;
}

/** A failed read of the list is tried again this long after. */
export const SUBSESSIONS_RETRY_MS = 5_000;
/**
 * The owner's sub-sessions, re-read whenever `revision` moves (a `subsessions`
 * event, or a (re)connect). A failed read keeps the last list and is tried
 * again, so a blip never leaves the rail stale.
 */
export function useSubsessions(revision: number): WebSubsessionList {
  const [list, setList] = useState<WebSubsessionList>({ available: false, tasks: [] });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    // 0: before the first (re)connect, when there is no session cookie yet.
    if (revision === 0) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWaiting = () => {};
    const again = () => { if (!controller.signal.aborted) timer = setTimeout(() => setRetry((n) => n + 1), SUBSESSIONS_RETRY_MS); };
    void api<WebSubsessionList>(`/subsessions?${SUBSESSION_GROUPS}`, { signal: controller.signal }).then((next) => {
      // The table could not be read (or recovery is not done): keep what was shown, and look again.
      if (!next.available) { setList((old) => old.available ? old : next); again(); return; }
      setList(next);
      const refresh = subsessionsRefreshMs(next);
      if (refresh !== undefined && !controller.signal.aborted) timer = setTimeout(() => { stopWaiting = whenVisible(() => setRetry((n) => n + 1)); }, refresh);
    }, again);
    return () => { controller.abort(); clearTimeout(timer); stopWaiting(); };
  }, [revision, retry]);
  return list;
}

/**
 * A token count the way a context window is spoken of: 950, 42k, 222k, 1M,
 * 1.2M. The same in every language (k and M are the unit's own names here).
 */
export function tokenCount(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n < 1000) return String(n);
  // 999 500 and up reads as 1M, never "1000k".
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${String(Math.round(n / 100_000) / 10)}M`;
}

/**
 * The context reading an opened task shows: the detail's once it has been
 * read, a missing one included (the detail is read again on every change of
 * the list, and is the only reading still refreshed for a task that has left
 * the list while open); the list's until then.
 */
export function shownContext(detail: Pick<WebSubsession, "context"> | undefined, summary: Pick<WebSubsession, "context">): WebSubsession["context"] {
  return detail ? detail.context : summary.context;
}

/** The task's context as its header's state line shows it: "222k / 1M", or "222k" alone when the window is not known. */
export function contextReading(context: WebSubsession["context"]): { text: string; used: number; max?: number } | undefined {
  if (!context) return undefined;
  const max = context.max !== undefined && context.max > 0 ? context.max : undefined;
  return { text: max ? `${tokenCount(context.used)} / ${tokenCount(max)}` : tokenCount(context.used), used: context.used, ...(max ? { max } : {}) };
}

/**
 * A compaction's sizes as "222k → 42k" ("222k" alone until the size after
 * it is known; nothing when neither is).
 */
export function compactionSizes(compaction: Pick<WebSubsessionCompaction, "before" | "after">): string | undefined {
  const { before, after } = compaction;
  return before !== undefined && after !== undefined ? `${tokenCount(before)} → ${tokenCount(after)}`
    : before !== undefined ? tokenCount(before) : after !== undefined ? `→ ${tokenCount(after)}` : undefined;
}
/** A compaction as a line of "Decisions and updates": "Compacted: 222k → 42k", or "Compacted" when no size is known. */
export function compactionText(compaction: Pick<WebSubsessionCompaction, "before" | "after">): string {
  const sizes = compactionSizes(compaction);
  return sizes ? i18n.t("tasks:subsession.context.compacted", { sizes }) : i18n.t("tasks:subsession.context.compactedNoSizes");
}
/** At this share of its window and above, an opened task's context reading is drawn in the warn colour. */
const CONTEXT_WARN_SHARE = 0.8;
export function contextIsHigh(reading: { used: number; max?: number } | undefined): boolean {
  return !!reading?.max && reading.used / reading.max >= CONTEXT_WARN_SHARE;
}
