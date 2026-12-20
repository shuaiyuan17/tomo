import type { Locale } from "../../../src/i18n/locales.js";
import type { Translation } from "../../../src/i18n/catalog.js";
import { common as enCommon } from "./catalogs/en/common.js";
import { chat as enChat } from "./catalogs/en/chat.js";
import { activity as enActivity } from "./catalogs/en/activity.js";
import { study as enStudy } from "./catalogs/en/study.js";
import { tasks as enTasks } from "./catalogs/en/tasks.js";
import { home as enHome } from "./catalogs/en/home.js";
import { common as zhCommon } from "./catalogs/zh-Hans/common.js";
import { chat as zhChat } from "./catalogs/zh-Hans/chat.js";
import { activity as zhActivity } from "./catalogs/zh-Hans/activity.js";
import { study as zhStudy } from "./catalogs/zh-Hans/study.js";
import { tasks as zhTasks } from "./catalogs/zh-Hans/tasks.js";
import { home as zhHome } from "./catalogs/zh-Hans/home.js";

/**
 * Namespaces needed on the chat's initial paint. Feature-only namespaces
 * (todos, cost, context, cron, model, screen, machine, skills, shelf, groups)
 * live inside their lazy chunks and register synchronously via
 * `registerNamespace` when imported.
 */
const en = { common: enCommon, chat: enChat, activity: enActivity, study: enStudy, tasks: enTasks, home: enHome };
export const coreResources = {
  en,
  "zh-Hans": { common: zhCommon, chat: zhChat, activity: zhActivity, study: zhStudy, tasks: zhTasks, home: zhHome },
} satisfies { en: typeof en } & Record<Exclude<Locale, "en">, Translation<typeof en>>;

export const CORE_NAMESPACES = Object.keys(en) as (keyof typeof en)[];
