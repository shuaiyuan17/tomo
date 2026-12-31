import { isTaskSessionKey, taskIdFromSessionKey } from "../../src/sessions/keys.js";
import { knownActivity } from "./activity.js";
import { useSubsessionById, useTaskTitles } from "./activity-env.js";
import { i18n } from "./i18n/index.js";
import type { ToolRow } from "./subagent.js";

/** How the page names a task: by its title, else by the word. Its id is never shown (web/AGENTS.md). */
export const taskName = (title: string | null | undefined): string => title || i18n.t("activity:line.aTask");

/** A conversation by the name the page has for it, else by its key: a task's by its title, as its key is its id. */
export function useConversationName(key: string, title: string | undefined): { name: string; /** The name is only the key. */ raw: boolean } {
  const task = useSubsessionById(taskIdFromSessionKey(key));
  if (title) return { name: title, raw: false };
  return isTaskSessionKey(key) ? { name: taskName(task?.title), raw: false } : { name: key, raw: true };
}

/** A task's id in a sentence a tool wrote, with the noun before it; and a command to type, which needs its id. */
const TASK_IN_TEXT = /(\/s )?(\b(?:[Ss]ub-session|[Tt]ask) )?\bs[1-9]\d{0,8}\b/g;
/**
 * What a task tool said came of its call (why it failed, why nothing happened), with the tasks it names by id named as
 * the page names them. The sentence is written for the model, so it is changed here and not where it is made.
 */
export function useTaskSentence(row: ToolRow, text: string | undefined): string | undefined {
  const about = knownActivity(row)?.kind.startsWith("task_");
  return useTaskTitles((titleOf) => !about ? text : text?.replace(TASK_IN_TEXT, (found, command: string | undefined, noun: string | undefined, at: number) => {
    if (command) return found;
    const title = titleOf(found.slice(noun?.length ?? 0));
    const name = title ? (noun ?? "") + i18n.t("activity:line.taskNamed", { title }) : noun?.trimEnd() ?? taskName(undefined);
    return at === 0 ? name.charAt(0).toUpperCase() + name.slice(1) : name;
  }));
}
