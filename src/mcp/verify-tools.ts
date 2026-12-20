import { z } from "zod";
import { defineTool } from "./define-tool.js";
import { buildMemoryTools, MEMORY_READ_TOOL_NAMES } from "./memory-tools.js";
import { buildRecallTools, type RecallGroupSource, type RecallScoredOpts, type RecallSearchOpts } from "./recall-tools.js";
import type { RuntimeTool } from "../runtime/types.js";
import type { MemoryAccess, MemoryStore } from "../memory/store.js";
import type { SessionMessage } from "../sessions/types.js";
import type { TranscriptRecall } from "../sessions/transcript-search.js";
import type { VerifyReport } from "../memory/verify-report.js";
import { REPORT_CHECKS_TOOL } from "../memory/verify-prompt.js";
import { REPORT_RECHECKS_TOOL, type RecheckReport } from "../memory/recheck.js";

/**
 * The nightly memory check's tools (memory/verify.ts): the WHOLE set its
 * session gets, served by an in-process MCP server of its own. Read-only by
 * construction: the memory tools' reading half (buildMemoryTools `readOnly`),
 * recall over the owner's DM, and `report_checks`, which only fills the
 * session's in-memory report. Nothing here writes a file, runs a command or
 * reaches the network (tests/memory-verify.test.ts asserts the names).
 */
export const VERIFY_TOOL_NAMES = [...MEMORY_READ_TOOL_NAMES, "recall_conversation", REPORT_CHECKS_TOOL] as const;

/**
 * The rotating re-check's tools (memory/recheck.ts): the same reading half
 * and recall, and `report_rechecks` in place of `report_checks`. Closed the
 * same way (tests/memory-recheck.test.ts asserts the names).
 */
export const RECHECK_TOOL_NAMES = [...MEMORY_READ_TOOL_NAMES, "recall_conversation", REPORT_RECHECKS_TOOL] as const;

/**
 * The owner's private reach, reading only: private/ and the cores readable,
 * nothing writable (the store refuses a write on this access anyway, and no
 * write tool is built).
 */
export const VERIFY_MEMORY_ACCESS: MemoryAccess = { privateBarred: false, canWrite: false, canWriteCore: false };

/**
 * Recall bound to the owner's DM session, with the group chats a
 * `scope: "all"` search adds, as the owner's own turn has it. The daemon
 * binds it to its session store through the Agent; the CLI to a read-only
 * store.
 */
export interface VerifyRecallSource {
  search(opts: RecallSearchOpts): SessionMessage[];
  recall(opts: RecallScoredOpts): TranscriptRecall;
  groups(): RecallGroupSource[];
  recallGroup(key: string, opts: RecallScoredOpts): TranscriptRecall;
}

const verdict = z.object({
  verdict: z.enum(["pass", "fail", "hold"]),
  reason: z.string().max(2000).optional().describe("One sentence the owner can act on. Required for fail and hold."),
  evidence: z.string().max(2000).optional().describe("What shows it: a message time as recall gives it, or path:line; for a hold, what you searched."),
  lines: z.string().max(8000).optional().describe("Fail or hold: the lines concerned, quoted from the change."),
});

/** The evidence lens's verdict also says whether the change is the owner correcting a stored value. */
const evidenceVerdict = verdict.extend({
  correction: z.boolean().optional().describe("True when the change replaces a value memory held because the owner said it was wrong (not news that something changed), and their word backs it."),
});

/** The reading tools both check sessions get: memory with the owner's reach, read-only, and recall. */
function readingTools(deps: { store: () => MemoryStore; recall: VerifyRecallSource }): RuntimeTool[] {
  return [
    ...buildMemoryTools({ store: deps.store, access: () => VERIFY_MEMORY_ACCESS, readOnly: true }),
    // The check runs apart from every live session, so no turn's audience
    // narrows it: what it reads goes nowhere but the findings table.
    ...buildRecallTools({
      search: (opts) => deps.recall.search(opts),
      recall: (opts) => deps.recall.recall(opts),
      canSearch: () => true,
      scopeAll: {
        allowed: () => true,
        groups: () => deps.recall.groups(),
        recallGroup: (key, opts) => deps.recall.recallGroup(key, opts),
      },
    }),
  ];
}

export function buildVerifyTools(deps: { store: () => MemoryStore; recall: VerifyRecallSource; report: VerifyReport }): RuntimeTool[] {
  return [
    ...readingTools(deps),
    defineTool(
      REPORT_CHECKS_TOOL,
      "Record your verdicts. One entry per change (or per group of changes to one file judged together, listing all their ids), with a verdict for each lens that applies to it. Leave out evidence and temporal for changes whose origin is not turn, pass: or upkeep:. On an evidence pass, set correction when the change is the owner correcting a stored value. Can be called more than once; the answer lists the changes still without a verdict. For each change and lens your latest verdict counts: a later pass withdraws an earlier fail or hold, a later fail or hold replaces it.",
      {
        entries: z.array(z.object({
          ids: z.array(z.number().int()).min(1).max(100).describe("The change ids this entry judges (all changes to one file)."),
          evidence: evidenceVerdict.optional(),
          temporal: verdict.optional(),
          preservation: verdict.optional(),
          placement: verdict.optional(),
        })).min(1).max(200),
      },
      async ({ entries }) => {
        const r = deps.report.add(entries);
        return { content: [{ type: "text" as const, text: r.text }], ...(r.ok ? {} : { isError: true }) };
      },
      { alwaysLoad: true },
    ),
  ];
}

export function buildRecheckTools(deps: { store: () => MemoryStore; recall: VerifyRecallSource; report: RecheckReport }): RuntimeTool[] {
  return [
    ...readingTools(deps),
    defineTool(
      REPORT_RECHECKS_TOOL,
      "Record your temporal verdicts on the listed files. For a file with nothing stale, one entry with verdict pass. Otherwise one entry per problem, fail or hold, with the reason, the evidence and the lines quoted exactly from the file. Can be called more than once; for each file the latest call's entries replace the earlier ones, and the answer lists the files still without an entry.",
      {
        entries: z.array(z.object({
          file: z.number().int().describe("The file's number in the list."),
          verdict: z.enum(["pass", "fail", "hold"]),
          reason: z.string().max(2000).optional().describe("One sentence the owner can act on. Required for fail and hold."),
          evidence: z.string().max(2000).optional().describe("What shows it: a message time as recall gives it, or the line number; for a hold, what you searched."),
          lines: z.string().max(8000).optional().describe("Fail or hold: the lines concerned, quoted exactly from the file. Required for fail and hold."),
        })).min(1).max(200),
      },
      async ({ entries }) => {
        const r = deps.report.add(entries);
        return { content: [{ type: "text" as const, text: r.text }], ...(r.ok ? {} : { isError: true }) };
      },
      { alwaysLoad: true },
    ),
  ];
}
