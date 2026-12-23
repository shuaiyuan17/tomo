import { Command } from "commander";
import { SessionStore } from "../sessions/store.js";
import { config } from "../config.js";
import { daemonMayBeRunning } from "./pidfile.js";
import { wholeNumber } from "./whole-number.js";
import {
  archiveImageStripStatePath,
  ARCHIVE_IMAGE_STRIP_DAYS_DEFAULT,
  formatStripReport,
  runArchiveImageStrip,
} from "../sessions/archive-image-strip.js";

export const sessionsCommand = new Command("sessions")
  .description("Manage chat sessions");

sessionsCommand
  .command("list")
  .description("List all sessions")
  .action(() => {
    const store = new SessionStore(config.sessionsDir, 0, config.sdkSessionsDir, { cleanup: false });
    const entries = store.listAllSessions();

    if (entries.length === 0) {
      console.log("No sessions.");
      return;
    }

    const active = entries.filter((e) => e.unlinkedAt === null);
    const unlinked = entries.filter((e) => e.unlinkedAt !== null);

    if (active.length > 0) {
      console.log("Active sessions:\n");
      for (const e of active) {
        const age = formatAge(Date.now() - e.createdAt);
        const lastActive = formatAge(Date.now() - e.lastActiveAt);
        console.log(`  ${e.channelKey}`);
        console.log(`    Session:  ${e.sdkSessionId || "(metadata only — no SDK session yet)"}`);
        console.log(`    Created:  ${age} ago`);
        console.log(`    Last use: ${lastActive} ago`);
        if (e.stats) {
          const s = e.stats;
          const pct = s.contextMax > 0 ? Math.round((s.contextUsed / s.contextMax) * 100) : 0;
          console.log(`    Queries:  ${s.totalQueries}`);
          console.log(`    Cost:     $${s.totalCostUsd.toFixed(4)}`);
          console.log(`    Tokens:   ${s.totalInputTokens} in / ${s.totalOutputTokens} out`);
          console.log(`    Context:  ${s.contextUsed}/${s.contextMax} (${pct}%)`);
          if (s.contextBreakdown?.length) {
            console.log(`    Breakdown:`);
            for (const c of s.contextBreakdown) {
              const catPct = s.contextMax > 0 ? Math.round((c.tokens / s.contextMax) * 100) : 0;
              console.log(`      ${c.name}: ${c.tokens.toLocaleString()} (${catPct}%)`);
            }
          }
        }
        console.log();
      }
    }

    if (unlinked.length > 0) {
      console.log("Unlinked sessions (pending deletion):\n");
      for (const e of unlinked) {
        const expiresIn = e.expiresAt ? formatAge(e.expiresAt - Date.now()) : "?";
        console.log(`  ${e.channelKey} (was)`);
        console.log(`    Session:  ${e.sdkSessionId}`);
        console.log(`    Expires:  in ${expiresIn}`);
        console.log();
      }
    }
  });

sessionsCommand
  .command("clear [key]")
  .description("Unlink a session (or all sessions)")
  .action((key: string | undefined) => {
    // A live session stores its id again after its next turn (the link is
    // owed), so a clear made while Tomo runs is undone. `/new` in the chat
    // retires the conversation in the daemon itself.
    if (daemonMayBeRunning()) {
      console.error("Tomo is running, and a session it holds open would store its link again. Send /new in that chat instead, or stop Tomo first.");
      process.exit(1);
    }
    const store = new SessionStore(config.sessionsDir, 0, config.sdkSessionsDir);

    if (key) {
      // getEntry (not getSdkSessionId) so metadata-only stubs are clearable too
      const entry = store.getEntry(key);
      if (!entry) {
        console.error(`No active session for "${key}"`);
        process.exit(1);
      }
      store.clearSdkSessionId(key);
      console.log(entry.sdkSessionId
        ? `Unlinked session for "${key}" (will be deleted in 30 days)`
        : `Removed metadata-only entry for "${key}"`);
    } else {
      const entries = store.listActiveEntries();
      if (entries.length === 0) {
        console.log("No active sessions.");
        return;
      }
      for (const e of entries) {
        store.clearSdkSessionId(e.channelKey);
      }
      console.log(`Cleared ${entries.length} session(s) (linked sessions will be deleted in 30 days)`);
    }
  });

sessionsCommand
  .command("strip-images")
  .description("Blank the base64 image bytes in old compaction archives (_archive_<sdkSessionId>.jsonl). Text is untouched; linked sessions are skipped.")
  .option("--dry-run", "Report what would be saved; change nothing")
  .option("--days <n>", "Only archives not written for this many days (default: lcm.archiveImageStripDays, or 14)", wholeNumber)
  .option("--json", "Print the full report as JSON")
  .action(async (opts: { dryRun?: boolean; days?: number; json?: boolean }) => {
    const configured = config.lcm.archiveImageStripDays;
    const days = opts.days !== undefined ? opts.days
      : configured > 0 ? configured : ARCHIVE_IMAGE_STRIP_DAYS_DEFAULT;
    if (!Number.isInteger(days) || days < 1) {
      console.error("--days must be a positive integer");
      process.exit(1);
    }
    // Only the daemon knows which SDK sessions it holds live (a session
    // cleared from another process keeps running until it is reaped), so a
    // real run from here waits until Tomo is stopped. It runs daily inside
    // the daemon anyway. A dry run reads only.
    if (!opts.dryRun && daemonMayBeRunning()) {
      console.error("Tomo is running, and it strips old archives itself once a day (lcm.archiveImageStripDays). Use --dry-run to see what it would save, or stop Tomo first to run it now.");
      process.exit(1);
    }
    // Read-only: a writable store cleans up expired sessions on construction,
    // and this command changes nothing but archive image bytes.
    const store = new SessionStore(config.sessionsDir, 0, config.sdkSessionsDir, { readOnly: true });
    const report = await runArchiveImageStrip(store, {
      sessionsDir: config.sessionsDir,
      olderThanDays: days,
      statePath: archiveImageStripStatePath(config.tomoHome),
      dryRun: opts.dryRun === true,
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Archives older than ${days} day(s): ${formatStripReport(report)}`);
      for (const e of report.errors) console.error(`  ${e.file}: ${e.error}`);
    }
    if (report.errors.length > 0) process.exitCode = 1;
  });

function formatAge(ms: number): string {
  if (ms < 0) return "0s";
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
  const mins = Math.floor((ms % 3_600_000) / 60_000);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}
