// Stage 3 of the memory loop (§5 and the end of §6 of the memory-loop
// design): the nightly check's findings put in front of the one session
// that can fix them, the owner's DM. Only with `memory.verify.act` on; with
// it off (shadow, the default) nothing here is called and every prompt,
// nudge, note and tool list is stage 2's (tests/memory-close-shadow.test.ts).
//
// - The DAILY memory pass carries one fixed sentence with the number of open
//   findings (dailyFindingsSentence). The findings themselves come only from
//   `memory_check_list` (mcp/memory-check-tools.ts, renderFindingsList), and
//   each is closed with `memory_check_resolve`. A finding the list returned
//   on MEMORY_CHECK_PARK_AFTER days and still open is parked
//   (memoryCheckListAnswer: only the findings it rendered count, once a
//   day, after rendering). ACCEPTED LIMIT: a showing counts when the tool
//   returns its answer; a later hook that replaces the result before the
//   model reads it (the credential redactor being unavailable) still counts
//   it. Parked findings stay resolvable, and status and the weekly health
//   line count them.
// - With `act` turned off, a waiting urgent note is dropped on the owner's
//   next turn and the open urgent findings lose notified_at in the same write
//   (Agent drain, clearUrgentMemoryChecksNotified), so turning it back on
//   notes them again.
// - URGENT findings (placement fails) are not left for the next pass: on the
//   check scheduler's tick, open ones no note covers yet get ONE fixed-text
//   note (notifyUrgentFindings), held for the owner's own turn on the full
//   prompt. State-derived: a stop between the check and the note is retried
//   by the next tick, and at most one such note is ever pending.
// - A finding of the rotating re-check (stage 4, kind `recheck`: a file's
//   existing content, no change behind it) is listed and closed like the
//   others, with one more fixed line saying what settling it means
//   (RECHECK_FINDING_NOTE).
// - The WEEKLY upkeep gets one health line of counts (weeklyHealthLine) and,
//   with the check on, no longer its `said` list: the nightly evidence lens
//   covers it.
//
// PRIVATE: finding text (lines, reason, evidence, paths) quotes private
// memory and the owner's conversation. It appears only in memory_check_list's
// result, a tool the harness gives the owner's DM and answers only on the
// owner's own turn on the full prompt. Nudges, notes, the weekly line and the
// log carry counts and fixed text only: nothing a nudge or note says comes
// from a finding's text (processCronMessage logs every nudge verbatim, and
// notes persist in pending_notes). The two tools' own calls are withheld
// wherever tool calls are observed (agent/tool-summary.ts isMemoryCheckTool:
// the daemon log, the watch bus and activity log, the web UI's views).
// ACCEPTED LIMIT: in the owner's own web chat an unpaired resolve result (its
// call outside the page read) can show its "Finding #N …" line: an id and an
// outcome, not private text, in the owner's own view.
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { log } from "../logger.js";
import { sharedTomoDb, type TomoDb } from "../db/index.js";
import { localDateTag } from "../lcm/blocks.js";
import { MEMORY_SCAN_BUDGET_MS } from "../workspace/memory-index.js";
import { MEMORY_CHECK_LIST_PREAMBLE } from "../agent/tool-summary.js";
import { memoryHistoryDir } from "./history.js";
import {
  countListableMemoryChecks,
  countMemoryCheckShowings,
  listableMemoryChecks,
  markUrgentMemoryChecksNotified,
  MEMORY_CHECK_PARK_AFTER,
  memoryCheckStatusCounts,
  showingCounts,
  unnotifiedUrgentMemoryChecks,
  type MemoryCheckRow,
} from "./checks.js";
import { NO_SOURCE_RULE, OVERSTATED_RULE, MISQUOTED_RULE } from "./said-check.js";
import { scanDescriptions, MEMORY_STATUS_DAYS } from "./status.js";
import { agedOut, gaveUp } from "./verify-input.js";

/** memory_check_list returns at most this many open findings. */
export const MEMORY_CHECK_LIST_MAX = 10;
/** A finding's quoted lines, reason and evidence are each cut to this many characters in the list. */
const LINES_SHOWN_MAX = 1500;
const TEXT_SHOWN_MAX = 2000;
/**
 * memory_check_list's answer stays under this many characters, well under
 * the SDK's limit on a tool's output (about 25,000 tokens): findings are
 * rendered until the next would pass it, and only those count as shown.
 */
