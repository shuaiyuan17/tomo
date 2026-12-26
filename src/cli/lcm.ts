import { Command } from "commander";
import { computeContextStats, resolveTimeRange } from "../lcm/stats.js";
import { readSummaryBlocks, withoutHeaderForPreview } from "../lcm/summary-reader.js";
import { compactSessionChecked } from "../lcm/chain-check.js";
import { DEFAULT_PRUNE_MIN_SIZE, pruneTools } from "../lcm/prune-tools.js";
import { DRAIN_INCOMPLETE_NOTE, drainIncompleteReport } from "../lcm/transcript-io.js";
import { resolveBlockRange, summaryBudgetCheck, summaryBudgetReport, type BlockLevel } from "../lcm/blocks.js";
import { SessionStore, getSdkSessionPath } from "../sessions/store.js";
import { compactionArchivePath } from "../sessions/transcript-names.js";
import { existsSync } from "node:fs";
import { compactRefusal, daemonUnreachableRefusal } from "../lcm/background-gate.js";
import { reserveCompact } from "../watch/background-query.js";
import { wholeNumber } from "./whole-number.js";

async function getRuntimeDirs(): Promise<{ sessionsDir: string; sdkSessionsDir: string; workspaceDir: string }> {
  const { config } = await import("../config.js");
  return {
    sessionsDir: config.sessionsDir,
    sdkSessionsDir: config.sdkSessionsDir,
    workspaceDir: config.workspaceDir,
  };
}

/** Exit code for "deferred, retry later" (EX_TEMPFAIL): distinct from a failed rewrite. */
export const LCM_DEFERRED_EXIT_CODE = 75;

/**
 * The reload after a rewrite would kill the session's background tasks, so the
 * daemon must approve and mark the compact pending in one step; otherwise
 * exits with LCM_DEFERRED_EXIT_CODE. Fails closed: a daemon that may be
 * running but does not answer is a refusal. Only a provably absent daemon
 * lets it through unasked. Returns what to call once the rewrite is over.
 */
async function approveRewrite(sessionId: string, what: string, daemonCheck: boolean): Promise<() => Promise<void>> {
  const proceed = async () => {};
  if (!daemonCheck) return proceed;
  const { defaultRuntimePaths } = await import("../runtime-paths.js");
  const { daemonMayBeRunning } = await import("./pidfile.js");
  const answer = await reserveCompact(defaultRuntimePaths.watchSocketPath, sessionId, {
    daemonAlive: () => daemonMayBeRunning(defaultRuntimePaths.pidFile),
  });
  switch (answer.status) {
    case "approved":
      return async () => {
        if (!(await answer.finish())) {
          console.error(JSON.stringify({
            status: "warning",
            warning: "The daemon did not acknowledge the end of the rewrite; background launches on this session stay blocked until its safety timeout or the reload.",
          }));
        }
      };
    case "no-daemon":
      return proceed;
    case "refused":
      console.error(JSON.stringify(compactRefusal(answer.reservation, what)));
      return process.exit(LCM_DEFERRED_EXIT_CODE);
    case "unconfirmed":
      console.error(JSON.stringify(daemonUnreachableRefusal(answer.detail, what)));
      return process.exit(LCM_DEFERRED_EXIT_CODE);
  }
}

/** On a throw the approval is still ended, so the session is not left marked. */
async function runThenFinish<T>(finish: () => Promise<void>, rewrite: () => T | Promise<T>): Promise<T> {
  try {
    return await rewrite();
  } catch (err) {
    await finish();
    throw err;
  }
}

const NO_DAEMON_CHECK_HELP =
  "Skip asking the daemon whether the session has background tasks. Only when you are sure no daemon is running.";

export const lcmCommand = new Command("lcm")
  .description("Context management tools");

