# src/cron

Jobs are rows in `tomo.db` (`cron_jobs`). The `schedule_*` tools, `tomo cron` and the web Study all go through `CronStore` (its header covers transactions and the old `jobs.json`). The scheduler polls every 30 s and fires into `agent.handleCronMessage()`.

- **A run is recorded before it is dispatched** (`markStarted`), so a restart can tell "was running" from "never ran". `recoverInterrupted()` settles those runs before any due-scan; a shutdown that cuts a run short settles it the same way, and so does the owner's Stop.
- **An interrupted run is never re-run automatically** (#463). A one-shot is parked (disabled, `lastStatus: "interrupted"`) and the owner is asked; `schedule_enable` brings it back. A recurring job records `interrupted`, moves to its next slot, and the owner is told once.
- **An unreadable store throws; it is never "no jobs".** While an un-imported real `jobs.json` sits there, every call refuses: that file is newer than the table.
- `every` is bounded by `MIN_EVERY_MS` (30 s, the poll) and `MAX_EVERY_MS` (366 days, which also catches intervals past `Number.MAX_SAFE_INTEGER`): in `unschedulableReason`, in `CronStore.add`, and on import, where a bad job comes in disabled instead of failing the import.
