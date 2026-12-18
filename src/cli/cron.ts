import { Command } from "commander";
import { CronStore } from "../cron/store.js";
import { parseCreatableSchedule, parseStaleAfter, staleWindowMs, unschedulableReason } from "../cron/schedule.js";
import { formatDuration, formatSchedule, formatRelative } from "../cron/format.js";
import { cronAddRefusal, withCronStore } from "./cron-errors.js";

const store = new CronStore();

export const cronCommand = new Command("cron")
  .description("Manage scheduled tasks");

cronCommand
  .command("add")
  .description("Add a scheduled task")
  .requiredOption("--name <name>", "Job name")
  .requiredOption("--schedule <schedule>", 'Schedule: "in 20m", "every 1h", "0 9 * * *"')
  .requiredOption("--message <message>", "Message to send when triggered")
  .requiredOption("--session <key>", "Session key to deliver to (see 'Session key' in the agent system prompt)")
  .option("--once", "Delete after successful run (default: true for one-time 'at' schedules, false for recurring)")
  .option("--stale-after <duration>",
    'How late a missed run may still fire, e.g. "30m", "6h"; a run missed by more is skipped and the owner is told (a one-shot is left disabled). "0" = always catch up. Default: half the period, at most 12h, for daily-or-shorter jobs; longer periods always catch up; 2h for one-shots (at least 1m), except a sub-session\'s own, which always catch up')
  .action((opts) => withCronStore(() => {
    let staleAfterMs: number | undefined;
    if (opts.staleAfter !== undefined) {
      const parsedStale = parseStaleAfter(opts.staleAfter);
      if (parsedStale === null) {
        console.error(`Invalid --stale-after "${opts.staleAfter}": use a duration like 30m, 6h, 2d, or 0.`);
        process.exit(1);
      }
      staleAfterMs = parsedStale;
    }
    // Same refusal the MCP tool makes, through the same function. A schedule
    // with no future occurrence would be stored enabled with `nextRunAt: null`
    // and never fire, and "Next run: never" under a "Created job" line is not
    // a no. An expression croner cannot parse at all is one line here too —
    // it used to come out as a raw croner stack trace at whoever typed it.
    const parsed = parseCreatableSchedule(opts.schedule);
    if (parsed.kind !== "ok") {
      console.error(cronAddRefusal(opts.schedule, parsed));
      process.exit(1);
    }
    const schedule = parsed.schedule;
    // Pass opts.once through as-is (undefined when not provided). The store
    // defaults deleteAfterRun=true for "at" schedules, false otherwise — so
    // one-time schedules ("in 20m", "2026-05-01", etc.) auto-clean after firing.
    const job = store.add({
      name: opts.name,
      schedule,
      message: opts.message,
      sessionKey: opts.session,
      deleteAfterRun: opts.once,
      ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
    });
    console.log(`Created job ${job.id}: "${job.name}"`);
    console.log(`  Schedule: ${formatSchedule(job.schedule)}`);
    console.log(`  Session:  ${job.sessionKey}`);
    console.log(`  Type:     ${job.deleteAfterRun ? "one-shot (auto-deletes after run)" : "recurring"}`);
    console.log(`  Next run: ${job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : "never"}`);
  }));

cronCommand
  .command("list")
  .description("List all scheduled tasks")
  .action(() => withCronStore(() => {
    const jobs = store.list();
    if (jobs.length === 0) {
      console.log("No scheduled tasks.");
      return;
    }
    for (const job of jobs) {
      const status = job.enabled ? "enabled" : "disabled";
      const lifecycle = job.deleteAfterRun ? "once" : "recurring";
      const next = job.nextRunAt
        ? `${new Date(job.nextRunAt).toLocaleString()} (${formatRelative(job.nextRunAt)})`
        : "—";
      const last = job.lastRunAt
        ? `${new Date(job.lastRunAt).toLocaleString()} (${job.lastStatus})`
        : "never";
      console.log(`[${job.id}] ${job.name} (${status}, ${lifecycle})`);
      console.log(`  Schedule: ${formatSchedule(job.schedule)}`);
      console.log(`  Message:  ${job.message}`);
      console.log(`  Session:  ${job.sessionKey}`);
      console.log(`  Next run: ${next}`);
      console.log(`  Last run: ${last}`);
      const window = staleWindowMs(job);
      const source = job.staleAfterMs === undefined ? "default" : "set";
      console.log(`  Catch-up:  ${window === 0 ? "always (never skipped)" : `skip if more than ${formatDuration(window)} late`} (${source})`);
      if (job.lastSkippedAt) console.log(`  Last skipped (missed by too much): ${new Date(job.lastSkippedAt).toLocaleString()}`);
      console.log();
    }
  }));

