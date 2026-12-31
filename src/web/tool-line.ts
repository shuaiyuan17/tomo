import type { ToolActivity, ToolOutcome } from "./protocol.js";
import type { activity as catalog } from "../i18n/catalogs/en/activity.js";

/**
 * What a tool call's line says, the same wherever it is shown: the web chat's
 * rows, and the running call the apps show. Runs in the browser and in the
 * daemon, so it takes its translator and imports nothing but types.
 */

/** What pruning leaves in place of a result (lcm/prune-tools.ts). */
export const isPruned = (output: string): boolean => /^\[pruned — [^\]\n]*\]$/.test(output);

// i18n-dynamic: activity:line.*
/** A translator of the `activity` namespace, on either side. */
export type ActivityT = (key: `activity:line.${keyof typeof catalog.line}`, values?: Record<string, unknown>) => string;

/**
 * `/Users/<name>` (not Shared) or `/home/<name>` where a path can begin. A heuristic on the path's shape
 * (the browser is not told the daemon's home): what follows the name must end a path's first part, or the
 * path is left alone. In the web chat the full path stays on hover and in Copy.
 */
const HOME = /(^|[\s"'=:(,;&|<>])(?:\/Users\/(?!Shared(?![A-Za-z0-9._-]))|\/home\/)[A-Za-z0-9._-]+(?=[/\s"',;&|<>)]|$)/gm;
export function shortenHome(text: string): string {
  return text.replace(HOME, "$1~");
}

/** A call's line: the sentence of one of Tomo's own tools (`activityTitle`), else the words the model gave it, else its summary. */
export function toolLineText(call: { name: string; summary: string; prose?: true }, sentence?: string): string {
  return plainLine(sentence ?? (call.prose || !call.summary ? call.summary || call.name : shortenHome(call.summary)));
}

/** One line of plain text: no terminal escapes, control characters or direction overrides. */
function plainLine(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\p{Cc}\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, "").trim();
}

const REACTIONS: Record<string, string> = { love: "❤️", like: "👍", dislike: "👎", laugh: "😂", emphasize: "‼️", question: "❓" };

/**
 * The sentence for one of Tomo's own tools. The owner's own conversation is "you"; another one is named by its key.
 * A task is named by its title (`taskTitle`), or is "a task" where that is not known: its id is not for people.
 */
export function activityTitle(activity: ToolActivity, outcome: ToolOutcome | undefined, t: ActivityT, taskTitle?: string): string {
  const task = () => ({ task: taskTitle ? t("activity:line.taskNamed", { title: taskTitle }) : t("activity:line.aTask") });
  switch (activity.kind) {
    case "task_spawn": return t("activity:line.taskSpawn", { title: activity.title });
    case "task_message": return outcome?.delivery === "held" ? t("activity:line.taskMessageHeld", task()) : t("activity:line.taskMessage", task());
    case "task_cancel": return t("activity:line.taskCancel", task());
    case "task_done": return t("activity:line.taskDone", task());
    case "task_needs_owner": return t("activity:line.taskNeedsOwner", task());
    case "task_status": return activity.id ? t("activity:line.taskStatusOne", task()) : t("activity:line.taskStatusAll");
    case "main_notify": return t("activity:line.toMain");
    // No claim that it went: the call shows as this while it runs and when it failed.
    case "project_message": {
      const name = outcome?.to?.title ?? activity.target;
      return name ? t("activity:line.toProjectNamed", { name }) : t("activity:line.toProject");
    }
    case "send_message": {
      const you = activity.target.startsWith("dm:");
      const name = { name: activity.target };
      return activity.mode === "delegate" ? (you ? t("activity:line.delegateYou") : t("activity:line.delegateTo", name))
        : you ? t("activity:line.sendYou") : t("activity:line.sendTo", name);
    }
    case "react_to_message": return activity.remove ? t("activity:line.unreact") : t("activity:line.react", { emoji: REACTIONS[activity.reaction] ?? activity.reaction });
    case "edit_message": return t("activity:line.edit");
    case "unsend_message": return t("activity:line.unsend");
    case "rename_group_chat": return t("activity:line.rename", { title: activity.title });
    case "list_sessions": return t("activity:line.listSessions");
    case "todo_add": return outcome?.id ? t("activity:line.todoAddId", { id: outcome.id, title: activity.title }) : t("activity:line.todoAdd", { title: activity.title });
    case "todo_resolve": {
      const id = { id: activity.id };
      return activity.action === "done" ? t("activity:line.todoDone", id) : activity.action === "drop" ? t("activity:line.todoDrop", id)
        : activity.action === "snooze" ? t("activity:line.todoSnooze", id) : t("activity:line.todoHandoff", id);
    }
    case "todo_list": return t("activity:line.todoList");
    case "schedule_create": return t("activity:line.scheduleCreate", { name: activity.name });
    case "schedule_remove": return t("activity:line.scheduleRemove", { id: activity.id });
    case "schedule_enable": return t(activity.enabled ? "activity:line.scheduleResume" : "activity:line.schedulePause", { id: activity.id });
    case "schedule_list": return t("activity:line.scheduleList");
    case "request_permission": return t(activity.access === "write" ? "activity:line.permissionWrite" : "activity:line.permissionRead", { path: activity.path });
    case "request_credential": return t("activity:line.credential", { name: activity.name });
    case "pet_status": return t("activity:line.petStatus");
    case "pet_feed": return t(activity.treat ? "activity:line.petTreat" : "activity:line.petFeed");
    case "pet_play": return t("activity:line.petPlay");
    case "pet_sleep": return t(activity.action === "wake" ? "activity:line.petWake" : "activity:line.petSleep");
    case "pet_hatch": return t("activity:line.petHatch", { name: activity.name });
    case "home_check": return t("activity:line.homeCheck");
    case "recall_conversation": return !activity.query ? t("activity:line.recallBrowse")
      : activity.more ? t("activity:line.recallMore", { query: activity.query, count: activity.more }) : t("activity:line.recall", { query: activity.query });
    case "lcm_rollup": {
      const what = t(({ daily: "activity:line.rollupDaily", weekly: "activity:line.rollupWeekly", monthly: "activity:line.rollupMonthly", yearly: "activity:line.rollupYearly" } as const)[activity.level]);
      return activity.period ? t("activity:line.rollupPeriod", { what, period: activity.period }) : what;
    }
    case "upsert_person": return t(outcome?.status === "created" ? "activity:line.personCreated" : "activity:line.personUpdated", { name: activity.name });
    case "list_people": return t("activity:line.listPeople");
    case "memory_write": return t(activity.created ? "activity:line.memoryCreate" : "activity:line.memoryWrite", { path: activity.path });
    case "memory_str_replace": return t("activity:line.memoryEdit", { path: activity.path });
    case "memory_append": return t("activity:line.memoryAppend", { path: activity.path });
    case "memory_move": return t("activity:line.memoryMove", { from: activity.from, to: activity.to });
    case "memory_delete": return t("activity:line.memoryDelete", { path: activity.path });
    case "memory_read": return t("activity:line.memoryRead", { path: activity.path });
    case "memory_list": return activity.prefix ? t("activity:line.memoryListIn", { prefix: activity.prefix }) : t("activity:line.memoryList");
    case "memory_search": return t("activity:line.memorySearch", { query: activity.query });
  }
}
