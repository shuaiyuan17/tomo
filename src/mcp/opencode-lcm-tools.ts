import { z } from "zod";
import { errorMessage } from "../error-text.js";
import { log } from "../logger.js";
import type { BlockLevel } from "../lcm/blocks.js";
import { DEFAULT_PRUNE_MIN_SIZE } from "../lcm/prune-tools.js";
import type { OpencodeContext } from "../runtime/opencode/index.js";
import type { RuntimeTool } from "../runtime/types.js";
import { defineTool } from "./define-tool.js";

const PERIOD_HINT: Record<BlockLevel, string> = {
  daily: "YYYY-MM-DD (defaults to today, local time)",
  weekly: "YYYY-Www, ISO week (defaults to the last completed week)",
  monthly: "YYYY-MM (defaults to the last completed month)",
  yearly: "YYYY (defaults to the last completed year)",
};

/**
 * `lcm_rollup` and `lcm_prune` for a session on OpenCode: the same names,
 * arguments and rules as the Claude session's (`lcm-tools.ts`), on Tomo's
 * record of the conversation (runtime/opencode/context.ts) instead of the
 * SDK's transcript. Nothing is rewritten and nothing reloads: the next model
 * call, the next step of this very turn included, is sent the new view. So
 * there is no "deferred" (a background task is never cut), and several
 * rollups in one turn are fine.
 *
 * `context` is read at each call: the conversation the key has open now.
 */
export function buildOpencodeLcmTools(deps: { sessionKey: string; context: () => OpencodeContext | undefined }): RuntimeTool[] {
  const fail = (error: string) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ status: "error", error }) }],
    isError: true,
  });
  const ok = (body: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify({ status: "ok", ...body }) }] });
  const open = (): OpencodeContext | undefined => deps.context();

  return [
    defineTool(
      "lcm_rollup",
      [
        "Roll a period of this session's history up into one summary block (same as `tomo lcm <level>` on a Claude session).",
        "",
        "Use it when an lcm-rollup or context nudge asks for a rollup:",
        "from the next model call on, the period's messages are replaced by your summary. The stored history is kept as it is; the session does not reload.",
        "",
        "Pass the level and period named in the nudge, and your summary.",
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
        const context = open();
        if (!context) return fail("This session has no open conversation on OpenCode; nothing to roll up.");
        let outcome: Awaited<ReturnType<OpencodeContext["rollup"]>>;
        try {
          outcome = await context.rollup(level, args.period, args.summary);
        } catch (err) {
          log.warn({ err, key: deps.sessionKey, level }, "lcm_rollup (OpenCode) failed");
          return fail(errorMessage(err));
        }
        if (outcome.status === "empty") return fail(`No messages found for ${level} ${args.period ?? "(default period)"}. Period format: ${PERIOD_HINT[level]}.`);
        return ok({
          blockTag: outcome.blockTag,
          description: outcome.description,
          messagesSummarized: outcome.messages,
          ...(outcome.blocksReplaced > 0 ? { blocksReplaced: outcome.blocksReplaced } : {}),
          contextTokensBefore: outcome.tokensBefore,
          contextTokensAfter: outcome.tokensAfter,
          summaryTokens: outcome.summaryTokens,
          summaryBudget: outcome.summaryBudget,
          ...(outcome.overBudget ? {
            warning: `summary is ~${outcome.summaryTokens} tokens (budget ${outcome.summaryBudget} for ${level}); ` +
              "if the period genuinely has irreducible texture this is fine, otherwise compress harder next time",
          } : {}),
          note: "Your next model call already sees the summary in place of the period. On a housekeeping turn, reply NO_REPLY to finish.",
        });
      },
      { alwaysLoad: true, searchHint: "lcm rollup compact summarize period daily weekly monthly yearly block no shell" },
    ),
    defineTool(
      "lcm_prune",
      [
        "Replace bulky tool results in this session's history with short placeholders. Frees context without a summary; the conversation itself stays.",
        "",
        "Use it when a context nudge asks for it, or after tool-heavy work whose output you no longer need. It covers every tool result up to now, from your next model call on (results you still need: copy what matters into your reply or a note first). The next call writes the remaining context to the prompt cache again, so it is not worth it for a small saving or right before a rollup.",
      ].join("\n"),
      {
        min_size: z.number().int().positive().optional().describe(`Only prune results of at least this many characters (default ${DEFAULT_PRUNE_MIN_SIZE}).`),
        tools: z.array(z.string().min(1)).min(1).optional().describe("Not available in this session: every tool's results are pruned alike."),
        images: z.boolean().optional().describe("Prune results that are not text (images) too (default true)."),
        dry_run: z.boolean().optional().describe("Only report what would be pruned."),
      },
      async (args) => {
        if (args.tools) return fail("This session prunes every tool's results alike; call lcm_prune without `tools`.");
        const context = open();
        if (!context) return fail("This session has no open conversation on OpenCode; nothing to prune.");
        try {
          const outcome = context.prune({
            ...(args.min_size !== undefined ? { minChars: args.min_size } : {}),
            ...(args.images !== undefined ? { images: args.images } : {}),
            dryRun: args.dry_run === true,
          });
          log.info({ key: deps.sessionKey, pruned: outcome.results, chars: outcome.chars, dryRun: outcome.dryRun }, "lcm_prune (OpenCode)");
          return ok({
            ...(outcome.dryRun ? { dryRun: true } : {}),
            pruned: outcome.results,
            charsRemoved: outcome.chars,
            ...(!outcome.dryRun && outcome.results > 0 ? { note: "Your next model call already sees the placeholders. On a housekeeping turn, reply NO_REPLY to finish." } : {}),
          });
        } catch (err) {
          log.warn({ err, key: deps.sessionKey }, "lcm_prune (OpenCode) failed");
          return fail(errorMessage(err));
        }
      },
      { alwaysLoad: true, searchHint: "lcm prune tool results images free context" },
    ),
  ];
}

/** `tools` with the Claude session's `lcm_rollup` and `lcm_prune` replaced by these, in place. */
export function withOpencodeLcmTools(tools: readonly RuntimeTool[], deps: { sessionKey: string; context: () => OpencodeContext | undefined }): RuntimeTool[] {
  const own = new Map(buildOpencodeLcmTools(deps).map((tool) => [tool.name, tool]));
  return tools.map((tool) => own.get(tool.name) ?? tool);
}