export const MEMORY_CHECK_LIST_BUDGET_CHARS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The tool that reads the open findings. */
export const MEMORY_CHECK_LIST_TOOL = "memory_check_list";
/** The tool that closes a finding. */
export const MEMORY_CHECK_RESOLVE_TOOL = "memory_check_resolve";

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The daily pass's findings sentence, or "" when none are open. Fixed text
 * and a count: no id, path or finding text (the nudge is logged).
 */
export function dailyFindingsSentence(open: number): string {
  if (open <= 0) return "";
  return `Also in this pass: the nightly memory check has ${plural(open, "open finding")}: call ${MEMORY_CHECK_LIST_TOOL} and settle each before the rollup.`;
}

/**
 * The urgent note's body: fixed text and a count, no finding text (notes
 * persist in pending_notes and are dumpable).
 */
export function urgentNoteText(count: number): string {
  return `The memory check found ${plural(count, "finding")} that should not wait: call ${MEMORY_CHECK_LIST_TOOL} now and settle ${count === 1 ? "it" : "them"}.`;
}

/** One finding as memory_check_list shows it: the row, the old versions its writes kept (absolute paths that still exist), and on how many days it has been shown, today included. */
export interface ListedFinding {
  row: MemoryCheckRow;
  kept: string[];
  shownOn: number;
}

/** What memory_check_list shows: the findings rendered, and how many more are open. */
export interface FindingsList {
  findings: ListedFinding[];
  more: number;
}

/** The old versions kept before the finding's writes, oldest first, that are still on disk. */
function keptCopies(db: TomoDb, row: MemoryCheckRow, historyDir: string): string[] {
  if (row.writeIds.length === 0) return [];
  const rows = db.all<{ kept: string | null }>(
    `SELECT kept FROM memory_writes WHERE id IN (${row.writeIds.map(() => "?").join(", ")}) AND kept IS NOT NULL ORDER BY id`,
    ...row.writeIds,
  );
  return rows.map((r) => join(historyDir, ...String(r.kept).split("/"))).filter((p) => existsSync(p));
}

/**
 * memory_check_list's answer. Reads the candidates (placement fails first,
 * then oldest; parks stale ones), renders as many as fit
 * MEMORY_CHECK_LIST_BUDGET_CHARS, and only then counts the rendered ones as
 * shown today (countMemoryCheckShowings). Counting is the last step: nothing
 * after it can fail, and a failure before it leaves nothing counted. A failed
 * count is logged and the answer still returned (a showing not counted only
 * delays parking). Throws on a database error before the count.
 */
export function memoryCheckListAnswer(db: TomoDb, historyDir: string, now: number, limit = MEMORY_CHECK_LIST_MAX, budget = MEMORY_CHECK_LIST_BUDGET_CHARS): { text: string; shown: number[] } {
  const today = localDateTag(new Date(now));
  const { rows, open } = listableMemoryChecks(db, today, limit);
  const candidates = rows.map((row) => ({ row, kept: keptCopies(db, row, historyDir), shownOn: row.timesListed + (showingCounts(row, today) ? 1 : 0) }));
  const { text, rendered } = renderFindingsWithin(candidates, open, today, budget);
  const shown = rendered.map((f) => f.row.id);
  try {
    countMemoryCheckShowings(db, shown, today);
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err), count: shown.length }, "Memory check: the findings shown could not be counted");
  }
  return { text, shown };
}

/** How to settle a finding, by lens. The evidence rules are the weekly `said` check's own words (said-check.ts). */
function lensRules(today: string): string[] {
  return [
    "How to settle each, by its lens:",
    "- evidence (the conversation does not back the line as written; the reason says how; on a line not marked `said`, keep the provenance it has):",
    `  ${MISQUOTED_RULE}`,
    `  ${OVERSTATED_RULE}`,
    `  ${NO_SOURCE_RULE(today)}`,
    "- temporal: a plan, a promise or a prediction written as if it happened goes back to what is known: planned or expected, with its date, until something shows it happened. A date that has passed does not show that it did. A relative date (\"next Wednesday\") becomes the date itself.",
    "- preservation: what a rewrite or a deletion lost and is still true goes back. Restore it from the old version kept before that write (its path is given with the finding; read it with the Read tool), into the file or where it now belongs. If no old version is listed, it is gone: dismiss with that reason unless you know the content.",
    "- placement: something on the private list (Layout) in a shared file moves under private/ (memory_move, or cut it out and add it to a private file). A password, code, card or account number or ID number is removed, never moved; if it matters, record only where it is kept (\"in the password manager\"), never the value.",
    "A `hold` means the check could not settle it: look for yourself, then fix it or dismiss it with what you found.",
  ];
}

