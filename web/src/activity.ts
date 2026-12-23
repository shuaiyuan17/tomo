import { BanIcon, BookOpenIcon, CalendarClockIcon, CircleCheckIcon, CornerDownRightIcon, HistoryIcon, HouseIcon, KeyRoundIcon, LayersIcon, ListChecksIcon,
  ListIcon, NotebookPenIcon, PawPrintIcon, SearchIcon, SendIcon, ShieldQuestionIcon, SmilePlusIcon, UserRoundIcon, type LucideIcon } from "lucide-react";
import type { ToolActivity, ToolOutcome } from "../../src/web/protocol.js";
import { activityTitle } from "../../src/web/tool-line.js";
import type { ToolRow } from "./subagent.js";
import { i18n } from "./i18n/index.js";

/**
 * Tomo's own tools as sentences ("Checked on s12 · active"), from the `activity` / `outcome` the server
 * parsed (src/web/activity.ts). A row without them, or of a kind this page does not know, keeps its plain line.
 */

/** An outcome the server could not read (a new wording) makes no claim, so the plain line stays. */
export function knownActivity(row: Pick<ToolRow, "activity" | "result">): ToolActivity | undefined {
  const activity = row.activity;
  if (row.result && !row.result.isError && !row.result.outcome) return undefined;
  return activity && typeof activity === "object" && typeof activity.kind === "string" && activity.kind in KINDS ? activity : undefined;
}

/** A reaction shows on its bubble; a failed one is usually retried at once. By name too, for an unreadable input. */
export function shownOnMessage(row: Pick<ToolRow, "name" | "activity">): boolean {
  return row.activity?.kind === "react_to_message" || row.name === "mcp__tomo-internal__react_to_message";
}

export type ActivityKind = "task" | "taskCheck" | "message" | "reaction" | "todo" | "schedule" | "ask" | "recall" | "pet" | "home" | "rollup" | "people" | "lookup"
  | "memory" | "memoryRead" | "memorySearch";

const KINDS: Record<ToolActivity["kind"], { icon: LucideIcon; kind: ActivityKind }> = {
  task_spawn: { icon: ListChecksIcon, kind: "task" }, task_message: { icon: CornerDownRightIcon, kind: "task" },
  task_cancel: { icon: BanIcon, kind: "task" }, task_done: { icon: ListChecksIcon, kind: "task" }, task_needs_owner: { icon: ListChecksIcon, kind: "task" }, task_status: { icon: ListChecksIcon, kind: "taskCheck" },
  send_message: { icon: SendIcon, kind: "message" }, edit_message: { icon: SendIcon, kind: "message" }, unsend_message: { icon: SendIcon, kind: "message" },
  rename_group_chat: { icon: SendIcon, kind: "message" }, react_to_message: { icon: SmilePlusIcon, kind: "reaction" },
  list_sessions: { icon: ListIcon, kind: "lookup" }, list_people: { icon: UserRoundIcon, kind: "lookup" },
  todo_add: { icon: CircleCheckIcon, kind: "todo" }, todo_resolve: { icon: CircleCheckIcon, kind: "todo" }, todo_list: { icon: CircleCheckIcon, kind: "lookup" },
  schedule_create: { icon: CalendarClockIcon, kind: "schedule" }, schedule_remove: { icon: CalendarClockIcon, kind: "schedule" },
  schedule_enable: { icon: CalendarClockIcon, kind: "schedule" }, schedule_list: { icon: CalendarClockIcon, kind: "lookup" },
  request_permission: { icon: ShieldQuestionIcon, kind: "ask" }, request_credential: { icon: KeyRoundIcon, kind: "ask" },
  pet_status: { icon: PawPrintIcon, kind: "pet" }, pet_feed: { icon: PawPrintIcon, kind: "pet" }, pet_play: { icon: PawPrintIcon, kind: "pet" },
  pet_sleep: { icon: PawPrintIcon, kind: "pet" }, pet_hatch: { icon: PawPrintIcon, kind: "pet" },
  home_check: { icon: HouseIcon, kind: "home" }, recall_conversation: { icon: HistoryIcon, kind: "recall" },
  lcm_rollup: { icon: LayersIcon, kind: "rollup" }, upsert_person: { icon: UserRoundIcon, kind: "people" },
  memory_write: { icon: NotebookPenIcon, kind: "memory" }, memory_str_replace: { icon: NotebookPenIcon, kind: "memory" },
  memory_append: { icon: NotebookPenIcon, kind: "memory" }, memory_move: { icon: NotebookPenIcon, kind: "memory" },
  memory_delete: { icon: NotebookPenIcon, kind: "memory" }, memory_read: { icon: BookOpenIcon, kind: "memoryRead" },
  memory_list: { icon: BookOpenIcon, kind: "memoryRead" }, memory_search: { icon: SearchIcon, kind: "memorySearch" },
};