lcmCommand
  .command("session-id")
  .description("Get the active SDK session ID for a channel")
  .requiredOption("--channel-key <key>", "Session key (e.g. dm:<name> or telegram:<chatId>)")
  .action(async (opts: { channelKey: string }) => {
    const paths = await getRuntimeDirs();
    const store = new SessionStore(paths.sessionsDir, 20, paths.sdkSessionsDir, { cleanup: false });
    const sid = store.getSdkSessionId(opts.channelKey);
    if (sid) {
      console.log(sid);
    } else {
      console.error("No active session for:", opts.channelKey);
      process.exit(1);
    }
  });

lcmCommand
  .command("stats")
  .description("Show context breakdown by section")
  .requiredOption("--session-id <id>", "SDK session ID")
  .option("--json", "Output raw JSON")
  .action(async (opts: { sessionId: string; json?: boolean }) => {
    const paths = await getRuntimeDirs();
    const result = computeContextStats(opts.sessionId, paths.sdkSessionsDir);
    if (!result) {
      console.error("Session not found:", opts.sessionId);
      process.exit(1);
    }

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(`Total: ${result.totalMessages} messages, ~${Math.round(result.totalTokens / 1000)}K tokens`);
    console.log(`Times shown in local timezone (${tzAbbrev()}).\n`);
    console.log("Sections:");
    for (const s of result.sections) {
      const tools = s.toolsUsed.length > 0 ? ` [${s.toolsUsed.join(", ")}]` : "";
      console.log(
        `  #${s.id} | ${s.type.padEnd(12)} | msgs ${s.fromIdx}-${s.toIdx} (${s.messageCount}) | ~${Math.round(s.tokens / 1000)}K tokens | ${formatLocal(s.earliestAt)} → ${formatLocal(s.latestAt)}${tools}`
      );
    }
  });

