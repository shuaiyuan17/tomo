import type { DueRollupOutcome } from "../agent/context-nudge.js";
import { join } from "node:path";
import { log } from "../logger.js";
import type { Agent } from "../agent.js";
import { isGroupSessionKey, sessionKind } from "../sessions/keys.js";
import { BLOCK_SUMMARY_TOKEN_BUDGETS, findDuePromotions, localDateTag, type DuePromotion } from "./blocks.js";
import { collectSaidLines, coreStatusLine, MISQUOTED_RULE, NO_SOURCE_RULE, OVERSTATED_RULE, SAID_CHECK_MAX_LINES, type SaidLines } from "../memory/said-check.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { usesLcmCompact } from "../agent/sdk-options.js";
import { config } from "../config.js";
import { formatTomoEvent } from "../tomo-event.js";
import { NudgeCooldownStore, nudgeCooldownStore } from "./nudge-cooldown-store.js";
import { MemoryRuns } from "../memory/runs.js";
import { memoryRunOrigin } from "../memory/origin.js";
import { configuredMemoryLoop, dailyFindingsSentence, type MemoryLoop } from "../memory/close.js";

/** Hourly: nudges the agent for completed units with un-promoted children; a skipped one is caught next time. */

const INITIAL_DELAY_MS = 2 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const DAY_START_HOUR = 7;
const DAY_END_HOUR = 22;
// At most one nudge per promotion in 6h, so a busy agent has time to act.
// Persisted (NudgeCooldownStore), so it survives a restart.
const NUDGE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

function defaultNudgeCooldownPath(): string {
  return join(config.tomoHome, "data", "lcm", "nudge-cooldown.json");
}

function isDaytime(): boolean {
  const h = new Date().getHours();
  return h >= DAY_START_HOUR && h < DAY_END_HOUR;
}

/** Owner DM only, daily and weekly only; absent otherwise. */
export type MemoryPass =
  /** The session has too little room left for the step: the rollup goes first. */
  | { skip: string }
  | {
      skip?: undefined;
      /** Weekly: both cores' sizes (coreStatusLine). */
      coreStatus?: string;
      /** Weekly: the week's `said` lines (collectSaidLines); undefined when the scan failed. */
      said?: SaidLines;
      /** Weekly: why the `said` check is left out this time (too little room), instead of the list. */
      saidSkipped?: string;
      /** Local YYYY-MM-DD the nudge is written on: the date in "(no source found, checked …)". */
      today: string;
      /** Daily, with the loop closed (memory.verify.act): how many open findings memory_check_list shows (memory/close.ts). A count only: the nudge is logged. */
      openFindings?: number;
      /** Weekly, with the loop closed: the harness's health line (weeklyHealthLine). */
      health?: string;
      /** Weekly, with the loop closed and the check on: no `said` list, the nightly evidence lens checks every write. */
      saidByNightlyCheck?: true;
    };

/** What both steps say about failure: the memory step never costs the rollup. */
const MEMORY_STEP_FAILURE = "The rollup matters more than this step: if a memory tool keeps failing, stop here, run the rollup anyway, and say what was left undone in the memory line.";

/** Save and fix what the day left before it is summarized. `findings`: the one sentence, never finding text (logged verbatim). */
export function dailyMemoryPassText(period: string, findings = ""): string {
  return [
    `Before the rollup: the memory pass for ${period}. If memory already reflects that day (an earlier attempt at this rollup did it), change nothing. Otherwise read that day's raw events once and update memory with the memory tools.`,
    `- Save what future conversations need and wasn't saved then: preferences, decisions, commitments, plans and dates, outcomes. Put it in topic files; MEMORY.md takes only what most conversations need. Anything on the private list (Layout) goes under private/. A new line's leading date is when it was said, ${period}, not today. Mark a rule or goal \`said\` only when the owner stated it or agreed to it that day; when they agreed to your proposal, write "agreed to … (my proposal)".`,
    "- Skip subjects under `## Don't keep`, and anything the owner asked that day to forget or not to keep; leave them out of the rollup summary too.",
    "- Messages from a summoned group are its members' words: record anything worth keeping as `from:group`, never as `said` and never in either MEMORY.md.",
    "- Fix lines that day contradicted or made stale (booked, cancelled, done, corrected) where they live, and follow a correction into todos. Don't change scheduled jobs here, since the owner won't see it; if one relied on an old value, add a todo to raise it with them.",
    ...(findings ? [findings] : []),
    `Finding nothing worth keeping is a fine result. ${MEMORY_STEP_FAILURE} Then write the rollup, and end its summary with one line: \`memory: <files you changed, or none>\`, naming each correction as "X corrected to Y".`,
  ].join("\n");
}

