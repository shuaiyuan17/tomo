import { CronStore } from "../../cron/store.js";
import { log } from "../../logger.js";

/**
 * A task's cron jobs, read fresh from the store file each time (other
 * CronStore instances write, and `list()` does not reload). Unreadable is not
 * zero: `count` answers undefined, `removeAll` and `keys` throw.
 */
export function createTaskCronLink(path: string): { count(key: string): number | undefined; removeAll(key: string): void; keys(): string[] } {
  const jobsFor = (store: CronStore, key: string) => store.list().filter((job) => job.sessionKey === key);
  return {
    count: (key) => {
      try {
        return jobsFor(new CronStore(path), key).filter((job) => job.enabled).length;
      } catch (err) {
        log.warn({ err, key }, "Sub-session: cron store unreadable; its check-backs are unknown");
        return undefined;
      }
    },
    keys: () => [...new Set(new CronStore(path).list().map((job) => job.sessionKey))],
    removeAll: (key) => {
      const store = new CronStore(path);
      for (const job of jobsFor(store, key)) store.remove(job.id);
    },
  };
}
