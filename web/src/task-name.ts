import { isTaskSessionKey, taskIdFromSessionKey } from "../../src/sessions/keys.js";
import { useSubsessionById } from "./activity-env.js";
import { i18n } from "./i18n/index.js";

/** How the page names a task: by its title, else by the word. Its id is never shown (web/AGENTS.md). */
export const taskName = (title: string | null | undefined): string => title || i18n.t("activity:line.aTask");

/** A conversation by the name the page has for it, else by its key: a task's by its title, as its key is its id. */
export function useConversationName(key: string, title: string | undefined): { name: string; /** The name is only the key. */ raw: boolean } {
  const task = useSubsessionById(taskIdFromSessionKey(key));
  if (title) return { name: title, raw: false };
  return isTaskSessionKey(key) ? { name: taskName(task?.title), raw: false } : { name: key, raw: true };
}