function formatLocal(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function tzAbbrev(): string {
  const parts = new Date().toLocaleTimeString("en-US", { timeZoneName: "short" }).split(" ");
  return parts[parts.length - 1] || "local";
}

/** A rollup command's options as commander hands them over; its period option is named by the level (`--date`, `--week`, …). */
interface RollupOptions {
  sessionId: string; summary: string; daemonCheck: boolean; dropUnparseable?: boolean;
  [period: string]: string | boolean | undefined;
}

function registerBlockLevel(level: BlockLevel, periodOpt: { flag: string; desc: string }) {
  lcmCommand
    .command(level)
    .description(`Roll up into a ${level} block (auto-resolves range + tag)`)
    .requiredOption("--session-id <id>", "SDK session ID")
    .requiredOption("--summary <text>", "Summary text")
    .option(periodOpt.flag, periodOpt.desc)
    .option("--no-daemon-check", NO_DAEMON_CHECK_HELP)
    .option("--drop-unparseable", "Discard lines that cannot be parsed instead of preserving them verbatim. Destructive and not archived — only for corruption that is jamming a session.")
    .action(async (opts: RollupOptions) => {
      const paths = await getRuntimeDirs();
      // The option's name is the part after `--`, camelCased by commander. (Not
      // the `<placeholder>`: "YYYY-MM-DD" has hyphens.)
      const flagMatch = periodOpt.flag.match(/^--(\S+)/);
      const rawKey = flagMatch?.[1] ?? "";
      const periodKey = rawKey.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      const given = opts[periodKey];
      const period = typeof given === "string" ? given : undefined;

      const resolved = resolveBlockRange(opts.sessionId, level, period, paths.sdkSessionsDir);
      if (!resolved) {
        console.error(JSON.stringify({
          status: "error",
          error: `No events found for ${level} ${period ?? "(auto)"}`,
        }));
        process.exit(1);
      }

      const finish = await approveRewrite(opts.sessionId, `${level} rollup`, opts.daemonCheck !== false);

      const transcriptPath = compactionArchivePath(paths.sessionsDir, opts.sessionId);
      const result = await runThenFinish(finish, () => compactSessionChecked({
        sdkSessionId: opts.sessionId,
        sdkSessionsDir: paths.sdkSessionsDir,
        fromIdx: resolved.fromIdx,
        toIdx: resolved.toIdx,
        expectedFirstUuid: resolved.firstUuid,
        expectedLastUuid: resolved.lastUuid,
        summary: opts.summary,
        transcriptPath,
        blockTag: resolved.blockTag,
        dropUnparseable: opts.dropUnparseable === true,
      }, { workspaceDir: paths.workspaceDir }));
      await finish();

      if (result.success) {
        console.log(JSON.stringify({
          status: "ok",
          blockTag: resolved.blockTag,
          description: resolved.description,
          eventsRemoved: result.eventsRemoved,
          eventsAfter: result.eventsAfter,
          ...(result.replaced ? { replaced: result.replaced } : {}),
          ...summaryBudgetReport(level, summaryBudgetCheck(level, opts.summary)),
          ...drainIncompleteReport(result),
        }));
      } else {
        console.error(JSON.stringify({ status: "error", error: result.error }));
        process.exit(1);
      }
    });
}

registerBlockLevel("daily", {
  flag: "--date <YYYY-MM-DD>",
  desc: "Date to compact (defaults to today, local tz)",
});
registerBlockLevel("weekly", {
  flag: "--week <YYYY-Www>",
  desc: "ISO week to roll up (defaults to last completed week)",
});
registerBlockLevel("monthly", {
  flag: "--month <YYYY-MM>",
  desc: "Month to roll up (defaults to last completed month)",
});
registerBlockLevel("yearly", {
  flag: "--year <YYYY>",
  desc: "Year to roll up (defaults to last completed year)",
});

lcmCommand
  .command("blocks")
  .description("List all summary blocks in a session (daily/weekly/monthly/yearly + legacy)")
  .requiredOption("--session-id <id>", "SDK session ID")
  .option("--level <level>", "Filter by level (daily|weekly|monthly|yearly|legacy)")
  .option("--full", "Show full summary content instead of a preview")
  .option("--preview <chars>", "Preview length in chars (default 160)", wholeNumber, 160)
  .action(async (opts: { sessionId: string; level?: string; full?: boolean; preview: number }) => {
    const paths = await getRuntimeDirs();
    const sessionPath = getSdkSessionPath(opts.sessionId, paths.sdkSessionsDir);
    if (!existsSync(sessionPath)) {
      console.error(`Session file not found: ${sessionPath}`);
      process.exit(1);
    }
    const blocks = readSummaryBlocks(opts.sessionId, paths.sdkSessionsDir);
    const filtered = opts.level ? blocks.filter((b) => b.level === opts.level) : blocks;
    if (filtered.length === 0) {
      console.log(`No summary blocks found${opts.level ? ` for level=${opts.level}` : ""}.`);
      return;
    }

    filtered.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const totalEvents = filtered.reduce((s, b) => s + b.eventsSummarized, 0);
    console.log(`${filtered.length} block(s), ${totalEvents.toLocaleString()} events summarized total\n`);

    for (const b of filtered) {
      const when = b.timestamp ? new Date(b.timestamp).toLocaleString("en-US", { timeZoneName: "short" }) : "?";
      const header = `[${b.tag}] ${b.eventsSummarized} events · ${when}`;
      console.log(header);
      const body = withoutHeaderForPreview(b.content);
      if (opts.full) {
        console.log("  " + body.replace(/\n/g, "\n  "));
      } else {
        const preview = body.slice(0, opts.preview).replace(/\n/g, " ");
        const ellipsis = body.length > opts.preview ? " …" : "";
        console.log(`  ${preview}${ellipsis}`);
      }
      console.log();
    }
  });

lcmCommand
  .command("compact")
  .description("Compact a range of events by time range, replacing with a summary")
  .requiredOption("--session-id <id>", "SDK session ID")
  .requiredOption("--from-time <iso>", "Start timestamp (ISO 8601, e.g. 2026-03-28T16:29)")
  .requiredOption("--to-time <iso>", "End timestamp (ISO 8601, e.g. 2026-03-28T19:09)")
  .requiredOption("--summary <text>", "Summary text to replace the range")
  .option("--block-tag <tag>", 'Optional block tag (e.g. "monthly 2026-04") so the resulting summary joins the rollup hierarchy')
  .option("--no-daemon-check", NO_DAEMON_CHECK_HELP)
  .option("--drop-unparseable", "Discard lines that cannot be parsed instead of preserving them verbatim. Destructive and not archived — only for corruption that is jamming a session.")
  .action(async (opts: { sessionId: string; fromTime: string; toTime: string; summary: string; blockTag?: string; daemonCheck: boolean; dropUnparseable?: boolean }) => {
    const paths = await getRuntimeDirs();
    // An existence check only: parsing the session here would be wasted, as
    // the range resolution below reads the file anyway.
    if (!existsSync(getSdkSessionPath(opts.sessionId, paths.sdkSessionsDir))) {
      console.error(JSON.stringify({ status: "error", error: "Session not found" }));
      process.exit(1);
    }

    const fromTime = opts.fromTime;
    const toTime = opts.toTime;

    const resolved = resolveTimeRange(opts.sessionId, fromTime, toTime, paths.sdkSessionsDir);
    if (!resolved) {
      console.error(JSON.stringify({ status: "error", error: `No events found in time range ${fromTime} to ${toTime}` }));
      process.exit(1);
    }

    const finish = await approveRewrite(opts.sessionId, "compact", opts.daemonCheck !== false);

    // Keyed by SDK session id, as store.searchArchive() and prune-tools expect;
    // a channel-key name would collide with the live transcripts' namespace.
    const transcriptPath = compactionArchivePath(paths.sessionsDir, opts.sessionId);

    const result = await runThenFinish(finish, () => compactSessionChecked({
      sdkSessionId: opts.sessionId,
      sdkSessionsDir: paths.sdkSessionsDir,
      fromIdx: resolved.fromIdx,
      toIdx: resolved.toIdx,
      expectedFirstUuid: resolved.firstUuid,
      expectedLastUuid: resolved.lastUuid,
      summary: opts.summary,
      transcriptPath,
      ...(opts.blockTag ? { blockTag: opts.blockTag } : {}),
      dropUnparseable: opts.dropUnparseable === true,
    }, { workspaceDir: paths.workspaceDir }));
    await finish();

    if (result.success) {
      console.log(JSON.stringify({
        status: "ok",
        eventsRemoved: result.eventsRemoved,
        eventsAfter: result.eventsAfter,
        timeRange: { from: fromTime, to: toTime },
        ...(opts.blockTag ? { blockTag: opts.blockTag } : {}),
        ...(result.replaced ? { replaced: result.replaced } : {}),
        ...drainIncompleteReport(result),
      }));
    } else {
      console.error(JSON.stringify({ status: "error", error: result.error }));
      process.exit(1);
    }
  });

lcmCommand
  .command("search")
  .description("Search the transcript and archive for messages matching a query")
  .option("--channel-key <key>", "Session key (e.g. dm:<name> or telegram:<chatId>)")
  .option("--session-id <id>", "SDK session ID (searches archive too)")
  .option("--query <text>", "Text to search for")
  .option("--from-seq <n>", "Start seq number", wholeNumber)
  .option("--to-seq <n>", "End seq number", wholeNumber)
  .option("--limit <n>", "Max results", wholeNumber)
  .option("--json", "Output raw JSON")
  .action(async (opts: { channelKey?: string; sessionId?: string; query?: string; fromSeq?: number; toSeq?: number; limit?: number; json?: boolean }) => {
    const paths = await getRuntimeDirs();
    const store = new SessionStore(paths.sessionsDir, 20, paths.sdkSessionsDir, { cleanup: false });
    const limit = opts.limit ?? 50;
    const results: Array<{ role: string; content: string; timestamp: number; seq?: number; source?: string }> = [];

    if (opts.channelKey) {
      const transcriptResults = store.searchTranscript(opts.channelKey, {
        query: opts.query,
        fromSeq: opts.fromSeq,
        toSeq: opts.toSeq,
        limit,
      });
      results.push(...transcriptResults.map(r => ({ ...r, source: "transcript" })));
    }

    if (opts.sessionId) {
      const remaining = limit - results.length;
      if (remaining > 0) {
        const archiveResults = store.searchArchive(opts.sessionId, {
          query: opts.query,
          limit: remaining,
        });
        results.push(...archiveResults.map(r => ({ ...r, source: "archive" })));
      }
    }

    if (!opts.channelKey && !opts.sessionId) {
      console.error("Provide --channel-key and/or --session-id");
      process.exit(1);
    }

    if (opts.json) {
      console.log(JSON.stringify(results, null, 2));
      return;
    }

    if (results.length === 0) {
      console.log("No results found.");
      return;
    }

    for (const msg of results) {
      const time = new Date(msg.timestamp).toISOString().slice(0, 16);
      const seq = msg.seq != null ? `#${msg.seq}` : "";
      const src = msg.source === "archive" ? "[archive]" : "";
      const preview = msg.content.slice(0, 120).replace(/\n/g, " ");
      console.log(`  ${seq.padEnd(6)} ${time} [${msg.role}] ${src} ${preview}`);
    }
    console.log(`\n${results.length} result(s)`);
  });

lcmCommand
  .command("prune-tools")
  .description("Prune bulky tool results and base64 images from a session")
  .requiredOption("--session-id <id>", "SDK session ID")
  .option("--min-size <chars>", `Only prune entries of at least N chars (default ${DEFAULT_PRUNE_MIN_SIZE})`, wholeNumber)
  .option("--tools <names>", "Comma-separated tool names to prune (e.g. Read,Bash,WebSearch)")
  .option("--no-images", "Skip pruning base64 images")
  .option("--dry-run", "Preview what would be pruned without modifying")
  .option("--channel-key <key>", "Archive the originals to this session's archive file (only the flag's presence matters; the value is not used)")
  .option("--no-daemon-check", NO_DAEMON_CHECK_HELP)
  .option("--drop-unparseable", "Discard lines that cannot be parsed instead of preserving them verbatim. Destructive and not archived — only for corruption that is jamming a session.")
  .action(async (opts: { sessionId: string; minSize?: number; tools?: string; images: boolean; dryRun?: boolean; channelKey?: string; daemonCheck: boolean; dropUnparseable?: boolean }) => {
    const paths = await getRuntimeDirs();
    // A dry run rewrites nothing and leaves no reload behind.
    const finish = opts.dryRun ? async () => {} : await approveRewrite(opts.sessionId, "prune", opts.daemonCheck !== false);

    const result = await runThenFinish(finish, () => pruneTools({
      sdkSessionId: opts.sessionId,
      sdkSessionsDir: paths.sdkSessionsDir,
      minSize: opts.minSize,
      tools: opts.tools ? opts.tools.split(",") : undefined,
      includeImages: opts.images !== false,
      dryRun: opts.dryRun,
      archivePath: opts.channelKey
        ? compactionArchivePath(paths.sessionsDir, opts.sessionId)
        : undefined,
      dropUnparseable: opts.dropUnparseable === true,
    }));
    await finish();

    if (!result.success) {
      console.error(result.error);
      process.exit(1);
    }

    if (result.drainIncomplete) console.error(DRAIN_INCOMPLETE_NOTE);
    if (result.pruned.length === 0) {
      console.log("Nothing to prune.");
      return;
    }

    const byLabel = new Map<string, { count: number; chars: number }>();
    for (const p of result.pruned) {
      const label = p.category === "image" ? "images" : (p.tool ?? "unknown");
      const entry = byLabel.get(label) ?? { count: 0, chars: 0 };
      entry.count++;
      entry.chars += p.originalSize;
      byLabel.set(label, entry);
    }

    const label = opts.dryRun ? "Would prune" : "Pruned";
    const afterChars = result.pruned.length * 40; // rough stub size
    console.log(`${label} ${result.pruned.length} entries (${result.totalCharsRemoved.toLocaleString()} chars → ~${afterChars.toLocaleString()} chars)\n`);
    for (const [name, { count, chars }] of byLabel) {
      console.log(`  ${name.padEnd(12)} x${count}  — ${chars.toLocaleString()} chars removed`);
    }
  });