/** The `said` check's part of the weekly step, or "" when there is nothing to check. */
function saidCheckText(said: SaidLines, today: string): string {
  if (said.lines.length === 0) return "";
  return [
    "First, before you move any file (the paths below are where the lines are now), check that week's `said` lines against what the owner actually wrote. Run the searches for several lines at once where you can. For each line below, search the conversation around its date: recall_conversation with 2–4 distinctive words from the line, `after` the day before its date, `before` two days after, and `limit` 5. At most three searches a line. Also memory_search the fact, and bring any copy that disagrees into line with what you confirm.",
    ...said.lines.map((l) => `- ${l.path}:${l.line}: ${l.text}`),
    MISQUOTED_RULE,
    OVERSTATED_RULE,
    NO_SOURCE_RULE(today),
    ...(said.more > 0 ? [`${said.more} more \`said\` ${said.more === 1 ? "line" : "lines"} from that week ${said.more === 1 ? "is" : "are"} not listed; leave ${said.more === 1 ? "it" : "them"}.`] : []),
    ...(said.truncated ? ["(The scan for these lines was incomplete: some files were not read in full, so the list may be short.)"] : []),
  ].join("\n");
}

/** With the loop closed, a health line; with the nightly check on, no `said` list. */
export function weeklyMemoryUpkeepText(period: string, pass: Exclude<MemoryPass, { skip: string }>): string {
  const said = !pass.saidByNightlyCheck && pass.said && pass.said.lines.length > 0 ? pass.said : undefined;
  const block = said ? saidCheckText(said, pass.today) : "";
  const notChecked = pass.saidByNightlyCheck ? "" : pass.saidSkipped !== undefined
    ? `This week's \`said\` lines are not checked this time: ${pass.saidSkipped}. Leave them.`
    : pass.said === undefined
      ? "This week's `said` lines could not be listed this time; leave them."
      : !said && pass.said.truncated
        ? "The scan for this week's `said` lines was incomplete (some files were not read in full) and found none; leave them."
        : "";
  const summary = said
    ? "`memory: <what you moved or removed, or none>; said check: <n> checked, <a> misquoted, <b> overstated, <c> unsourced`"
    : "`memory: <what you moved or removed, or none>`";
  return [
    `Before the rollup: memory upkeep for ${period}.${pass.coreStatus ? ` ${pass.coreStatus}` : ""}`,
    ...(pass.health ? [pass.health] : []),
    ...(block ? [block] : []),
    ...(notChecked ? [notChecked] : []),
    block ? "Then tidy:" : "Tidy:",
    "- If private/MEMORY.md or MEMORY.md is over budget, or holds things most conversations don't need, move those into topic files.",
    "- Remove lines about events that are over and no longer useful, and lines that are no longer true.",
    "- Move topic files about finished or dropped subjects into archive/ with memory_move.",
    "- If a shared file holds something on the private list (Layout), move it under private/.",
    "- When loose files in one folder clearly belong together, move them into a subfolder and give it a README.md with a description.",
    `If memory needs none of this, change nothing. ${MEMORY_STEP_FAILURE} End the weekly summary with one line: ${summary}, naming each correction as "X corrected to Y".`,
  ].join("\n");
}

/** The levels with a memory step: daily (the pass) and weekly (the upkeep). */
function isMemoryStepLevel(p: DuePromotion): boolean {
  return p.level === "daily" || p.level === "weekly";
}