cronCommand
  .command("remove <id>")
  .description("Remove a scheduled task")
  .action((id) => withCronStore(() => {
    if (store.remove(id)) {
      console.log(`Removed job ${id}`);
    } else {
      console.error(`Job ${id} not found`);
      process.exit(1);
    }
  }));

cronCommand
  .command("enable <id>")
  .description("Re-enable a disabled task (recomputes next run)")
  .action((id) => withCronStore(() => {
    const job = store.setEnabled(id, true);
    if (!job) {
      console.error(`Job ${id} not found`);
      process.exit(1);
    }
    if (job === "unschedulable") {
      // Enabling would leave `enabled: true, nextRunAt: null` — a job this
      // command would report as enabled and the scan would never pick up.
      const existing = store.get(id)!;
      console.error(
        `Cannot enable job ${id}: ${unschedulableReason(existing.schedule, Date.now())}, ` +
        "so it could never fire. Remove it, or recreate it with a schedule that still has a future run.",
      );
      process.exit(1);
    }
    const next = job.nextRunAt ? formatRelative(job.nextRunAt) : "never";
    console.log(`Enabled job ${job.id}: "${job.name}" — next run ${next}`);
  }));

cronCommand
  .command("edit <id>")
  .description("Change settings of an existing task")
  .option("--stale-after <duration>", 'How late a missed run may still fire ("30m", "6h"), "0" = always catch up, "default" = back to the default')
  .action((id, opts: { staleAfter?: string }) => withCronStore(() => {
    if (opts.staleAfter === undefined) {
      console.error("Nothing to change. Use --stale-after <duration|0|default>.");
      process.exit(1);
    }
    const ms = opts.staleAfter.trim() === "default" ? null : parseStaleAfter(opts.staleAfter);
    if (ms === null && opts.staleAfter.trim() !== "default") {
      console.error(`Invalid --stale-after "${opts.staleAfter}": use a duration like 30m, 6h, 2d, 0, or default.`);
      process.exit(1);
    }
    const job = store.setStaleAfter(id, ms);
    if (!job) {
      console.error(`Job ${id} not found`);
      process.exit(1);
    }
    const window = staleWindowMs(job);
    console.log(`Updated job ${job.id}: "${job.name}" — ${window === 0 ? "always catches up" : `skipped if more than ${formatDuration(window)} late`}`);
  }));

cronCommand
  .command("disable <id>")
  .description("Disable a task without deleting it")
  .action((id) => withCronStore(() => {
    // Disabling never refuses — the sentinel is only reachable when enabling.
    const job = store.setEnabled(id, false);
    if (!job || job === "unschedulable") {
      console.error(`Job ${id} not found`);
      process.exit(1);
    }
    console.log(`Disabled job ${job.id}: "${job.name}"`);
  }));

cronCommand
  .command("run <id>")
  .description("Preview what a job would send (does not run it)")
  .action((id) => withCronStore(() => {
    const job = store.get(id);
    if (!job) {
      console.error(`Job ${id} not found`);
      process.exit(1);
    }
    console.log(`Would trigger: [${job.id}] ${job.name}`);
    console.log(`  Type:    ${job.deleteAfterRun ? "one-shot (auto-deletes after run)" : "recurring"}`);
    console.log(`  Message: ${job.message}`);
    console.log("(Use 'tomo start' to run jobs — this just previews)");
  }));
