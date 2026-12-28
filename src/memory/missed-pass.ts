// A past day's rollup written outside the rollup runner's own nudge (the
// model called lcm_rollup for it, after a context nudge or by itself) takes
// that day's events without the daily memory pass, and the day no longer
// comes due. The run record says so, and the owner's next turn is asked for
// the pass, once per day.
import { sessionKind } from "../sessions/keys.js";
import { formatTomoEvent, markOwnerAudience } from "../tomo-event.js";
import { config } from "../config.js";
import { localDateTag } from "../lcm/blocks.js";
import { MemoryRuns, SKIP_FORCED_COMPACTION } from "./runs.js";

const SKIP_ROLLED_UP_FIRST = "its rollup was written before the pass ran; the next turn is asked for it";

/** What a pass made up from the conversation history is asked to do (also the forced compaction's). */
export const MADE_UP_PASS_STEPS: readonly string[] = [
  "- Save what future conversations need and wasn't saved then: preferences, decisions, commitments, plans and dates, outcomes. A new line's leading date is when it was said. Fix lines it made stale where they live.",
  "- Skip subjects under `## Don't keep`, and anything the owner asked then to forget or not to keep.",
  "- A summoned group's messages are its members' words: `from:group`, never `said` and never in either MEMORY.md.",
  "Answer what the owner asked first. If there is no room for this in the turn, add a todo to do it later.",
];

/** For the model: English. */
function missedPassNote(day: string): string {
  return [
    `The daily rollup of ${day} was written without the daily memory pass that comes with it. If memory already reflects that day, change nothing. Otherwise browse it with recall_conversation (no query, \`after\`/\`before\` around it) and update memory with the memory tools:`,
    ...MADE_UP_PASS_STEPS,
  ].join("\n");
}

export interface MissedPassDeps {
  runs: Pick<MemoryRuns, "of" | "skipped">;
  /** Local YYYY-MM-DD. */
  today: () => string;
}

const liveDeps = (): MissedPassDeps => ({ runs: new MemoryRuns({ dbPath: config.dbPath }), today: () => localDateTag(new Date()) });

/**
 * Is the day's pass accounted for? It ran or is running now (the runner's
 * nudge records the run before its turn), or a make-up note was already
 * queued for it (by the forced compaction, or here). A pass that failed,
 * was interrupted or was skipped for any other reason is not: the rollup
 * taking the day now is the last chance to ask for it.
 */
function passAccountedFor(runs: ReadonlyArray<{ outcome: string; reason: string | null }>): boolean {
  return runs.some((r) => r.outcome === "running" || r.outcome === "done" || r.outcome === "ran"
    || (r.outcome === "skipped" && (r.reason === SKIP_FORCED_COMPACTION || r.reason === SKIP_ROLLED_UP_FIRST)));
}

/**
 * A daily block was written from the tool path. Only the owner's DM has a
 * pass, and only a past day's is lost (today's comes with its own rollup).
 * The note goes first: a record without it would lose the pass for good.
 * `notes.queueNote` is false when the note could not be kept.
 */
export function noteDailyRollupWithoutPass(notes: { queueNote(sessionKey: string, note: string): boolean }, sessionKey: string, day: string, deps: MissedPassDeps = liveDeps()): void {
  if (sessionKind(sessionKey) !== "owner-dm" || day >= deps.today()) return;
  const runs = deps.runs.of("pass", day);
  if (runs === undefined || passAccountedFor(runs)) return;
  if (!notes.queueNote(sessionKey, markOwnerAudience(formatTomoEvent("force-compacted", missedPassNote(day), { name: "memory-pass" })))) return;
  deps.runs.skipped("pass", day, SKIP_ROLLED_UP_FIRST);
}

/** The days a forced compaction took part or all of, on the run record. */
export function passSkippedByForcedCompaction(days: readonly string[]): void {
  const runs = new MemoryRuns({ dbPath: config.dbPath });
  for (const day of days) runs.skipped("pass", day, SKIP_FORCED_COMPACTION);
}