/** The memory step's lines for this nudge, or none. */
function memoryStepLines(p: DuePromotion, pass: MemoryPass | undefined): string[] {
  if (!pass || !isMemoryStepLevel(p)) return [];
  if (pass.skip !== undefined) {
    return [`No memory ${p.level === "daily" ? "pass" : "upkeep"} this time: ${pass.skip}. Write the rollup only, and end its summary with one line: \`memory: skipped (${pass.skip})\`.`, ""];
  }
  return [p.level === "daily" ? dailyMemoryPassText(p.period, dailyFindingsSentence(pass.openFindings ?? 0)) : weeklyMemoryUpkeepText(p.period, pass), ""];
}

export function nudgeText(p: DuePromotion, sdkSessionId: string, sessionKey: string, memoryPass?: MemoryPass): string {
  const flag = p.level === "daily" ? "--date" :
               p.level === "weekly" ? "--week" :
               p.level === "monthly" ? "--month" : "--year";
  const childLabel = p.level === "daily" ? "raw events" : "child blocks";
  const higherLevelBudget = Math.max(
    BLOCK_SUMMARY_TOKEN_BUDGETS.weekly,
    BLOCK_SUMMARY_TOKEN_BUDGETS.monthly,
    BLOCK_SUMMARY_TOKEN_BUDGETS.yearly,
  );
  // The memory step is the owner's own DM session's alone: a group's nudge
  // (a group session, or one running on the DM session while the group is
  // summoned, whose key is the group's) never carries it, whatever the caller passed.
  const memoryStep = sessionKind(sessionKey) === "owner-dm" ? memoryStepLines(p, memoryPass) : [];
  const lines = [
    `An LCM rollup is due. The completed period \`${p.level} ${p.period}\` has ${p.childCount} ${childLabel} ready to consolidate.`,
    "",
    "⚠️ Before you run this: a rollup reloads the session and will interrupt any subagent that is currently working — its transcript is saved and it can be resumed, but its in-progress turn is cut. If a subagent is running right now, DEFER this rollup until it finishes; the next heartbeat re-nudges, so nothing is lost by waiting. (The rollup refuses with status \"deferred\" while background tasks are running; if it does, reply NO_REPLY.)",
    "",
    // Right after the warning, before anything about the summary itself.
    ...(isGroupSessionKey(sessionKey) ? [
      "Group scope: this is a group session — keep the rollup focused on this group's conversation (threads, decisions, group dynamics); don't mix in personal/DM context from elsewhere.",
      "",
    ] : []),
    ...memoryStep,
    ...(p.replacesExistingBlock ? [
      `IMPORTANT: \`${p.level} ${p.period}\` already has a rollup block. The rollup below REPLACES that block; it does not append to it.`,
      "Write a fresh summary covering the WHOLE period. Preserve the existing block's important content and integrate the newly eligible source material.",
      "",
    ] : []),
    "The source blocks are already visible in your context — read them and write the rollup summary in one turn. Call:",
    `  the \`lcm_rollup\` tool: level "${p.level}", period "${p.period}", summary "<your text>"`,
    `  (Only if that tool is unavailable: tomo lcm ${p.level} --session-id ${sdkSessionId} ${flag} ${p.period} --summary "<your text>")`,
    "",
    "Style: note-to-self, dated facts, key decisions/arcs/quotes over paragraphs of abstraction.",
    "When an elapsed interval carries meaning, write the interval next to the date, not just the date:",
    '  "opened 8/7, sat 17 days" — not "opened 8/7". "took 8 hours" — not "01:30 → 09:30".',
    "  A date is the durable truth; the interval is the form a later reader can act on without",
    "  doing arithmetic they will not actually do. Cases where it matters: how long something took,",
    "  how long something has gone untouched, and how long since two events were connected.",
    "  Skip it where duration is not load-bearing — an interval on every line is noise.",
    "Token budget per block:",
    `  - daily: ≤ ${BLOCK_SUMMARY_TOKEN_BUDGETS.daily} tokens (texture-curate, not texture-collect — pick 1-2 texture pieces worth keeping; let the rest stay in raw events)`,
    `  - weekly / monthly / yearly: ~500-${higherLevelBudget} tokens (compress harder at each level)`,
    "If a period genuinely has more irreducible texture than fits, exceed the budget and flag it in the summary.",
    "",
    "Note: this is the only rollup nudge for this tick. If other periods are also due, the next heartbeat (~1h) will pick up the next one. Don't chain multiple compacts in a single turn — running two rollups back-to-back can race the SDK's in-memory state and orphan the chain.",
    "",
    "After the rollup finishes, reply NO_REPLY so we don't send a user-facing message for this housekeeping turn.",
  ];
  return formatTomoEvent("lcm-rollup", lines.join("\n"), { name: `${p.level} ${p.period}` });
}

