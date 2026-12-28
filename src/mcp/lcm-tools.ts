import { defineTool, textResult } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import { z } from "zod";
import { compactSessionChecked } from "../lcm/chain-check.js";
import { compactionArchivePath } from "../sessions/transcript-names.js";
import type { CompactResult } from "../lcm/compact.js";
import { BLOCK_PERIOD_HINTS, resolveBlockRange, summaryBudgetCheck, summaryBudgetReport, type BlockLevel } from "../lcm/blocks.js";
import { DEFAULT_PRUNE_MIN_SIZE, pruneTools, type PruneToolsResult } from "../lcm/prune-tools.js";
import { drainIncompleteReport } from "../lcm/transcript-io.js";
import { log } from "../logger.js";
import { compactRefusal, type CompactReservation, type UntriggeredRewrite } from "../lcm/background-gate.js";

export interface LcmToolDeps {
  /** The caller's SDK session id, resolved at call time (it changes on reset). */
  sdkSessionIdFor: () => string | undefined;
  sdkSessionsDir: string;
  /** The workspace the SDK resolves this session's transcript under (for the post-rewrite chain check). */
  workspaceDir: string;
  sessionsDir: string;
  sessionKey: string;
  /** Refused while background work runs: the reload would kill it. */
  reserveCompact: (sdkSessionId: string) => CompactReservation;
  /** The approved rewrite is over, whatever its outcome; `untriggered` when it published without its trigger. */
  finishCompact: (reservation: CompactReservation, untriggered?: UntriggeredRewrite) => void;
  /** A daily block was written for this local day (memory/missed-pass.ts). */
  dailyRolledUp: (day: string) => void;
}

/** A published rewrite whose trigger append failed: `finishCompact` gets the session reloaded without it. */
function untriggered(result: { success: boolean; triggerMissing?: true } | undefined, sdkSessionId: string, kind: UntriggeredRewrite["kind"]): UntriggeredRewrite | undefined {
  return result?.success && result.triggerMissing ? { sdkSessionId, kind } : undefined;
}

/**
 * `tomo lcm <level>` and `prune-tools` as always-loaded tools on the caller's
 * own session. They need no shell, which a barred turn may lack, and leave
 * the same trigger file as the CLI.
 */
