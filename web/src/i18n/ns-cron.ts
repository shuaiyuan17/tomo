import { registerNamespace } from "./index.js";
import { cron as enCron } from "./catalogs/en/cron.js";
import { cron as zhCron } from "./catalogs/zh-Hans/cron.js";

registerNamespace("cron", enCron, zhCron);