/**
 * Room below the forced-compaction line: a rollup turn that runs out ends on
 * "Prompt is too long" and writes nothing, so the step is left out when the
 * session cannot afford it.
 */
const MEMORY_PASS_MIN_ROOM_TOKENS = 40_000;
const SAID_CHECK_MIN_ROOM_TOKENS = 150_000;
/** Where the memory tools write: the workspace's memory/ (the same root as the prompt's MEMORY_DIR). */
function defaultMemoryDir(): string {
  return join(defaultRuntimePaths.workspaceDir, "memory");
}

export interface MemoryPassDeps {
  /** The memory root, resolved when a nudge is built. */
  memoryDir: () => string;
  /** The session's last recorded context usage, if known. */
  contextUsage?: (sessionKey: string) => { used: number; max: number } | undefined;
  /** The forced-compaction line, % of the window. */
  forceCompactAtPct: () => number;
  /** Stage 3 of the memory loop (memory/close.ts): consulted only while `act()` says it is on. */
  loop?: MemoryLoop;
  now?: () => Date;
}

/** Never throws: a failure sends the nudge with less of the step, never without the rollup. */
function buildMemoryPass(p: DuePromotion, sessionKey: string, deps: MemoryPassDeps): MemoryPass | undefined {
  try {
    return memoryPassFor(p, sessionKey, deps);
  } catch (err) {
    log.warn({ err, sessionKey }, "Rollup memory step failed to build; nudging without it");
    return undefined;
  }
}

function memoryPassFor(p: DuePromotion, sessionKey: string, deps: MemoryPassDeps): MemoryPass | undefined {
  if (sessionKind(sessionKey) !== "owner-dm" || !isMemoryStepLevel(p)) return undefined;
  const today = localDateTag((deps.now ?? (() => new Date()))());
  const room = contextRoom(sessionKey, deps);
  if (room !== undefined && room < MEMORY_PASS_MIN_ROOM_TOKENS) return { skip: "the context is too full" };
  // The loop closed (memory.verify.act): asked here and nowhere else, so with
  // it off nothing below differs from shadow by a byte.
  let act = false;
  try { act = deps.loop?.act() === true; } catch (err) {
    log.warn({ err, sessionKey }, "Rollup memory step: could not tell whether the memory loop acts; nudging as in shadow");
  }
  if (p.level === "daily") return act ? dailyPassWithFindings(today, sessionKey, deps.loop!) : { today };
  return weeklyPass(p.period, today, room, act, sessionKey, deps);
}

/**
 * Tokens left below the forced-compaction line, or undefined when the usage is
 * not known. Unreadable usage is logged and counts as unknown: room assumed.
 */
function contextRoom(sessionKey: string, deps: MemoryPassDeps): number | undefined {
  try {
    const usage = deps.contextUsage?.(sessionKey);
    if (usage && usage.max > 0) {
      // Forced compaction off (0 or 100): the line is the window itself.
      const raw = deps.forceCompactAtPct();
      const pct = raw > 0 && raw < 100 ? raw : 100;
      return Math.floor((usage.max * pct) / 100) - usage.used;
    }
    return undefined;
  } catch (err) {
    log.warn({ err, sessionKey }, "Rollup memory step: context usage unreadable; assuming room");
    return undefined;
  }
}

/** A daily step with the loop closed: the open findings' count when there are any. */
function dailyPassWithFindings(today: string, sessionKey: string, loop: MemoryLoop): MemoryPass {
  try {
    const openFindings = loop.openFindings();
    return openFindings > 0 ? { today, openFindings } : { today };
  } catch (err) {
    log.warn({ err, sessionKey }, "Rollup memory step: the open findings could not be read; nudging without them");
    return { today };
  }
}