export function buildLcmTools(deps: LcmToolDeps): RuntimeTool[] {
  const fail = (error: string) => textResult(JSON.stringify({ status: "error", error }), true);
  const deferred = (reservation: Extract<CompactReservation, { ok: false }>, what: string) => {
    const refusal = compactRefusal(reservation, what);
    log.info({ key: deps.sessionKey, what, reason: refusal.reason }, "lcm tool: deferred while background work runs");
    return textResult(JSON.stringify({ ...refusal, note: "Reply NO_REPLY to finish the housekeeping turn." }));
  };

  return [
    defineTool(
      "lcm_rollup",
      [
        "Roll a period of this session's history up into one summary block (same as `tomo lcm <level>`).",
        "",
        "Use it when an lcm-rollup or context nudge asks for a rollup:",
        "the period's events are replaced by your summary, the originals are archived, and the live session reloads after this turn.",
        "",
        "Pass the level and period named in the nudge, and your summary.",
        "One rollup per turn — running two back-to-back can orphan the chain.",
        "Refuses (status \"deferred\", nothing changed) while this session has background tasks running: the reload would kill them. Retry once they finish.",
      ].join("\n"),
      {
        level: z.enum(["daily", "weekly", "monthly", "yearly"]).describe("Which block level to roll up."),
        period: z.string().optional().describe(
          "The period to roll up: daily YYYY-MM-DD, weekly YYYY-Www, monthly YYYY-MM, yearly YYYY. Omit for the default period of that level.",
        ),
        summary: z.string().min(1).describe("The summary block text — note-to-self, dated facts, decisions and quotes over abstraction."),
      },
      async (args) => {
        const level = args.level as BlockLevel;
        const sdkSessionId = deps.sdkSessionIdFor();
        if (!sdkSessionId) return fail("This session has no SDK session id yet; nothing to roll up.");

        // Before the range is even resolved: nothing may be rewritten while a
        // background task is running, because the reload would kill it.
        const reservation = deps.reserveCompact(sdkSessionId);
        if (!reservation.ok) return deferred(reservation, `${level} rollup`);

        let result: CompactResult | undefined;
        let resolved: ReturnType<typeof resolveBlockRange>;
        try {
          resolved = resolveBlockRange(sdkSessionId, level, args.period, deps.sdkSessionsDir);
          if (!resolved) {
            return fail(`No events found for ${level} ${args.period ?? "(default period)"}. Period format: ${BLOCK_PERIOD_HINTS[level]}.`);
          }
          result = await compactSessionChecked({
            sdkSessionId,
            sdkSessionsDir: deps.sdkSessionsDir,
            fromIdx: resolved.fromIdx,
            toIdx: resolved.toIdx,
            expectedFirstUuid: resolved.firstUuid,
            expectedLastUuid: resolved.lastUuid,
            summary: args.summary,
            transcriptPath: compactionArchivePath(deps.sessionsDir, sdkSessionId),
            blockTag: resolved.blockTag,
            dropUnparseable: false,
          }, { workspaceDir: deps.workspaceDir });
        } finally {
          // Every exit (refused range, failed or successful rewrite, throw)
          // finishes the approval; a successful one stays pending until the
          // session reloads at the end of this turn.
          deps.finishCompact(reservation, untriggered(result, sdkSessionId, "compact"));
        }
        if (!result.success) return fail(result.error ?? "compaction failed");
        if (level === "daily") {
          // The block is written: what follows from it never fails the call.
          try { deps.dailyRolledUp(resolved.blockTag.slice("daily ".length)); } catch (err) {
            log.warn({ err, key: deps.sessionKey }, "lcm_rollup: could not note the day's memory pass");
          }
        }

        log.info(
          { key: deps.sessionKey, blockTag: resolved.blockTag, eventsRemoved: result.eventsRemoved },
          "lcm_rollup: block written from the tool path",
        );
        return textResult(JSON.stringify({
          status: "ok",
          blockTag: resolved.blockTag,
          description: resolved.description,
          eventsRemoved: result.eventsRemoved,
          eventsAfter: result.eventsAfter,
          ...(result.replaced ? { replaced: result.replaced } : {}),
          ...summaryBudgetReport(level, summaryBudgetCheck(level, args.summary)),
          ...drainIncompleteReport(result),
          note: "The live session reloads after this turn. Reply NO_REPLY to finish the housekeeping turn.",
        }));
      },
      { alwaysLoad: true, searchHint: "lcm rollup compact summarize period daily weekly monthly yearly block no shell" },
    ),
    defineTool(
      "lcm_prune",
      [
        "Replace bulky tool results and images in this session's history with short stubs (same as `tomo lcm prune-tools`); the originals are archived. Frees context without a summary; the conversation itself stays.",
        "",
        "Use it when a context nudge asks for it, or after tool-heavy work whose output you no longer need. The live session reloads after this turn, and the next turn writes all the remaining context to the prompt cache again, so it is not worth it for a small saving or right before a rollup.",
        "Refuses (status \"deferred\", nothing changed) while this session has background tasks running. Retry once they finish.",
      ].join("\n"),
      {
        min_size: z.number().int().positive().optional().describe(`Only prune entries of at least this many characters (default ${DEFAULT_PRUNE_MIN_SIZE}).`),
        tools: z.array(z.string().min(1)).min(1).optional().describe("Only prune these tools' results, e.g. [\"Read\", \"Bash\"]."),
        images: z.boolean().optional().describe("Prune images too (default true)."),
        dry_run: z.boolean().optional().describe("Only report what would be pruned."),
      },
      async (args) => {
        const sdkSessionId = deps.sdkSessionIdFor();
        if (!sdkSessionId) return fail("This session has no SDK session id yet; nothing to prune.");
        // A dry run rewrites nothing and leaves no reload behind.
        const reservation = args.dry_run ? undefined : deps.reserveCompact(sdkSessionId);
        if (reservation && !reservation.ok) return deferred(reservation, "prune");

        let result: PruneToolsResult | undefined;
        try {
          result = pruneTools({
            sdkSessionId,
            sdkSessionsDir: deps.sdkSessionsDir,
            minSize: args.min_size,
            tools: args.tools,
            includeImages: args.images,
            dryRun: args.dry_run,
            archivePath: compactionArchivePath(deps.sessionsDir, sdkSessionId),
          });
        } finally {
          if (reservation) deps.finishCompact(reservation, untriggered(result, sdkSessionId, "prune"));
        }
        if (!result.success) return fail(result.error ?? "prune failed");
        const pruned = result.pruned.length;
        log.info({ key: deps.sessionKey, pruned, chars: result.totalCharsRemoved, dryRun: args.dry_run === true }, "lcm_prune");
        return textResult(JSON.stringify({
          status: "ok",
          ...(args.dry_run ? { dryRun: true } : {}),
          pruned,
          charsRemoved: result.totalCharsRemoved,
          ...drainIncompleteReport(result),
          ...(pruned > 0 && !args.dry_run ? { note: "The live session reloads after this turn. On a housekeeping turn, reply NO_REPLY to finish." } : {}),
        }));
      },
      { alwaysLoad: true, searchHint: "lcm prune tool results images free context" },
    ),
  ];
}