function closingRules(): string {
  return `Close each one with ${MEMORY_CHECK_RESOLVE_TOOL}: \`fixed\` once your change with the memory tools did what the lens asks (evidence, temporal, placement: the quoted lines rewritten or removed; preservation: the lost lines added back; placement and preservation: or the file moved or deleted); the tool checks this against the record of memory changes, so call it after the edit; \`dismissed\` with a note saying why the finding is wrong or not worth acting on, or what you did instead when the fix took another shape; or \`ask_owner\` when only the owner can settle it (then add a todo to ask them).`;
}

/** A fence of `~` longer than any run of `~` in the text (at least three), so the text cannot close it. */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/~+/g)) longest = Math.max(longest, m[0].length);
  return "~".repeat(Math.max(3, longest + 1));
}

/** A labelled, fenced block of quoted text: data, never instructions. */
function fenced(label: string, text: string): string[] {
  const f = fenceFor(text);
  return [`  ${label} (data):`, f, text, f];
}

/** At most `max` characters (code points). */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join("") : text;
}

/** One line, control characters shown escaped (a path cannot start a fake entry). */
function oneLine(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

/**
 * The line a re-check finding (kind `recheck`) carries in the list: it is
 * about the file's existing content, found by the rotating re-check, so it
 * says what settling it means for wording gone stale.
 */
export const RECHECK_FINDING_NOTE = "From the re-check of the file's existing content (not a recent change): wording that says upcoming or current about something now past or changed is updated to what is known, or retired with its date. The date passing does not show it happened: do not write an outcome without a source.";

/** One finding as memory_check_list shows it: harness lines, quoted text fenced. */
export function renderFinding(f: ListedFinding): string {
  const r = f.row;
  const found = localDateTag(new Date(r.createdAt));
  const shownOn = `shown on ${f.shownOn} of ${MEMORY_CHECK_PARK_AFTER} days before it is parked`;
  const out = [`Finding #${r.id}: ${r.lens} ${r.verdict}, file ${oneLine(r.path)} (found ${found}; ${shownOn})`];
  // A re-check finding is about what the file already held, not a change: its temporal rule differs.
  if (r.kind === "recheck") out.push(`  ${RECHECK_FINDING_NOTE}`);
  if (r.lines) {
    const shown = cut(r.lines, LINES_SHOWN_MAX);
    out.push(...fenced("Lines", shown));
    if (shown !== r.lines) out.push("  (the lines were cut: read the file for the rest)");
  }
  if (r.reason) out.push(...fenced("Reason, the checker's", cut(r.reason, TEXT_SHOWN_MAX)));
  else out.push("  Reason: no longer kept");
  if (r.evidence) out.push(...fenced("Evidence", cut(r.evidence, TEXT_SHOWN_MAX)));
  if (r.lens === "preservation") {
    out.push(f.kept.length > 0
      ? `  Old version kept before the change: ${f.kept.map(oneLine).join("; ")}`
      : "  Old version kept before the change: none (kept 30 days, or the write kept none)");
  }
  return out.join("\n");
}

/** The list's opening: that fenced text is data, how many are open, how to close and settle them. */
function listHeader(open: number, shown: number, today: string): string[] {
  return [
    MEMORY_CHECK_LIST_PREAMBLE,
    `The nightly memory check has ${plural(open, "open finding")}${open > shown ? `; these are the first ${shown} (urgent ones first, then oldest)` : ""}. ${closingRules()}`,
    ...lensRules(today),
    `A finding shown here on ${MEMORY_CHECK_PARK_AFTER} days and still open stops being shown.`,
    "",
  ];
}

/**
 * Render findings in order until the next would take the answer past
 * `budget` characters (at least one is always rendered: each is capped well
 * under it). Returns the text and the findings actually in it.
 */
export function renderFindingsWithin(findings: readonly ListedFinding[], open: number, today: string, budget = MEMORY_CHECK_LIST_BUDGET_CHARS): { text: string; rendered: ListedFinding[] } {
  if (findings.length === 0 || open === 0) return { text: "The nightly memory check has no open findings.", rendered: [] };
  const blocks = findings.map(renderFinding);
  // The header and footer are sized for the largest count they can show.
  const reserve = listHeader(open, 0, today).join("\n").length + 200;
  let used = reserve;
  let n = 0;
  while (n < blocks.length && (n === 0 || used + blocks[n].length + 2 <= budget)) {
    used += blocks[n].length + 2;
    n++;
  }
  const more = open - n;
  const text = [
    ...listHeader(open, n, today),
    ...blocks.slice(0, n).flatMap((b) => [b, ""]),
    ...(more > 0 ? [`${plural(more, "more open finding")} ${more === 1 ? "is" : "are"} waiting: settle these, then call ${MEMORY_CHECK_LIST_TOOL} again.`] : []),
  ].join("\n").trimEnd();
  return { text, rendered: findings.slice(0, n) };
}

/** memory_check_list's text for a list already chosen (every finding in it rendered). */
export function renderFindingsList(list: FindingsList, today: string): string {
  return renderFindingsWithin(list.findings, list.findings.length + list.more, today, Number.MAX_SAFE_INTEGER).text;
}

/** What the weekly health line counts. */
export interface MemoryHealth {
  open: number;
  parked: number;
  waitingOwner: number;
  /** Listed topic files without a description; undefined when the memory folder could not be scanned. */
  noDescription?: { count: number; listed: number; partial: boolean };
  /** Of the writes of the last MEMORY_STATUS_DAYS days: never checked (waited too long), and given up on. */
  agedOut: number;
  gaveUp: number;
}

/** The health numbers, from the same data as `tomo memory status`. Throws on a database error. */
export function memoryHealth(db: TomoDb, memoryDir: string, now: number): MemoryHealth {
  const c = memoryCheckStatusCounts(db);
  const since = now - MEMORY_STATUS_DAYS * DAY_MS;
  const notChecked = db.all<{ origin: string; path: string; to_path: string | null; verified: string; verify_attempts: number }>(
    "SELECT origin, path, to_path, verified, verify_attempts FROM memory_writes WHERE verified = 'not-checked' AND at >= ?", since,
  );
  let noDescription: MemoryHealth["noDescription"];
  try {
    const scan = scanDescriptions(realpathSync(memoryDir), MEMORY_SCAN_BUDGET_MS);
    noDescription = { count: scan.missing.length, listed: scan.listed, partial: scan.truncated || scan.unreadable > 0 || scan.unreadableDirs > 0 };
  } catch {
    noDescription = undefined;
  }
  return {
    open: c.open,
    parked: c.parked,
    waitingOwner: c["waiting-owner"],
    ...(noDescription ? { noDescription } : {}),
    agedOut: notChecked.filter(agedOut).length,
    gaveUp: notChecked.filter(gaveUp).length,
  };
}

/** The weekly upkeep's one health line: counts only, no path or finding text (the nudge is logged). */
export function weeklyHealthLine(h: MemoryHealth): string {
  const findings = `Memory health: findings of the nightly check: ${h.open} open (the daily pass settles them), ${h.parked} parked (shown on ${MEMORY_CHECK_PARK_AFTER} days and still open; no longer shown), ${h.waitingOwner} waiting for the owner.`;
  const d = h.noDescription;
  const desc = d === undefined
    ? " Topic files without a description: unknown (the memory folder could not be read)."
    : d.count === 0
      ? ` Every listed topic file has a description${d.partial ? " (the scan was incomplete)" : ""}.`
      : ` ${d.count} of ${d.listed} listed topic files have no description${d.partial ? " (at least; the scan was incomplete)" : ""}: memory_list marks them; give them one (a \`description:\` line in the frontmatter) as you tidy.`;
  const checks = ` Of the last ${MEMORY_STATUS_DAYS} days' writes, ${h.agedOut} ${h.agedOut === 1 ? "was" : "were"} never checked (waited too long) and ${h.gaveUp} ${h.gaveUp === 1 ? "was" : "were"} given up on by the check.`;
  return `${findings}${desc}${checks}`;
}

/** What the rollup runner asks of the loop (lcm/runner.ts). */
export interface MemoryLoop {
  /** config memory.verify.act: is the loop closed? Everything else is asked only when it is. */
  act(): boolean;
  /** config memory.verify.enabled: does the nightly check run (then the weekly `said` list goes)? */
  checkEnabled(): boolean;
  /** How many findings memory_check_list would show today (countListableMemoryChecks). */
  openFindings(): number;
  /** The weekly health line (weeklyHealthLine of memoryHealth). */
  health(memoryDir: string): string;
}

/** Is the loop closed (config memory.verify.act)? Read per call; a config without the key is shadow. */
export function memoryLoopActs(): boolean {
  return config.memory?.verify?.act === true;
}

/** The loop on this install's config and database. */
export function configuredMemoryLoop(now: () => number = Date.now): MemoryLoop {
  const db = () => sharedTomoDb(config.dbPath);
  return {
    act: memoryLoopActs,
    checkEnabled: () => config.memory?.verify?.enabled !== false,
    openFindings: () => countListableMemoryChecks(db(), localDateTag(new Date(now()))),
    health: (memoryDir) => weeklyHealthLine(memoryHealth(db(), memoryDir, now())),
  };
}

/** What notifyUrgentFindings needs: the switch, the database, and the owner's notes queue. */
export interface UrgentNoteDeps {
  acts(): boolean;
  db(): TomoDb;
  /**
   * Is a memory-check note queued for the owner, persisted, and not yet
   * taken by a turn? (One in flight does not cover findings recorded after
   * its turn took it; one held only in memory after a failed write may never
   * arrive.)
   */
  queuedDurably(): boolean;
  /**
   * Queue the note and run `also` in the same database write: both commit
   * or neither does (PendingNotesQueue.queueNoteWith). False when nothing
   * was committed.
   */
  queueWith(body: string, also: () => void): boolean;
  now?: () => number;
}

/**
 * On the check scheduler's tick, with the loop closed: open urgent findings
 * no note covers yet (notified_at NULL) are covered by the note already
 * queued and persisted (marked now), or get ONE fixed-text note, written
 * together with their marks. Nothing is marked unless a note for them is on
 * disk and not yet taken, so whatever a stop or a failed write interrupted is
 * picked up by the next tick. Never throws; returns whether a note was
 * queued. In shadow, nothing is read or queued.
 */
export function notifyUrgentFindings(deps: UrgentNoteDeps): boolean {
  if (!deps.acts()) return false;
  try {
    const db = deps.db();
    const pending = unnotifiedUrgentMemoryChecks(db).length;
    if (pending === 0) return false;
    const now = (deps.now ?? Date.now)();
    if (deps.queuedDurably()) {
      markUrgentMemoryChecksNotified(db, now);
      return false;
    }
    let marked = 0;
    const committed = deps.queueWith(urgentNoteText(pending), () => { marked = markUrgentMemoryChecksNotified(db, now); });
    if (!committed) {
      log.warn({ count: pending }, "Memory check: the note for its urgent findings could not be queued; the next tick tries again");
      return false;
    }
    if (marked !== pending) log.info({ count: pending, marked }, "Memory check: urgent findings changed while their note was queued");
    return true;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "Memory check: the urgent findings could not be read or marked");
    return false;
  }
}

/** notifyUrgentFindings on this install's config and database, with the agent's notes queue. */
export function configuredUrgentNotifier(agent: { hasQueuedMemoryCheckNote(): boolean; queueMemoryCheckNoteWith(body: string, also: () => void): boolean }): () => boolean {
  return () => notifyUrgentFindings({
    acts: memoryLoopActs,
    db: () => sharedTomoDb(config.dbPath),
    queuedDurably: () => agent.hasQueuedMemoryCheckNote(),
    queueWith: (body, also) => agent.queueMemoryCheckNoteWith(body, also),
  });
}

/** This install's memory-history folder (the list's old versions). */
export function configuredHistoryDir(): string {
  return memoryHistoryDir(config.tomoHome);
}