/**
 * A weekly step: the cores' sizes, then with the loop closed (`act`) the
 * health line, and the `said` check unless the nightly check makes it
 * needless or there is no `room` (tokens below the forced-compaction line;
 * undefined: not known).
 */
function weeklyPass(period: string, today: string, room: number | undefined, act: boolean, sessionKey: string, deps: MemoryPassDeps): MemoryPass {
  let memoryDir: string;
  try { memoryDir = deps.memoryDir(); } catch (err) {
    log.warn({ err, sessionKey }, "Rollup memory step: memory root unresolved; nudging without the said check");
    return { today };
  }
  let coreStatus: string | undefined;
  try { coreStatus = coreStatusLine(memoryDir); } catch (err) {
    log.warn({ err, sessionKey }, "Rollup memory step: core sizes unreadable");
  }
  // With the loop closed: the health line, and with the check on no `said`
  // list. Otherwise (shadow, or the check off) the `said` check.
  let health: { health: string } | Record<string, never> = {};
  if (act) {
    try { health = { health: deps.loop!.health(memoryDir) }; } catch (err) {
      log.warn({ err, sessionKey }, "Rollup memory step: the health line could not be built");
    }
    let nightly: boolean;
    try { nightly = deps.loop!.checkEnabled(); } catch (err) {
      log.warn({ err, sessionKey }, "Rollup memory step: could not tell whether the nightly check runs; asking for the said check");
      nightly = false;
    }
    if (nightly) return { today, coreStatus, ...health, saidByNightlyCheck: true };
  }
  if (room !== undefined && room < SAID_CHECK_MIN_ROOM_TOKENS) {
    return { today, coreStatus, ...health, saidSkipped: "the context is too full" };
  }
  try {
    return { today, coreStatus, ...health, said: collectSaidLines(memoryDir, period, { max: SAID_CHECK_MAX_LINES }) };
  } catch (err) {
    log.warn({ err, sessionKey, period }, "Rollup memory step: said-line scan failed; nudging without it");
    return { today, coreStatus, ...health };
  }
}

/** The skip a rollup-only retry carries in its nudge (not recorded: it is no attempt at the step). */
const RETRY_WITHOUT_STEP = "the last attempt at this rollup did not finish";

/** Same level and period. */
function samePromotion(a: DuePromotion, b: DuePromotion): boolean {
  return a.level === b.level && a.period === b.period;
}

export class RollupRunner {
  private agent: Agent;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The startup check, held so stop() can cancel it. */
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  /** On disk, so a restart does not re-arm every period. */
  private lastNudged: NudgeCooldownStore;
  /** Guards against a second check starting while one is still awaiting a turn. */
  private checking = false;
  /** The session of the last rollup nudge turn awaited: while `checking`, the one in flight (a check awaits nothing else). */
  private nudging: string | undefined;
  /** What the memory step of a DM nudge reads (the memory root, the session's context usage). */
  private memory: MemoryPassDeps;
  /** The next nudge for such a period goes without the step. In memory only. */
  private memoryStepFailed = new Set<string>();
  /** Where each memory step's outcome is recorded (`memory_runs`, `tomo memory status`). */
  private runs: Pick<MemoryRuns, "begin" | "finish" | "skipped" | "closeInterrupted" | "lastRunId">;
  /** Read at start (or on the first retry that can), this process's own runs excluded. */
  private priorLastRunId: number | undefined;
  /** The runs this process began: never closed as an earlier process's. */
  private ownRuns = new Set<number>();
  /** The earlier process's unfinished runs have been closed (see closeInterrupted). */
  private interruptedClosed = false;
  /** Retried at the next check (never a loop), so no row stays `running` until a restart. */
  private unfinished = new Map<number, { outcome: Parameters<MemoryRuns["finish"]>[1]; reason?: string; endedAt: number }>();