const CARD_KINDS = new Set<ToolActivity["kind"]>(["task_spawn", "task_message", "task_cancel", "send_message",
  "todo_add", "todo_resolve", "schedule_create", "request_permission", "request_credential",
  "memory_write", "memory_str_replace", "memory_append", "memory_move", "memory_delete"]);
const MERGING: Partial<Record<ToolActivity["kind"], "todo" | "memory">> = {
  todo_add: "todo", todo_resolve: "todo",
  memory_write: "memory", memory_str_replace: "memory", memory_append: "memory", memory_move: "memory", memory_delete: "memory",
};
export function mergesWith(previous: Pick<ToolRow, "activity" | "result">, row: Pick<ToolRow, "activity" | "result">): boolean {
  const a = knownActivity(previous); const b = knownActivity(row);
  return !!a && !!b && !!MERGING[a.kind] && MERGING[a.kind] === MERGING[b.kind];
}
/** Cards a turn shows before the rest fold under "N more activities". */
export const MAX_TURN_CARDS = 6;
export function isCardRow(row: Pick<ToolRow, "activity" | "result">): boolean {
  const activity = knownActivity(row);
  return !!activity && CARD_KINDS.has(activity.kind);
}

export function activityIcon(row: Pick<ToolRow, "activity" | "result">): LucideIcon | undefined {
  const activity = knownActivity(row);
  return activity ? KINDS[activity.kind].icon : undefined;
}
export function activityKind(row: Pick<ToolRow, "activity" | "result">): ActivityKind | undefined {
  const activity = knownActivity(row);
  return activity ? KINDS[activity.kind].kind : undefined;
}

// i18n-dynamic: activity:line.*
// i18n-dynamic: activity:detail.*
// i18n-dynamic: activity:kind.*
/** Every key is written out whole, here or in src/web/tool-line.ts (tests/i18n-catalogs.test.ts finds them). */
type Key = `activity:${"line" | "detail" | "kind"}.${string}`;
const translate = (key: Key, values?: Record<string, unknown>): string => (i18n.t as unknown as (key: string, values?: Record<string, unknown>) => string)(key, values);

export function activityKindText(kind: ActivityKind, count: number): string {
  const t = (key: Key) => translate(key, { count });
  switch (kind) {
    case "task": return t("activity:kind.task");
    case "taskCheck": return t("activity:kind.taskCheck");
    case "message": return t("activity:kind.message");
    case "reaction": return t("activity:kind.reaction");
    case "memory": return t("activity:kind.memory");
    case "memoryRead": return t("activity:kind.memoryRead");
    case "memorySearch": return t("activity:kind.memorySearch");
    case "todo": return t("activity:kind.todo");
    case "schedule": return t("activity:kind.schedule");
    case "ask": return t("activity:kind.ask");
    case "recall": return t("activity:kind.recall");
    case "pet": return t("activity:kind.pet");
    case "home": return t("activity:kind.home");
    case "rollup": return t("activity:kind.rollup");
    case "people": return t("activity:kind.people");
    case "lookup": return t("activity:kind.lookup");
  }
}

/**
 * A call's sentence and what came of it. `detail` is shown muted after the
 * title; `held`: it returned normally but nothing happened.
 */
export function activityLine(row: Pick<ToolRow, "activity" | "result">): { title: string; detail?: string; held?: boolean } | undefined {
  const activity = knownActivity(row);
  if (!activity) return undefined;
  const outcome = row.result && !row.result.isError ? row.result.outcome : undefined;
  const title = activityTitle(activity, outcome, translate);
  // Nothing happened: the tool's own sentence says why (English, as a failure's reason is).
  if (outcome?.noop) return { title, detail: outcome.noop, held: true };
  const detail = activityDetail(activity, outcome);
  return { title, ...(detail ? { detail } : {}) };
}

function activityDetail(activity: ToolActivity, outcome: ToolOutcome | undefined): string | undefined {
  const t = translate;
  const count = (key: Key) => outcome?.count !== undefined ? t(key, { count: outcome.count }) : undefined;
  switch (activity.kind) {
    case "task_status": return activity.id ? outcome?.status : count("activity:detail.tasks");
    case "todo_list": return count("activity:detail.todos");
    case "schedule_create": return activity.schedule;
    case "schedule_list": return count("activity:detail.jobs");
    case "pet_status": case "pet_feed": case "pet_play": case "pet_sleep": return outcome?.status;
    case "home_check": return outcome?.count === 0 ? t("activity:detail.noProblems") : count("activity:detail.problems");
    case "recall_conversation": return count("activity:detail.messages");
    case "lcm_rollup": return count("activity:detail.events");
    case "list_people": return count("activity:detail.people");
    case "memory_read": return count("activity:detail.lines");
    case "memory_list": return count("activity:detail.files");
    case "memory_search": return count("activity:detail.matches");
    default: return undefined;
  }
}
