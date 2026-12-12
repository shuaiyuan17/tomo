import { Command } from "commander";
import { computeContextStats, resolveTimeRange } from "../lcm/stats.js";
import { readSummaryBlocks, withoutHeaderForPreview } from "../lcm/summary-reader.js";
import { compactSessionChecked } from "../lcm/chain-check.js";
import { DEFAULT_PRUNE_MIN_SIZE, pruneTools } from "../lcm/prune-tools.js";
import { resolveBlockRange, summaryBudgetCheck, type BlockLevel } from "../lcm/blocks.js";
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
 * Ask the daemon to approve a rewrite of this session before touching its
 * file, and exit with LCM_DEFERRED_EXIT_CODE when it will not. The reload that
 * follows every rewrite would kill the session's background tasks (see
 * lcm/background-gate.ts for why the reload itself cannot simply wait), and
 * the daemon both checks and marks the compact pending in one step, denying
 * new background launches until the reload (agent/compact-reservations.ts).
 *
 * Fails CLOSED: a daemon that may be running but gives no answer (timeout,
 * an older version, a socket error) is a refusal. Only a provably absent
 * daemon — nothing listening, and no pid file or one naming a dead process —
 * lets the rewrite through unasked, because then there is no live session to
 * reload. An unreadable or malformed pid file counts as "may be running".
 *
 * Returns the function to call once the rewrite is over (success or not).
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

/**
 * Run a rewrite (sync, or async for the chain-checked compact); if it throws, report the end of the approved
 * rewrite before the error propagates, so the session is not left marked.
 */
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
  .action(async (opts) => {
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
  .action(async (opts) => {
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

function registerBlockLevel(level: BlockLevel, periodOpt: { flag: string; desc: string }) {
  lcmCommand
    .command(level)
    .description(`Roll up into a ${level} block (auto-resolves range + tag)`)
    .requiredOption("--session-id <id>", "SDK session ID")
    .requiredOption("--summary <text>", "Summary text")
    .option(periodOpt.flag, periodOpt.desc)
    .option("--no-daemon-check", NO_DAEMON_CHECK_HELP)
    .option("--drop-unparseable", "Discard lines that cannot be parsed instead of preserving them verbatim. Destructive and not archived — only for corruption that is jamming a session.")
    .action(async (opts) => {
      const paths = await getRuntimeDirs();
      // Option name is the part after `--`, converted to camelCase by commander.
      // (The earlier version used /<(\w+)>/ on the placeholder, which failed
      // on "YYYY-MM-DD" because \w+ doesn't cross hyphens — falling back to
      // `opts.period`, which doesn't exist, so --date was silently ignored.)
      const flagMatch = periodOpt.flag.match(/^--(\S+)/);
      const rawKey = flagMatch?.[1] ?? "";
      const periodKey = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const period: string | undefined = opts[periodKey];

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
        const budget = summaryBudgetCheck(level, opts.summary);
        console.log(JSON.stringify({
          status: "ok",
          blockTag: resolved.blockTag,
          description: resolved.description,
          eventsRemoved: result.eventsRemoved,
          eventsAfter: result.eventsAfter,
          ...(result.replaced ? { replaced: result.replaced } : {}),
          summaryTokens: budget.tokens,
          summaryBudget: budget.budget,
          ...(budget.overBudget ? {
            warning: `summary is ~${budget.tokens} tokens (budget ${budget.budget} for ${level}); ` +
              "if the period genuinely has irreducible texture this is fine, otherwise compress harder next time",
          } : {}),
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
  .action(async (opts) => {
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

    // Sort by timestamp (oldest first) so the output reads chronologically
    filtered.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const totalEvents = filtered.reduce((s, b) => s + b.eventsSummarized, 0);
    console.log(`${filtered.length} block(s), ${totalEvents.toLocaleString()} events summarized total\n`);

    for (const b of filtered) {
      const when = b.timestamp ? new Date(b.timestamp).toLocaleString("en-US", { timeZoneName: "short" }) : "?";
      const header = `[${b.tag}] ${b.eventsSummarized} events · ${when}`;
      console.log(header);
      // Strip the auto-generated prefix "[daily ... — N events summarized]\n\n" from content preview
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
  .action(async (opts) => {
    const paths = await getRuntimeDirs();
    // Does the session exist? `computeContextStats` answered this by parsing
    // and tokenising the whole JSONL — a session file's worth of work whose
    // only use here was the null check. The range resolution below re-reads
    // the file anyway.
    if (!existsSync(getSdkSessionPath(opts.sessionId, paths.sdkSessionsDir))) {
      console.error(JSON.stringify({ status: "error", error: "Session not found" }));
      process.exit(1);
    }

    const fromTime = opts.fromTime;
    const toTime = opts.toTime;

    // Find the event index range that falls within the timestamps
    const resolved = resolveTimeRange(opts.sessionId, fromTime, toTime, paths.sdkSessionsDir);
    if (!resolved) {
      console.error(JSON.stringify({ status: "error", error: `No events found in time range ${fromTime} to ${toTime}` }));
      process.exit(1);
    }

    // Archive file is keyed by SDK session id — matches store.searchArchive()
    // and the pattern used by prune-tools. Previously an optional --channel-key
    // branch wrote to `<channelKey>.jsonl`, colliding with the live transcript
    // namespace (e.g. `dm:shuai.jsonl` next to `dm_shuai.jsonl`).
    const finish = await approveRewrite(opts.sessionId, "compact", opts.daemonCheck !== false);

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
  .action(async (opts) => {
    const paths = await getRuntimeDirs();
    const store = new SessionStore(paths.sessionsDir, 20, paths.sdkSessionsDir, { cleanup: false });
    const limit = opts.limit ?? 50;
    const results: Array<{ role: string; content: string; timestamp: number; seq?: number; source?: string }> = [];

    // Search transcript if channel key provided
    if (opts.channelKey) {
      const transcriptResults = store.searchTranscript(opts.channelKey, {
        query: opts.query,
        fromSeq: opts.fromSeq,
        toSeq: opts.toSeq,
        limit,
      });
      results.push(...transcriptResults.map(r => ({ ...r, source: "transcript" })));
    }

    // Search archive if session ID provided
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
  .action(async (opts) => {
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

    if (result.pruned.length === 0) {
      console.log("Nothing to prune.");
      return;
    }

    // Group by label (tool name or "images")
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