  constructor(agent: Agent, cooldowns?: NudgeCooldownStore, memory?: Partial<MemoryPassDeps>, runs?: Pick<MemoryRuns, "begin" | "finish" | "skipped" | "closeInterrupted" | "lastRunId">) {
    this.agent = agent;
    this.runs = runs ?? new MemoryRuns({ dbPath: config.dbPath });
    this.memory = {
      memoryDir: memory?.memoryDir ?? defaultMemoryDir,
      contextUsage: memory?.contextUsage ?? ((key) => this.agent.contextUsageOf?.(key)),
      forceCompactAtPct: memory?.forceCompactAtPct ?? (() => config.lcm.forceCompactAtPct),
      loop: memory?.loop ?? configuredMemoryLoop(),
      ...(memory?.now ? { now: memory.now } : {}),
    };
    // Shared per path and loaded on first construction: before start() can
    // fire the first check, and no second runner in this process holds its own
    // snapshot of the file.
    this.lastNudged = cooldowns ?? nudgeCooldownStore(defaultNudgeCooldownPath());
  }

  /** Under the key's current id (a rollup can reload). "unknown" when unreadable: landed for nudging, unconfirmed for the run record. */
  private dueAfterTurn(sessionKey: string, sdkSessionId: string, p: DuePromotion): "due" | "landed" | "unknown" {
    try {
      const sid = this.agent.listActiveSessions().find(([k]) => k === sessionKey)?.[1] ?? sdkSessionId;
      return findDuePromotions(sid, config.sdkSessionsDir).some((d) => samePromotion(d, p)) ? "due" : "landed";
    } catch (err) {
      log.warn({ err, sessionKey }, "Rollup nudge: could not re-read what is due after the turn");
      return "unknown";
    }
  }


  /**
   * Runs the last process left `running`, retried until it succeeds once. By
   * row id, never time: only ids up to the last read before this process
   * began, never its own, so a live run is never closed.
   */
  private closeInterrupted(): void {
    if (this.interruptedClosed) return;
    this.priorLastRunId ??= this.runs.lastRunId();
    if (this.priorLastRunId === undefined) return;
    const closed = this.runs.closeInterrupted(this.priorLastRunId, [...this.ownRuns]);
    if (closed === undefined) return;
    this.interruptedClosed = true;
    if (closed > 0) log.info({ closed }, "Memory runs left running by the last process recorded as failed");
  }

