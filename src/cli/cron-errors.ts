import { CronStoreReadError } from "../cron/store.js";
import type { CreatableSchedule } from "../cron/schedule.js";
import type { CronJob } from "../cron/types.js";

/** An error, not an empty store, which would hide a real backlog. One line, no stack trace. */
export function cronStoreErrorMessage(err: CronStoreReadError): string {
  return `cron store unreadable: ${err.path}${err.detail ? ` (${err.detail})` : ""}`;
}

/** Where to look next. The jobs live in tomo.db: there is no file to fix or remove. */
export const CRON_STORE_UNREADABLE_HINT = "`tomo db check` shows the database's state; Tomo imports an old jobs file when it starts.";

/** A read failure exits non-zero, so scripts can tell "no jobs" from "could not look". */
export function withCronStore<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof CronStoreReadError) {
      console.error(cronStoreErrorMessage(err));
      console.error(`Nothing was changed. ${CRON_STORE_UNREADABLE_HINT}`);
      process.exit(1);
    }
    throw err;
  }
}

export interface SafeCronRead {
  jobs: CronJob[];
  /** Set when the store could not be read; `jobs` is then empty, not "none". */
  unreadablePath?: string;
}

/** For surfaces that must work without it; the path lets them say "unreadable", not "none". */
export function readCronJobsSafely(store: { list(): CronJob[] }): SafeCronRead {
  try {
    return { jobs: store.list() };
  } catch (err) {
    if (!(err instanceof CronStoreReadError)) throw err;
    return { jobs: [], unreadablePath: err.path };
  }
}

/** A typo parses as `kind: "cron"` and croner throws only on evaluation, so it is evaluated here. */
export function cronAddRefusal(
  scheduleText: string,
  parsed: Exclude<CreatableSchedule, { kind: "ok" }>,
): string {
  return parsed.kind === "unparseable"
    ? `Cannot schedule "${scheduleText}": not a schedule expression — ${parsed.detail}`
    : `Cannot schedule "${scheduleText}": ${parsed.reason}, so the job could never fire.`;
}
