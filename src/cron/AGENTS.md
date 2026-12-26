# src/cron

Jobs are rows in `tomo.db` (`cron_jobs`). The `schedule_*` tools, `tomo cron` and the web Study all go through `CronStore` (its header covers transactions and the old `jobs.json`). The scheduler polls every 30 s and fires into `agent.handleCronMessage()`.

What the job table and the scheduler keep true through a kill, a failed write or another process at every point, and the open findings: `docs/store-invariants.md`.

- **A run is recorded before it is dispatched** (`markStarted`), so a restart can tell "was running" from "never ran". `recoverInterrupted()` settles those runs before any due-scan; a shutdown that cuts a run short settles it the same way, and so does the owner's Stop.
- **An interrupted run is never re-run automatically.** A one-shot is parked (disabled, `lastStatus: "interrupted"`) and the owner is asked; `schedule_enable` brings it back. A recurring job records `interrupted`, moves to its next slot, and the owner is told once. A run the owner's Stop ended before anything ran (`notRun`; `markStoppedBeforeRun`) is not reported: a one-shot is parked already told, a recurring job just moves to its next slot.
- **A run missed by more than its window does not fire** (`skipStaleRuns`, `staleWindowMs`; `staleAfterMs: 0` always catches up). A recurring job moves to its next slot; a one-shot is parked like an interrupted one (disabled, kept, `schedule_enable` brings it back) with a durable `skipNotice`. The owner is told once. Exempt: a one-shot waiting for the retry of a failed run (`retryCount`). A one-shot given back unrun (it waits for a busy session, or a shutdown refused it) is late from then, not from its slot (`heldAt`). A sub-session's check-back always catches up by default: it wakes a waiting task.
- **An unreadable store throws; it is never "no jobs".** While an un-imported real `jobs.json` sits there, every call refuses: that file is newer than the table.
- `every` is bounded by `MIN_EVERY_MS` (30 s, the poll) and `MAX_EVERY_MS` (366 days, which also catches intervals past `Number.MAX_SAFE_INTEGER`): in `unschedulableReason`, in `CronStore.add`, and on import, where a bad job comes in disabled instead of failing the import.