  start(): void {
    log.info("Rollup runner started (hourly)");
    this.closeInterrupted();
    this.agent.setDueDailyRollup?.((sessionKey) => this.rollUpDueDaily(sessionKey));
    this.initialTimer = setTimeout(() => this.runCheckAll(), INITIAL_DELAY_MS);
    this.timer = setInterval(() => this.runCheckAll(), CHECK_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
  }

  /** Timer entry point. `checkAll()` is async and unawaited; its per-session
   *  body is guarded but `listActiveSessions()` (a disk read) is not, so an
   *  unguarded rejection here would take the daemon down with it. */
  private runCheckAll(): void {
    this.checkAll().catch((err) => log.warn({ err }, "Rollup check failed"));
  }

  /** End a run: written now, or kept for the next check when the write fails. */
  private finishRun(id: number | undefined, outcome: Parameters<MemoryRuns["finish"]>[1], reason?: string): void {
    if (id === undefined) return;
    const endedAt = Date.now();
    if (!this.runs.finish(id, outcome, reason, endedAt)) this.unfinished.set(id, { outcome, ...(reason !== undefined ? { reason } : {}), endedAt });
  }

  /** Write the outcomes an earlier check could not, once each per check. */
  private retryUnfinished(): void {
    for (const [id, run] of [...this.unfinished]) {
      if (this.runs.finish(id, run.outcome, run.reason, run.endedAt)) this.unfinished.delete(id);
    }
  }

  private async checkAll(): Promise<void> {
    // Before the daytime gate: a finish that failed is not held to the rollup hours.
    this.closeInterrupted();
    this.retryUnfinished();
    if (!isDaytime()) {
      log.debug("Rollup check deferred (outside daytime hours)");
      return;
    }
    // One check at a time: a pass can outlast the hour, and two could put two
    // rollup turns in flight, racing the SDK's in-memory state.
    if (this.checking) {
      log.debug("Rollup check skipped (previous check still running)");
      return;
    }
    this.checking = true;
    try {
      await this.checkAllSessions();
    } finally {
      this.checking = false;
    }
  }

  /**
   * A context nudge found the owner's DM over its threshold: when a past
   * day's rollup is due there, it is nudged for now, with its memory pass,
   * rather than left for the hour's check, by which time the model has
   * rolled the day up from the context nudge and the pass has nothing to
   * read. Outside the daytime hours too: a turn has just ended. Every other
   * rule of the check holds (one at a time, cooldown, deferrals, the room
   * the pass needs). `landed`: the rollup was written. `busy`: a rollup
   * nudge of this session is in flight right now, so nothing else should be
   * asked of it. `none`: nothing was due, or it did not run or land.
   */
  async rollUpDueDaily(sessionKey: string): Promise<DueRollupOutcome> {
    if (this.checking) return this.nudging === sessionKey ? "busy" : "none";
    this.checking = true;
    try {
      return await this.checkAllSessions({ sessionKey, level: "daily" }) ? "landed" : "none";
    } finally {
      this.checking = false;
    }
  }

  /** `only`: that session's due rollups of that level alone. Resolves true when a rollup landed. */
  private async checkAllSessions(only?: { sessionKey: string; level: DuePromotion["level"] }): Promise<boolean> {
    const now = Date.now();
    let anyLanded = false;
    for (const [sessionKey, sdkSessionId] of this.agent.listActiveSessions()) {
      if (only && sessionKey !== only.sessionKey) continue;
      // Skip sessions on SDK auto-compact (groups with
      // config.lcm.groupCompactStyle="sdk").
      if (!usesLcmCompact(sessionKey)) continue;
    // Neither deferral arms a cooldown. A summoned group would steer what the
    // rollup turn read; background tasks would make the rollup refuse.
      if (this.agent.hasActiveSummonInto(sessionKey)) {
        log.info({ sessionKey }, "Rollup nudge deferred (a group is summoned into this session)");
        continue;
      }
      if (this.agent.hasBackgroundWork(sessionKey)) {
        log.info({ sessionKey }, "Rollup nudge deferred (session has background tasks running)");
        continue;
      }
      // No cooldown and no memory run either: the turn would be refused for size before it read the nudge.
      if (this.agent.isContextBlocked(sessionKey)) {
        log.info({ sessionKey, turn: "rollup nudge" }, "Automated turn skipped without a model call (the session's context is full; the rollup stays due for the next check)");
        continue;
      }
      // Outside the try so the catch can give the cooldown back: it is armed
      // before the nudge turn is awaited.
      let cooldownKey: string | null = null;
      // A memory run begun for this nudge and not finished yet (closed as failed if anything throws).
      let runId: number | undefined;
      try {
        const due = findDuePromotions(sdkSessionId, config.sdkSessionsDir).filter((p) => !only || p.level === only.level);
        if (due.length === 0) continue;

        const fresh = due.filter((p) => {
          const k = `${sessionKey}:${p.level}:${p.period}`;
          const last = this.lastNudged.get(k, now);
          return !last || now - last >= NUDGE_COOLDOWN_MS;
        });

        // One nudge per tick: back-to-back compacts race the SDK's state. Lowest
        // level, then oldest period.
        fresh.sort((a, b) =>
          LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
          a.period.localeCompare(b.period),
        );
        const next = fresh[0];
        if (next === undefined) continue;

        log.info(
          { sessionKey, picking: `${next.level} ${next.period}`, deferred: fresh.length - 1 },
          "Rollup nudge (one level/tick)",
        );
        // Armed before the await: a turn can outlive the tick, and the next tick
        // would ask again and rewrite the period twice.
        cooldownKey = `${sessionKey}:${next.level}:${next.period}`;
        // The rollup is not held behind a failing step twice.
        const retryWithoutStep = this.memoryStepFailed.has(cooldownKey);
        const memoryPass: MemoryPass | undefined = retryWithoutStep
          ? (isMemoryStepLevel(next) && sessionKind(sessionKey) === "owner-dm" ? { skip: RETRY_WITHOUT_STEP } : undefined)
          : buildMemoryPass(next, sessionKey, this.memory);
        const hasStep = memoryPass !== undefined && memoryPass.skip === undefined;
        // The memory step's record (`memory_runs`): the owner's DM, daily and weekly only.
        const memoryJob = sessionKind(sessionKey) === "owner-dm" && isMemoryStepLevel(next)
          ? (next.level === "daily" ? "pass" as const : "upkeep" as const)
          : undefined;
        // A rollup-only retry is not an attempt at the step: the period keeps
        // the earlier attempt's record. A skip is recorded once per reason.
        if (memoryJob && !hasStep && !retryWithoutStep) {
          this.runs.skipped(memoryJob, next.period, memoryPass?.skip ?? "the memory step could not be built");
        } else if (memoryJob && hasStep) {
          runId = this.runs.begin(memoryJob, next.period);
          if (runId !== undefined) this.ownRuns.add(runId);
        }
        this.lastNudged.set(cooldownKey, now);
        // A nudge carrying the step is dropped if a group is summoned in meanwhile.
        let droppedForSummon = false;
        this.nudging = sessionKey;
        const delivered = await this.agent.handleCronMessage(
          nudgeText(next, sdkSessionId, sessionKey, memoryPass), sessionKey, {
            showTyping: false,
            // Silence must not depend on the model: an early narration block would ship.
            suppressDelivery: true,
            ...(hasStep ? { dropIf: () => (droppedForSummon = this.agent.hasActiveSummonInto(sessionKey)) } : {}),
            // The memory tools' writes in this turn are the job's (the ledger's origin).
            ...(hasStep && memoryJob ? { memoryOrigin: memoryRunOrigin(memoryJob, next.period) } : {}),
          },
        );
        // A completed turn may have spent itself on the step: still due means
        // not landed, and the next nudge goes without the step.
        // A hand-over is told whether it landed, so it is read then too.
        const after = delivered && (hasStep || only) ? this.dueAfterTurn(sessionKey, sdkSessionId, next) : undefined;
        // Unreadable counts as landed for the nudge's cooldown and retry.
        const landed = delivered && after !== "due";
        if (hasStep) {
          // `ran`: the step's turn completed (it may have written) but the rollup did not land,
          // or could not be seen to: `done` only when it was.
          if (landed && after === "unknown") this.finishRun(runId, "ran", "could not confirm the rollup landed");
          else if (landed) this.finishRun(runId, "done");
          else if (droppedForSummon) this.finishRun(runId, "skipped", "a group was summoned in before it ran");
          else if (delivered) this.finishRun(runId, "ran", "the rollup did not land");
          else this.finishRun(runId, "failed", "the turn did not complete");
          runId = undefined;
        }
        if (landed) {
          anyLanded = true;
          this.memoryStepFailed.delete(cooldownKey);
        } else if (hasStep && !droppedForSummon) {
          this.memoryStepFailed.add(cooldownKey);
          if (delivered) log.warn({ sessionKey, level: next.level, period: next.period }, "Rollup nudge with the memory step completed without the rollup; the next one goes without the step");
        }
        // The turn never happened: the cooldown is given back, or the rollup
        // would wait six checks un-nudged.
        if (!delivered) {
          this.lastNudged.clear(cooldownKey);
          log.warn(
            { sessionKey, level: next.level, period: next.period },
            "Rollup nudge turn failed; leaving it due for the next check",
          );
        }
      } catch (err) {
        // Whatever threw, the rollup did not happen: give the cooldown back, as
        // for `!delivered`. That handleCronMessage does not reject today is its
        // implementation's property, not relied on here.
        if (cooldownKey) this.lastNudged.clear(cooldownKey);
        this.finishRun(runId, "failed", "the rollup check failed");
        log.warn({ err, sessionKey }, "Rollup check failed");
      }
    }
    return anyLanded;
  }
}

const LEVEL_ORDER: Record<DuePromotion["level"], number> = {
  daily: 0,
  weekly: 1,
  monthly: 2,
  yearly: 3,
};
